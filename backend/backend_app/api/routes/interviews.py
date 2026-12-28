"""
API routes for managing interview sessions.

The mock behaviour (fixed placeholder scores, relative ``../data/videos`` paths, no way to
persist what the candidate actually said) is replaced with real persistence:

* ``target_role`` / ``persona`` are accepted and stored;
* ``upload-video`` writes to an absolute path under ``<project>/data/videos`` and also
  registers the clip as an ``InterviewAnswer`` row so the analysis pipeline can find it;
* ``POST /{session_id}/answers`` stores the transcript produced by ``/api/transcribe``;
* ``POST /{session_id}/complete`` can optionally kick off the real AI pipeline.

All previously existing response shapes are preserved.
"""

import asyncio
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Query, Request
from fastapi.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from sqlalchemy.orm.exc import StaleDataError
from typing import List, Optional
from pydantic import BaseModel, field_validator
from datetime import datetime, timezone

from backend_app.database.database import get_db, SessionLocal, VIDEOS_DIR, RESUMES_DIR
from backend_app.database.models import InterviewSession, InterviewAnswer
from backend_app.services import ai_bridge, session_analysis
from backend_app.services import interview_bank

logger = logging.getLogger("backend_app.interviews")

# ---------------------------------------------------------------------------
# Resume-triggered background question pre-generation
# ---------------------------------------------------------------------------
# Starts as soon as a resume is uploaded so the 9 tailored questions are already
# ready (or nearly ready) by the time the candidate finishes the self-introduction.
# `generate-remaining-questions` joins the in-flight run instead of starting a
# second competing NIM call.
# ---------------------------------------------------------------------------
import hashlib  # noqa: E402

_PREGEN_LOCK = threading.Lock()
_PREGEN_JOBS: dict[int, dict] = {}


def _resume_sig(text: str, language: str, interview_type: str, role: str, persona: str) -> str:
    raw = f"{text[:24000]}|{language}|{interview_type}|{role}|{persona}"
    return hashlib.md5(raw.encode("utf-8")).hexdigest()


def _pregen_worker(
    session_id: int,
    sig: str,
    prompt_role: str,
    interview_mode: str,
    language: str,
    persona: str | None,
    resume_text: str,
) -> None:
    db = SessionLocal()
    try:
        if session_id in deleted_sessions:
            with _PREGEN_LOCK:
                job = _PREGEN_JOBS.get(session_id)
                if job and job.get("sig") == sig:
                    job["cancelled"] = True
                    job["event"].set()
            return
        items = ai_bridge.generate_remaining_questions(
            target_role=prompt_role,
            self_intro="",
            resume_text=resume_text,
            interview_type=interview_mode,
            persona=persona,
            count=ai_bridge.TOTAL_QUESTIONS - 1,
            language=language,
        )
        items = [
            GeneratedQuestion(
                text=ai_bridge.strip_scenario_prefix(q.get("text", "")),
                category=q.get("category", "behavioral"),
                difficulty=q.get("difficulty", "mid"),
            )
            for q in items
            if q.get("text")
        ]
        if len(items) < ai_bridge.TOTAL_QUESTIONS - 1:
            raise RuntimeError(f"pregen returned only {len(items)} questions")

        # Persist only if this session still exists and still carries the same resume.
        db.rollback()
        fresh = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
        if fresh is None or session_id in deleted_sessions:
            with _PREGEN_LOCK:
                job = _PREGEN_JOBS.get(session_id)
                if job and job.get("sig") == sig:
                    job["cancelled"] = True
        elif _resume_sig(
            (fresh.resume_text or "").strip(),
            language,
            interview_mode,
            prompt_role,
            persona or "",
        ) == sig:
            fresh.question_set = [
                {"text": ai_bridge.SELF_INTRO_QUESTIONS_BY_LANG.get(language, ai_bridge.SELF_INTRO_QUESTION), "category": "behavioral", "difficulty": "junior"}
            ] + [
                {"text": q.text, "category": q.category, "difficulty": q.difficulty}
                for q in items
            ]
            # Do NOT overwrite answer.question_text rows here: candidates may already be
            # answering or mid-transcription on Q0; question texts are committed by
            # generate-remaining-questions in one atomic pass.
            db.commit()
            with _PREGEN_LOCK:
                job = _PREGEN_JOBS.get(session_id)
                if job and job.get("sig") == sig:
                    job["questions"] = [q.model_dump() for q in items]
    except Exception as exc:  # noqa: BLE001 - pregen is best-effort; endpoint retries
        logger.info("resume pre-generation did not finish for session %s: %s", session_id, type(exc).__name__)
        with _PREGEN_LOCK:
            job = _PREGEN_JOBS.get(session_id)
            if job and job.get("sig") == sig:
                job["error"] = str(exc)[:200]
    finally:
        db.close()
        with _PREGEN_LOCK:
            job = _PREGEN_JOBS.get(session_id)
            if job and job.get("sig") == sig:
                job["done"] = True
                job["event"].set()


def _start_resume_pregen(
    session_id: int,
    resume_text: str,
    language: str,
    interview_mode: str,
    prompt_role: str,
    persona: str | None,
) -> None:
    if not resume_text or not ai_bridge.resume_text_is_usable(resume_text):
        return
    if not ai_bridge.resolve_nim_api_key():
        return
    lang = ai_bridge.normalise_language(language)
    sig = _resume_sig(resume_text, lang, interview_mode, prompt_role, persona or "")
    with _PREGEN_LOCK:
        cur = _PREGEN_JOBS.get(session_id)
        if cur and cur.get("sig") == sig and not cur.get("done"):
            return
        job = {"sig": sig, "event": threading.Event(), "done": False, "questions": None, "error": None}
        _PREGEN_JOBS[session_id] = job
    t = threading.Thread(
        target=_pregen_worker,
        args=(session_id, sig, prompt_role, interview_mode, lang, persona, resume_text),
        daemon=True,
        name=f"resume-pregen-{session_id}",
    )
    t.start()



# ---------------------------------------------------------------------------
# Remaining-question generation deadline
# ---------------------------------------------------------------------------
#
# WHY THIS EXISTS: the reported symptom is "the questions never appear", and the cause is a
# multiplication of retries and timeouts on the model call rather than any single one being
# wrong. A degraded network used to block this endpoint for 180s+ while the browser had long
# since given up.
#
# CONTRACT (since the dead-bank fix): with an API key configured there is NO local-bank
# fallback here - a model failure or timeout raises HTTP 504 and the frontend tells the user
# to retry. The offline bank is only served when no key is configured at all. The frontend
# hard deadline (120s) must stay ABOVE this value so the backend's explicit 504 wins the race.
#
# 90s sits above a healthy batched generation by a wide margin (a single warm call is a few
# seconds) while still returning a clean error well before the user assumes the page is dead.
# Same caveat as before: cancelling the await returns control to the event loop but does not
# kill the worker thread, which finishes on its own timeout and discards its result.
QUESTION_GEN_TIMEOUT = 90.0
# One short title-extraction call at upload time. Kept well below the question timeout: an
# upload must stay responsive, and the deterministic title scan already covers normal resumes.
ROLE_EXTRACT_TIMEOUT = 8.0

router = APIRouter()

# Deletion tombstones.
#
# A background request (question generation, video upload) can still be in flight when the
# user deletes the session from the History page. The tombstone lets that request discover the
# deletion WITHOUT touching the database - important because the SQLAlchemy session may still
# hold the deleted row, and writing to it raises StaleDataError and kills the worker.
#
# Bounded so it cannot grow without limit in a long-lived process: an entry older than the
# window is stale anyway, because no request outlives the slowest AI call.
DELETED_SESSION_TTL_SECONDS = 600
_deleted_at: dict[int, float] = {}
_deleted_lock = threading.Lock()


def _mark_session_deleted(session_id: int) -> None:
    now = time.time()
    with _deleted_lock:
        _deleted_at[session_id] = now
        cutoff = now - DELETED_SESSION_TTL_SECONDS
        for key in [k for k, ts in _deleted_at.items() if ts < cutoff]:
            _deleted_at.pop(key, None)


def _is_session_deleted(session_id: int) -> bool:
    with _deleted_lock:
        stamp = _deleted_at.get(session_id)
        if stamp is None:
            return False
        if time.time() - stamp > DELETED_SESSION_TTL_SECONDS:
            _deleted_at.pop(session_id, None)
            return False
        return True


def _clear_session_deleted(session_id: int) -> None:
    with _deleted_lock:
        _deleted_at.pop(session_id, None)


class _DeletedSet:
    """``in``-able view over the tombstone map, for readable call sites."""

    def __contains__(self, session_id: int) -> bool:
        return _is_session_deleted(session_id)

    def add(self, session_id: int) -> None:
        _mark_session_deleted(session_id)

    def discard(self, session_id: int) -> None:
        _clear_session_deleted(session_id)


deleted_sessions = _DeletedSet()


def _safe_commit(db: Session, session_id: int, context: str) -> bool:
    """Commit, absorbing the "row vanished underneath us" race.

    Every write path in this module can lose a race with a concurrent DELETE. Without this
    guard SQLAlchemy raises ``StaleDataError`` from the implicit flush inside ``commit()``,
    and because the flush happens deep inside the ORM the exception escapes the route handler
    and kills the ASGI worker - one deleted session took the whole backend down.

    Returns True when the commit succeeded, False when the target row was deleted meanwhile
    (in which case the transaction has already been rolled back and the caller should stop
    writing). Any other database error is re-raised so genuine faults stay visible.
    """
    try:
        db.commit()
        return True
    except StaleDataError:
        db.rollback()
        logger.warning(
            "%s: session %s was deleted concurrently; write discarded",
            context,
            session_id,
        )
        return False
    except SQLAlchemyError:
        db.rollback()
        logger.exception("%s: database error on session %s", context, session_id)
        raise HTTPException(status_code=500, detail="Database error")


def _bounded_score(value: object) -> float | None:
    """Normalise a client-reported 0-100 metric, or None if it is not usable.

    Form fields arrive as strings, so a plain float() would raise on "" and quietly turn a
    missing measurement into a crash or, worse, into a zero. The distinction this function
    protects is the whole point of the "Not measured" language used elsewhere in the report:
    an absent measurement and a measured zero must never look the same.
    """
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number:  # NaN
        return None
    return round(min(100.0, max(0.0, number)), 1)


# Pydantic models for request/response
class InterviewSessionCreate(BaseModel):
    interview_type: str = "general"
    job_role: Optional[str] = None
    job_description: Optional[str] = None
    persona: Optional[str] = None
    target_role: Optional[str] = None  # alias used by app.models.InterviewSession
    # "en" | "zh". Recorded so a report opened later, and a page refresh mid-interview,
    # still knows which language the session is being conducted in.
    language: str = "en"
    total_questions: int = ai_bridge.TOTAL_QUESTIONS

class InterviewSessionResponse(BaseModel):
    id: int
    created_at: datetime
    interview_type: str
    # Echoed back so the client can restore the language after a page refresh.
    language: Optional[str] = None
    job_role: Optional[str]
    overall_score: float
    is_completed: bool
    persona: Optional[str] = None
    # ``target_role`` is what the history UI and the report page display. It is a
    # property on the model aliasing job_role, but older rows can hold NULL there, and
    # the frontend reads this key.
    target_role: Optional[str] = None
    eye_contact_score: float = 0.0
    posture_score: float = 0.0
    filler_word_count: int = 0
    speaking_pace: float = 0.0
    duration: int = 0
    answer_count: int = 0
    analysis_status: str = "pending"
    vision_warning: bool = False
    content_quality_score: Optional[float] = None
    star_rating: Optional[str] = None
    grade: str = "N/A"
    # --- history view extras (Direction 5) ---
    completed_at: Optional[datetime] = None
    total_questions: int = ai_bridge.TOTAL_QUESTIONS
    duration_seconds: Optional[int] = None
    resume_filename: Optional[str] = None
    status: str = "in_progress"

    class Config:
        from_attributes = True

    @field_validator(
        "answer_count",
        "duration",
        "filler_word_count",
        "total_questions",
        "duration_seconds",
        mode="before",
    )
    @classmethod
    def _default_null_numbers(cls, value):
        """Rows created before these columns existed can hold NULL."""
        return 0 if value is None else value

    @field_validator(
        "analysis_status",
        "grade",
        "interview_type",
        "status",
        mode="before",
    )
    @classmethod
    def _default_null_strings(cls, value, info):
        """Same for the nullable text columns."""
        defaults = {
            "analysis_status": "pending",
            "grade": "N/A",
            "interview_type": "general",
            "status": "in_progress",
        }
        return defaults.get(info.field_name, "general") if value is None else value

    @field_validator("vision_warning", mode="before")
    @classmethod
    def _default_null_bool(cls, value):
        return False if value is None else value

class AnswerSubmit(BaseModel):
    session_id: int
    question_id: int = 0
    question_text: Optional[str] = None
    transcription: str = ""
    duration: int = 0
    order_index: int = 0
    eye_contact_score: Optional[float] = None
    video_path: Optional[str] = None

class AnswerResponse(BaseModel):
    id: int
    session_id: int
    question_id: int
    order_index: int
    question_text: Optional[str] = None
    transcript: Optional[str] = None
    duration: int = 0
    video_path: Optional[str] = None
    analysis_status: str = "pending"

    class Config:
        from_attributes = True


_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")
MAX_RESUME_UPLOAD_BYTES = 10 * 1024 * 1024       # 10 MB per resume
MAX_VIDEO_UPLOAD_BYTES = 500 * 1024 * 1024       # 500 MB per answer clip


def _sanitize_filename(name: str | None) -> str:
    base = os.path.basename(name or "")
    base = _SAFE_NAME.sub("_", base).strip("._") or "clip"
    return base[:120]


def _normalize_persona(value: str | None) -> str | None:
    if not value:
        return None
    from backend_app.services.ai_bridge import PERSONA_SYNONYMS
    return PERSONA_SYNONYMS.get(str(value).strip().lower(), str(value).strip().lower())


def _as_aware(value: datetime | None) -> datetime | None:
    """Make a DB datetime timezone-aware; SQLite drops the tz on the way out."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


@router.post("/start", response_model=InterviewSessionResponse)
async def start_interview(
    session_data: InterviewSessionCreate,
    db: Session = Depends(get_db)
):
    """
    Start a new interview session
    """
    role = session_data.target_role or session_data.job_role
    new_session = InterviewSession(
        interview_type=session_data.interview_type,
        job_role=role,
        job_description=session_data.job_description,
        persona=_normalize_persona(session_data.persona),
        # Persisted so the report and a mid-interview refresh keep the right language.
        language=ai_bridge.normalise_language(session_data.language),
        is_completed=False,
        is_deleted=False,
        analysis_status="pending",
        answer_count=0,
    )

    db.add(new_session)
    db.commit()
    db.refresh(new_session)

    # The new session may have inherited the id of one that was just deleted - SQLite
    # reuses the highest id after a DELETE, and this table has no AUTOINCREMENT. The delete
    # tombstone lives for 10 minutes, so without this line the FIRST question generation of
    # the new interview reports `source: "cancelled"`, and the client reads that as "this
    # session is gone" and navigates the user out of an interview they are sitting in.
    # Reproduced: delete the newest session, start a new one, generate - the batch came back
    # cancelled with 0 questions.
    # Clearing here is correct rather than merely convenient: the row that was just inserted
    # is proof the id is live again, so a tombstone for it is stale by definition.
    _clear_session_deleted(new_session.id)

    # Create the answer rows for the whole interview up front (index 0 = the fixed
    # self-introduction). The generated questions fill rows 1..N later.
    try:
        _ensure_answer_stubs(db, new_session, session_data.total_questions)
    except Exception as exc:  # noqa: BLE001 - never block session creation
        logger.warning("Could not pre-create answer stubs for session %s: %s", new_session.id, exc)

    return new_session

@router.get("/{session_id}", response_model=InterviewSessionResponse)
async def get_interview(session_id: int, db: Session = Depends(get_db)):
    """
    Get interview session details
    """
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()

    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")

    answers = session_analysis.get_answers(db, session_id)
    payload = InterviewSessionResponse.model_validate(session)
    payload.answer_count = len(answers)
    payload.grade = ai_bridge.letter_grade(float(session.overall_score or 0.0))
    return payload

@router.get("/", response_model=List[InterviewSessionResponse])
async def list_interviews(
    skip: int = 0,
    limit: int = 10,
    db: Session = Depends(get_db)
):
    """
    List all interview sessions
    """
    sessions = db.query(InterviewSession)\
        .filter(InterviewSession.is_deleted == False)\
        .order_by(InterviewSession.created_at.desc())\
        .offset(skip)\
        .limit(limit)\
        .all()

    enriched: list[InterviewSessionResponse] = []
    for session in sessions:
        payload = InterviewSessionResponse.model_validate(session)
        payload.answer_count = len(session_analysis.get_answers(db, session.id))
        payload.grade = ai_bridge.letter_grade(float(session.overall_score or 0.0))
        payload.total_questions = ai_bridge.TOTAL_QUESTIONS
        payload.resume_filename = session.resume_filename

        # Duration: created_at -> completed_at when known, otherwise fall back to the
        # summed per-answer durations so an abandoned run still shows a real number.
        start = _as_aware(session.created_at)
        end = _as_aware(session.completed_at)
        if start and end:
            payload.duration_seconds = max(0, int((end - start).total_seconds()))
        else:
            answers = session_analysis.get_answers(db, session.id)
            summed = sum(
                float(getattr(answer, "duration_seconds", 0) or 0) for answer in answers
            )
            payload.duration_seconds = int(summed) if summed else (session.duration or 0)

        # Status drives the badge in /history. "Abandoned" = some answers exist but the
        # session was never completed - i.e. the candidate left early.
        if session.is_completed:
            payload.status = "completed"
        elif payload.answer_count:
            payload.status = "abandoned"
        else:
            payload.status = "in_progress"

        enriched.append(payload)
    return enriched

@router.post("/{session_id}/complete")
async def complete_interview(
    session_id: int,
    run_analysis: bool = Query(default=False, description="Run the full AI pipeline now"),
    db: Session = Depends(get_db),
):
    """
    Mark interview session as completed
    """
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()

    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")

    session.is_completed = True
    # Stamp once, so re-completing a session cannot extend its measured duration.
    if not session.completed_at:
        session.completed_at = datetime.now(timezone.utc)
    _safe_commit(db, session_id, "complete_interview")

    logger.info(
        "[history] session=%s marked completed at %s",
        session_id,
        session.completed_at,
    )

    result = {"message": "Interview completed", "session_id": session_id}
    if run_analysis:
        payload = await session_analysis.analyze_session(db, session)
        result["analysis"] = {
            "overall_score": payload["overall_score"],
            "grade": payload["grade"],
            "eye_contact_score": payload["eye_contact_score"],
            "speaking_pace": payload["speaking_pace"],
        }
    return result

class QuestionRequest(BaseModel):
    target_role: Optional[str] = None
    interview_type: Optional[str] = None
    count: int = 8
    persona: Optional[str] = None


class GeneratedQuestion(BaseModel):
    text: str
    category: str = "behavioral"
    difficulty: str = "mid"


class QuestionListResponse(BaseModel):
    session_id: int
    target_role: Optional[str]
    # Direction 4: the interview screen needs the mode to render its badge and the
    # mode-specific coaching hint, and it reloads this payload on a page refresh.
    interview_type: str = "general"
    questions: List[GeneratedQuestion]
    source: str = "nim"  # "nim" | "fallback"


# Domain coverage requested for electrical / power / automation roles. Kept as data so
# the prompt stays readable and the coverage can be tuned without touching the template.
ELECTRICAL_DOMAIN_TOPICS = [
    "circuit analysis (AC/DC, transient response, theorems, three-phase)",
    "motor and drive systems (DC/AC/PM motors, torque-speed, inverters, VFDs)",
    "power systems (transformers, transmission, protection, power quality)",
    "industrial control and automation (PLC, SCADA, HMI, ladder logic, industrial networks)",
    "EMC / EMI (emission, immunity, grounding, shielding, filtering)",
    "embedded control (microcontrollers, DSP, real-time firmware, sensor interfaces)",
    "C / Verilog / HDL (firmware, RTL, simulation, timing closure)",
    "safety and standards (IEC 61508, IEC 61800, NFPA 70E, GB/T, IEEE, functional safety)",
]

# Category mix the prompt asks the model to respect.
CATEGORY_PLAN = [
    "question 1: a self-introduction / 'walk me through your background' opener",
    "question 2: relevant experience and domain background",
    "questions 3-6: technical depth",
    "questions 7-8: behavioural (teamwork, handling failure, conflict)",
]

_VALID_CATEGORIES = {"technical", "behavioral", "situational"}
_VALID_DIFFICULTIES = {"junior", "mid", "senior"}


def _normalise_generated_questions(raw: list, count: int) -> list[GeneratedQuestion]:
    """Coerce whatever the model returned into our strict shape.

    The model is asked for JSON but is still free to drift, so every field is sanitised
    and anything unusable is dropped rather than trusted.
    """
    cleaned: list[GeneratedQuestion] = []
    for item in raw:
        if isinstance(item, str):
            text, category, difficulty = item, "behavioral", "mid"
        elif isinstance(item, dict):
            text = (
                item.get("text")
                or item.get("question")
                or item.get("question_text")
                or ""
            )
            category = str(item.get("category") or item.get("type") or "behavioral").lower()
            difficulty = str(item.get("difficulty") or "mid").lower()
        else:
            continue

        text = str(text).strip()
        if not text or len(text) < 8:
            continue
        cleaned.append(
            GeneratedQuestion(
                text=text,
                category=category if category in _VALID_CATEGORIES else "behavioral",
                difficulty=difficulty if difficulty in _VALID_DIFFICULTIES else "mid",
            )
        )
        if len(cleaned) >= count:
            break
    return cleaned


def _build_question_prompt(
    *, target_role: str, interview_type: str, count: int, is_electrical: bool
) -> str:
    """Build the NIM prompt. Strict JSON-array-only output, no markdown."""
    if is_electrical:
        topics = "\n".join(f"   - {topic}" for topic in ELECTRICAL_DOMAIN_TOPICS)
        domain_rule = (
            "This is an Electrical Engineering role, so the technical questions MUST "
            "cover, spread across them:\n"
            f"{topics}\n"
            "Favour real, practical, lab- or plant-floor scenarios (protection "
            "settings, harmonic distortion, drive commissioning, PLC fault diagnosis) "
            "over textbook definitions."
        )
    else:
        domain_rule = (
            "Cover the day-to-day reality of the role: core competencies, tooling and "
            "process, collaboration, and at least one role-specific technical or "
            "domain-specific scenario."
        )

    plan = "; ".join(CATEGORY_PLAN) if count >= 8 else "one third opening, the rest role-relevant"
    return (
        f"You are a senior technical interviewer preparing a realistic interview.\n"
        f"Target role: {target_role}\n"
        f"Interview type: {interview_type or 'general'}\n\n"
        f"Generate exactly {count} distinct interview questions for a "
        f"{target_role} position.\n\n"
        f"{domain_rule}\n\n"
        f"Structure the set exactly like this: {plan}.\n"
        f"The FIRST question must literally ask the candidate to introduce themselves "
        f"and describe their background. The LAST two questions must be behavioural, not "
        f"technical.\n"
        f"Difficulty labels must be one of: junior, mid, senior.\n"
        f"Category labels must be one of: technical, behavioral, situational.\n"
        f"Each question must be a single self-contained sentence or two that could be "
        f"asked out loud, and must not reference the other questions.\n\n"
        f"Return ONLY a JSON array of exactly {count} objects, with no markdown fences "
        f"and no surrounding prose:\n"
        f'[{{"text": "...", "category": "technical", "difficulty": "mid"}}, ...]'
    )


@router.post("/{session_id}/generate-questions", response_model=QuestionListResponse, deprecated=True)
async def generate_questions(
    session_id: int,
    payload: QuestionRequest,
    db: Session = Depends(get_db),
):
    """[DEPRECATED] Role-only question set, no resume and no self-introduction.

    Superseded by ``POST /{session_id}/generate-remaining-questions``, which batches the
    9 follow-up questions from resume + role + self-introduction in a single call.
    Kept (not deleted) so any existing caller keeps working; the frontend no longer calls
    it. Do not extend this - put new behaviour on the replacement endpoint.
    """
    logger.warning(
        "generate-questions is DEPRECATED; session %s should use "
        "generate-remaining-questions",
        session_id,
    )

    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")

    target_role = (
        payload.target_role or session.job_role or ""
    ).strip() or "the target role"
    interview_type = (payload.interview_type or session.interview_type or "general").strip()
    count = max(1, min(int(payload.count or 8), 12))

    is_electrical = "electrical" in target_role.lower() or "电气" in target_role

    # Reuse the same interviewer persona system prompt as content scoring, so the voice
    # is consistent across questions and feedback.
    try:
        from app.personas import get_system_prompt  # noqa: PLC0415 - lazy

        system_prompt = get_system_prompt(ai_bridge._persona_enum(payload.persona or session.persona))
        system_prompt += (
            "\n\nYou must answer with raw JSON only. Never wrap output in markdown "
            "code fences and never add commentary."
        )
    except Exception:  # noqa: BLE001 - persona is a nicety, not a requirement
        system_prompt = (
            "You are a senior technical interviewer. Answer with raw JSON only, never "
            "markdown code fences and never commentary."
        )

    user_prompt = _build_question_prompt(
        target_role=target_role,
        interview_type=interview_type,
        count=count,
        is_electrical=is_electrical,
    )

    try:
        raw_text = await asyncio.to_thread(
            ai_bridge.nim_chat,
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            max_tokens=3072,
            temperature=0.6,
        )
        parsed = ai_bridge.extract_json_array(raw_text)
    except Exception as exc:  # noqa: BLE001 - surfaced so the client can fall back
        logger.warning("generate-questions failed for role=%s: %s", target_role, exc)
        raise HTTPException(
            status_code=500, detail=f"Question generation failed: {exc}"
        ) from exc

    questions = _normalise_generated_questions(parsed, count)
    if not questions:
        logger.warning(
            "generate-questions produced no usable questions for role=%s", target_role
        )
        raise HTTPException(
            status_code=500,
            detail="Question generation returned no usable questions; the model output "
            "could not be parsed into the expected JSON array.",
        )

    logger.info(
        "generate-questions OK: role=%s generated=%d electrical=%s first=%r",
        target_role,
        len(questions),
        is_electrical,
        questions[0].text[:80],
    )

    # Cache on the session so a reload can reuse the same set.
    session.question_set = [
        {"text": q.text, "category": q.category, "difficulty": q.difficulty}
        for q in questions
    ]
    _safe_commit(db, session_id, "generate_questions")

    return QuestionListResponse(
        session_id=session_id, target_role=target_role, questions=questions
    )


class ResumeResponse(BaseModel):
    session_id: int
    resume_length: int
    preview: str
    filename: Optional[str] = None
    # The role derived from the resume (or the session's existing role). The client uses it
    # to fill an empty role field and to show what the questions will be tailored to.
    target_role: Optional[str] = None


RESUME_TEXT_LIMIT = 20000  # hard cap on what we keep in the DB


def _parse_pdf(path: Path) -> str:
    from pypdf import PdfReader  # noqa: PLC0415 - lazy

    reader = PdfReader(str(path))
    pages = []
    for page in reader.pages:
        try:
            pages.append(page.extract_text() or "")
        except Exception:  # noqa: BLE001 - one bad page must not kill the upload
            pages.append("")
    return "\n".join(pages)


def _parse_docx(path: Path) -> str:
    import docx  # noqa: PLC0415 - lazy

    document = docx.Document(str(path))
    blocks = [p.text for p in document.paragraphs if p.text]
    for table in document.tables:
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells if c.text.strip()]
            if cells:
                blocks.append(" | ".join(cells))
    return "\n".join(blocks)


def _parse_plain(path: Path) -> str:
    raw = path.read_bytes()
    for encoding in ("utf-8", "utf-16", "latin-1"):
        try:
            text = raw.decode(encoding)
        except UnicodeDecodeError:
            continue
        # Reject binary that merely happens to decode: feeding control characters into
        # the question prompt wastes tokens and confuses the model.
        if text and sum(ch.isprintable() or ch in "\n\r\t" for ch in text) / len(text) >= 0.85:
            return text
    return ""


_PARSERS = {
    ".pdf": _parse_pdf,
    ".docx": _parse_docx,
}


def extract_resume_text(path: Path, suffix: str) -> str:
    """Extract plain text from a PDF / TXT / DOCX resume.

    The parser is chosen by extension. If that yields nothing - a scanned PDF, or a file
    whose extension does not match its real content, which is extremely common for CVs -
    the other parsers are tried before giving up, because a resume is the main source of
    grounding for the generated questions and silently losing it would be very visible.
    """
    order = [_PARSERS.get(suffix)] if suffix in _PARSERS else []
    order += [parser for key, parser in _PARSERS.items() if key != suffix]
    order.append(_parse_plain)

    errors: list[str] = []
    for parser in order:
        if parser is None:
            continue
        try:
            text = (parser(path) or "").strip()
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{getattr(parser, '__name__', 'parser')}: {exc}")
            continue
        if text:
            return text

    logger.warning("Resume text extraction failed for %s (%s)", path, "; ".join(errors))
    return ""


RESUME_SUFFIXES = {
    ".pdf": "pdf",
    ".txt": "txt",
    ".md": "txt",
    ".text": "txt",
    ".docx": "docx",
    ".doc": "docx",
}


@router.post("/{session_id}/resume", response_model=ResumeResponse)
async def upload_resume(
    session_id: int,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
):
    """Upload a CV (PDF / TXT / DOCX), store it and keep its plain text on the session."""
    logger.info("resume upload called: session_id=%s", session_id)

    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")

    upload = file
    if upload is None or not upload.filename:
        raise HTTPException(
            status_code=422,
            detail="No resume file received (expected multipart field 'file')",
        )

    suffix = Path(upload.filename or "").suffix.lower()
    kind = RESUME_SUFFIXES.get(suffix)
    if kind is None:
        raise HTTPException(
            status_code=415,
            detail=f"Unsupported resume format '{suffix or 'unknown'}'. "
            f"Allowed: PDF, TXT, DOCX.",
        )

    RESUMES_DIR.mkdir(parents=True, exist_ok=True)
    safe_stem = _sanitize_filename(Path(upload.filename).stem)[:80] or "resume"
    target = (RESUMES_DIR / f"session_{session_id}_{safe_stem}{suffix}").resolve()
    # Belt and braces: never let a sanitised name escape RESUMES_DIR.
    if RESUMES_DIR.resolve() not in target.parents:
        raise HTTPException(status_code=400, detail="Invalid resume filename")

    payload = await upload.read(MAX_RESUME_UPLOAD_BYTES + 1)
    if len(payload) > MAX_RESUME_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Resume is larger than 10 MB.")
    if not payload:
        raise HTTPException(status_code=400, detail="Uploaded resume file is empty")
    target.write_bytes(payload)

    text = extract_resume_text(target, suffix).strip()
    text = re.sub(r"\n{3,}", "\n\n", text)[:RESUME_TEXT_LIMIT]

    # Derive the target role HERE, not at generation time: the resume is the source of truth
    # for "电气工程师", and persisting it means question generation, content scoring and the
    # final report all read the same role instead of a generic default.
    derived_role = None
    if ai_bridge.resume_text_is_usable(text):
        try:
            derived_role = await asyncio.wait_for(
                asyncio.to_thread(
                    ai_bridge.extract_resume_role,
                    text,
                    language=session.language or "en",
                ),
                timeout=ROLE_EXTRACT_TIMEOUT,
            )
        except Exception as exc:  # noqa: BLE001 - the upload itself must still succeed
            logger.info(
                "resume role extraction skipped for session %s: %s", session_id, exc
            )
    elif text:
        logger.info(
            "resume %s has too little text to ground questions; it will be treated as "
            "absent and the default bank will be used",
            target.name,
        )

    session.resume_text = text
    session.resume_filename = os.path.basename(upload.filename)
    # An explicit role the candidate typed always wins; the resume only fills a blank.
    if derived_role and not (session.job_role or "").strip():
        session.job_role = derived_role
    effective_role = (session.job_role or "").strip() or derived_role
    _safe_commit(db, session_id, "upload_resume")

    # Start tailoring the 9 remaining questions immediately in the background while the
    # candidate enters the interview room and answers the self-introduction.
    try:
        pregen_role = (effective_role or "").strip() or (
            ai_bridge.extract_resume_role(text, language=session.language or "en", use_model=False)
            or "this role"
        )
        _start_resume_pregen(
            session_id,
            text,
            session.language or "en",
            session.interview_type or "general",
            pregen_role,
            session.persona,
        )
    except Exception as exc:  # noqa: BLE001 - pregen must never block upload
        logger.info("pregen start skipped for session %s: %s", session_id, exc)

    logger.info(
        "resume stored: session=%s file=%s bytes=%d extracted_chars=%d",
        session_id,
        target.name,
        len(payload),
        len(text),
    )
    if not text:
        logger.warning(
            "resume %s produced no extractable text (scanned PDF?) - "
            "questions will be generated from the self-introduction only",
            target.name,
        )

    return ResumeResponse(
        session_id=session_id,
        resume_length=len(text),
        preview=text[:200],
        filename=session.resume_filename,
        target_role=effective_role or None,
    )


class RemainingQuestionsRequest(BaseModel):
    self_intro_transcript: str = ""
    target_role: Optional[str] = None
    interview_type: Optional[str] = None
    # "en" | "zh". Decides the language of the generated questions. Defaults to English
    # so every existing client keeps working unchanged.
    language: str = "en"


class RemainingQuestionsResponse(BaseModel):
    session_id: int
    questions: List[GeneratedQuestion]
    source: str = "nim"
    # Echoed so the client can confirm which language was actually used (the fallback
    # bank answers in the requested language too, so it is not always "nim").
    language: str = "en"
    resume_used: bool = False
    self_intro_question: str = ai_bridge.SELF_INTRO_QUESTION


def _ensure_answer_stubs(
    db: Session, session: InterviewSession, total: int | None = None
) -> list[InterviewAnswer]:
    """Idempotently create the 10 answer rows (index 0 = self-introduction)."""
    total = int(total or ai_bridge.TOTAL_QUESTIONS or 10)
    existing = {
        answer.order_index: answer
        for answer in session_analysis.get_answers(db, session.id)
    }
    for index in range(total):
        answer = existing.get(index)
        if answer is None:
            answer = InterviewAnswer(
                session_id=session.id,
                question_id=index,
                order_index=index,
                question_text=(
                    ai_bridge.SELF_INTRO_QUESTION
                    if index == 0
                    else f"Question {index + 1} (pending)"
                ),
                analysis_status="pending",
            )
            db.add(answer)
            existing[index] = answer
    session.answer_count = len(existing)
    # `session.id`, not `session_id`: this helper is called with the ORM session and has no
    # `session_id` parameter. Passing the bare name raised NameError, which - because
    # ServerErrorMiddleware sits OUTSIDE CORSMiddleware in Starlette - surfaced in the browser
    # as a CORS error on POST /bootstrap instead of a 500, which is what made this look like
    # an intermittent CORS bug rather than a crash.
    _safe_commit(db, session.id, "_ensure_answer_stubs")
    return [existing[i] for i in sorted(existing)]


@router.post("/{session_id}/bootstrap", response_model=QuestionListResponse)
async def bootstrap_session(
    session_id: int,
    total_questions: int = Query(default=ai_bridge.TOTAL_QUESTIONS),
    db: Session = Depends(get_db),
):
    """Create the answer rows for the whole interview up front.

    Called right after session creation, and again when the interview page is opened
    directly from a URL (e.g. a refresh), so the rows are always there.
    """
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")

    answers = _ensure_answer_stubs(db, session, total_questions)
    logger.info(
        "bootstrap_session: session=%s answers=%d total=%d",
        session_id,
        len(answers),
        total_questions,
    )
    return QuestionListResponse(
        session_id=session_id,
        target_role=session.job_role,
        interview_type=session.interview_type or "general",
        questions=[
            GeneratedQuestion(
                text=answer.question_text or "",
                category="behavioral" if answer.order_index == 0 else "technical",
                difficulty="mid",
            )
            for answer in answers[:total_questions]
        ],
        source="bootstrap",
    )


# --- Deterministic local question bank -----------------------------------------
# Used only when the NIM model is unreachable. The interview must still be completable,
# so the bank is always role- and mode-aware and never empty. Kept here (not in the
# frontend) so any client gets the same degraded experience.
_BEHAVIORAL_BANK = [
    ("Walk me through the project you are most proud of. What was your specific contribution, and what measurable result did it produce?", "behavioral", "mid"),
    ("Describe a critical problem you had to solve under pressure. How did you localise it, and what did you change afterwards?", "behavioral", "mid"),
    ("Tell me about a disagreement with a teammate or stakeholder. How did you resolve it, and what would you do differently?", "behavioral", "mid"),
    ("Give an example of a project that went badly or a deadline you missed. What did you own, and what changed in how you work?", "behavioral", "mid"),
    ("How do you handle a task whose requirements are unclear or keep changing?", "behavioral", "junior"),
    ("Describe a time you received critical feedback. What was your reaction, and what did you do with it?", "behavioral", "mid"),
    ("How do you prioritise when several tasks are urgent at the same time?", "behavioral", "junior"),
    ("Tell me about a technical or professional decision you would make differently today.", "behavioral", "senior"),
    ("Do you have any questions for me?", "behavioral", "junior"),
]

_TECHNICAL_BANK = [
    ("Pick the most technically complex project you have worked on. What were the key constraints, and which design decisions did you own?", "technical", "mid"),
    ("Walk me through how you would design or diagnose a system for this role. What are its main components and failure modes?", "technical", "mid"),
    ("A critical system you own suddenly degrades. How do you localise the fault, and what do you measure first?", "technical", "mid"),
    ("Describe a trade-off you made between performance, cost and reliability. How did you decide?", "technical", "mid"),
    ("How do you verify that a change is safe before it reaches production or a live site?", "technical", "junior"),
    ("Tell me about a difficult bug or failure you diagnosed. What was the root cause, and how did you confirm it?", "technical", "senior"),
    ("How do you keep your technical skills current, and how do you decide what to learn next?", "technical", "junior"),
    ("Explain a technical decision you made that a reviewer might reasonably disagree with.", "technical", "senior"),
    ("Do you have any questions for me?", "behavioral", "junior"),
]

# Electrical roles get their own technical bank: the default one is software-flavoured, and
# serving it to an 电气工程师 is the same role-confusion bug in a different disguise.
_ELECTRICAL_TECHNICAL_BANK = [
    ("Walk me through an electrical design or commissioning project you owned. What were the load, protection and safety constraints?", "technical", "mid"),
    ("How do you specify and size the main components of a motor-drive system? Which calculations and standards drive the choice?", "technical", "mid"),
    ("A motor trips intermittently on site. How do you determine whether the cause is the drive, the motor, the supply or the protection settings?", "technical", "senior"),
    ("How do you assess and mitigate power quality problems such as harmonics or voltage unbalance in an industrial installation?", "technical", "senior"),
    ("Explain how you would design protective earthing, bonding and shielding for an industrial panel or installation.", "technical", "mid"),
    ("How do you verify a control panel or PLC program before it is energised for the first time?", "technical", "mid"),
    ("Describe how you would commission a variable-frequency drive and prove the installation is safe to hand over.", "technical", "senior"),
    ("Which functional-safety and electrical standards do you apply in your work, and how do they change your design?", "technical", "senior"),
    ("Do you have any questions for me?", "behavioral", "junior"),
]

_GENERIC_BANK = [
    ("Walk me through a project you are proud of. What was your specific contribution, and what result did it produce?", "behavioral", "mid"),
    ("Describe a difficult technical or professional problem you solved recently.", "technical", "mid"),
    ("How do you approach an unfamiliar system or process in your field?", "behavioral", "junior"),
    ("Tell me about a time you had to learn something quickly to deliver a result.", "behavioral", "junior"),
    ("How do you handle conflicting requirements from different stakeholders?", "behavioral", "junior"),
    ("Describe a mistake you made and how you recovered from it.", "behavioral", "mid"),
    ("How do you prioritise competing tasks when everything seems urgent?", "behavioral", "junior"),
    ("What does a good technical decision look like to you, and how do you know one when you see it?", "technical", "mid"),
    ("Do you have any questions for me?", "behavioral", "junior"),
]


# Simplified-Chinese counterpart of the banks above. The fallback path must respect the
# selected language too: a Chinese session that degrades to English questions would be a
# worse experience than no fallback at all.
_BEHAVIORAL_BANK_ZH = [
    ("请介绍一个你最有成就感的项目，你在其中具体承担了什么工作，最终取得了什么可衡量的结果？", "behavioral", "mid"),
    ("讲一次你在压力下解决关键问题的经历，你是如何定位问题的，之后做了哪些改进？", "behavioral", "mid"),
    ("描述一次你与同事或相关方产生分歧的经历，你是如何解决的？现在会怎么做？", "behavioral", "mid"),
    ("举一个项目进展不顺或你没能按时完成任务的例子。你承担了什么责任，之后改变了哪些工作方式？", "behavioral", "mid"),
    ("当需求描述不清晰或不断变化时，你通常怎么处理？", "behavioral", "junior"),
    ("描述一次你收到负面反馈的经历，你当时的反应是什么，后来如何改进？", "behavioral", "mid"),
    ("当多项任务同时告急时，你如何安排优先级？", "behavioral", "junior"),
    ("说一个你今天会做出不同选择的技术或职业决策。", "behavioral", "senior"),
    ("你有什么想问我的吗？", "behavioral", "junior"),
]

_TECHNICAL_BANK_ZH = [
    ("请挑一个你做过的最复杂的项目，关键约束是什么，哪些设计决策由你负责？", "technical", "mid"),
    ("请讲讲你会如何为这个岗位设计或诊断一个系统，它的主要组成部分和失效模式有哪些？", "technical", "mid"),
    ("你负责的关键系统突然性能下降，你会如何定位故障，首先测量哪些指标？", "technical", "mid"),
    ("描述一次你在性能、成本和可靠性之间做取舍的经历，你是如何决策的？", "technical", "mid"),
    ("在变更上线或进入现场之前，你如何验证它是安全的？", "technical", "junior"),
    ("讲一个你排查过的疑难故障，根因是什么，你是如何确认的？", "technical", "senior"),
    ("你如何保持技术能力更新，又如何决定下一步学什么？", "technical", "junior"),
    ("请解释一个你做过、但评审者可能有合理异议的技术决策。", "technical", "senior"),
    ("你有什么想问我的吗？", "behavioral", "junior"),
]

_ELECTRICAL_TECHNICAL_BANK_ZH = [
    ("请介绍一个你负责过的电气设计或调试项目，当时的负荷、保护和安全约束是什么？", "technical", "mid"),
    ("你会如何选型和计算电机驱动系统的主要部件？依据哪些计算和标准？", "technical", "mid"),
    ("现场一台电机间歇性跳闸，你如何判断问题出在驱动器、电机、供电还是保护定值？", "technical", "senior"),
    ("在工业现场，你如何评估并治理谐波、电压不平衡等电能质量问题？", "technical", "senior"),
    ("请说明你会如何为工业配电柜或现场设计保护接地、等电位联结和屏蔽。", "technical", "mid"),
    ("在首次送电之前，你如何验证控制柜或 PLC 程序？", "technical", "mid"),
    ("请描述你会如何调试一台变频器，并证明整套装置可以安全交付。", "technical", "senior"),
    ("你在工作中应用哪些功能安全和电气标准？它们如何影响你的设计？", "technical", "senior"),
    ("你有什么想问我的吗？", "behavioral", "junior"),
]

_GENERIC_BANK_ZH = [
    ("请介绍一个你最有成就感的项目，你具体贡献了什么，取得了什么结果？", "behavioral", "mid"),
    ("描述一个你最近解决过的技术或专业难题。", "technical", "mid"),
    ("你如何着手理解一个陌生的系统或业务流程？", "behavioral", "junior"),
    ("讲一次你需要快速掌握某项新技能并交付结果的经历。", "behavioral", "junior"),
    ("当不同相关方提出相互冲突的需求时，你如何处理？", "behavioral", "junior"),
    ("描述一次你犯的错误，以及你是如何补救的。", "behavioral", "mid"),
    ("面对多个相互竞争的任务，你如何排优先级？", "behavioral", "junior"),
    ("你认为一个好的技术决策是什么样的？你如何判断一个决策好不好？", "technical", "mid"),
    ("你有什么想问我的吗？", "behavioral", "junior"),
]

# Traditional variants of the few characters where it matters most, so a
# zh-TW / zh-HK client still reads the bank naturally.
_ZH_TRAD_OVERRIDES = {
    "讲一次": "講一次",
    "描述一次": "描述一次",
    "请讲讲": "請講講",
    "你会": "你會",
    "你们": "你們",
    "这次": "這次",
    "一个": "一個",
    "没有": "沒有",
    "这里": "這裡",
    "时间": "時間",
    "问题": "問題",
    "语言": "語言",
    "说": "說",
    "问": "問",
    "什么": "什麼",
    "应该": "應該",
}

_ZH_HANT_MARKERS = ("zh-hant", "zh-tw", "zh-hk", "zh-mo")


def _to_traditional(text: str) -> str:
    """Best-effort conversion of the Simplified bank.

    Deliberately a small, explicit mapping rather than a dependency: it only has to make
    the degraded path readable for a Traditional-Chinese user, and every miss simply
    leaves a valid Simplified character rather than raising.
    """
    for simplified, traditional in _ZH_TRAD_OVERRIDES.items():
        text = text.replace(simplified, traditional)
    return text


def _local_question_bank(
    role: str | None,
    interview_type: str | None,
    self_intro: str = "",
    language: str = "en",
) -> list[dict]:
    """Return exactly ``TOTAL_QUESTIONS - 1`` deterministic questions.

    When the candidate actually spoke during the self-introduction, the first follow-up
    references it so the degraded experience still feels connected to what they said.

    ``language`` selects the Chinese bank for a Chinese session. A Traditional-Chinese
    hint is honoured through a small character mapping.
    """
    kind = (interview_type or "").strip().lower()
    lang = ai_bridge.normalise_language(language)
    zh = lang == "zh"
    wanted = ai_bridge.TOTAL_QUESTIONS - 1

    # Balanced mix of behavioral, technical, project and situational (scenario simulation)
    # questions rather than nine items from a single bucket.
    picked_dicts = interview_bank.balanced_general_bank(
        kind, role, lang, count=wanted
    )
    picked: list[tuple[str, str, str]] = [
        (d["text"], d["category"], d["difficulty"]) for d in picked_dicts
    ]
    while len(picked) < wanted:
        extra = interview_bank.pick_general_question(
            interview_type=kind or "behavioral",
            role=role or "",
            asked=[p[0] for p in picked],
            language=lang,
            prefer_online=False,
        )
        picked.append((extra["text"], extra["category"], extra["difficulty"]))

    opening = (self_intro or "").strip()
    if opening and picked and kind != "general":
        # Only the first 14 words are echoed, so a long transcript cannot bloat a question.
        snippet = " ".join(opening.split()[:14]).rstrip(".,;:，、；")
        if snippet:
            if zh:
                picked[0] = (
                    f"请结合一个具体的例子，详细展开讲讲你刚才提到的{snippet[:24]}。",
                    picked[0][1],
                    picked[0][2],
                )
            else:
                picked[0] = (
                    f"Expand on \"{snippet}\" with a concrete example from your experience.",
                    picked[0][1],
                    picked[0][2],
                )

    if zh and any(marker in (language or "").lower() for marker in _ZH_HANT_MARKERS):
        picked = [
            (_to_traditional(text), category, difficulty)
            for text, category, difficulty in picked
        ]

    role_label = (role or "").strip() or "this role"
    logger.info(
        "using the balanced local question bank for role=%r type=%r lang=%s (%d questions)",
        role_label,
        kind or "unspecified",
        lang,
        len(picked),
    )
    return [
        {"text": text, "category": category, "difficulty": difficulty}
        for text, category, difficulty in picked
    ]


def _offline_combined_with_resume(
    resume_text: str,
    role: str,
    interview_type: str,
    language: str,
    total: int,
) -> list[dict]:
    """Offline resume+scenario+popular blend when a resume exists but no API key is set."""
    lang = ai_bridge.normalise_language(language)
    zh = lang == "zh"
    resume_part = ai_bridge.build_local_resume_questions(
        resume_text=resume_text,
        role=role,
        interview_type=interview_type or "behavioral",
        asked=[],
        language=lang,
        count=4,
        categories=["project", "technical", "project", "situational"],
    )
    closing = ai_bridge.closing_question(lang)
    general = interview_bank.balanced_general_bank(
        interview_type or "general", role, lang, count=max(2, total - len(resume_part) - 1)
    )
    combined = [
        {"text": q["text"], "category": q["category"], "difficulty": q["difficulty"]}
        for q in resume_part[:4]
    ]
    combined.extend(general)
    combined = combined[: max(0, total - 1)]
    combined.append({"text": closing, "category": "behavioral", "difficulty": "mid"})
    return combined


@router.post(
    "/{session_id}/generate-remaining-questions",
    response_model=RemainingQuestionsResponse,
)
async def generate_remaining_questions(
    session_id: int,
    payload: RemainingQuestionsRequest,
    db: Session = Depends(get_db),
):
    """Generate questions 2-10 in ONE call, from resume + target role + self-introduction.

    Deliberately batched: the model is asked for the whole remaining set at once so the
    interview never stalls between questions.
    """
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    target_role = (session.job_role if session else None) or ""
    role = (payload.target_role or target_role or "").strip()
    self_intro = (payload.self_intro_transcript or "").strip()

    # A resume must be substantial enough to ground questions in. Stray characters from a
    # scanned PDF are not a resume, and pretending they are is how the model invented
    # off-resume questions.
    resume_text = ((session.resume_text if session else "") or "").strip()
    resume_usable = ai_bridge.resume_text_is_usable(resume_text)
    if not resume_usable:
        resume_text = ""

    # Sessions whose resume was uploaded before role extraction existed (or whose model
    # call failed) still get the role their resume states. Deterministic only here: this is
    # on the critical path of the interview.
    derived_role = ""
    if not role and resume_usable:
        derived_role = (
            ai_bridge.extract_resume_role(
                resume_text, language=payload.language, use_model=False
            )
            or ""
        )
        role = derived_role
    prompt_role = role or (
        "the role described in the candidate's resume"
        if resume_usable
        else "the target role"
    )
    if session and derived_role and not (session.job_role or "").strip():
        session.job_role = derived_role
        _safe_commit(db, session_id, "derive_role_from_resume")

    logger.info(
        "generate-remaining-questions called: session_id=%s role=%s resume_chars=%s "
        "resume_usable=%s self_intro_chars=%d",
        session_id,
        prompt_role,
        len(resume_text),
        resume_usable,
        len(self_intro),
    )

    # Make sure the answer rows exist even if /bootstrap was never called.
    if session:
        _ensure_answer_stubs(db, session)

    questions: list[GeneratedQuestion] = []
    source = "nim"

    # 无简历（或简历解析失败）→ 内置通用题库，无论有没有 API key。有简历才允许调用
    # 模型；有简历但模型超时/失败 → 504，让前端显示重试，绝不拿通用题冒充简历题。
    has_llm_key = bool(ai_bridge.resolve_nim_api_key())
    interview_mode = (
        payload.interview_type
        or (session.interview_type if session else None)
        or "general"
    )
    if not resume_usable:
        logger.info(
            "generate-remaining-questions: no usable resume; serving the default bank"
        )
        questions = [
            GeneratedQuestion(**item)
            for item in _local_question_bank(
                role, interview_mode, self_intro, payload.language
            )
        ]
        source = "bank"
    elif not has_llm_key:
        logger.info(
            "generate-remaining-questions: no API key configured; serving the offline combined set"
        )
        offline_items = _offline_combined_with_resume(
            resume_text,
            role or prompt_role,
            interview_mode,
            payload.language,
            ai_bridge.TOTAL_QUESTIONS,
        )
        questions = [GeneratedQuestion(**item) for item in offline_items]
        source = "bank"
    else:
        try:
            lang_norm = ai_bridge.normalise_language(payload.language)
            sess_lang = ai_bridge.normalise_language(session.language if session else lang_norm)
            mode_norm = interview_mode or "general"
            pre_sig = _resume_sig(resume_text, lang_norm, mode_norm, prompt_role, (session.persona if session else None) or "")
            pre_sig_self_intro_empty = pre_sig  # pregen ran with empty self_intro transcript

            pregen_items: list[dict] | None = None
            with _PREGEN_LOCK:
                job = _PREGEN_JOBS.get(session_id)

            # Reuse a finished job for the same resume/language/role, or wait on an in-flight one
            # (up to 35s) instead of launching a competing duplicate NIM request.
            job_matches = bool(
                job
                and job.get("sig") == pre_sig
                and not job.get("cancelled")
            )
            if job_matches and job.get("questions"):
                pregen_items = job["questions"]
                logger.info("generate-remaining-questions: reusing ready resume pregen for session %s", session_id)
            elif job_matches and not job.get("done"):
                logger.info("generate-remaining-questions: waiting on in-flight pregen for session %s", session_id)
                await asyncio.to_thread(job["event"].wait, 35.0)
                if job.get("questions") and not job.get("cancelled"):
                    pregen_items = job["questions"]

            # Also accept a persisted session.question_set from pregen for this exact resume
            if pregen_items is None and session is not None and session.question_set:
                qs = session.question_set if isinstance(session.question_set, list) else []
                if len(qs) == ai_bridge.TOTAL_QUESTIONS and lang_norm == sess_lang:
                    tail = [
                        {"text": q.get("text", ""), "category": q.get("category", "behavioral"), "difficulty": q.get("difficulty", "mid")}
                        for q in qs[1:]
                        if isinstance(q, dict) and q.get("text") and not re.search(r"pending", str(q.get("text", "")), re.I)
                    ]
                    if len(tail) == ai_bridge.TOTAL_QUESTIONS - 1:
                        pregen_items = tail
                        logger.info("generate-remaining-questions: reusing persisted pregen set for session %s", session_id)

            if pregen_items is not None:
                questions = [GeneratedQuestion(**item) for item in pregen_items]
            else:
                generated = await asyncio.wait_for(
                    asyncio.to_thread(
                        ai_bridge.generate_remaining_questions,
                        target_role=prompt_role,
                        self_intro=self_intro,
                        resume_text=resume_text,
                        interview_type=interview_mode,
                        persona=(session.persona if session else None),
                        count=ai_bridge.TOTAL_QUESTIONS - 1,
                        language=payload.language,
                    ),
                    timeout=QUESTION_GEN_TIMEOUT,
                )
                questions = [GeneratedQuestion(**item) for item in generated]
        except Exception as exc:  # noqa: BLE001
            # Full traceback. The previous `logger.warning` here discarded the cause, which is
            # exactly why this endpoint surfaced as an unactionable 500 in the browser.
            logger.exception(
                "generate-remaining-questions FAILED for session %s (role=%s, type=%s): %s",
                session_id,
                prompt_role,
                interview_mode,
                exc,
            )
            # 显式失败：不再静默换本地题库。前端会显示"模型响应超时，请重试"并允许
            # 用户重试这一步，而不是把八道写死的题当成"AI 生成的"发给用户。
            raise HTTPException(
                status_code=504,
                detail="model_timeout: 模型响应超时或失败，请重试。",
            )

        if len(questions) != ai_bridge.TOTAL_QUESTIONS - 1:
            # 数量不足同样属于失败：拼半截的生成结果会造成中间空洞，显式 504。
            logger.exception(
                "generate-remaining-questions produced %d questions for session %s (expected %d)",
                len(questions),
                session_id,
                ai_bridge.TOTAL_QUESTIONS - 1,
            )
            raise HTTPException(
                status_code=504,
                detail="model_timeout: 模型返回的题目不完整，请重试。",
            )

    # Strip any "情景模拟：" / "Scenario simulation:" prefix the model may have added.
    questions = [
        GeneratedQuestion(
            text=ai_bridge.strip_scenario_prefix(q.text),
            category=q.category,
            difficulty=q.difficulty,
        )
        for q in questions
    ]

    # Persist: full 10-question set on the session, and the text on answers 1..9.
    #
    # THE SESSION MAY HAVE BEEN DELETED WHILE NIM WAS THINKING.
    #
    # The reported crash was:
    #   sqlalchemy.orm.exc.StaleDataError: UPDATE statement on table 'interview_sessions'
    #   expected to update 1 row(s); 0 were matched.
    # i.e. the user hit Delete on the History page during a 30 s generation call. The ORM
    # session was still holding the now-deleted row, so flushing it took the whole ASGI
    # worker down with an unhandled 500 - the backend went down for everything, not just
    # this request.
    #
    # Two independent guards, because either alone leaves a window:
    #   1. the deletion tombstone (checked first, so we do not even touch the DB);
    #   2. a re-read of the row, in case the delete came from another process.
    if session_id in deleted_sessions:
        deleted_sessions.discard(session_id)
        logger.info(
            "generate-remaining-questions: session %s was deleted while generating; "
            "returning an empty set instead of writing",
            session_id,
        )
        return RemainingQuestionsResponse(
            session_id=session_id,
            questions=[],
            source="cancelled",
            language=ai_bridge.normalise_language(payload.language),
            resume_used=resume_usable,
            self_intro_question=ai_bridge.SELF_INTRO_QUESTION,
        )

    # Re-read in a fresh transaction: the identity map still holds the deleted row.
    db.rollback()
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if session is None:
        logger.info(
            "generate-remaining-questions: session %s no longer exists; nothing to persist",
            session_id,
        )
        return RemainingQuestionsResponse(
            session_id=session_id,
            questions=[],
            source="cancelled",
            language=ai_bridge.normalise_language(payload.language),
            resume_used=resume_usable,
            self_intro_question=ai_bridge.SELF_INTRO_QUESTION,
        )

    full_set = [{"text": ai_bridge.SELF_INTRO_QUESTIONS_BY_LANG.get(ai_bridge.normalise_language(payload.language), ai_bridge.SELF_INTRO_QUESTION), "category": "behavioral", "difficulty": "junior"}] + [
        {"text": q.text, "category": q.category, "difficulty": q.difficulty}
        for q in questions
    ]
    try:
        session.question_set = full_set
        db.commit()
        answers = {a.order_index: a for a in session_analysis.get_answers(db, session_id)}
        for offset, question in enumerate(questions, start=1):
            answer = answers.get(offset)
            if answer is not None:
                answer.question_text = question.text
                answer.question_id = offset
        session.answer_count = len(answers)
        db.commit()
    except StaleDataError:
        # Deleted between the re-read above and this commit. Not an error: the user's intent
        # (delete the session) already succeeded, so there is nothing left to report.
        db.rollback()
        logger.warning(
            "generate-remaining-questions: session %s deleted during the write; discarded",
            session_id,
        )
        return RemainingQuestionsResponse(
            session_id=session_id,
            questions=[],
            source="cancelled",
            language=ai_bridge.normalise_language(payload.language),
            resume_used=resume_usable,
            self_intro_question=ai_bridge.SELF_INTRO_QUESTION,
        )

    logger.info(
        "generate-remaining-questions OK: session=%s generated=%d first=%r",
        session_id,
        len(questions),
        questions[0].text[:80],
    )

    return RemainingQuestionsResponse(
        session_id=session_id,
        questions=questions,
        source=source,
        language=ai_bridge.normalise_language(payload.language),
        resume_used=resume_usable,
        self_intro_question=ai_bridge.SELF_INTRO_QUESTION,
    )


@router.post("/{session_id}/upload-video")
async def upload_video(
    session_id: int,
    request: Request,
    video: UploadFile = File(default=None),
    file: UploadFile = File(default=None),
    question_id: int = Query(default=0),
    question_text: Optional[str] = None,
    duration: int = Query(default=0),
    order_index: int = Query(default=0),
    # Declared as plain strings and parsed by `_bounded_score` below, NOT as floats.
    #
    # FastAPI validates a `float` form field before the handler runs, so one malformed value
    # rejects the whole request with a 422 - and because the video travels in that same
    # multipart body, a bad score field would throw away the recording as well. Parsing here
    # keeps a junk field from costing the candidate their clip.
    client_eye_contact: Optional[str] = Form(default=None),
    client_head_stability: Optional[str] = Form(default=None),
    client_facial_engagement: Optional[str] = Form(default=None),
    client_composure: Optional[str] = Form(default=None),
    client_vision: Optional[str] = Form(default=None),
    db: Session = Depends(get_db),
):
    """
    Upload recorded interview video. The clip is stored under <project>/data/videos and
    registered as the answer at ``order_index`` so MediaPipe / Whisper can analyse it.

    Accepts the upload under either field name: ``video`` (frontend) or ``file``.

    The ``client_*`` fields carry the vision aggregate the browser computed live from the
    webcam stream. They are stored as the answer's vision scores and used when the
    server-side pass finds no face - which is the common case, because the clip is often too
    short, too dark, or recorded from a different angle than the live preview. An empty field
    means "the browser had no score for this question" and is left as NULL, never as 0.
    """
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()

    if not session:
        # Deleted while the browser was still uploading. The recorder keeps writing until the
        # caller stops it, so a 404 here would surface as an upload error the candidate cannot
        # act on. Acknowledge quietly instead.
        logger.info(
            "[upload] clip received for deleted session %s; acknowledging", session_id
        )
        return {
            "session_deleted": True,
            "session_id": session_id,
            "message": "Session was deleted; the uploaded clip was discarded.",
        }

    upload = video or file
    if upload is None or not upload.filename:
        raise HTTPException(
            status_code=422,
            detail="No video file received (expected multipart field 'video' or 'file')",
        )

    VIDEOS_DIR.mkdir(parents=True, exist_ok=True)

    # Sanitise: basename first (strips any directory traversal), then keep only a
    # conservative character set.
    stem = _sanitize_filename(upload.filename)
    suffix = os.path.splitext(stem)[1].lower() or ".webm"
    if suffix not in ai_bridge.AUDIO_SUFFIXES:
        suffix = ".webm"
    # Keep the uploader's original filename out of disk names, URLs and logs: it often
    # contains personal names (e.g. "张三的简历录制.webm").
    video_filename = f"session_{session_id}_q{order_index}_{uuid.uuid4().hex[:8]}{suffix}"
    video_path = str((VIDEOS_DIR / video_filename).resolve())

    payload = await upload.read(MAX_VIDEO_UPLOAD_BYTES + 1)
    if len(payload) > MAX_VIDEO_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Video clip is larger than 500 MB.")
    if not payload:
        raise HTTPException(status_code=400, detail="Uploaded video file is empty")
    with open(video_path, "wb") as buffer:
        buffer.write(payload)

    logger.info(
        "[upload] session=%s order_index=%s received %s (%d bytes, field=%r)",
        session_id,
        order_index,
        os.path.basename(video_path),
        len(payload),
        "video" if video is not None else "file",
    )

    # One answer row per (session, order_index); re-uploading replaces the clip.
    answer = (
        db.query(InterviewAnswer)
        .filter(InterviewAnswer.session_id == session_id)
        .filter(InterviewAnswer.order_index == order_index)
        .first()
    )
    if answer is None:
        answer = InterviewAnswer(
            session_id=session_id,
            question_id=question_id,
            order_index=order_index,
            analysis_status="pending",
        )
        db.add(answer)
    answer.question_id = question_id or answer.question_id or 0
    answer.video_path = video_path
    if question_text:
        answer.question_text = question_text
    if duration:
        answer.duration = duration
        answer.duration_seconds = float(duration)
    # A new clip invalidates every metric computed from the previous one.
    answer.analysis_status = "pending"
    answer.analysis_error = None
    answer.eye_contact_score = None
    answer.head_pose_forward_ratio = None
    answer.vision_warning = False
    answer.content_quality_score = None
    answer.content_error = None

    # Live vision scores measured in the browser during this question.
    #
    # These exist to fill the gap the report exposed: the HUD scores the webcam stream in real
    # time, but nothing about it reached the backend, so the report could only show the
    # server's own pass over the uploaded clip - and when that pass found no face it showed 0.
    #
    # Only fields the browser actually sent are written. A missing field means "no
    # measurement", which the report must be able to tell apart from a measured zero.
    # `_bounded_score` returns None for anything non-numeric or outside 0-100, so a malformed
    # client value degrades to "unavailable" instead of poisoning the session average.
    live_scores = {
        "eye_contact": _bounded_score(client_eye_contact),
        "head_stability": _bounded_score(client_head_stability),
        "facial_engagement": _bounded_score(client_facial_engagement),
        "composure": _bounded_score(client_composure),
        "vision": _bounded_score(client_vision),
    }
    if any(value is not None for value in live_scores.values()):
        for column, value in (
            ("eye_contact_score", live_scores["eye_contact"]),
            ("head_stability_score", live_scores["head_stability"]),
            ("facial_engagement_score", live_scores["facial_engagement"]),
            ("composure_score", live_scores["composure"]),
            ("vision_score", live_scores["vision"]),
        ):
            if value is not None:
                setattr(answer, column, value)
        # The HUD showed these numbers, so a face definitely was visible: the report must not
        # claim the vision metrics are missing.
        answer.vision_warning = False
        answer.vision_source = "client"
        logger.info(
            "[upload] session=%s order_index=%s stored live vision scores %s",
            session_id,
            order_index,
            live_scores,
        )

    # Session-level fallback clip (used when the client records one continuous video).
    session.video_path = session.video_path or video_path
    if not _safe_commit(db, session_id, "upload_video"):
        # The session was deleted while the clip was uploading. The bytes are already on disk
        # under a name derived from the (now gone) session; remove them so no orphan file is
        # left behind, then acknowledge rather than 500.
        try:
            Path(video_path).unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("[upload] could not remove orphan clip %s: %s", video_path, exc)
        return {
            "session_deleted": True,
            "session_id": session_id,
            "message": "Session was deleted; the uploaded clip was discarded.",
        }
    db.refresh(answer)
    session.answer_count = len(session_analysis.get_answers(db, session_id))
    _safe_commit(db, session_id, "upload_video_count")

    logger.info(
        "[upload] stored answer_id=%s -> %s (exists=%s)",
        answer.id,
        video_path,
        Path(video_path).exists(),
    )

    return {
        "message": "Video uploaded successfully",
        "video_path": video_path,
        "filename": os.path.basename(video_path),
        "answer_id": answer.id,
        "bytes": len(payload),
    }

@router.post("/{session_id}/answers", response_model=AnswerResponse)
async def submit_answer(
    session_id: int,
    payload: AnswerSubmit,
    db: Session = Depends(get_db),
):
    """Persist one spoken answer (transcript coming from /api/transcribe)."""
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if session is None:
        # Deleted while the browser was still answering. The user's intent already succeeded,
        # so this is a no-op success rather than a 404 the UI would show as an error.
        logger.info(
            "[interview] answer submitted for deleted session %s; ignoring", session_id
        )
        return JSONResponse(
            status_code=200,
            content={
                "session_deleted": True,
                "session_id": session_id,
                "order_index": payload.order_index,
            },
        )

    # Keyed by (session, order_index) so the matching video upload lands on the same row.
    answer = (
        db.query(InterviewAnswer)
        .filter(InterviewAnswer.session_id == session_id)
        .filter(InterviewAnswer.order_index == payload.order_index)
        .first()
    )
    if answer is None:
        answer = InterviewAnswer(
            session_id=session_id,
            question_id=payload.question_id,
            order_index=payload.order_index,
            analysis_status="pending",
        )
        db.add(answer)

    answer.question_id = payload.question_id or answer.question_id or 0
    answer.question_text = payload.question_text or answer.question_text
    # Never blank out a transcript that a previous run already produced: the browser
    # may submit "" when speech recognition heard nothing while the clip still has audio
    # the backend's own Whisper stage can transcribe later.
    incoming = (payload.transcription or "").strip()
    if incoming or not answer.transcript:
        answer.transcript = incoming
        answer.transcription = incoming  # legacy column mirror
        # CJK-aware: `len(incoming.split())` is 1 for a complete Chinese answer (Chinese has
        # no spaces), which is what produced "0w" and empty bars in the report's answer
        # timeline. This is a pure internal fix - the request and response contracts are
        # unchanged.
        answer.word_count = ai_bridge.count_words(incoming) if incoming else 0
    if payload.duration:
        answer.duration = payload.duration
        answer.duration_seconds = float(payload.duration)
    if payload.eye_contact_score is not None:
        answer.eye_contact_score = payload.eye_contact_score
        answer.eye_contact_percentage = payload.eye_contact_score
    if payload.video_path:
        answer.video_path = payload.video_path
    if not answer.word_count and payload.transcription:
        answer.word_count = ai_bridge.count_words(payload.transcription)
    answer.completed_at = datetime.now(timezone.utc)

    session.answer_count = len(session_analysis.get_answers(db, session_id))
    if not _safe_commit(db, session_id, "submit_answer"):
        return JSONResponse(
            status_code=200,
            content={
                "session_deleted": True,
                "session_id": session_id,
                "order_index": payload.order_index,
            },
        )
    db.refresh(answer)
    return answer


@router.get("/{session_id}/answers", response_model=List[AnswerResponse])
async def list_answers(session_id: int, db: Session = Depends(get_db)):
    """List the answers recorded for a session."""
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")
    return session_analysis.get_answers(db, session_id)


@router.get("/{session_id}/answers/detailed")
async def list_answers_detailed(session_id: int, db: Session = Depends(get_db)):
    """Answers with every real metric (eye contact, pace, content score, STAR, ...)."""
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")
    return {
        "session_id": session_id,
        "answers": [
            session_analysis.serialize_answer(answer)
            for answer in session_analysis.get_answers(db, session_id)
        ],
    }


@router.delete("/")
async def delete_all_interviews(db: Session = Depends(get_db)):
    """Clear the whole history: every session, its answers, and its media.

    Registered BEFORE ``@router.delete("/{session_id}")`` on purpose. FastAPI matches in
    registration order, so with the parameterised route first, ``DELETE /api/interviews/``
    would be handed to it as an empty path parameter and answer 422 instead of matching
    here.

    Per-session media removal reuses the same directory constants and glob patterns as the
    single delete, rather than hardcoding a data path, so relocating the data directory
    keeps working. Files that the OS refuses to unlink are logged and skipped: the rows are
    still deleted, which is what the user asked for.
    """
    sessions = db.query(InterviewSession).all()
    count = len(sessions)
    if count == 0:
        return {"deleted": 0}

    # Tombstone every id before deleting, so any in-flight background writer abandons its
    # work instead of colliding with the bulk delete.
    for session_id in [s.id for s in sessions]:
        _mark_session_deleted(session_id)

    video_dir = Path(VIDEOS_DIR)
    resume_dir = Path(RESUMES_DIR)
    removed_files = 0

    def _unlink(candidate: Path) -> None:
        nonlocal removed_files
        try:
            if candidate.is_file():
                candidate.unlink()
                removed_files += 1
        except OSError as exc:
            logger.warning("[history] could not remove %s: %s", candidate, exc)

    session_ids = [session.id for session in sessions]

    for session_id in session_ids:
        for clip in video_dir.glob(f"session_{session_id}_*"):
            _unlink(clip)
        for pattern in (f"session_{session_id}.*", f"session_{session_id}_*"):
            for resume_file in resume_dir.glob(pattern):
                _unlink(resume_file)

    # Delete the answers explicitly rather than relying on the FK cascade: SQLite only
    # enforces FKs when PRAGMA foreign_keys is on, so the explicit delete is what actually
    # guarantees no orphan rows.
    answers = 0
    for session_id in session_ids:
        answers += (
            db.query(InterviewAnswer)
            .filter(InterviewAnswer.session_id == session_id)
            .delete(synchronize_session=False)
        )
    db.query(InterviewSession).delete(synchronize_session=False)
    try:
        db.commit()
    except StaleDataError:
        # A single session was deleted by a concurrent request while the bulk delete ran.
        # The remaining rows are gone either way; re-run is not needed, so report success.
        db.rollback()
        logger.warning("[history] clear-all raced a concurrent delete; rows already removed")
    except SQLAlchemyError:
        db.rollback()
        logger.exception("[history] clear-all failed")
        raise HTTPException(status_code=500, detail="Could not clear the history")

    logger.info(
        "[history] cleared history: sessions=%d answers=%d files=%d",
        count,
        answers,
        removed_files,
    )
    return {"deleted": count, "answers": answers, "files_removed": removed_files}


@router.delete("/{session_id}")
async def delete_interview(session_id: int, db: Session = Depends(get_db)):
    """Hard delete an interview session, its answers, and its uploaded media.

    Answers are cascade-deleted by the FK. Video clips and the parsed resume are removed
    from disk as well, so a deleted session leaves no residue behind. Paths come from the
    database's own directory constants, never hardcoded, so a relocated data directory
    keeps working.
    """
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()

    if not session:
        raise HTTPException(status_code=404, detail="Interview session not found")

    # Tombstone FIRST, before anything is removed.
    #
    # Any background request already holding this row (question generation waiting on NIM,
    # a clip upload) will see this and abandon its write instead of raising StaleDataError,
    # which used to take the whole ASGI worker down with an unhandled 500.
    _mark_session_deleted(session_id)
    logger.info(
        "[history] session %s marked deleted; background writers will abort cleanly",
        session_id,
    )

    video_dir = Path(VIDEOS_DIR)
    resume_dir = Path(RESUMES_DIR)

    removed_files: list[str] = []

    def _unlink(candidate: Path) -> None:
        try:
            if candidate.is_file():
                candidate.unlink()
                removed_files.append(candidate.name)
        except OSError as exc:
            # The row must still be deleted even if the OS refuses the file.
            logger.warning("[history] could not remove %s: %s", candidate, exc)

    for clip in video_dir.glob(f"session_{session_id}_*"):
        _unlink(clip)
    for pattern in (f"session_{session_id}.*", f"session_{session_id}_*"):
        for resume_file in resume_dir.glob(pattern):
            _unlink(resume_file)

    answers = db.query(InterviewAnswer).filter(InterviewAnswer.session_id == session_id).all()
    db.query(InterviewAnswer).filter(InterviewAnswer.session_id == session_id).delete(
        synchronize_session=False
    )
    db.delete(session)
    try:
        db.commit()
    except StaleDataError:
        # Another request deleted the same session first. Its intent already succeeded, so
        # there is nothing left to do and nothing to report as a failure.
        db.rollback()
        logger.warning(
            "[history] session %s was already deleted by another request; treating as success",
            session_id,
        )
        return {
            "deleted": True,
            "session_id": session_id,
            "answers_deleted": 0,
            "files_removed": len(removed_files),
            "note": "already deleted",
        }
    except SQLAlchemyError:
        db.rollback()
        logger.exception("[history] failed to delete session %s", session_id)
        raise HTTPException(status_code=500, detail="Could not delete the session")

    logger.info(
        "[history] deleted session=%s answers=%d files=%d",
        session_id,
        len(answers),
        len(removed_files),
    )

    return {
        "deleted": True,
        "session_id": session_id,
        "answers_deleted": len(answers),
        "files_removed": len(removed_files),
    }