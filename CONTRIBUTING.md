# Contributing to AI Interview Coach

Thanks for helping improve AI Interview Coach. This is an MIT-licensed open-source project — issues and pull requests are both welcome.

## Reporting a bug

Open an issue and include:

- what you did, what you expected, and what happened instead
- your OS, Python version, Node version
- relevant browser console output and backend log lines
- your `backend/.env` **with all API keys removed** (or redacted to prefixes only)

## Pull requests

1. Fork the repository and create a branch: `git checkout -b feat/short-description`.
2. Keep the change focused — one concern per PR.
3. Make sure all checks pass before opening:
   ```bash
   # backend (from backend/)
   cd backend
   python -c "from backend_app.main import app; print('OK')"

   # frontend (from frontend/)
   cd ../frontend
   npm run lint
   npm run build
   ```
4. Describe what changed and why in the PR body, and include screenshots for UI changes.

## Code style

- **Python**: 4-space indent, `snake_case` for functions/variables, type hints on public functions, docstrings that explain *why* rather than restating the signature.
- **JavaScript / JSX**: 2-space indent, `const` over `let`, match the quote style of the file you are editing.
- **Brand strings**: import product name and links from `frontend/src/constants/brand.js` instead of hard-coding them in new UI components.
- **Never commit secrets or personal data.** API keys live in `backend/.env` or `backend/data/llm_config.json` (both gitignored). Never commit `*.db`, `*.db-wal`, uploaded resumes (`backend/data/resumes/`), or recordings (`data/videos/`).

## Architecture notes

- **`backend/backend_app.main:app` is the application entry point.** It serves `/api/interviews`, `/api/drill`, `/api/analysis`, `/api/reports`, `/api/llm`, `/api/tts` and `/api/transcribe`.
- **`backend/app/` holds shared service modules** (`app/services/transcription_service.py`, `app/services/content_service.py`, `app/personas.py`, `app/config.py`) that `backend_app/services/ai_bridge.py` imports lazily. Do **not** delete `backend/app/`; the legacy `app.main:app` entry point is not the app you should run.
- The vision / audio / content / upload pipeline persists results incrementally so one failed stage never discards earlier results. Keep that behaviour when adding stages.
- Anything user-facing that looks like a paid feature or paywall does not belong here. The project is free and MIT licensed.

## License

By contributing you agree that your contributions are licensed under the MIT License.
