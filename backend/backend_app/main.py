"""
AI Interview Coach - FastAPI Backend
Main application entry point

This is the real backend: it serves the same routes the frontend already talks to, but
every metric it returns now comes from the production AI services in ``app.services``
(MediaPipe vision, faster-whisper transcription, NVIDIA NIM content scoring) instead of
hardcoded placeholders.
"""

# --- Runtime environment MUST be configured before any heavy import happens ------
import logging
import os
import re
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]          # .../ai-interview-coach/backend
CACHE_DIR = BACKEND_DIR / ".cache" / "huggingface"

# Keep every model download inside the project (never touches a global cache).
CACHE_DIR.mkdir(parents=True, exist_ok=True)
os.environ.setdefault("HF_HOME", CACHE_DIR.as_posix())
os.environ.setdefault("HF_HUB_CACHE", (CACHE_DIR / "hub").as_posix())
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

# --- Logging ---------------------------------------------------------------------
# ``logger.info(...)`` calls in backend_app/app only become visible once a root handler
# exists. uvicorn configures its own loggers but NOT the root logger, so without this
# every INFO diagnostic line is silently dropped and only WARNING+ reaches stderr.
#
# 默认 WARNING：面试进行中每次 TTS 合成、每次问题生成都打 INFO，把真正的故障淹没。
# 排查问题时设 LOG_LEVEL=INFO 即可恢复完整输出。
_LEVEL = os.getenv("LOG_LEVEL", "WARNING").upper()
logging.basicConfig(
    level=getattr(logging, _LEVEL, logging.INFO),
    format="%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
    force=True,
)
# Third-party noise we do not need in the interview console.
for _noisy in ("uvicorn.access", "matplotlib", "absl", "PIL"):
    logging.getLogger(_noisy).setLevel(logging.WARNING)

# Make the ``app`` package (the real AI services) importable regardless of CWD.
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
import uvicorn
import uuid

from dotenv import load_dotenv

# Load .env BEFORE importing database.py / routes so DATABASE_URL, WHISPER_MODEL and
# CV_FRAME_SAMPLE_INTERVAL in backend/.env are actually honoured at import time.
# Paths in database.py are resolved absolutely from this file's location, never from
# the current working directory.
load_dotenv(BACKEND_DIR / ".env")

from backend_app.api.routes import interviews, analysis, reports, llm, tts, resume_insights, drill
from backend_app.database.database import engine, Base, VIDEOS_DIR, REPORTS_DIR

from backend_app.api.routes import transcription

# Create database tables (no-op for tables that already exist)
Base.metadata.create_all(bind=engine)

# SQLite never adds columns on its own: run the additive migration right after create_all
from backend_app.database.migrations import run_lightweight_migrations
MIGRATION_REPORT = run_lightweight_migrations(engine)

# Initialize FastAPI app
app = FastAPI(
    title="AI Interview Coach API",
    description="Backend API for AI-powered interview coaching",
    version="1.1.0"
)

# Configure CORS for the Vite dev server.
#
# `allow_origins=["*"]` together with `allow_credentials=True` is NOT a valid combination:
# the preflight response echoed the real origin, but the actual response came back as
# `Access-Control-Allow-Origin: *` + `Access-Control-Allow-Credentials: true`, which the
# CORS spec forbids. Chrome rejects that pairing outright the moment a request carries
# credentials (and axios sets `withCredentials` in some setups), which fails the /api/tts
# fetch at the last step with nothing but "Failed to fetch" in the console.
#
# Explicit origins keep the header legal in every case. Additional dev ports can be added
# with CORS_ALLOW_ORIGINS (comma separated); the default covers the Vite dev server.
_extra_origins = [
    origin.strip()
    for origin in os.getenv("CORS_ALLOW_ORIGINS", "").split(",")
    if origin.strip()
]
ALLOWED_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    *_extra_origins,
]

# Any port on the loopback interface.
#
# The explicit list above is not enough, because "the dev server" and "the backend" are two
# different origins as far as the browser is concerned, and the dev server has more than one
# name. On this machine Vite binds IPv6 only, so it refuses 127.0.0.1:5173 and hands the user
# `http://[::1]:5173` in its own startup banner - an origin absent from the list. The result
# was every /api call on the page failing with
#
#   Access to XMLHttpRequest at 'http://localhost:8000/api/llm/providers' from origin
#   'http://[::1]:5173' has been blocked by CORS policy
#   [llm] failed to load providers: AxiosError
#
# and it is indistinguishable, from the console alone, from the backend being down. A dev
# server that finds 5173 taken moves to 5174 and produces the same class of failure.
#
# Loopback only, and `allow_credentials` stays off, so this is not a wildcard: a page served
# from a LAN address or a public host still gets nothing.
_LOOPBACK_ORIGIN_RE = re.compile(
    r"^http://(localhost|127\.0\.0\.1|\[::1\]|\[0:0:0:0:0:0:0:1\])(:\d+)?$"
)


def _origin_allowed(origin: str) -> bool:
    return origin in ALLOWED_ORIGINS or bool(_LOOPBACK_ORIGIN_RE.fullmatch(origin))


app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_origin_regex=_LOOPBACK_ORIGIN_RE.pattern,
    # No cookies, no auth header and no `withCredentials` anywhere in this app: the interview
    # screen, Settings and History all use plain fetch(). Sending credentials on a wildcard-ish
    # dev origin buys nothing and is the combination that produces the illegal
    # `Allow-Origin: *` + `Allow-Credentials: true` pairing, so it is off deliberately.
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Type", "Content-Length", "Transfer-Encoding", "X-TTS-Engine", "X-TTS-Voice", "X-TTS-Cache", "X-Error-Origin"],
)

# Reject unknown Host headers so a malicious website cannot use DNS rebinding to reach
# this unauthenticated local API from a victim's browser. Extend via ALLOWED_HOSTS
# (comma-separated) only if you deliberately bind to a LAN address.
_allowed_hosts = [
    host.strip()
    for host in os.getenv(
        "ALLOWED_HOSTS", "localhost,127.0.0.1,[::1],testserver,test,sim,verify"
    ).split(",")
    if host.strip()
]
app.add_middleware(TrustedHostMiddleware, allowed_hosts=_allowed_hosts)


@app.middleware("http")
async def _reject_cross_site_writes(request, call_next):
    """Block cross-site POST/PUT/PATCH/DELETE from non-loopback origins.

    Browsers always attach `Origin` on cross-origin requests, even in `no-cors` mode
    where a malicious page can send JSON bodies with `Content-Type: text/plain` to
    bypass CORS preflights. Rejecting any disallowed `Origin` on state-changing
    methods stops DNS-rebinding/CSRF tampering with local settings and history,
    while allowing same-app pages (any loopback origin) and CLI scripts (no Origin).
    """
    origin = request.headers.get("origin")
    if (
        origin
        and request.method in ("POST", "PUT", "PATCH", "DELETE")
        and not _origin_allowed(origin)
    ):
        return JSONResponse(
            status_code=403,
            content={"detail": "Cross-origin write requests are not allowed"},
        )
    return await call_next(request)


@app.middleware("http")
async def _cors_on_error_paths(request, call_next):
    """
    Guarantee CORS headers on responses that CORSMiddleware never sees.

    Starlette's middleware stack is, outermost first:

        ServerErrorMiddleware -> <our middleware> -> CORSMiddleware -> ExceptionMiddleware -> routes

    A raised HTTPException is converted by ExceptionMiddleware into a response that travels
    back OUT through CORSMiddleware, so it is decorated correctly (a 404/405/422 from any
    route carries the header today). An UNHANDLED exception is different: it propagates all
    the way to ServerErrorMiddleware, which is outside every user middleware, and the bare
    500 it produces has no CORS headers at all.

    Chrome then blocks the response and reports only:

        No 'Access-Control-Allow-Origin' header is present on the requested resource.

    which names CORS while the actual fault is a crash somewhere in a handler - and, because
    the browser refuses to expose the body, the developer console shows nothing else. That is
    exactly how a NameError in the answer-stub helper presented as "intermittent CORS".

    So the headers are re-attached here, and the response is additionally tagged with
    `X-Error-Origin: server` so a genuine CORS failure stays distinguishable from a crashed
    endpoint. The user gets the real status code and the request id, and the CORS header is
    never the thing standing between them and the stack trace.
    """
    origin = request.headers.get("origin", "")
    try:
        response = await call_next(request)
    except Exception as exc:  # noqa: BLE001 - this IS the point of the middleware
        logger = logging.getLogger("backend_app")
        logger.exception("Unhandled exception on %s %s", request.method, request.url.path)
        request_id = uuid.uuid4().hex[:12]
        logger.error("Unhandled exception id=%s", request_id)
        headers = {"X-Error-Origin": "server"}
        if origin and _origin_allowed(origin):
            # Without this the crash response is itself blocked by the browser and can only
            # be reported as a CORS failure - the exact confusion this middleware exists to
            # remove. The client can only show `detail`/`error_id` if it is allowed to read
            # the body.
            headers["Access-Control-Allow-Origin"] = origin
            headers["Vary"] = "Origin"
        return JSONResponse(
            status_code=500,
            content={
                "detail": "Internal server error",
                "error_id": request_id,
                "path": request.url.path,
                "type": type(exc).__name__,
            },
            headers=headers,
        )

    if response.status_code >= 500 and _origin_allowed(origin):
        # A 500 that DID reach us (e.g. Starlette's debug 500) still needs the header, so the
        # browser shows the status code instead of a CORS error that names the wrong cause.
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Vary"] = "Origin"
        response.headers.setdefault("X-Error-Origin", "server")
    return response

# Mount static files (for video/report serving) - absolute paths, created if missing
VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
REPORTS_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/videos", StaticFiles(directory=str(VIDEOS_DIR)), name="videos")
app.mount("/reports", StaticFiles(directory=str(REPORTS_DIR)), name="reports")

# Include routers
app.include_router(transcription.router, prefix="/api", tags=["transcription"])
app.include_router(interviews.router, prefix="/api/interviews", tags=["Interviews"])
app.include_router(analysis.router, prefix="/api/analysis", tags=["Analysis"])
app.include_router(reports.router, prefix="/api/reports", tags=["Reports"])
app.include_router(llm.router, prefix="/api/llm", tags=["LLM Providers"])
app.include_router(tts.router, prefix="/api", tags=["TTS"])

# v36 additive routers. Both are NEW; no existing endpoint was touched or renamed.
app.include_router(resume_insights.router, prefix="/api/resume-insights", tags=["Resume Insights"])
app.include_router(drill.router, prefix="/api/drill", tags=["Drill"])


@app.on_event("startup")
async def _log_runtime_configuration() -> None:
    import logging

    from backend_app.services import ai_bridge

    logger = logging.getLogger("backend_app")
    added = {table: cols for table, cols in MIGRATION_REPORT.items() if cols}
    logger.info("SQLite schema migrated: %s", added or "already up to date")
    logger.info("Video storage: %s", VIDEOS_DIR)
    logger.info("Whisper model: %s (HF_HOME=%s)", ai_bridge.get_whisper_model_name(), os.environ["HF_HOME"])
    logger.info("NVIDIA NIM key: %s", "configured" if ai_bridge.resolve_nim_api_key() else "MISSING")


@app.get("/")
async def root():
    """Health check endpoint"""
    return {
        "message": "AI Interview Coach API is running!",
        "status": "healthy",
        "version": "1.1.0"
    }

@app.get("/api/health")
async def health_check():
    """Detailed health check - reports which AI services can actually run."""
    from backend_app.services import ai_bridge

    def _module_available(module_path: str) -> bool:
        try:
            __import__(module_path)
            return True
        except Exception:
            return False

    # Edge neural TTS is the only speech engine; report whether edge-tts can serve it.
    try:
        from backend_app.api.routes import tts as tts_route

        tts_health = tts_route.tts_health()
        tts_status = "ready" if tts_health.available else "unavailable"
    except Exception:
        tts_status = "unavailable"

    return {
        "status": "healthy",
        # This repository also contains the shared service package `backend/app` (reused by
        # `ai_bridge` for transcription, vision and prompts). Always start the API with
        # `backend_app.main:app`, never `app.main:app` (the legacy entry point lacks the
        # /api/interviews, /api/analysis, /api/reports, /api/drill and /api/tts routers).
        "service": "ai-interview-coach",
        "api": "backend_app",
        "route_count": len(app.routes),
        "database": "connected",
        "services": {
            "face_detection": "ready" if _module_available("cv2") and _module_available("mediapipe") else "unavailable",
            "speech_recognition": "ready" if _module_available("faster_whisper") else "unavailable",
            "ai_evaluation": "ready" if ai_bridge.resolve_nim_api_key() else "missing_api_key",
            "tts": tts_status,
        },
        "whisper_model": ai_bridge.get_whisper_model_name(),
        "nim_api_key_configured": bool(ai_bridge.resolve_nim_api_key()),
    }

if __name__ == "__main__":
    # Run with: python -m backend_app.main  (defaults to loopback only)
    uvicorn.run(
        "backend_app.main:app",
        host=os.getenv("BACKEND_HOST", "127.0.0.1"),
        port=int(os.getenv("BACKEND_PORT", "8000")),
        reload=False,
    )