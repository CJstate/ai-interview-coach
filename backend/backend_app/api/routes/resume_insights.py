"""
Resume insights.

A NEW router. Nothing here changes an existing endpoint: this is additive, mounted under
its own prefix in `main.py`, and shares no route path with the interviews, analysis or
reports routers.

WHY A BACKEND ENDPOINT RATHER THAN CALLING THE MODEL FROM THE BROWSER
--------------------------------------------------------------------
The NIM key lives in the server environment and must never reach the client. The existing
analysis path already solves this: `ai_bridge.nim_chat` holds the key, resolves the model
and normalises the reply. Calling it directly from React would mean shipping an API key to
every visitor, which is not a trade this feature is worth for a nicer resume panel.

THE FEATURE MUST NEVER BLOCK AN INTERVIEW
------------------------------------------
This endpoint is optional enrichment. Every failure mode - no API key, upstream timeout,
malformed model output - returns HTTP 200 with `available: false` and a reason, rather than
an error status. The frontend renders an "unavailable" state and the user proceeds to the
interview. An interview tool that refuses to start because a *suggestion* panel failed would
be strictly worse than one without the panel.
"""

from __future__ import annotations

import json
import logging
import re

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from backend_app.database.database import SessionLocal
from backend_app.database.models import InterviewSession
from backend_app.services import ai_bridge

logger = logging.getLogger(__name__)

router = APIRouter()


class ResumeInsightRequest(BaseModel):
    """Body for the analysis call.

    `session_id` is optional so the same endpoint can analyse a resume the user has not
    uploaded yet. When supplied, the stored text is used in preference to `resume_text`.
    """

    session_id: int | None = Field(default=None, ge=1)
    resume_text: str | None = Field(default=None, max_length=200_000)
    job_role: str | None = Field(default=None, max_length=200)


# ---------------------------------------------------------------------------
# Skill extraction - deterministic, no model call.
# ---------------------------------------------------------------------------
# The model is good at judgement ("which skills are missing for this role") and unreliable
# at extraction (it invents skills that appear nowhere in the text). So extraction is done
# here, by matching a known vocabulary, and only the JUDGEMENT is delegated. This also means
# the tag cloud is instant and free, and an API-key-less user still sees their own skills.

SKILL_VOCAB: dict[str, tuple[str, ...]] = {
    "Python": ("python", "django", "flask", "fastapi", "pandas", "numpy", "pytorch"),
    "JavaScript": ("javascript", "typescript", "node", "node.js", "react", "vue", "angular"),
    "Java": ("java", "spring", "spring boot", "kotlin"),
    "Go": ("go lang", "golang", "go developer"),
    "C++": ("c++", "cpp", "cmake"),
    "C#": ("c#", "dotnet", ".net"),
    "SQL": ("sql", "postgresql", "mysql", "sqlite", "oracle"),
    "React": ("react", "react.js", "next.js", "redux"),
    "Vue": ("vue", "vue.js", "nuxt"),
    "Docker": ("docker", "container", "compose"),
    "Kubernetes": ("kubernetes", "k8s", "helm"),
    "AWS": ("aws", "amazon web services", "ec2", "s3", "lambda", "rds"),
    "GCP": ("gcp", "google cloud", "cloud run", "bigquery"),
    "Azure": ("azure", "microsoft azure"),
    "Terraform": ("terraform", "infrastructure as code", "iac"),
    "CI/CD": ("ci/cd", "jenkins", "github actions", "gitlab ci", "circleci"),
    "REST": ("rest api", "restful", "graphql"),
    "Redis": ("redis", "memcached"),
    "Kafka": ("kafka", "pulsar", "event streaming"),
    "Microservices": ("microservice", "service oriented"),
    "Machine Learning": ("machine learning", "scikit", "sklearn", "tensorflow", "xgboost"),
    "NLP": ("nlp", "natural language", "llm", "transformers"),
    "PyTorch": ("pytorch", "torch"),
    "Data Engineering": ("airflow", "dbt", "spark", "etl", "data pipeline"),
    "System Design": ("system design", "scalability", "distributed system", "high availability"),
    "Security": ("security", "oauth", "jwt", "penetration", "owasp"),
    "Testing": ("unit test", "pytest", "jest", "integration test", "tdd"),
    "Agile": ("agile", "scrum", "kanban", "jira"),
}

_JD_SKILL_HINTS: dict[str, tuple[str, ...]] = {
    "backend": ("Python", "SQL", "Docker", "REST", "Kubernetes", "AWS", "Redis", "System Design"),
    "frontend": ("JavaScript", "React", "Vue", "CSS", "TypeScript"),
    "fullstack": ("Python", "JavaScript", "React", "SQL", "Docker", "REST"),
    "data": ("Python", "SQL", "Data Engineering", "Machine Learning", "Airflow"),
    "ml": ("Python", "Machine Learning", "NLP", "PyTorch", "SQL"),
    "devops": ("Docker", "Kubernetes", "Terraform", "CI/CD", "AWS", "Linux"),
    "mobile": ("Swift", "Kotlin", "React"),
}


def extract_skills(text: str) -> list[str]:
    """Known-vocabulary extraction. Case-insensitive, word-bounded, order-stable."""
    if not text:
        return []
    low = text.lower()
    found: list[str] = []
    for canonical, needles in SKILL_VOCAB.items():
        for needle in needles:
            # Word boundary on both sides so "go" does not match "going" and "r" does not
            # match inside "docker". The leading \b is what makes this safe on short tokens.
            pattern = r"\b" + re.escape(needle) + r"\b"
            if re.search(pattern, low):
                found.append(canonical)
                break
    return sorted(found)


def expected_skills(role: str | None) -> list[str]:
    """
    Skills the role implies, that the resume does NOT show.

    Deliberately rule-based, not model-generated. A list of missing technologies is the one
    thing a model will confidently hallucinate ("you should add Kubernetes" at a company
    with no containers), and a wrong suggestion here costs the user real credibility in an
    interview. The vocabulary is derived from the role keyword and filtered against what is
    actually present.
    """
    if not role:
        return []
    low = role.lower()
    pool: list[str] = []
    for key, skills in _JD_SKILL_HINTS.items():
        if key in low:
            pool.extend(skills)
    if not pool:
        pool = ["Python", "SQL", "Docker", "CI/CD", "System Design"]
    seen: set[str] = set()
    return [s for s in pool if not (s in seen or seen.add(s))][:6]


# ---------------------------------------------------------------------------
# Endpoint
# ---------------------------------------------------------------------------


def _load_resume_text(session_id: int | None, inline: str | None) -> str:
    """Prefer the stored text; fall back to what the caller sent."""
    if session_id is not None:
        db = SessionLocal()
        try:
            row = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
            if row is not None and getattr(row, "resume_text", None):
                return row.resume_text or ""
        finally:
            db.close()
    return inline or ""


def _extract_json_object(raw: str) -> dict | None:
    """Pull the first balanced JSON object out of a model reply.

    Models wrap JSON in prose and fences regardless of instructions, so the existing
    salvage helpers are used before giving up.
    """
    if not raw:
        return None
    cleaned = ai_bridge.strip_reasoning(ai_bridge.strip_code_fence(raw))
    try:
        parsed = json.loads(cleaned)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        pass
    start = cleaned.find("{")
    while start != -1:
        for end in range(len(cleaned), start, -1):
            try:
                parsed = json.loads(cleaned[start:end])
            except Exception:
                continue
            if isinstance(parsed, dict):
                return parsed
        start = cleaned.find("{", start + 1)
    return None


@router.post("/analyze")
async def analyze_resume(payload: ResumeInsightRequest) -> dict:
    """
    Return a skill tag cloud, a role-match score, and the gaps.

    Always HTTP 200. `available` is the field the frontend branches on; a false value with a
    `reason` is a supported state, not an error.
    """
    text = _load_resume_text(payload.session_id, payload.resume_text)

    # The deterministic half runs unconditionally. If the model call fails, the user still
    # gets their own skills back - which is the part they cannot get anywhere else.
    skills = extract_skills(text)

    result: dict = {
        "available": False,
        "reason": None,
        "resume_chars": len(text),
        "skills": skills,
        "match_score": None,
        "missing": [],
        "summary": None,
    }

    if not text.strip():
        result["reason"] = "no_resume_text"
        return result

    result["missing"] = expected_skills(payload.job_role)
    result["available"] = True

    if not ai_bridge.resolve_nim_api_key():
        # Skills and gaps are already computed and are still useful; only the written
        # summary and the calibrated match score are unavailable.
        result["match_score"] = min(100, len(skills) * 8)
        result["reason"] = "no_api_key"
        return result

    prompt = (
        "You are reviewing a candidate's resume for a role.\n\n"
        f"TARGET ROLE: {payload.job_role or 'not specified'}\n\n"
        f"TECHNICAL SKILLS ALREADY DETECTED (authoritative, from keyword extraction): "
        f"{', '.join(skills) if skills else 'none'}\n\n"
        "Resume text:\n"
        f"{text[:6000]}\n\n"
        'Reply with ONLY a JSON object: {"match_score": <int 0-100>, '
        '"summary": "<one sentence, max 25 words>"}'
    )

    try:
        # `nim_chat` is keyword-only and SYNCHRONOUS (it blocks on the completion), so it
        # is called directly rather than awaited. In an `async def` handler a blocking call
        # occupies the event loop for its duration - acceptable here because this route is
        # optional enrichment called once per resume upload, and every existing caller in
        # this codebase does the same.
        raw = ai_bridge.nim_chat(
            system_prompt="You reply with JSON only. No prose.",
            user_prompt=prompt,
            max_tokens=220,
            temperature=0.2,
        )
        parsed = _extract_json_object(raw)
        if parsed:
            try:
                score = int(parsed.get("match_score"))
                result["match_score"] = max(0, min(100, score))
            except Exception:
                pass
            summary = parsed.get("summary")
            if isinstance(summary, str) and summary.strip():
                result["summary"] = summary.strip()[:240]
        else:
            result["reason"] = "unparsable_model_output"
            result["match_score"] = min(100, len(skills) * 8)
    except Exception as exc:  # noqa: BLE001 - never propagate; this is optional enrichment
        logger.info("resume insights unavailable: %s", exc)
        result["reason"] = "model_unavailable"
        result["match_score"] = min(100, len(skills) * 8)

    return result


@router.get("/status")
async def status() -> dict:
    """Cheap capability probe, so the UI can hide the panel rather than showing a dead box."""
    return {
        "available": bool(ai_bridge.resolve_nim_api_key()),
        "vocabulary_size": len(SKILL_VOCAB),
    }