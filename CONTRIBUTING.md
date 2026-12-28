# Contributing to AI Interview Coach

Thanks for helping improve AI Interview Coach. This is an MIT-licensed open-source project — issues and pull requests are both welcome.

Please read and follow our [Code of Conduct](CODE_OF_CONDUCT.md) when participating.

## Reporting bugs & suggesting features

- **Bugs:** open an issue using the **Bug report** form with steps to reproduce, OS/Python/Node versions, and relevant console logs.
- **Features & ideas:** open a **Feature request** issue, or start a thread in [GitHub Discussions](https://github.com/CJstate/ai-interview-coach/discussions) for open-ended ideas and questions.
- **Security vulnerabilities:** follow [SECURITY.md](SECURITY.md) and report privately — never file a public issue.
- **Never paste secrets:** do not include real API keys, `.env` contents, resumes, or recordings in issues or PRs. If you share a config snippet, remove all keys.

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
   npm run verify
   node src/utils/achievements.check.mjs
   ```
4. Describe what changed and why in the PR body, and include screenshots for UI changes.

## Code style

- **Python**: 4-space indent, `snake_case` for functions/variables, type hints on public functions, docstrings that explain *why* rather than restating the signature.
- **JavaScript / JSX**: 2-space indent, `const` over `let`, match the quote style of the file you are editing, pass ESLint (`npm run lint`).
- **Internationalization (i18n)**: default UI language is English. Wrap user-facing text in `t(...)` and make sure Chinese strings also have an English mapping in `frontend/src/contexts/LanguageContext.jsx` (CI and ESLint catch duplicate dictionary keys). Do not hard-code Chinese in user-facing prompts or toasts when the UI is in English.
- **Brand strings**: import product name and links from `frontend/src/constants/brand.js` instead of hard-coding them in new UI components.
- **Never commit secrets or personal data.** API keys live in `backend/.env` or `backend/data/llm_config.json` (both gitignored). Never commit `*.db`, `*.db-wal`, uploaded resumes, or recordings (`data/videos/`).

## Architecture notes

- **`backend/backend_app.main:app` is the application entry point.** It serves `/api/interviews`, `/api/drill`, `/api/analysis`, `/api/reports`, `/api/llm`, `/api/tts` and `/api/transcribe`.
- **`backend/app/` holds shared service modules** (`app/services/transcription_service.py`, `app/services/content_service.py`, `app/personas.py`, `app/config.py`) that `backend_app/services/ai_bridge.py` imports lazily. Do **not** delete `backend/app/`; the legacy `app.main:app` entry point is not the app you should run.
- The vision / audio / content / upload pipeline persists results incrementally so one failed stage never discards earlier results. Keep that behaviour when adding stages.
- Question generation is grounded in the user's real internships and projects — coursework and course names must not be treated as project experience, and situational questions should read like a real interviewer.
- Anything user-facing that looks like a paid feature or paywall does not belong here. The project is free and MIT licensed.

## License

By contributing you agree that your contributions are licensed under the MIT License.
