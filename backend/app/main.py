"""FastAPI application entry point (SRS SI-6, CI-1, NFR-12, NFR-20).

Run (from the ``backend/`` directory):

    uvicorn app.main:app --reload

This module wires up logging, CORS (localhost only — NFR-12), and the health
endpoints. Feature routers (sessions, answers, reports, settings, questions) are
added in their respective milestones; the service layer keeps handlers thin (NFR-16).
"""

from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from app import __version__
from app.api.routes import answers, meta, questions, sessions, settings as settings_routes
from app.config import settings
from app.errors import register_exception_handlers
from app.logging_config import configure_logging, get_logger

logger = get_logger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup/shutdown hooks."""
    configure_logging()
    settings.ensure_directories()
    logger.info(
        "AI Interview Coach backend v%s starting | whisper_model=%s | storage=%s",
        __version__,
        settings.whisper_model,
        settings.video_storage_path,
    )
    # NOTE: faster-whisper model load (SI-3) and Anthropic client init happen in their
    # service milestones, not here, to keep the foundation lightweight.
    yield
    logger.info("AI Interview Coach backend shutting down.")


app = FastAPI(
    title="AI Interview Coach API",
    description="Local-first, self-hosted interview practice backend (SRS v0.1).",
    version=__version__,
    lifespan=lifespan,
)

# CORS: restrict to the local frontend dev server (NFR-12 — no wildcard origins).
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Structured error responses; never leak tracebacks (FR-43, NFR-20).
register_exception_handlers(app)

# Feature routers.
app.include_router(meta.router)
app.include_router(questions.router)
app.include_router(sessions.router)
app.include_router(answers.router)
app.include_router(settings_routes.router)

# Serve recorded clips for playback in the Session Report (read-only).
app.mount(
    "/media/videos",
    StaticFiles(directory=str(settings.video_storage_path), check_dir=False),
    name="videos",
)


@app.get("/", tags=["health"])
async def root() -> JSONResponse:
    """Liveness probe."""
    return JSONResponse({"name": "ai-interview-coach", "status": "ok", "version": __version__})


@app.get("/api/health", tags=["health"])
async def health() -> JSONResponse:
    """Readiness probe with effective configuration summary (no secrets)."""
    return JSONResponse(
        {
            "status": "ok",
            "version": __version__,
            "whisper_model": settings.whisper_model,
            "video_storage_path": str(settings.video_storage_path),
            "cv_frame_sample_interval": settings.cv_frame_sample_interval,
        }
    )
