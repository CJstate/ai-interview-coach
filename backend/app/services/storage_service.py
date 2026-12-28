"""Video clip storage + validation (SRS FR-15, NFR-9, NFR-14, HI-3).

Saves uploaded clips to the configured storage directory under a collision-resistant
name, after validating that the bytes are actually a recognised video container
(magic-byte sniffing, not just the client-supplied Content-Type — NFR-14).
"""

from __future__ import annotations

import shutil
import uuid
from pathlib import Path

from fastapi import UploadFile

from app.config import settings
from app.errors import AppError
from app.logging_config import get_logger

logger = get_logger(__name__)

_CHUNK = 1 << 20  # 1 MiB
_EBML_MAGIC = b"\x1a\x45\xdf\xa3"  # WebM / Matroska


def _sniff_container(header: bytes) -> str:
    """Return the file extension for a recognised container, else raise (NFR-14)."""
    if header[:4] == _EBML_MAGIC:
        return "webm"
    # MP4 / M4A / MOV family: an 'ftyp' box at offset 4.
    if header[4:8] == b"ftyp":
        return "mp4"
    raise AppError(
        "Uploaded file is not a recognised video container (expected WebM or MP4).",
        code="invalid_video",
        status_code=400,
    )


def _warn_if_low_disk(target_dir: Path) -> None:
    """Log a warning when free space is below the configured threshold (NFR-9)."""
    try:
        free_mb = shutil.disk_usage(target_dir).free / (1024 * 1024)
    except OSError:
        return
    if free_mb < settings.disk_space_warn_mb:
        logger.warning("Low disk space: %.0f MB free in %s", free_mb, target_dir)


async def save_clip(answer_id: int, upload: UploadFile) -> tuple[Path, int]:
    """Validate and persist an uploaded clip. Returns (path, size_in_bytes)."""
    header = await upload.read(16)
    extension = _sniff_container(header)
    await upload.seek(0)

    storage_dir = settings.video_storage_path
    storage_dir.mkdir(parents=True, exist_ok=True)
    _warn_if_low_disk(storage_dir)

    # Collision-resistant filename (FR-15).
    destination = storage_dir / f"{answer_id}_{uuid.uuid4().hex}.{extension}"

    size = 0
    try:
        with destination.open("wb") as out:
            while chunk := await upload.read(_CHUNK):
                out.write(chunk)
                size += len(chunk)
    except OSError as exc:
        # Never fail silently on a full/unwritable disk (NFR-9).
        destination.unlink(missing_ok=True)
        raise AppError(
            f"Could not write the uploaded video to storage: {exc}",
            code="storage_error",
            status_code=500,
        ) from exc

    logger.info("Saved clip for answer %s -> %s (%d bytes)", answer_id, destination, size)
    return destination, size
