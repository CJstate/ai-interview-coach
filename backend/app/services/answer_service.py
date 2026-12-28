"""Answer recording/upload business logic (SRS Features 4.2, 4.3; FR-12, FR-13, FR-14).

Handles clip upload registration, skipping, and automatic Session completion. The
heavy analysis work is delegated to ``analysis_pipeline`` (launched by the route);
this module only manages persistence and state transitions (NFR-16).
"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import UploadFile
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.errors import ConflictError, NotFoundError
from app.logging_config import get_logger
from app.models.answer import InterviewAnswer
from app.models.enums import AnswerStatus, SessionStatus
from app.models.session import InterviewSession
from app.services import storage_service

logger = get_logger(__name__)


async def _load_answer(db: AsyncSession, answer_id: int) -> InterviewAnswer:
    """Load an Answer with its Question eagerly (async-safe)."""
    stmt = (
        select(InterviewAnswer)
        .where(InterviewAnswer.id == answer_id)
        .options(selectinload(InterviewAnswer.question))
    )
    answer = await db.scalar(stmt)
    if answer is None:
        raise NotFoundError(f"Answer {answer_id} not found")
    return answer


async def get_answer(db: AsyncSession, answer_id: int) -> InterviewAnswer:
    """Return a single Answer (used to poll analysis results)."""
    return await _load_answer(db, answer_id)


async def register_upload(
    db: AsyncSession, answer_id: int, upload: UploadFile
) -> InterviewAnswer:
    """Persist an uploaded clip and mark the Answer as analyzing (FR-13).

    The analysis pipeline itself is launched by the caller (route) so this stays a
    pure persistence operation.
    """
    answer = await _load_answer(db, answer_id)
    if answer.status != AnswerStatus.pending:
        raise ConflictError(
            f"Answer {answer_id} is '{answer.status.value}'; only pending answers accept an upload"
        )

    destination, _size = await storage_service.save_clip(answer_id, upload)
    answer.video_path = str(destination)
    answer.status = AnswerStatus.analyzing
    await db.commit()

    await _complete_session_if_done(db, answer.session_id)
    return await _load_answer(db, answer_id)


async def skip_answer(db: AsyncSession, answer_id: int) -> InterviewAnswer:
    """Mark an Answer as skipped and exclude it from scoring (FR-12, FR-27)."""
    answer = await _load_answer(db, answer_id)
    if answer.status != AnswerStatus.pending:
        raise ConflictError(
            f"Answer {answer_id} is '{answer.status.value}' and can no longer be skipped"
        )
    answer.status = AnswerStatus.skipped
    await db.commit()

    await _complete_session_if_done(db, answer.session_id)
    return await _load_answer(db, answer_id)


async def _complete_session_if_done(db: AsyncSession, session_id: int) -> None:
    """Complete the Session once no Answer is still pending (FR-14).

    An uploaded answer is 'submitted' (status analyzing) even while its pipeline runs
    in the background; the Session may complete while analysis is still in flight, and
    the report fills in as results arrive (NFR-3, 4.4.2).
    """
    pending = await db.scalar(
        select(func.count())
        .select_from(InterviewAnswer)
        .where(
            InterviewAnswer.session_id == session_id,
            InterviewAnswer.status == AnswerStatus.pending,
        )
    )
    if pending:
        return

    session = await db.get(InterviewSession, session_id)
    if session is not None and session.status != SessionStatus.completed:
        session.status = SessionStatus.completed
        session.completed_at = datetime.now(timezone.utc)
        await db.commit()
        logger.info("Session %s completed", session_id)
