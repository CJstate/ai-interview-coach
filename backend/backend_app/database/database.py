"""
Database configuration using SQLAlchemy.

All filesystem locations are resolved **absolutely** from this file's location so the
backend behaves identically no matter which working directory uvicorn is started from.
"""

from pathlib import Path

from sqlalchemy import create_engine, event
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker
import os

# --- Absolute project layout -------------------------------------------------
# backend_app/database/database.py  ->  backend/  ->  <project root>/
BACKEND_DIR: Path = Path(__file__).resolve().parents[2]      # .../ai-interview-coach/backend
PROJECT_DIR: Path = BACKEND_DIR.parent                       # .../ai-interview-coach

DATA_DIR: Path = PROJECT_DIR / "data"
VIDEOS_DIR: Path = DATA_DIR / "videos"
REPORTS_DIR: Path = DATA_DIR / "reports"
TEMP_DIR: Path = BACKEND_DIR / "temp"
MODELS_DIR: Path = BACKEND_DIR / "models"
CACHE_DIR: Path = BACKEND_DIR / ".cache"
HF_HOME_DIR: Path = CACHE_DIR / "huggingface"
RESUMES_DIR: Path = BACKEND_DIR / "data" / "resumes"

DEFAULT_DB_PATH: Path = DATA_DIR / "interview_coach.db"

for _directory in (DATA_DIR, VIDEOS_DIR, REPORTS_DIR, TEMP_DIR, MODELS_DIR, CACHE_DIR, HF_HOME_DIR, RESUMES_DIR):
    _directory.mkdir(parents=True, exist_ok=True)


def resolve_database_url() -> str:
    """Return a *sync* SQLite URL, absolute and independent of the CWD.

    The legacy default (``sqlite:///../data/interview_coach.db``) only worked when the
    server was launched from ``backend/``. It also silently broke as soon as ``.env``
    exported an async ``sqlite+aiosqlite://`` URL, which a sync ``create_engine``
    cannot use. Both problems are fixed by normalising here.
    """
    raw = os.getenv("DATABASE_URL", "").strip()
    if raw.startswith("sqlite+aiosqlite:///"):
        # Async driver cannot be used by the sync engine: swap the driver only.
        raw = "sqlite:///" + raw.split(":///", 1)[1]
    if raw and "sqlite" in raw and ":///" in raw:
        path_part = raw.split(":///", 1)[1]
        candidate = Path(path_part)
        if not candidate.is_absolute():
            # Relative SQLite paths resolve against the project root, never the CWD or
            # backend/, so `./data/interview_coach.db` always points at DATA_DIR.
            candidate = (PROJECT_DIR / candidate).resolve()
        return "sqlite:///" + candidate.as_posix()
    if raw and raw.startswith("sqlite+aiosqlite"):
        return "sqlite:///" + DEFAULT_DB_PATH.as_posix()
    return "sqlite:///" + DEFAULT_DB_PATH.as_posix()


DATABASE_URL = resolve_database_url()

# --- Connection pool ---------------------------------------------------------
#
# WHY THE POOL IS SIZED EXPLICITLY
#
# SQLAlchemy's defaults are `pool_size=5, max_overflow=10`: fifteen connections for the whole
# process. FastAPI runs sync endpoints in a 40-thread pool, and this app holds a session for the
# WHOLE duration of the slowest work it does - video analysis, transcription, an LLM call - so
# forty concurrent requests want forty connections and the sixteenth one to ask for one waits
# `pool_timeout` seconds and then raises:
#
#     sqlalchemy.exc.TimeoutError: QueuePool limit of size 5 overflow 10 reached,
#     connection timed out, timeout 30.00
#
# A 503 storm caused by the server talking to itself, not by the database. 20 + 40 = 60 covers
# the full thread pool with headroom; SQLite in WAL mode reads concurrently without trouble and
# serialises writers behind the 30 s `busy_timeout` pragma below.
#
# `pool_pre_ping` retires a connection that died while idle (a wiped WAL, a suspended laptop),
# and `pool_recycle` stops one from living for the entire uptime of the process. Both are cheap
# next to a failed request.
_pool_kwargs: dict = (
    {}
    if ":memory:" in DATABASE_URL  # SingletonThreadPool: no QueuePool arguments accepted.
    else dict(
        pool_size=20,
        max_overflow=40,
        pool_timeout=60,
        pool_recycle=1800,
        pool_pre_ping=True,
    )
)

# Create engine
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False, "timeout": 30} if "sqlite" in DATABASE_URL else {},
    future=True,
    **_pool_kwargs,
)


@event.listens_for(engine, "connect")
def _sqlite_pragmas(dbapi_connection, connection_record):
    """Enable WAL + foreign keys so concurrent FastAPI worker threads behave."""
    try:
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA busy_timeout=30000")
        cursor.close()
    except Exception:  # pragma: no cover - never block startup on pragmas
        pass


# Create SessionLocal class
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine, future=True)

# Create Base class for models
Base = declarative_base()


def get_db():
    """
    Dependency function to get database session.
    Use in FastAPI routes like: db: Session = Depends(get_db)
    """
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()