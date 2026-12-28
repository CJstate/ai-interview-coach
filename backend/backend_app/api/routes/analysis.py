"""``/api/analysis`` - runs the real AI pipeline and returns genuine metrics.

The previous implementation simply echoed whatever was already in the database
("TODO: Implement actual analysis"). It now drives the production services:

* ``app.services.vision_service.analyze_video``  -> MediaPipe Face Landmarker
* ``app.services.transcription_service``         -> faster-whisper
* ``app.services.content_service.analyze_content`` -> NVIDIA NIM

``AnalysisResponse`` keeps its original six fields (``session_id``, ``eye_contact_score``,
``posture_score``, ``filler_word_count``, ``speaking_pace``, ``overall_score``) exactly as
the frontend expects; everything else is additive and optional.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session
from pydantic import BaseModel, Field

from backend_app.database.database import get_db
from backend_app.database.models import InterviewSession
from backend_app.services import ai_bridge, session_analysis

logger = logging.getLogger("backend_app.analysis")

router = APIRouter()


class AnalysisRequest(BaseModel):
    session_id: int
    force: bool = False  # re-run every stage even if results already exist


class AnalysisResponse(BaseModel):
    # --- original contract: these six field names are what the frontend reads ---
    session_id: int
    eye_contact_score: float
    posture_score: float
    filler_word_count: int
    speaking_pace: float
    overall_score: float
    # --- additive real-analysis detail (all optional / defaulted) ---
    answer_count: int = 0
    head_pose_forward_ratio: float = 0.0
    # --- strict four-dimension vision scoring ---
    eye_contact_band: str = "Not measured"
    head_stability_score: Optional[float] = None
    facial_engagement_score: Optional[float] = None
    composure_score: Optional[float] = None
    vision_score: Optional[float] = None
    vision_band: str = "Not measured"
    score_breakdown: dict = Field(default_factory=dict)
    # Five radar axes (content/vision/audio/structure/confidence), each 0-100 or null when
    # that axis was not measured. Declared here because this response model would otherwise
    # strip the additively-added key before it reached the client.
    radar: Optional[dict] = None
    vision_warning: bool = False
    vision_error: str | None = None
    content_quality_score: float | None = None
    star_rating: str | None = None
    confidence_score: Optional[float] = None
    answer_quality_score: float = 0.0
    grade: str = "N/A"
    total_words: int = 0
    duration: int = 0
    speech_duration_seconds: float = 0.0
    strengths: list[str] = Field(default_factory=list)
    areas_for_improvement: list[str] = Field(default_factory=list)
    relevance_notes: list[str] = Field(default_factory=list)
    ai_feedback: str | None = None
    content_error: str | None = None
    analyzed_at: str | None = None
    answers: list[dict] = Field(default_factory=list)


class ApiKeyRequest(BaseModel):
    api_key: str


class ApiKeyResponse(BaseModel):
    configured: bool
    source: str
    stored: bool = False


@router.post("/analyze", response_model=AnalysisResponse)
async def analyze_interview(
    request: AnalysisRequest,
    run_content: bool = Query(default=True, description="Run the NVIDIA NIM content stage"),
    db: Session = Depends(get_db),
):
    """Analyse an interview session with the real MediaPipe / Whisper / NIM pipeline."""
    session = db.query(InterviewSession).filter(
        InterviewSession.id == request.session_id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    answers = session_analysis.get_answers(db, session.id)
    logger.info(
        f"analyze_session called: session_id={request.session_id}, answers_count={len(answers)}"
    )

    if answers:
        payload = await session_analysis.analyze_session(
            db, session, force=request.force, run_content=run_content
        )
    else:
        # No answers recorded yet: return honest zeros instead of inventing a score.
        logger.warning(
            "analyze_session: session %s has no InterviewAnswer rows - nothing to "
            "analyse. Upload a clip to /api/interviews/%s/upload-video first.",
            session.id,
            session.id,
        )
        payload = session_analysis.rollup_session(session, [])
        payload["ai_feedback"] = (
            "No answers were recorded for this session, so no analysis could be performed."
        )
        session_analysis._persist_rollup(db, session, payload)

    payload["answers"] = [
        session_analysis.serialize_answer(answer)
        for answer in session_analysis.get_answers(db, session.id)
    ]
    if payload.get("analyzed_at"):
        payload["analyzed_at"] = payload["analyzed_at"].isoformat()
    logger.info(
        "analyze_session done: session_id=%s overall=%s eye_contact=%s vision_warning=%s",
        request.session_id,
        payload.get("overall_score"),
        payload.get("eye_contact_score"),
        payload.get("vision_warning"),
    )
    return AnalysisResponse(**payload)


@router.get("/diagnose/{session_id}")
async def diagnose_session(session_id: int, db: Session = Depends(get_db)):
    """Explain exactly why a session has no metrics (missing clip? unreadable? no face?).

    Purely diagnostic: it never mutates anything, it just reports what the pipeline
    would find and which links of the vision chain are broken.
    """
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    answers = session_analysis.get_answers(db, session_id)
    checks: list[dict] = []
    for answer in answers:
        media = ai_bridge.resolve_media_path(answer.video_path)
        exists = bool(media and Path(media).exists())
        readable = ai_bridge._opencv_can_read(str(media)) if exists else False
        has_audio = ai_bridge.probe_has_audio(media) if exists else False
        checks.append(
            {
                "answer_id": answer.id,
                "order_index": answer.order_index,
                "question_text": answer.question_text,
                "video_path": answer.video_path,
                "resolved_path": str(media) if media else None,
                "file_exists": exists,
                "opencv_can_decode": readable,
                "has_audio_track": has_audio,
                "has_transcript": bool(answer.transcript),
                "eye_contact_score": answer.eye_contact_score,
                "head_pose_forward_ratio": answer.head_pose_forward_ratio,
                "head_stability_score": answer.head_stability_score,
                "facial_engagement_score": answer.facial_engagement_score,
                "composure_score": answer.composure_score,
                "vision_score": answer.vision_score,
                "vision_warning": answer.vision_warning,
                "analysis_status": answer.analysis_status,
                "analysis_error": answer.analysis_error,
            }
        )

    problems: list[str] = []
    if not answers:
        problems.append("no InterviewAnswer rows: the frontend never uploaded a clip or submitted a transcript")
    for check in checks:
        if not check["video_path"]:
            problems.append(f"answer {check['answer_id']}: no video_path")
        elif not check["file_exists"]:
            problems.append(f"answer {check['answer_id']}: video_path does not exist on disk")
        elif not check["opencv_can_decode"]:
            problems.append(f"answer {check['answer_id']}: OpenCV cannot decode the clip (will be transcoded at analysis time)")
        if check["eye_contact_score"] is None and check["file_exists"]:
            problems.append(
                f"answer {check['answer_id']}: no eye-contact score - either MediaPipe found no face in >50% of frames, or analysis has not run yet"
            )

    return {
        "session_id": session_id,
        "answers_count": len(answers),
        "session_video_path": session.video_path,
        "session_analysis_status": session.analysis_status,
        "session_overall_score": session.overall_score,
        "answers": checks,
        "problems": problems,
        "healthy": not problems,
    }


@router.get("/real-time/{session_id}")
async def get_real_time_metrics(session_id: int, db: Session = Depends(get_db)):
    """Latest persisted metrics for a session (live progress during practice)."""
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    answers = session_analysis.get_answers(db, session.id)
    current = answers[-1] if answers else None
    return {
        "session_id": session.id,
        "current_eye_contact": float(session.eye_contact_score or 0.0),
        "current_posture": float(session.posture_score or 0.0),
        "current_filler_words": int(session.filler_word_count or 0),
        "current_speaking_pace": float(session.speaking_pace or 0.0),
        "current_overall_score": float(session.overall_score or 0.0),
        "vision_warning": bool(session.vision_warning),
        "analysis_status": session.analysis_status or "pending",
        "answers_recorded": len(answers),
        "latest_answer": session_analysis.serialize_answer(current) if current else None,
        "message": "Metrics reflect the latest persisted analysis run.",
    }


@router.get("/api-key", response_model=ApiKeyResponse)
async def get_api_key_status():
    """Report whether an NVIDIA NIM key is resolvable (never returns the key itself)."""
    key = ai_bridge.resolve_nim_api_key()
    if not key:
        return ApiKeyResponse(configured=False, source="none")
    import os

    source = "env" if any(os.getenv(name) for name in (
        "NVIDIA_API_KEY", "NIM_API_KEY", "NGC_API_KEY",
        "NVIDIA_NIM_API_KEY", "NVIDIA_INTEGRATE_API_KEY", "OPENAI_API_KEY",
    )) else "file"
    return ApiKeyResponse(configured=True, source=source)


@router.post("/api-key", response_model=ApiKeyResponse)
async def set_api_key(payload: ApiKeyRequest):
    """Persist the NVIDIA NIM key to ``backend/data/nim_api_key.txt`` (no restart needed)."""
    stored = ai_bridge.store_nim_api_key(payload.api_key)
    return ApiKeyResponse(configured=stored, source="file", stored=stored)