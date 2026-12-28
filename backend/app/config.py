"""Application configuration (SRS OR-2: Environment Configuration).

All runtime configuration is sourced from environment variables (optionally via a
local ``.env`` file). Defaults are chosen so the application runs out-of-the-box on
a developer machine without any required variables, while still allowing every value
to be overridden. See ``.env.example`` for the documented surface.
"""

from __future__ import annotations

from pathlib import Path

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Absolute path to the ``backend/`` directory (this file lives at backend/app/config.py).
BACKEND_DIR: Path = Path(__file__).resolve().parent.parent

# Default on-disk locations, kept inside backend/ so a clone works with zero setup.
_DEFAULT_DB_PATH = BACKEND_DIR / "data" / "interview_coach.db"
_DEFAULT_VIDEO_DIR = BACKEND_DIR / "storage" / "videos"

# Default filler-word list used by the speech-metrics pipeline (FR-19).
_DEFAULT_FILLER_WORDS = [
    "um", "uh", "like", "you know", "so", "basically", "literally", "actually", "right",
]


class Settings(BaseSettings):
    """Strongly-typed application settings, validated at startup."""

    model_config = SettingsConfigDict(
        env_file=BACKEND_DIR / ".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",  # ignore unrelated keys (e.g. legacy OPENAI_API_KEY in .env)
    )

    # --- Database (SI-5, CON-5): SQLite via SQLAlchemy 2.0 async engine ---
    database_url: str = f"sqlite+aiosqlite:///{_DEFAULT_DB_PATH.as_posix()}"
    sql_echo: bool = False  # set true to log all SQL during development

    # --- Video storage (FR-15, HI-3) ---
    video_storage_path: Path = _DEFAULT_VIDEO_DIR

    # --- Speech transcription (SI-3) ---
    whisper_model: str = "base.en"  # tiny | base | small | base.en ...

    # --- Content analysis (SI-4, BYOK) ---
    content_model: str = "claude-opus-4-8"  # latest Claude (see SRS R-7)
    # The evidence rule asks for quoted strengths/suggestions, which are longer than the
    # old one-line items. 1024 truncated the JSON mid-string, and a truncated object is
    # unparseable - the whole answer then lost its content score.
    content_max_tokens: int = 1600

    # --- Computer vision (SI-1, NFR-1) ---
    cv_frame_sample_interval: int = 1  # 1 = process every frame
    mediapipe_model_path: Path = BACKEND_DIR / "models" / "face_landmarker.task"

    # --- Recording / safety limits ---
    max_recording_seconds: int = 120  # NFR-2: 2-minute hard cap per answer
    disk_space_warn_mb: int = 500  # NFR-9: low-disk advisory threshold

    # --- Speech metrics (FR-19) ---
    filler_words: list[str] = _DEFAULT_FILLER_WORDS

    # --- HTTP server / CORS (CI-1, NFR-12) ---
    backend_host: str = "127.0.0.1"
    backend_port: int = 8000
    cors_origins: list[str] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]

    # --- Observability (NFR-21) ---
    log_level: str = "INFO"

    @field_validator("video_storage_path", "mediapipe_model_path", mode="before")
    @classmethod
    def _expand_path(cls, value: object) -> object:
        """Resolve relative storage paths against the backend directory."""
        if isinstance(value, str) and value:
            p = Path(value)
            return p if p.is_absolute() else (BACKEND_DIR / p)
        return value

    @property
    def database_path(self) -> Path | None:
        """Filesystem path of the SQLite DB, if the URL is a SQLite URL."""
        url = self.database_url
        marker = ":///"
        if "sqlite" in url and marker in url:
            return Path(url.split(marker, 1)[1])
        return None

    def ensure_directories(self) -> None:
        """Create the data and video-storage directories if they do not exist.

        Called at startup so a fresh clone never fails on a missing folder.
        """
        self.video_storage_path.mkdir(parents=True, exist_ok=True)
        db_path = self.database_path
        if db_path is not None:
            db_path.parent.mkdir(parents=True, exist_ok=True)


# Module-level singleton imported throughout the app.
settings = Settings()
