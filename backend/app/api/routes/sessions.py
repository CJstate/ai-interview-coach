"""Session routes (SRS Features 4.1, 4.5; FR-6, FR-21, FR-29, FR-30, FR-31).

Thin handlers (NFR-16) delegating to ``session_service``. The post-answer recording,
upload, and analysis endpoints are added in later milestones.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_db
from app.models.enums import SessionStatus
from app.schemas.session import SessionCreate, SessionRead, SessionSummary
from app.services import session_service

router = APIRouter(prefix="/api/sessions", tags=["sessions"])


@router.post("", response_model=SessionRead, status_code=status.HTTP_201_CREATED)
async def create_session(
    payload: SessionCreate,
    db: AsyncSession = Depends(get_db),
) -> SessionRead:
    """Start a Session and create one pending Answer stub per question (FR-6)."""
    return await session_service.create_session(db, payload)


@router.get("", response_model=list[SessionSummary])
async def list_sessions(
    status: SessionStatus | None = None,
    db: AsyncSession = Depends(get_db),
) -> list[SessionSummary]:
    """List Session summaries, newest first (FR-29)."""
    return await session_service.list_sessions(db, status=status)


@router.get("/{session_id}", response_model=SessionRead)
async def get_session(
    session_id: int,
    db: AsyncSession = Depends(get_db),
) -> SessionRead:
    """Fetch a Session and its ordered Answers (FR-30; 404 if absent)."""
    return await session_service.get_session(db, session_id)


@router.delete("/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_session(
    session_id: int,
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Delete a Session and cascade to its Answers and video clips (FR-21, FR-31)."""
    await session_service.delete_session(db, session_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
