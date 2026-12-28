"""Real speech transcription endpoint (``POST /api/transcribe``).

Replaces the previous version, which loaded ``faster-whisper`` **at import time** (so the
whole backend refused to boot without the model on disk) and only returned text.

Now:
* the model is loaded lazily through ``app.services.transcription_service`` (SI-3: one
  shared instance per process, loaded on first use);
* the upload is staged inside ``backend/temp/`` and always cleaned up;
* the real speech metrics computed by the upstream service (word count, speech duration,
  words-per-minute, filler words) are returned alongside the text.

The response keeps its original ``{"text", "success", "language"}`` shape; the extra
fields are additive so the existing frontend keeps working untouched.
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import uuid
from pathlib import Path

from fastapi import APIRouter, UploadFile, File, Form, HTTPException, Request

from backend_app.database.database import TEMP_DIR
from backend_app.services import ai_bridge

logger = logging.getLogger("backend_app.transcription")

router = APIRouter()

TEMP_DIR.mkdir(parents=True, exist_ok=True)


# ================================================================================
# ffmpeg normalisation
# ================================================================================
#
# WHY THIS EXISTS
# ---------------
# The browser records with MediaRecorder, which emits WebM/Opus. faster-whisper decodes via
# PyAV, and PyAV's bundled FFmpeg build does not always expose the Opus-in-WebM combination
# that Chrome produces - it fails with "Invalid data found when processing input" and this
# endpoint answered 422 "Audio could not be decoded". The recording was fine; only the
# decoder refused it.
#
# Rather than depend on PyAV's codec coverage, the clip is normalised to the format whisper
# actually wants - 16 kHz mono PCM WAV - with the ffmpeg binary, which handles every container
# the browser and the recorder can emit. PyAV then only ever sees raw PCM, which is trivial.
#
# ffmpeg is invoked as an external process: nothing is installed into the Python environment,
# and if the binary is absent the code falls back to the previous PyAV path so transcription
# degrades instead of disappearing.
_PROJECT_ROOT = Path(__file__).resolve().parents[4]   # repository root
_BACKEND_DIR = Path(__file__).resolve().parents[3]     # backend/
FFMPEG_CANDIDATES = tuple(
    p
    for p in (
        Path(os.environ["FFMPEG_PATH"]) if os.environ.get("FFMPEG_PATH") else None,
        _PROJECT_ROOT / "tools" / "ffmpeg" / "bin" / "ffmpeg.exe",
        _PROJECT_ROOT / "tools" / "ffmpeg" / "bin" / "ffmpeg",
        _BACKEND_DIR / "tools" / "ffmpeg" / "bin" / "ffmpeg.exe",
        _BACKEND_DIR / "tools" / "ffmpeg" / "bin" / "ffmpeg",
    )
    if p is not None
)

#: Normalised target. 16 kHz mono is exactly faster-whisper's expected input, so no resampling
#: happens inside the model afterwards.
TARGET_SAMPLE_RATE = 16_000


def _find_ffmpeg() -> str | None:
    """Locate ffmpeg: an explicit project copy first, then whatever is on PATH."""
    for candidate in FFMPEG_CANDIDATES:
        try:
            if candidate.is_file():
                return str(candidate)
        except OSError:  # pragma: no cover - unreadable path
            continue
    return shutil.which("ffmpeg")


def normalise_to_wav(source: Path) -> Path | None:
    """Transcode ``source`` to 16 kHz mono WAV. Returns None when ffmpeg cannot help.

    Never raises: a failed normalisation returns None and the caller falls back to handing
    the original container to PyAV, which may still decode it.
    """
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        logger.warning("ffmpeg not found; falling back to the in-process decoder")
        return None

    target = source.with_suffix(".wav")
    try:
        completed = subprocess.run(
            [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(source),
                "-vn",                                  # drop any video track
                "-ar", str(TARGET_SAMPLE_RATE),
                "-ac", "1",                             # mono
                "-acodec", "pcm_s16le",
                str(target),
            ],
            check=True,
            capture_output=True,
            timeout=30,
        )
    except subprocess.TimeoutExpired:
        logger.error("ffmpeg timed out normalising %s", source.name)
        return None
    except (subprocess.CalledProcessError, OSError) as exc:
        stderr = getattr(exc, "stderr", b"") or b""
        logger.warning(
            "ffmpeg could not normalise %s: %s", source.name, stderr[:200] or exc
        )
        return None

    if not target.is_file() or target.stat().st_size <= 44:  # 44 = WAV header only
        logger.warning("ffmpeg produced an empty WAV for %s", source.name)
        return None
    logger.info(
        "ffmpeg normalised %s -> %s (%d bytes)",
        source.name, target.name, target.stat().st_size,
    )
    _ = completed
    return target


#: Upload guard. A real speech chunk from MediaRecorder is far larger; anything under
#: this is a truncated/failed recording, and feeding it to whisper only wastes time.
MIN_AUDIO_BYTES = 512

#: "The speech model could not be obtained" vs "this particular clip could not be decoded".
#: The former is an environment problem the user can fix; the latter is per-request. They
#: must not share a status code.
#:
#: The classification now happens in the service that raises the exception (the marker list
#: moved to `ai_bridge` with it), because the message that arrives here is a CODE - the raw
#: text is no longer forwarded, deliberately: it named internal files and absolute paths and
#: was being rendered to candidates.
def _looks_like_model_failure(message: str) -> bool:
    return message == "speech_model_unavailable" or ai_bridge.looks_like_model_failure(message)


def _staging_path(suffix: str) -> Path:
    return TEMP_DIR / f"upload_{uuid.uuid4().hex}{suffix}"


def _validate_upload(audio: UploadFile) -> str:
    """Reject unusable uploads with 400 before any expensive work happens.

    Returns the resolved suffix. 400 (not 500) because the caller sent something the
    endpoint cannot possibly decode, and the UI should say so instead of "server error".

    Accepts every container the browser and the recorder actually emit - webm, ogg/opus,
    wav, mp3, m4a and mp4 - because the client legitimately varies by browser and by
    MediaRecorder support, and rejecting a valid recording at the door produces the same
    user-visible failure as a decode error further down.
    """
    content_type = (audio.content_type or "").lower()
    if content_type and not (
        content_type.startswith(("audio/", "video/")) or content_type == "application/octet-stream"
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported upload type '{content_type}'. "
                "Send an audio or video container (webm, ogg, opus, wav, mp3, m4a, mp4)."
            ),
        )

    suffix = ai_bridge.guess_media_suffix(audio.filename, fallback=".webm")
    if not suffix.startswith("."):
        suffix = ".webm"
    return suffix


@router.post("/transcribe")
async def transcribe_audio(
    request: Request,
    audio: UploadFile = File(...),
    prompt: str = Form(default=""),  # Frontend'den gelen önceki metin (ipucu)
    # The interview screen knows which language the session is in. Forwarded as a decoding
    # hint so a Chinese answer is not mis-detected as English; optional, and omitting it
    # keeps faster-whisper's own auto-detection.
    language: str = Form(default=""),
):
    """Transcribe an uploaded audio/video blob with faster-whisper.

    Contract:
      400 the upload is unusable (wrong type, empty, truncated);
      422 the clip is a real recording but could not be decoded by any path available;
      503 the speech model itself could not be obtained (offline / cache miss);
      500 anything else, always with a full traceback in the log.
    """
    # Diagnostics first: every rejection below is otherwise indistinguishable from "it just
    # failed", which is exactly how the WebM decode problem was misdiagnosed as a 422 from
    # request validation.
    logger.info(
        "[transcribe] %s %s | content_type=%s | filename=%s | origin=%s",
        request.method,
        request.url.path,
        request.headers.get("content-type"),
        audio.filename,
        request.headers.get("origin"),
    )

    staged: Path | None = None
    normalised: Path | None = None
    try:
        suffix = _validate_upload(audio)
        staged = _staging_path(suffix)
        TEMP_DIR.mkdir(parents=True, exist_ok=True)
        with staged.open("wb") as handle:
            shutil.copyfileobj(audio.file, handle)

        size = staged.stat().st_size
        logger.info("[transcribe] staged %s (%d bytes, suffix=%s)", staged.name, size, suffix)
        if size == 0:
            raise HTTPException(status_code=400, detail="Uploaded audio file is empty")
        if size < MIN_AUDIO_BYTES:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Uploaded audio is only {size} bytes; the recording looks truncated. "
                    "Speak for at least a second before submitting."
                ),
            )

        # Normalise to 16 kHz mono WAV first. See the module header for why this is done
        # with ffmpeg rather than left to the in-process decoder.
        media_for_whisper = staged
        normalised = normalise_to_wav(staged)
        if normalised is not None:
            media_for_whisper = normalised

        metrics = await ai_bridge.transcribe_media(
            media_for_whisper, prompt=prompt or None, language=(language or None)
        )

        if metrics.error:
            if _looks_like_model_failure(metrics.error):
                logger.error("Speech model unavailable: %s", metrics.error)
                raise HTTPException(
                    status_code=503,
                    detail=(
                        "Speech recognition model not loaded. The 'base' model must exist in "
                        "backend/.cache/huggingface; this machine appears to be offline."
                    ),
                )
            # A single undecodable clip must not be reported as a server fault.
            logger.warning("Clip could not be transcribed: %s", metrics.error)
            raise HTTPException(
                status_code=422,
                # Prose, not the code: this is the detail a client may put on screen, and
                # "audio_decode_failed" is not a sentence.
                detail="Audio could not be decoded. Record a short answer again and retry.",
            )

        return {
            # --- original contract (unchanged) ---
            "text": metrics.transcript,
            "success": True,
            "language": metrics.language,
            # --- additive: real speech metrics ---
            "word_count": metrics.word_count,
            "duration": metrics.speech_duration_seconds or metrics.media_duration_seconds,
            "speech_duration_seconds": metrics.speech_duration_seconds,
            "media_duration_seconds": metrics.media_duration_seconds,
            "speaking_pace_wpm": metrics.speaking_pace_wpm,
            "filler_word_count": metrics.filler_word_count,
            "audio_track": metrics.media_has_audio,
            "model": ai_bridge.get_whisper_model_name(),
        }

    except HTTPException:
        raise
    except FileNotFoundError as exc:
        logger.exception("Whisper model unavailable")
        raise HTTPException(
            status_code=503,
            detail=(
                "Speech recognition model not loaded. The 'base' model must exist in "
                "backend/.cache/huggingface; this machine appears to be offline."
            ),
        ) from exc
    except Exception as exc:  # noqa: BLE001 - surface the real reason to the UI
        logger.exception("[transcribe] unhandled failure on %s", audio.filename)
        if _looks_like_model_failure(str(exc)):
            raise HTTPException(
                status_code=503,
                detail=(
                    "Speech recognition model not loaded. The 'base' model must exist in "
                    "backend/.cache/huggingface; this machine appears to be offline."
                ),
            ) from exc
        raise HTTPException(status_code=500, detail=f"Transcription failed: {exc}") from exc
    finally:
        for path in (normalised, staged):
            if path and path.exists():
                try:
                    os.remove(path)
                except OSError:  # pragma: no cover
                    logger.warning("Could not remove temp file %s", path)