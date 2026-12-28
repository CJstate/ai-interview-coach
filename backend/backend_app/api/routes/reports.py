"""
API routes for generating and retrieving reports.

The report is now built from real analysis. If a session has not been analysed yet the
endpoint runs the pipeline on demand (``auto_analyze=true`` by default) instead of
returning "Analysis pending...".
"""

import asyncio
from collections import Counter

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session
from pydantic import BaseModel, Field
from typing import List, Optional

from backend_app.database.database import get_db, REPORTS_DIR
from backend_app.database.models import InterviewSession
from backend_app.services import ai_bridge, session_analysis

router = APIRouter()

class ReportResponse(BaseModel):
    # --- original contract ---
    session_id: int
    overall_score: float
    strengths: List[str]
    areas_for_improvement: List[str]
    ai_feedback: str
    # --- additive real-analysis detail ---
    grade: str = "N/A"
    job_role: Optional[str] = None
    persona: Optional[str] = None
    interview_type: Optional[str] = None
    eye_contact_score: float = 0.0
    eye_contact_band: str = "Not measured"
    head_stability_score: Optional[float] = None
    facial_engagement_score: Optional[float] = None
    composure_score: Optional[float] = None
    vision_score: Optional[float] = None
    vision_band: str = "Not measured"
    score_breakdown: dict = {}
    # Five radar axes (content/vision/audio/structure/confidence); null = not measured.
    radar: Optional[dict] = None
    posture_score: float = 0.0
    head_pose_forward_ratio: float = 0.0
    vision_warning: bool = False
    # Machine-readable reason the vision score is absent, plus the frame accounting behind
    # it. Surfaced so the report can say WHY instead of showing a bare zero.
    vision_error: Optional[str] = None
    frames_total: Optional[int] = None
    frames_with_face: Optional[int] = None
    confidence_score: float = 0.0
    answer_quality_score: float = 0.0
    content_quality_score: Optional[float] = None
    star_rating: Optional[str] = None
    filler_word_count: int = 0
    speaking_pace: float = 0.0
    total_words: int = 0
    duration: int = 0
    answer_count: int = 0
    relevance_notes: List[str] = []
    analysis_status: str = "pending"
    analyzed_at: Optional[str] = None
    answers: List[dict] = []


def _needs_analysis(session: InterviewSession) -> bool:
    if session.analysis_status == "done" and (session.overall_score or 0) > 0:
        return False
    # A genuine zero is possible (silent candidate), so also look at whether anything
    # has actually been computed for this session.
    return not (
        (session.content_quality_score is not None)
        or (session.eye_contact_score or 0) > 0
        or (session.total_words or 0) > 0
    )


def _build_report(session: InterviewSession, answers: list, payload: dict) -> ReportResponse:
    return ReportResponse(
        session_id=session.id,
        overall_score=float(session.overall_score or 0.0),
        strengths=list(session.strengths or []),
        areas_for_improvement=list(session.areas_for_improvement or []),
        ai_feedback=session.ai_feedback or "Analysis pending...",
        grade=payload.get("grade") or ai_bridge.letter_grade(float(session.overall_score or 0.0)),
        job_role=session.job_role,
        persona=session.persona,
        interview_type=session.interview_type,
        eye_contact_score=float(session.eye_contact_score or 0.0),
        eye_contact_band=payload.get("eye_contact_band") or "Not measured",
        head_stability_score=session.head_stability_score,
        facial_engagement_score=session.facial_engagement_score,
        composure_score=session.composure_score,
        vision_score=session.vision_score,
        vision_band=payload.get("vision_band") or "Not measured",
        score_breakdown=payload.get("score_breakdown") or {},
        radar=payload.get("radar"),
        posture_score=float(session.posture_score or 0.0),
        head_pose_forward_ratio=float(session.head_pose_forward_ratio or 0.0),
        vision_warning=bool(session.vision_warning),
        vision_error=payload.get("vision_error"),
        frames_total=payload.get("frames_total"),
        frames_with_face=payload.get("frames_with_face"),
        confidence_score=float(session.confidence_score or 0.0),
        answer_quality_score=float(session.answer_quality_score or 0.0),
        content_quality_score=session.content_quality_score,
        star_rating=session.star_rating,
        filler_word_count=int(session.filler_word_count or 0),
        speaking_pace=float(session.speaking_pace or 0.0),
        total_words=int(session.total_words or 0),
        duration=int(session.duration or 0),
        answer_count=len(answers),
        relevance_notes=list(payload.get("relevance_notes") or []),
        analysis_status=session.analysis_status or "pending",
        analyzed_at=session.analyzed_at.isoformat() if session.analyzed_at else None,
        answers=[session_analysis.serialize_answer(answer) for answer in answers],
    )


@router.get("/{session_id}", response_model=ReportResponse)
async def get_report(
    session_id: int,
    auto_analyze: bool = Query(default=True, description="Run the AI pipeline if needed"),
    run_content: bool = Query(default=True),
    force: bool = Query(default=False),
    db: Session = Depends(get_db),
):
    """
    Get detailed report for an interview session (real metrics, on-demand analysis).
    """
    session = db.query(InterviewSession).filter(
        InterviewSession.id == session_id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    answers = session_analysis.get_answers(db, session_id)

    if force:
        payload = await session_analysis.analyze_session(db, session, force=True, run_content=run_content)
        answers = session_analysis.get_answers(db, session_id)
    elif auto_analyze and _needs_analysis(session) and answers:
        payload = await session_analysis.analyze_session(db, session, force=False, run_content=run_content)
        answers = session_analysis.get_answers(db, session_id)
    else:
        payload = session_analysis.stored_payload(session, answers)

    return _build_report(session, answers, payload)


@router.get("/{session_id}/pdf")
async def download_report_pdf(session_id: int, db: Session = Depends(get_db)):
    """
    Download report as PDF
    """
    session = db.query(InterviewSession).filter(
        InterviewSession.id == session_id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    # TODO: Generate PDF report
    # For now, return placeholder

    raise HTTPException(status_code=501, detail="PDF generation not yet implemented")


@router.get("/progress/summary")
async def get_progress_summary(db: Session = Depends(get_db)):
    """
    Get overall progress summary across all sessions
    """
    sessions = db.query(InterviewSession)\
        .filter(InterviewSession.is_completed == True)\
        .filter(InterviewSession.is_deleted == False)\
        .all()

    if not sessions:
        return {
            "total_sessions": 0,
            "average_score": 0.0,
            "improvement": 0.0,
            "latest_score": 0.0,
            "best_score": 0.0,
            "total_questions_answered": 0,
        }

    total_sessions = len(sessions)
    scores = [float(s.overall_score or 0.0) for s in sessions]
    average_score = sum(scores) / total_sessions

    # ``sessions`` is ordered newest-first (created_at desc).
    first_score = scores[-1]
    latest_score = scores[0]
    improvement = latest_score - first_score

    return {
        "total_sessions": total_sessions,
        "average_score": round(average_score, 2),
        "improvement": round(improvement, 2),
        "latest_score": round(latest_score, 2),
        "best_score": round(max(scores), 2),
        "total_questions_answered": int(sum(s.answer_count or 0 for s in sessions)),
    }


@router.get("/analytics/overview")
async def get_analytics_overview(db: Session = Depends(get_db)):
    """Aggregated telemetry for the Command Dashboard (trajectory, radar, weaknesses)."""
    sessions = (
        db.query(InterviewSession)
        .filter(InterviewSession.is_deleted == False)  # noqa: E712
        .order_by(InterviewSession.created_at.asc())
        .all()
    )

    completed = [s for s in sessions if s.is_completed]
    scored = [s for s in completed if (s.overall_score or 0) > 0]

    def _avg(values: list[float]) -> float | None:
        clean = [float(v) for v in values if v is not None and float(v) > 0]
        return round(sum(clean) / len(clean), 1) if clean else None

    trajectory = [
        {
            "session_id": s.id,
            "label": f"#{s.id}",
            "date": s.created_at.isoformat() if s.created_at else None,
            "role": s.job_role or s.interview_type or "Interview",
            "interview_type": s.interview_type or "general",
            "overall": round(float(s.overall_score or 0.0), 1),
            "content": round(float(s.content_quality_score or 0.0), 1)
            if s.content_quality_score is not None
            else None,
            "vision": round(float(s.vision_score or s.eye_contact_score or 0.0), 1)
            if (s.vision_score or s.eye_contact_score)
            else None,
            "confidence": round(float(s.confidence_score or 0.0), 1)
            if s.confidence_score
            else None,
            "wpm": round(float(s.speaking_pace or 0.0), 1),
        }
        for s in scored[-24:]
    ]

    radar_avg = {
        "content": _avg([s.content_quality_score for s in scored if s.content_quality_score is not None]),
        "vision": _avg([s.vision_score or s.eye_contact_score for s in scored]),
        "audio": _avg([
            s.confidence_score
            for s in scored
            if s.confidence_score is not None
        ]),
        "structure": _avg([
            (float(s.star_ratio) * 100.0)
            if s.star_ratio is not None
            else (ai_bridge.STAR_RATIO.get((s.star_rating or "").lower()) * 100.0
                  if (s.star_rating or "").lower() in ai_bridge.STAR_RATIO else None)
            for s in scored
        ]),
        "confidence": _avg([s.confidence_score for s in scored]),
    }

    improvement_counter: Counter[str] = Counter()
    strength_counter: Counter[str] = Counter()
    for s in completed:
        for item in (s.areas_for_improvement or []):
            text = str(item).strip()
            if text:
                improvement_counter[text] += 1
        for item in (s.strengths or []):
            text = str(item).strip()
            if text:
                strength_counter[text] += 1

    overall_scores = [float(s.overall_score or 0.0) for s in scored]
    recent_slice = overall_scores[-3:]
    readiness = round(sum(recent_slice) / len(recent_slice), 1) if recent_slice else 0.0
    improvement = (
        round(overall_scores[-1] - overall_scores[0], 1) if len(overall_scores) >= 2 else 0.0
    )

    return {
        "total_sessions": len(sessions),
        "completed_sessions": len(completed),
        "scored_sessions": len(scored),
        "average_score": round(sum(overall_scores) / len(overall_scores), 1)
        if overall_scores
        else 0.0,
        "best_score": round(max(overall_scores), 1) if overall_scores else 0.0,
        "latest_score": round(overall_scores[-1], 1) if overall_scores else 0.0,
        "improvement": improvement,
        "readiness_index": readiness,
        "total_duration_minutes": round(
            sum(int(s.duration or 0) for s in sessions) / 60.0, 1
        ),
        "avg_eye_contact": _avg([s.eye_contact_score for s in scored]) or 0.0,
        "avg_wpm": _avg([s.speaking_pace for s in scored]) or 0.0,
        "total_fillers": int(sum(int(s.filler_word_count or 0) for s in sessions)),
        "trajectory": trajectory,
        "radar_average": radar_avg,
        "top_improvements": [
            {"text": text, "count": count} for text, count in improvement_counter.most_common(5)
        ],
        "top_strengths": [
            {"text": text, "count": count} for text, count in strength_counter.most_common(5)
        ],
    }


class CoachRewriteRequest(BaseModel):
    question_text: str = Field(..., min_length=1, max_length=2000)
    transcript: str = Field(default="", max_length=20000)
    language: Optional[str] = None


@router.post("/{session_id}/coach-rewrite")
async def coach_rewrite(
    session_id: int,
    payload: CoachRewriteRequest,
    db: Session = Depends(get_db),
):
    """Generate a 95+ STAR ideal answer rewrite & upgrade breakdown for one question."""
    session = db.query(InterviewSession).filter(
        InterviewSession.id == session_id
    ).first()
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    lang = payload.language or session.language or "en"
    result = await asyncio.to_thread(
        ai_bridge.generate_ideal_answer_rewrite,
        question_text=payload.question_text,
        transcript=payload.transcript,
        job_role=session.job_role,
        language=lang,
    )
    return result