<p align="center"><strong>English</strong> &nbsp;|&nbsp; <a href="README.zh-CN.md">简体中文</a></p>

<div align="center">

<img src="docs/brand/logo.svg" width="84" alt="AI Interview Coach logo" />

# AI Interview Coach

**Practice on your resume. Get scored on substance. Walk in ready.**

An **open-source, local-first AI mock interview coach** — resume-tailored questions, natural interviewer voice, local Whisper speech-to-text, STAR rubric scoring, AI benchmark rewrites, and real progress tracking.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/CJstate/ai-interview-coach/actions/workflows/ci.yml/badge.svg)](https://github.com/CJstate/ai-interview-coach/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/CJstate/ai-interview-coach?color=5b8cff)](https://github.com/CJstate/ai-interview-coach/releases/latest)
[![Python 3.10–3.11](https://img.shields.io/badge/Python-3.10–3.11-3776AB?logo=python&logoColor=white)](backend/requirements.txt)
[![React 18](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](frontend/package.json)
[![Stars](https://img.shields.io/github/stars/CJstate/ai-interview-coach?style=social)](https://github.com/CJstate/ai-interview-coach/stargazers)

**[⬇ Download Latest Release](https://github.com/CJstate/ai-interview-coach/releases/latest)** &nbsp;·&nbsp; **[⚡ Quick Start](#quick-start)** &nbsp;·&nbsp; **[🏗 Architecture](docs/ARCHITECTURE.md)** &nbsp;·&nbsp; **[💬 Discussions](https://github.com/CJstate/ai-interview-coach/discussions)** &nbsp;·&nbsp; **[🐛 Report a Bug](https://github.com/CJstate/ai-interview-coach/issues/new/choose)**

</div>

https://github.com/user-attachments/assets/28691215-c6e7-499d-ac92-17db5fa057c7

<p align="center">
  <sub><strong>▶ Click play &amp; unmute 🔊 for BGM</strong> — 28s, 1080p, 100% real product UI, local Whisper transcription &amp; real LLM scoring/rewrites (demo resume is fictional). English &amp; Chinese interviews supported.</sub>
</p>

---

## Table of contents

- [Preview](#preview)
- [Architecture](#architecture)
- [Why try it](#why-try-it)
- [Tech stack](#tech-stack)
- [Quick start](#quick-start)
- [Testing & verification](#testing--verification)
- [Configure an AI provider](#configure-an-ai-provider)
- [Environment variables](#environment-variables)
- [Security model](#security-model)
- [Project layout](#project-layout)
- [API overview](#api-overview)
- [Roadmap](#roadmap)
- [Community & support](#community--support)
- [License](#license)

---

## Preview

| Resume-grounded setup & role match | Resume-tailored Drill (voice, no camera) |
|---|---|
| ![New Interview](docs/screenshots/hero.png) | ![Drill](docs/screenshots/drill-studio.png) |

| AI Ideal Answer Rewrite (STAR breakdown) | Live progress Dashboard |
|---|---|
| ![AI Ideal Answer Rewrite](docs/screenshots/report-rewrite.png) | ![Dashboard](docs/screenshots/dashboard.png) |

---

## Architecture

<p align="center">
  <img src="docs/architecture.svg" alt="AI Interview Coach local-first architecture and privacy boundaries" width="100%" />
</p>

See **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for data flow, SQLite WAL concurrency tuning, streaming TTS priority queue internals, and trust boundaries.

| Capability | Closed-source interview SaaS | Plain ChatGPT wrapper | AI Interview Coach |
|---|---|---|---|
| Resume-tailored + follow-up questions | Usually paid | Manual prompting | **Built-in (PDF / DOCX / TXT)** |
| Local Whisper ASR + WPM / filler telemetry | Cloud upload | None | **Local CPU (`faster-whisper`)** |
| 468-pt facial & gaze telemetry | Cloud upload / none | None | **In-browser MediaPipe WASM** |
| BYOK / fully offline LLM | Locked | Single vendor | **22+ presets + Ollama / LM Studio** |
| Cost & license | Subscription | Per-token / app | **Free & MIT** |

---

## Why try it

- **Practice with a real interviewer feel** — 3D/landmark visual telemetry, a live timer capsule, spoken questions, per-answer follow-ups, and a debrief report.
- **Resume-aware questioning** — Upload a PDF / DOCX / TXT resume and the LLM grounds questions in your real internships and projects (it never quizzes coursework as project experience, and avoids stiff canned openings). Falls back to a curated question bank when no resume is uploaded.
- **Drill mode (targeted single-question practice)** — One question, one answer, one score in about two minutes. No camera needed. Behavioural or technical tracks, resume-driven or general.
- **Multimodal scoring** — STAR content quality + vision (eye contact, head stability, facial engagement, composure) + audio (words-per-minute pacing, filler words, fluency).
- **Actionable rewrite, not just a score** — Per-question strengths and improvements, plus a 95+ benchmark ideal answer rewrite.
- **Dashboard & History bound to real data** — Analytics reflect your actual interview history in real time and clear when you delete sessions. No demo data pretending to be yours.
- **Bring any LLM** — 22 built-in provider presets (NVIDIA NIM, OpenAI, Anthropic Claude, Google Gemini, DeepSeek, Qwen, Kimi, Groq, OpenRouter, Ollama, LM Studio…) plus unlimited custom OpenAI-compatible endpoints.
- **Bilingual by default** — Full English UI out of the box with one-click 简体中文 switching; interface language and interview speech language are controlled independently.
- **100% free & MIT** — No accounts, no paywall, no tracking pixels.

---

## Tech stack

| Layer | What is actually used |
|---|---|
| Frontend | React 18, Vite 7, Tailwind CSS, Three.js / R3F, GSAP, Recharts |
| Face tracking (browser) | `@mediapipe/tasks-vision` `FaceLandmarker` (468 points, local `.task` model bundled in `frontend/public/models/`) |
| Backend | Python 3.10–3.11, FastAPI (`backend_app.main:app`), SQLAlchemy 2.0, SQLite (WAL mode) |
| Speech-to-text | `faster-whisper` running locally on CPU (models cached inside `backend/.cache/`), optional `ffmpeg` normalisation |
| Text-to-speech | **Microsoft Edge Neural TTS (`edge-tts`)** streamed over HTTP and played via MediaSource Extensions (MSE), with a backend serial priority queue for low latency and prefetching |
| Vision scoring (server) | MediaPipe + OpenCV on uploaded clips |
| LLM | Any OpenAI-compatible `/v1/chat/completions` endpoint via the `openai` Python SDK |

### Privacy & network calls — stated honestly

This app is **local-first for media**, not air-gapped:

- **Stays on your machine:** recorded webcam video, facial landmarks, Whisper transcription, and the SQLite database (`data/interview_coach.db`). Recorded clips and resumes are deleted from disk when you delete the corresponding session or clear history.
- **Leaves your machine:**
  1. **Question text → Microsoft Edge TTS** (`speech.platform.bing.com`) to synthesise the interviewer's voice. Requires internet. If Edge TTS is unreachable, the app falls back to your browser's built-in voice.
  2. **Prompts (resume excerpts, transcripts, job description) → the LLM provider you select in Settings.** You can point it at a **local Ollama / LM Studio** server to keep prompts on-device too.
  3. **Fonts:** Google Fonts (`Inter`, `JetBrains Mono`, `Noto Sans SC`) are loaded in `index.html`, with system font fallbacks if offline.
- **Keys:** API keys you paste into Settings are saved in `backend/data/llm_config.json` (gitignored, plain text — this is a single-user local app) and are **never returned by any API response**. Do not expose port `8000` to a LAN or the public internet. See [SECURITY.md](SECURITY.md) for details.

---

## Quick start

Prerequisites: **Python 3.10 or 3.11** (recommended: 3.11), **Node.js 18+**, and `ffmpeg` on `PATH` (optional; PyAV handles decoding when `ffmpeg` is absent). Set `FFMPEG_PATH` if your `ffmpeg.exe` lives somewhere non-standard.

Get the source either from the [latest release](https://github.com/CJstate/ai-interview-coach/releases/latest) or directly with Git:

```bash
git clone https://github.com/CJstate/ai-interview-coach.git
cd ai-interview-coach
```

### Option A — One-click launch (Windows)

1. Double-click **`start.bat`**. On the first run it creates `backend/venv`, installs Python and npm dependencies, and copies `.env.example` to `.env`.
2. Two terminal windows open (backend on `http://127.0.0.1:8000`, frontend on `http://localhost:5173`).
3. Open **<http://localhost:5173>**.

On macOS / Linux (after running `chmod +x setup.sh start.sh`):

```bash
./setup.sh     # creates backend/venv, installs requirements.txt and npm packages, writes .env
./start.sh     # starts backend_app.main:app on 127.0.0.1:8000 and Vite on 5173
```

### Option B — Docker Compose

Run the full stack in isolated containers bound to loopback (`127.0.0.1:5173` and `127.0.0.1:8000`):

```bash
docker compose up --build
```

Pass `WHISPER_MODEL=small` (for Chinese + English interviews) or your provider API key as environment variables — or configure keys directly in **Settings** after opening **<http://localhost:5173>**.

### Option C — Manual commands

```bash
# Terminal 1 — backend (run inside backend/)
cd backend
python -m venv venv
source venv/bin/activate          # Windows PowerShell: .\venv\Scripts\Activate.ps1
                                  # Windows CMD:        .\venv\Scripts\activate.bat
pip install -r requirements.txt
python -m uvicorn backend_app.main:app --host 127.0.0.1 --port 8000
```

```bash
# Terminal 2 — frontend (run inside frontend/)
cd frontend
npm install
npm run dev
```

> **Important:** Always start the backend with **`backend_app.main:app`**. The repository also contains `backend/app/`, which holds the shared AI service modules (`transcription_service`, `content_service`, prompts, config) reused by `backend_app`, plus a legacy `app.main:app` FastAPI entry point that **does not** expose the interview, drill, TTS, or LLM routers. Starting `app.main:app` will produce 404s.
>
> Verify the right server is running: `curl http://localhost:8000/api/health` should report `"service": "ai-interview-coach"` and `"api": "backend_app"`.

On first run:
- SQLite tables are created automatically in `data/interview_coach.db` (at the repository root).
- The MediaPipe server-side face model (`backend/models/face_landmarker.task`) downloads once on first server-side analysis.
- The faster-whisper model downloads once into `backend/.cache/huggingface/`. The code default is `base.en` (English only); for **Chinese or mixed-language interviews**, set `WHISPER_MODEL=small` (or `base`) in `backend/.env`.

---

## Testing & verification

All backend tests run **offline with an isolated temporary SQLite DB** — no API keys, no internet, and no model downloads required.

```bash
# Backend API, security middleware, URL validation, config & TTS regression tests
cd backend
pip install -r requirements-dev.txt
python -m pytest -v tests
# (also compatible with stdlib: python -m unittest discover -s tests -v)

# Frontend lint, production build & checks
cd ../frontend
npm run lint
npm run build
npm run verify
node src/utils/achievements.check.mjs
```

---

## Configure an AI provider

1. Open **Settings**: <http://localhost:5173/settings>
2. Choose a provider, paste your API key, click **Test Connection**, then set the provider and model as active.

Key resolution order: **Settings UI (`llm_config.json`) → environment variable → `backend/.env`**.

`nvidia_nim` is the default provider and defaults to `nvidia/nemotron-3-super-120b-a12b` (`nvidia/nemotron-3-ultra-550b-a55b` is also listed as a curated option). Model lists are fetched live from `GET {base_url}/models` and cached, with curated fallbacks.

For local, zero-API-cost inference, select **Ollama** (`http://localhost:11434/v1`) or **LM Studio** in Settings — no API key needed.

<p align="center">
  <img src="docs/screenshots/open-source.png" alt="Free and open source — bring any LLM provider" width="860" />
</p>

---

## Environment variables

`backend/.env` is optional — copy `backend/.env.example` to get started.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | `sqlite:///./data/interview_coach.db` (at repo root) | SQLite path (relative paths resolve from the repo root) |
| `WHISPER_MODEL` | `base.en` (code default; set `small` in `.env` for Chinese + English) | faster-whisper model size (`base.en` only handles English) |
| `CONTENT_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b` (fallback when none selected in UI) | Fallback model for `backend_app` LLM calls (`nvidia_nim` default) |
| `CONTENT_MAX_TOKENS` | `1600` | Max tokens for content scoring |
| `CV_FRAME_SAMPLE_INTERVAL` | `1` (code) / `3` (recommended in `.env`) | Process every Nth video frame |
| `NVIDIA_API_KEY` / `OPENAI_API_KEY` / … | — | Optional provider key fallback (Settings UI is recommended) |
| `FFMPEG_PATH` | auto (`tools/ffmpeg`, `PATH`) | Explicit path to `ffmpeg` binary |
| `BACKEND_HOST` / `BACKEND_PORT` | `127.0.0.1` / `8000` | Bind address (`BACKEND_HOST` is respected by `python -m backend_app.main`) |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]` (+ test hosts) | Host header allow-list (anti DNS-rebinding) |
| `CORS_ALLOW_ORIGINS` | — | Extra allowed browser origins (comma-separated) |
| `LOG_LEVEL` | `WARNING` / `INFO` | Logging verbosity |

---

## Security model

- **Loopback by default** (`127.0.0.1`) and `TrustedHostMiddleware` block LAN access and DNS-rebinding Host headers out of the box.
- **Cross-origin write protection:** state-changing requests (`POST`/`PUT`/`PATCH`/`DELETE`) carrying a non-loopback `Origin` header are rejected with `403` so a random website cannot tamper with your local settings via CSRF / `no-cors` requests.
- **CORS** is restricted to loopback origins (`localhost`, `127.0.0.1`, `[::1]` on any port) plus `CORS_ALLOW_ORIGINS`, with credentials disabled.
- **Upload limits:** 10 MB per resume (PDF/DOCX/TXT), 500 MB per video clip, filename sanitisation and path-traversal checks on every upload.
- **Tombstoned deletes:** deleting a session (or clearing history) aborts in-flight background writers, removes DB rows, and unlinks the session's uploaded clips and resumes from disk.

Found a security issue? Please report it privately via [SECURITY.md](SECURITY.md) rather than opening a public issue.

---

## Project layout

```
ai-interview-coach/
├── start.bat / start.sh / setup.sh   # one-click local launch & setup scripts
├── backend/
│   ├── requirements.txt
│   ├── .env.example                  # copy to .env (gitignored)
│   ├── backend_app/                  # THE FastAPI app: entry point backend_app.main:app
│   │   ├── main.py
│   │   ├── api/routes/               # interviews, drill, analysis, reports, llm, tts, transcription, resume_insights
│   │   ├── services/                 # ai_bridge, llm_config, providers, interview_bank, session_analysis
│   │   └── database/                 # SQLAlchemy models, migrations, DB engine
│   ├── app/                          # shared AI service modules reused by backend_app (vision, whisper, prompts, config)
│   └── scripts/                      # standalone verification scripts (run from backend/)
├── frontend/
│   ├── src/pages/                    # Home, Drill, Dashboard, History, Results, ReportView, Settings, Pricing…
│   ├── src/components/Interview/     # InterviewSession, AnswerCountdown, VideoFeed, LiveTranscript, ControlPanel…
│   ├── src/constants/brand.js        # brand strings, repository URL and theme tokens
│   └── public/models/, mediapipe-wasm/ # local face-landmarker model and MediaPipe WASM binaries
└── data/                             # local SQLite DB, videos/, reports/ (all gitignored)
```

---

## API overview

Interactive OpenAPI docs: <http://localhost:8000/docs>

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | Health check + identity (`service: "ai-interview-coach"`) |
| `POST /api/interviews/start` | Create an interview session |
| `POST /api/interviews/{id}/resume` | Upload + parse a resume for a session |
| `POST /api/interviews/{id}/bootstrap` | Generate interview questions (resume + role grounded) |
| `POST /api/interviews/{id}/upload-video` | Upload an answer recording |
| `POST /api/interviews/{id}/answers` | Submit an answer transcript |
| `DELETE /api/interviews/{id}` / `DELETE /api/interviews/` | Delete one session / clear all history (removes media from disk) |
| `POST /api/drill/upload-resume` | Upload a resume for Drill mode (10 MB cap) |
| `POST /api/drill/next` / `POST /api/drill/score` | Fetch next Drill question / score a Drill answer |
| `POST /api/analysis/analyze` | Run vision + speech + content analysis |
| `GET /api/reports/{id}` / `POST /api/reports/{id}/coach-rewrite` | Fetch scored debrief report / generate AI ideal answer rewrite |
| `GET/POST /api/llm/*` | Provider registry, model discovery, test connection, active config |
| `POST /api/tts/edge` / `/api/tts/edge/stream` | Edge neural TTS (buffered / streaming MSE audio, `prefetch` flag supported) |
| `GET /api/tts/diagnose` | Live Edge TTS connectivity probe |

---

## Roadmap

- Decompose `backend_app/services/ai_bridge.py` and `frontend/src/components/Interview/InterviewSession.jsx` into smaller, single-responsibility modules.
- Retire the legacy `backend/app/main.py` entry point once shared services move under `backend_app/core/`.
- Add Playwright end-to-end tests covering Setup → Drill → Report flows with mocked LLM fixtures.
- Exportable Markdown / JSON rubric packs for team-specific interview loops.

---

## Community & support

- **Questions & discussions:** [GitHub Discussions](https://github.com/CJstate/ai-interview-coach/discussions)
- **Bug reports & feature requests:** [GitHub Issues](https://github.com/CJstate/ai-interview-coach/issues/new/choose) (use the issue forms; never paste API keys)
- **Security vulnerabilities:** [Private vulnerability reporting](https://github.com/CJstate/ai-interview-coach/security/advisories/new) — see [SECURITY.md](SECURITY.md)
- **Contributing:** read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md). Pull requests are welcome!

---

## Sponsor

<details>
<summary><strong>☕ Sponsor — Buy me a milk tea (WeChat Pay, voluntary)</strong></summary>

<br />

AI Interview Coach is **100% free and MIT-licensed** — every feature works without paying anything.
If it helped you land an offer or you just want to say thanks, a voluntary milk-tea treat via **WeChat Pay** is always appreciated. Voluntary support only; no goods, services or feature unlocks are provided in return.

<p align="center">
  <img src="docs/sponsor/wechat-sponsor.png" alt="WeChat Pay QR code — voluntary sponsorship" width="260" />
</p>

<sub>Scan with the WeChat app, or long-press / save the image on mobile to recognize it. Never scan QR codes posted on untrusted mirrors — always confirm you are on the official WeChat Pay screen before paying.</sub>

</details>

---

## License

[MIT](LICENSE) © 2026 AI Interview Coach Contributors.
