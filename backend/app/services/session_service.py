"""Session lifecycle business logic (SRS Features 4.1, 4.5; FR-6, FR-21, FR-29).

Creating a Session also creates the ordered list of ``pending`` Answer stubs, one per
selected Question (FR-6). Deleting a Session cascades to its Answers (DB-level
ON DELETE CASCADE) and removes the associated video files from disk (FR-21, BR-4).
"""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.errors import NotFoundError
from app.logging_config import get_logger
from app.models.answer import InterviewAnswer
from app.models.enums import AnswerStatus, SessionStatus
from app.models.session import InterviewSession
from app.schemas.session import SessionCreate, SessionSummary
from app.services import question_service

logger = get_logger(__name__)


async def _load_session(db: AsyncSession, session_id: int) -> InterviewSession:
    """Load a Session with its Answers (and each Answer's Question) eagerly.

    Eager loading is required because lazy relationship access is not permitted under
    the async engine.
    """
    stmt = (
        select(InterviewSession)
        .where(InterviewSession.id == session_id)
        .options(
            selectinload(InterviewSession.answers).selectinload(InterviewAnswer.question)
        )
    )
    session = await db.scalar(stmt)
    if session is None:
        raise NotFoundError(f"Session {session_id} not found")
    return session


async def create_session(db: AsyncSession, data: SessionCreate) -> InterviewSession:
    """Create an in-progress Session plus one pending Answer stub per question (FR-6)."""
    # Validate every selected question exists before creating anything (FR-6).
    await question_service.resolve_questions(db, data.question_ids)

    session = InterviewSession(
        target_role=data.target_role,
        persona=data.persona,
        status=SessionStatus.in_progress,
    )
    for index, question_id in enumerate(data.question_ids):
        session.answers.append(
            InterviewAnswer(
                question_id=question_id,
                order_index=index,
                status=AnswerStatus.pending,
            )
        )
    db.add(session)
    await db.commit()
    logger.info(
        "Created session id=%s role=%r persona=%s questions=%d",
        session.id,
        data.target_role,
        data.persona.value,
        len(data.question_ids),
    )
    return await _load_session(db, session.id)


async def get_session(db: AsyncSession, session_id: int) -> InterviewSession:
    """Return a Session with its ordered Answers (404 if absent)."""
    return await _load_session(db, session_id)


async def list_sessions(
    db: AsyncSession, *, status: SessionStatus | None = None
) -> list[SessionSummary]:
    """Return Session summaries newest-first, optionally filtered by status (FR-29)."""
    stmt = (
        select(InterviewSession, func.count(InterviewAnswer.id))
        .outerjoin(InterviewAnswer, InterviewAnswer.session_id == InterviewSession.id)
        .group_by(InterviewSession.id)
        .order_by(InterviewSession.created_at.desc())
    )
    if status is not None:
        stmt = stmt.where(InterviewSession.status == status)

    rows = (await db.execute(stmt)).all()
    return [
        SessionSummary(
            id=session.id,
            status=session.status,
            target_role=session.target_role,
            persona=session.persona,
            created_at=session.created_at,
            completed_at=session.completed_at,
            question_count=count,
        )
        for session, count in rows
    ]


async def delete_session(db: AsyncSession, session_id: int) -> None:
    """Delete a Session, its Answers (DB cascade), and their video clips (FR-21, BR-4)."""
    session = await _load_session(db, session_id)
    video_paths = [a.video_path for a in session.answers if a.video_path]

    await db.delete(session)
    await db.commit()

    # Remove orphaned clip files only after the DB delete commits successfully.
    for path in video_paths:
        _safe_unlink(path)


def _safe_unlink(path: str) -> None:
    """Best-effort file deletion; failures are logged, never raised (FR-21)."""
    try:
        Path(path).unlink(missing_ok=True)
    except OSError as exc:  # pragma: no cover - filesystem edge cases
        logger.warning("Could not delete video file %s: %s", path, exc)
