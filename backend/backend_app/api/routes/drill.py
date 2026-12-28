"""
Drill mode - resume-driven single-question practice.

Everything that talks to the model lives in `ai_bridge`, not here. This router is transport:
schemas, validation, and making sure a failure never becomes a 500. See the DRILL MODE block
at the bottom of `ai_bridge.py` for why.

What drill is for
-----------------
The full interview scores four dimensions; three of them need a camera, a quiet room and ten
uninterrupted minutes. Content - the dimension that actually decides the offer - needs none
of that. Drill is one question, one answer, one score in about two minutes.

Endpoints here are ALL new. No existing route is touched or renamed.
"""

from __future__ import annotations

import asyncio
import logging
import re
import tempfile
from pathlib import Path

from fastapi import APIRouter, File, UploadFile, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from backend_app.services import ai_bridge
from backend_app.services import interview_bank

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Question-generation deadline
# ---------------------------------------------------------------------------
#
# WHY THE ROUTE LAYER AND NOT `ai_bridge`: the model client is constructed in
# `backend_app/services/ai_bridge.py` with `timeout=180.0`, and this project treats that
# directory as off-limits. A 180-second ceiling is three minutes of a spinner on a button the
# candidate pressed to be asked a question, and the reported symptom is exactly that - "Drill
# loads forever".
#
# WHY 20 SECONDS, ONE ATTEMPT: the frontend (Drill.jsx) now owns the retry loop — it retries
# up to 3 times with a 45s per-request deadline. Previously this layer did 2×30s attempts
# while the frontend gave up at 25s, so the user saw "did not respond in time" while the
# backend was still working on attempt 2 — the request was doomed to be wasted. A single
# fast attempt here returns a usable question or the offline bank quickly; transient
# failures are the frontend's problem now, and it retries them with backoff.
#
# WHAT THE TIMEOUT DOES NOT DO: cancelling an `await` on a `run_in_threadpool` call returns control
# to the event loop but does NOT kill the worker thread, which keeps running to its own timeout
# and then simply discards its result. So this bounds what the user WAITS FOR, not what
# the process spends.
DRILL_QUESTION_TIMEOUT = 60.0
DRILL_QUESTION_ATTEMPTS = 1

router = APIRouter()

# The interview uploader's parser, reused rather than reimplemented.
#
# `extract_resume_text(path, suffix)` is already a tested PDF/TXT/DOCX parser that falls back
# across parsers when the extension lies about the content - extremely common for CVs. A
# second parser here would be a second set of bugs for the same job. So the upload is
# written to a temp file and handed to the existing function.
from backend_app.api.routes.interviews import extract_resume_text, RESUME_SUFFIXES

# Upload ceiling. Chosen to be generous for a CV (which is text, not images) while still
# bounding what a client can make the server write to disk.
MAX_RESUME_BYTES = 10 * 1024 * 1024


class DrillQuestionRequest(BaseModel):
    role: str = Field(default="", max_length=200)
    interview_type: str = Field(default="behavioral", pattern="^(behavioral|technical)$")
    resume_text: str | None = Field(default=None, max_length=200_000)
    asked: list[str] = Field(default_factory=list, max_length=600)
    language: str = Field(default="en", max_length=16)
    # `auto` follows the resume-first policy; `general`/`online` force general/public-web
    # questions; `skip` keeps the same resume-first policy when a resume is present so
    # skipping never throws the candidate's resume away.
    mode: str = Field(default="auto", pattern="^(auto|skip|general|online)$")
    asked_categories: list[str] = Field(default_factory=list, max_length=600)


class DrillScoreRequest(BaseModel):
    question: str = Field(default="", max_length=2000)
    transcript: str = Field(default="", max_length=20_000)
    role: str = Field(default="", max_length=200)
    language: str = Field(default="en", max_length=16)


# ---------------------------------------------------------------------------
# The language gap in the offline question bank
# ---------------------------------------------------------------------------
#
# WHY THIS IS HERE AND NOT IN `ai_bridge`
#
# `ai_bridge._drill_bank_question(interview_type, asked, lang)` ACCEPTS a language argument and
# then ignores it completely: the bank is eight hardcoded English strings, and the function's
# only job is to pick one that has not been asked yet. So a Chinese drill served from the bank
# came back in English - which is exactly the reported "I switched to Chinese and it still asks
# in English".
#
# The bank is reached on three paths, and all three are ordinary rather than exceptional:
# no API key configured, a resume supplied but no key, or any model failure / unparseable
# reply. A stale or rate-limited key is enough, which is why the symptom looked intermittent.
#
# The bank itself lives in `backend_app/services/ai_bridge.py`, which this project treats as
# off-limits. So the correction is applied HERE, at the transport boundary, where the response
# shape already lives and where the language the caller actually asked for is known.
#
# WHY SUBSTITUTING HERE IS HONEST
#
# The response is not pretending to be model-generated: `source` stays `"bank"`,
# `grounded` stays False and `has_resume` stays False, so the UI keeps showing its existing
# "generic - no AI key" badge. The candidate is told the truth about where the question came
# from; they are simply no longer shown a question in the wrong language.
#
# The role is interpolated into these questions because a bank question that does not mention
# the job reads as "this ignored my input" even when it did not - which is the second half of
# the same complaint.



def _localise_bank_question(
    question: dict, language: str, role: str, interview_type: str, asked: list[str]
) -> dict:
    """Replace any legacy small-bank item with a fresh question from the expanded pool.

    Keeps `source: "bank"`, `grounded: False`, `has_resume: False` intact and never returns
    something already present in `asked`.
    """
    if (question or {}).get("source") != "bank":
        return question

    return interview_bank.pick_general_question(
        interview_type=interview_type,
        role=role,
        asked=asked,
        language=language,
        prefer_online=False,
    )


# ---------------------------------------------------------------------------
# Deterministic metrics
# ---------------------------------------------------------------------------
# Free, instant, and shown even when scoring is unavailable. A model cannot be trusted to
# count filler words, and a candidate can act on these tonight without any API key.

_FILLERS = ("um", "uh", "er", "like", "you know", "sort of", "kind of", "basically")


def _metrics(transcript: str, target_seconds: int) -> dict:
    text = (transcript or "").strip()
    words = re.findall(r"[A-Za-z0-9'\u2019-]+", text)
    count = len(words)
    low = text.lower()

    filler_hits = sum(len(re.findall(r"\b" + re.escape(f) + r"\b", low)) for f in _FILLERS)
    filler_rate = round(filler_hits / count, 4) if count else 0.0

    # A rate computed from fewer than 25 words is noise, not a measurement.
    if count >= 25:
        wpm = round(count / max(0.25, target_seconds / 60))
    else:
        wpm = None

    return {
        "words": count,
        "fillers": filler_hits,
        "filler_rate": filler_rate,
        "wpm": wpm,
        "structure_words": len(
            re.findall(r"\b(first|then|next|finally|because|result|so that|which led)\b", low)
        ),
    }


def _star_for(score):
    """Coarse band for a numeric score. `None` when there is no score to band."""
    if score is None:
        return "none"
    if score < 45:
        return "none"
    if score < 75:
        return "partial"
    return "full"


def _radar(score, metrics: dict) -> dict:
    """Five 0-100 axes for the per-question radar, same keys as the report's radar.

    Three of the five come from measurements this route already made - the model's content
    score, the pace curve `ai_bridge` uses everywhere, and its confidence proxy. `vision` is
    null because Drill is deliberately cameraless: null means "not measured" and the chart
    prints an em dash, where a 0 would read as a judgement on the candidate.
    """
    wpm = metrics.get("wpm")
    return {
        "content": float(score) if score is not None else None,
        "vision": None,
        "audio": round(ai_bridge.pace_score(wpm), 1) if wpm else None,
        # The model returns ONE number; the star band is derived from it, so this axis is a
        # coarse step (0 / 50 / 100), not an independent reading. Same `STAR_RATIO` the report
        # uses, so a "partial" answer draws the same height on both radars.
        "structure": (
            ai_bridge.STAR_RATIO.get(_star_for(score), 0.0) * 100.0
            if score is not None
            else None
        ),
        "confidence": (
            ai_bridge.confidence_score(
                word_count=metrics["words"],
                wpm=wpm,
                filler_count=metrics["fillers"],
            )
            if wpm
            else None
        ),
    }


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.post("/upload-resume")
async def upload_drill_resume(file: UploadFile = File(...)) -> JSONResponse:
    """
    Parse a resume for drill WITHOUT creating a session.

    Drill deliberately has no session: it is a practice loop, and a session row per drill run
    would bury the real interviews in History. That also means this endpoint cannot reuse the
    session-keyed uploader, so it parses and discards.

    The file is written to a NamedTemporaryFile purely because the existing parser is
    path-based, and it is removed in a finally block whatever happens - including on a parse
    failure.
    """
    raw = await file.read()

    if not raw:
        return JSONResponse(
            status_code=400,
            content={"error": "empty_file", "detail": "Uploaded file has no content."},
        )

    if len(raw) > MAX_RESUME_BYTES:
        return JSONResponse(
            status_code=413,
            content={
                "error": "file_too_large",
                "detail": "Resume is larger than 10 MB.",
            },
        )

    suffix = Path(file.filename or "").suffix.lower()
    tmp_path = None
    try:
        # NamedTemporaryFile(delete=False) so the Windows parser can open the path by name -
        # an open temp file is locked on Windows and pypdf cannot read it.
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(raw)
            tmp_path = Path(tmp.name)

        text = extract_resume_text(tmp_path, RESUME_SUFFIXES.get(suffix, "txt"))

        if not text.strip():
            return JSONResponse(
                status_code=422,
                content={
                    "error": "no_text_extracted",
                    "detail": (
                        "No readable text found. This is usually a scanned image PDF - "
                        "export a text-based PDF, or paste the text."
                    ),
                },
            )

        # Derive the target role here too: the drill's role field is manual, and a resume
        # that states "电气工程师" should not leave the candidate to retype it (or, worse,
        # leave it blank so the model has to guess).
        target_role = None
        try:
            target_role = await asyncio.wait_for(
                asyncio.to_thread(ai_bridge.extract_resume_role, text),
                timeout=8.0,
            )
        except Exception as exc:  # noqa: BLE001 - extraction is best-effort
            logger.info("[drill] resume role extraction skipped: %s", exc)

        return JSONResponse(
            content={
                "resume_text": text,
                "length": len(text),
                "filename": file.filename,
                "target_role": target_role,
            }
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("drill resume parse failed for %s: %s", file.filename, exc)
        return JSONResponse(
            status_code=422,
            content={"error": "parse_failed", "detail": "Could not read that file."},
        )
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except Exception:
                pass


_ROTATION_CYCLE = ["project", "technical", "behavioral", "situational"]


def _rotation_categories(asked_categories: list[str] | None, interview_type: str) -> list[str]:
    """Order question types so types rotate (project -> technical -> behavioral -> situational),
    starting with the type least recently used."""
    recent = [c for c in (asked_categories or []) if c in _ROTATION_CYCLE][-8:]
    counts = {c: recent.count(c) for c in _ROTATION_CYCLE}
    base = sorted(_ROTATION_CYCLE, key=lambda c: counts[c])
    if interview_type == "technical":
        preferred = ["technical", "project", "situational", "behavioral"]
    else:
        preferred = ["project", "behavioral", "situational", "technical"]
    # Interleave least-used counts with interview-type affinity
    ordered = sorted(
        base,
        key=lambda c: (counts[c], preferred.index(c)),
    )
    return ordered or preferred


@router.post("/next")
async def next_question(payload: DrillQuestionRequest) -> dict:
    """
    One question for Drill.

    - With a usable resume (modes `auto` / `skip` / default): the LLM analyses the
      candidate's real internships, real projects and frequent workplace scenarios
      (allowed real thinking time), strictly in the requested language with no
      Chinese-English mixing and no course/contact-info-as-project mistakes.
    - Without a resume (or explicit `general` mode): default popular high-frequency
      question bank directly, in the requested language.
    - Explicit `online` mode: public-web question pool in the requested language.
    """
    has_resume = ai_bridge.resume_text_is_usable(payload.resume_text)
    lang = "zh" if str(payload.language or "en").lower().startswith("zh") else "en"

    # Explicit online mode keeps its public-web pool semantics (still language-pure).
    if has_resume and payload.mode == "online":
        cat = interview_bank.next_rotation_category(payload.asked_categories)
        q = interview_bank.pick_general_question(
            interview_type=payload.interview_type,
            role=payload.role,
            asked=payload.asked,
            language=lang,
            prefer_online=True,
            category=None if cat == "project" else cat,
        )
        q["text"] = ai_bridge.strip_scenario_prefix(q.get("text", ""))
        return q

    resume_for_run = payload.resume_text if (has_resume and payload.mode in ("auto", "skip")) else None
    cats = _rotation_categories(payload.asked_categories, payload.interview_type)

    if resume_for_run:
        # LLM thinks and writes one fresh question grounded in the resume. Per-attempt
        # timeout is bounded so a single stuck HTTP call never wedges the user; the model
        # itself gets 3 chances inside `generate_drill_question` within our overall budget.
        deadline_s = DRILL_QUESTION_TIMEOUT - 4.0
        per_call_timeout = max(12.0, min(26.0, deadline_s / 2))
        try:
            q = await asyncio.wait_for(
                run_in_threadpool(
                    ai_bridge.generate_drill_question,
                    role=payload.role,
                    interview_type=payload.interview_type,
                    resume_text=resume_for_run,
                    asked=payload.asked,
                    language=lang,
                    categories=cats,
                    asked_categories=payload.asked_categories,
                    llm_timeout=per_call_timeout,
                ),
                timeout=deadline_s,
            )
            text = ai_bridge.strip_scenario_prefix((q or {}).get("text", ""))
            if text and ai_bridge.question_matches_language(text, lang):
                q["text"] = text
                logger.info(
                    "[drill] resume question served (source=%s, category=%s, mode=%s, lang=%s)",
                    q.get("source"), q.get("category"), payload.mode, lang,
                )
                return q
            logger.info("[drill] generate_drill_question returned language-mismatched text; using clean fallback")
        except asyncio.TimeoutError:
            logger.warning("[drill] LLM drill question timed out after %.1fs; using clean fallback", deadline_s)
        except Exception as exc:  # noqa: BLE001 - never surface a 500 for question generation
            logger.warning("[drill] LLM drill question failed: %s", type(exc).__name__)

        # Clean, language-pure local resume fallback (or default popular bank if exhausted)
        fallback = ai_bridge._drill_local_resume_fallback(
            resume_text=payload.resume_text,
            role=payload.role,
            interview_type=payload.interview_type,
            asked=payload.asked,
            language=lang,
            categories=cats,
        )
        if fallback:
            return fallback
        logger.info("[drill] resume templates exhausted after timeout; falling back to popular bank")

    # No resume / general mode / exhausted fallback: popular high-frequency questions in matching language
    return ai_bridge._drill_default_bank_question(
        interview_type=payload.interview_type,
        role=payload.role,
        asked=payload.asked,
        asked_categories=payload.asked_categories,
        language=lang,
        prefer_online=False,
    )


@router.post("/score")
async def score_answer(payload: DrillScoreRequest) -> dict:
    """
    Score one answer. Always 200.

    `scored: false` with a `reason` is a supported state, not an error - without an API key
    the deterministic metrics still come back, and those alone are worth showing.

    RESPONSE SHAPE is normalised here rather than in `ai_bridge`. The model returns
    `score`/`improvements`; the contract the Drill UI consumes is `quality_score`/
    `star_rating`/`relevance`/`suggestions`, which is also the shape the rest of the product
    already uses for content scoring. Translating in one place keeps the UI free of aliases and
    keeps `ai_bridge` free of HTTP concerns.
    """
    from fastapi.concurrency import run_in_threadpool

    raw = await run_in_threadpool(
        ai_bridge.score_drill_answer,
        question=payload.question,
        transcript=payload.transcript,
        role=payload.role,
        language=payload.language,
    )

    score = raw.get("score")
    strengths = [s for s in (raw.get("strengths") or []) if s]
    suggestions = [s for s in (raw.get("improvements") or []) if s]
    metrics = _metrics(payload.transcript, 120)

    return {
        "scored": bool(raw.get("scored")),
        "reason": raw.get("reason"),
        # --- the documented contract -------------------------------------------------
        "quality_score": score,
        # Star rating is a coarse band, not a second opinion on the score: below 45 nothing was
        # demonstrated, 45-74 partially, 75+ fully. Derived here so the two numbers can never
        # disagree with each other the way two independent model judgements would.
        "star_rating": _star_for(score),
        "relevance": raw.get("summary") or None,
        "strengths": strengths,
        "suggestions": suggestions,
        # --- retained so existing callers keep working --------------------------------
        "score": score,
        "grade": raw.get("grade"),
        "summary": raw.get("summary") or None,
        "improvements": suggestions,
        "metrics": metrics,
        "radar": _radar(score, metrics),
    }


@router.get("/bank")
async def bank(language: str = "en") -> dict:
    """High-frequency general question bank overview (expanded, bilingual)."""
    zh = interview_bank.is_zh(language)
    beh = interview_bank._BEHAVIORAL_ZH if zh else interview_bank._BEHAVIORAL_EN
    proj = interview_bank._PROJECT_ZH if zh else interview_bank._PROJECT_EN
    tech = interview_bank._TECHNICAL_ZH if zh else interview_bank._TECHNICAL_EN
    online = [x[0] for x in (interview_bank._ONLINE_ZH if zh else interview_bank._ONLINE_EN)]
    return {
        "categories": {
            "behavioral": [{"text": t} for t in beh],
            "project": [{"text": t} for t in proj],
            "technical": [{"text": t} for t in tech],
            "online": [{"text": t} for t in online],
        },
        "counts": {
            "behavioral": len(beh),
            "project": len(proj),
            "technical": len(tech),
            "online_seed": len(online),
        },
    }


@router.get("/status")
async def status() -> dict:
    """Capability probe, so the UI can say up front what will and will not work."""
    zh_counts = len(interview_bank._BEHAVIORAL_ZH) + len(interview_bank._PROJECT_ZH) + len(interview_bank._TECHNICAL_ZH)
    en_counts = len(interview_bank._BEHAVIORAL_EN) + len(interview_bank._PROJECT_EN) + len(interview_bank._TECHNICAL_EN)
    return {
        "api_key": bool(ai_bridge.resolve_nim_api_key()),
        "bank_size": {
            "behavioral": len(interview_bank._BEHAVIORAL_ZH),
            "technical": len(interview_bank._TECHNICAL_ZH),
            "project": len(interview_bank._PROJECT_ZH),
            "zh_total": zh_counts,
            "en_total": en_counts,
            "online_seed": len(interview_bank._ONLINE_ZH) + len(interview_bank._ONLINE_EN),
        },
        "resume_driven": bool(ai_bridge.resolve_nim_api_key()),
    }