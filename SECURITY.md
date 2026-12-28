# Security Policy

AI Interview Coach is a **single-user, local-first desktop/web application** designed to run on `127.0.0.1` on your own machine.

## Supported Versions

| Version | Supported |
|---|---|
| 1.0.x (latest release) | ✅ |
| Older releases or unreleased development builds | ❌ — please update to the [latest release](https://github.com/CJstate/ai-interview-coach/releases/latest) |

## Reporting a Vulnerability

**Please do not open a public issue for security vulnerabilities.**

Report vulnerabilities privately using GitHub's **Private Vulnerability Reporting**:

👉 **[Submit a private security advisory](https://github.com/CJstate/ai-interview-coach/security/advisories/new)** (Security → Advisories → Report a vulnerability)

Please include:
- What the issue is and which part of the application it affects (backend API, frontend, file upload, TTS/ASR, etc.)
- Steps to reproduce, ideally with a minimal proof of concept
- The impact you believe it has (e.g., reading local files, leaking API keys, remote code execution if the port were reachable)

We aim to acknowledge reports within **72 hours** and will keep you updated on remediation. Never include real API keys, resumes, or personal data in a report — redact secrets or send only prefixes.

## Threat Model & Deployment Guidance

Built-in protections (loopback bind by default, `TrustedHostMiddleware` host allow-list, CSRF origin checks, CORS restrictions, upload size/type limits) are designed for **localhost use by one trusted user**:

- **Do not expose port `8000` or `5173` to a LAN or the public internet.** There is intentionally no multi-user authentication layer. Running on a remote server or behind `--host 0.0.0.0` is outside the supported threat model.
- **API keys are stored in plaintext on your machine** in `backend/data/llm_config.json` (or `backend/.env`). Both are gitignored, and the API never returns key values. Make sure your OS user account is not shared with untrusted users.
- **Third-party network calls:** question text is sent to Microsoft Edge TTS (`speech.platform.bing.com`) for voice synthesis, and interview prompts (resume excerpts, transcripts) are sent to the LLM provider you configure. Use a local Ollama / LM Studio endpoint if you want prompts to stay on-device.
- **Keep `.env` and `data/` out of commits.** Secret scanning push protection is enabled on this repository, but you should still never commit secrets anywhere public.
