"""Speech transcription + metrics service (SRS FR-18, FR-19, SI-3).

Transcribes a recorded clip's audio with faster-whisper and derives speaking pace
(WPM), speech duration, and filler-word count. faster-whisper decodes the audio track
directly from the WebM/MP4 container (via PyAV), so no separate audio-extraction step
is required.

The model is loaded once, lazily, on first use and then reused for the process
lifetime (SI-3). Loading on CPU with ``int8`` keeps memory within the 8 GB target
(OE-4). This call is CPU-bound and blocking; callers run it in a worker thread.
"""

from __future__ import annotations

import re
import threading
from dataclasses import dataclass

from faster_whisper import WhisperModel

from app.config import settings
from app.logging_config import get_logger

logger = get_logger(__name__)

_model: WhisperModel | None = None
_model_lock = threading.Lock()


def _get_model() -> WhisperModel:
    """Return the shared WhisperModel, loading it on first use (SI-3, OR-3)."""
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:
                logger.info("Loading faster-whisper model %r (cpu/int8)...", settings.whisper_model)
                _model = WhisperModel(settings.whisper_model, device="cpu", compute_type="int8")
                logger.info("faster-whisper model loaded.")
    return _model


@dataclass(slots=True)
class TranscriptionResult:
    """Output of the speech pipeline for one clip (persisted onto InterviewAnswer)."""

    transcript: str
    word_count: int
    speech_duration_seconds: float
    speaking_pace_wpm: float
    filler_word_count: int
    language: str = "en"


def _count_fillers(text: str, fillers: list[str]) -> int:
    """Count filler words/phrases in ``text`` (case-insensitive, whole-word) (FR-19)."""
    lowered = text.lower()
    total = 0
    for filler in fillers:
        total += len(re.findall(rf"\b{re.escape(filler.lower())}\b", lowered))
    return total


def transcribe_clip(
    video_path: str,
    *,
    filler_words: list[str] | None = None,
) -> TranscriptionResult:
    """Transcribe a clip's audio and compute speech metrics (FR-18, FR-19)."""
    fillers = filler_words if filler_words is not None else settings.filler_words
    model = _get_model()

    segments, info = model.transcribe(video_path, beam_size=5, word_timestamps=True)
    segments = list(segments)  # materialise the generator (runs inference)

    transcript = " ".join(segment.text.strip() for segment in segments).strip()
    word_count = len(transcript.split())

    # Speech duration spans the first to the last spoken segment (FR-19).
    speech_duration = (segments[-1].end - segments[0].start) if segments else 0.0
    wpm = (word_count / (speech_duration / 60.0)) if speech_duration > 0 else 0.0

    return TranscriptionResult(
        transcript=transcript,
        word_count=word_count,
        speech_duration_seconds=round(speech_duration, 2),
        speaking_pace_wpm=round(wpm, 1),
        filler_word_count=_count_fillers(transcript, fillers),
        language=getattr(info, "language", "en"),
    )
