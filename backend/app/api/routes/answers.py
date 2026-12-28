"""Answer routes (SRS Features 4.2, 4.3; FR-12, FR-13, FR-16, CI-2).

Clip upload, skip, polling, and the SSE progress stream. Handlers stay thin (NFR-16):
persistence in ``answer_service``, analysis in ``analysis_pipeline``.
"""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends, File, UploadFile, status
from sqlalchemy.ext.asyncio import AsyncSession
from sse_starlette.sse import EventSourceResponse

from app.db.session import get_db
from app.schemas.session import AnswerRead
from app.services import answer_service
from app.services.analysis_pipeline import launch_pipeline
from app.services.progress import hub

router = APIRouter(prefix="/api/answers", tags=["answers"])


@router.post(
    "/{answer_id}/upload",
    response_model=AnswerRead,
    status_code=status.HTTP_202_ACCEPTED,
)
async def upload_answer(
    answer_id: int,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
) -> AnswerRead:
    """Upload a recorded clip and start its analysis pipeline (FR-13, NFR-3).

    Returns 202 immediately; analysis continues in the background and progress is
    available via the SSE endpoint below.
    """
    answer = await answer_service.register_upload(db, answer_id, file)
    launch_pipeline(answer_id)
    return answer


@router.post("/{answer_id}/skip", response_model=AnswerRead)
async def skip_answer(
    answer_id: int,
    db: AsyncSession = Depends(get_db),
) -> AnswerRead:
    """Skip a question (FR-12)."""
    return await answer_service.skip_answer(db, answer_id)


@router.get("/{answer_id}", response_model=AnswerRead)
async def get_answer(
    answer_id: int,
    db: AsyncSession = Depends(get_db),
) -> AnswerRead:
    """Fetch a single Answer with its current analysis results (poll fallback)."""
    return await answer_service.get_answer(db, answer_id)


@router.get("/{answer_id}/progress")
async def answer_progress(answer_id: int) -> EventSourceResponse:
    """Stream analysis progress as Server-Sent Events (CI-2, FR-16)."""

    async def event_generator():
        async for message in hub.subscribe(answer_id):
            yield {
                "event": str(message["event"]),
                "data": json.dumps(message["data"]),
            }

    return EventSourceResponse(event_generator())
