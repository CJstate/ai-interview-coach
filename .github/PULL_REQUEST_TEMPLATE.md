## Summary

<!-- What does this PR change, and why? Keep one concern per PR. -->

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Documentation / translation update
- [ ] Refactor (no behavior change)

## How has this been tested?

- [ ] Frontend lint & build pass (`cd frontend && npm run lint && npm run build`)
- [ ] Node self-checks pass (`cd frontend && npm run verify && node src/utils/achievements.check.mjs`)
- [ ] Backend imports cleanly (`cd backend && python -c "from backend_app.main import app; print('OK')"`)
- [ ] Tested manually in the browser (UI flows)

## Screenshots (for UI changes)

<!-- Before / after screenshots help reviewers merge faster. -->

## Checklist

- [ ] No API keys, `.env` files, databases, resumes, or recordings are committed.
- [ ] User-facing strings go through `t(...)` in both English and Chinese where applicable.
- [ ] Brand names and repository URLs come from `frontend/src/constants/brand.js`.
