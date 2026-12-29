# Architecture & Design Decisions

AI Interview Coach is a **local-first, full-stack multimodal mock interview system** designed so recorded video, facial landmarks, Whisper transcripts, and interview history stay on your machine while keeping LLM inference pluggable.

![AI Interview Coach Architecture](architecture.svg)

## 1. Runtime Topology

| Component | Entry Point | Responsibility |
|---|---|---|
| Frontend (`:5173`) | `frontend/src/main.jsx` | React 18 + Vite 7 SPA, MediaPipe 468-point WASM face tracking, MSE streaming TTS playback, Recharts analytics, EN/ZH i18n |
| Backend (`:8000`) | `backend_app.main:app` | FastAPI API server, security middleware, session/drill/report orchestration, LLM router, Edge TTS priority queue |
| Local AI Engine | `backend/app/services/` | Reused shared modules for `faster-whisper` CPU transcription, MediaPipe + OpenCV clip analysis, and prompt builders |
| Persistence | `data/interview_coach.db` | SQLite in WAL mode (`foreign_keys=ON`, `busy_timeout=30000`), additive migrations on startup |

> **Important:** Always run **`backend_app.main:app`**. The legacy `app.main:app` entry point exists only beside the shared `app.services` modules and does not expose the interview, drill, TTS, or LLM routers.

## 2. Key Engineering Decisions

### Security & Privacy Boundaries
- **Loopback by default**: `uvicorn` binds to `127.0.0.1` (`docker-compose.yml` also maps host ports to `127.0.0.1`).
- **Anti DNS-rebinding & CSRF**: `TrustedHostMiddleware` restricts `Host` headers; a dedicated HTTP middleware rejects state-changing requests (`POST`/`PUT`/`PATCH`/`DELETE`) carrying non-loopback `Origin` headers with `403`.
- **Error-path CORS guarantee**: Unhandled exceptions are caught outside `CORSMiddleware`, logged with a correlation `error_id`, and returned with proper CORS headers so server crashes are never misdiagnosed as CORS failures.
- **Provider URL validation**: Custom/configured OpenAI-compatible `base_url` values are validated via `providers.validate_base_url()` to enforce `http`/`https` schemes and valid hostnames without whitespace or control characters.
- **API key redaction**: Stored keys live locally (`backend/data/llm_config.json`, hidden via `attrib +h` on Windows and `0o600` on POSIX) and are never echoed back in API responses.
- **Tombstoned deletes**: Deleting a session cancels in-flight background question pre-generation, removes DB rows, and unlinks uploaded media/resumes from disk.

### Concurrency & SQLite Tuning
FastAPI runs synchronous endpoints on a 40-thread pool, while vision/LLM handlers can hold a DB session for several seconds. `backend_app/database/database.py` therefore configures SQLAlchemy with `pool_size=20, max_overflow=40, pool_timeout=60, pool_pre_ping=True` alongside SQLite **WAL mode** and a 30 s `busy_timeout`, eliminating spurious `QueuePool` timeouts under concurrent requests.

### Streaming TTS Priority Queue
`edge-tts` requests flow through a serialized priority queue (`backend_app/api/routes/tts.py`) backed by an in-memory LRU cache (`AUDIO_CACHE_SIZE = 64`), streamed to the browser via MediaSource Extensions (MSE) with prefetching for the upcoming question.

### Honest Network Boundary
- **Local only**: webcam clips, facial landmarks, Whisper transcripts, SQLite database, resumes.
- **Leaves the machine**: question text → Microsoft Edge TTS (`speech.platform.bing.com`, falls back to browser voice); scoring/question prompts → the LLM provider you choose (can be **Ollama / LM Studio** for fully local inference).

## 3. Known Technical Debt & Modularization Roadmap

This repo ships working end-to-end features first; the largest remaining maintainability debts are openly tracked:

1. **Decompose `backend_app/services/ai_bridge.py`** (~4,650 lines) into focused modules: `llm_client.py`, `question_gen.py`, `star_scorer.py`, `resume_parser.py`, `rewrite_coach.py`.
2. **Decompose `frontend/src/components/Interview/InterviewSession.jsx`** (~4,750 lines) into custom hooks (`useInterviewRecorder`, `useQuestionFlow`, `useTtsQueue`) and focused view components.
3. **Retire legacy `backend/app/main.py`** once shared modules are moved under `backend_app/core/`.
4. **Expand automated tests** from API/security/config contracts into Playwright E2E flows and mocked LLM scoring fixtures.
