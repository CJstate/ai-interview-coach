"""Question Bank routes (SRS Feature 4.6; FR-34, FR-35, FR-36).

Thin handlers (NFR-16): validation via Pydantic, logic delegated to
``question_service``.
"""

from __future__ import annotations

from collections.abc import Sequence

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_db
from app.models.enums import Difficulty, QuestionCategory
from app.schemas.question import QuestionCreate, QuestionRead
from app.services import question_service

router = APIRouter(prefix="/api/questions", tags=["questions"])


@router.get("", response_model=list[QuestionRead])
async def list_questions(
    category: QuestionCategory | None = None,
    difficulty: Difficulty | None = None,
    custom: bool | None = None,
    db: AsyncSession = Depends(get_db),
) -> Sequence:
    """List questions, optionally filtered (FR-34)."""
    return await question_service.list_questions(
        db, category=category, difficulty=difficulty, custom=custom
    )


@router.post("", response_model=QuestionRead, status_code=status.HTTP_201_CREATED)
async def create_question(
    payload: QuestionCreate,
    db: AsyncSession = Depends(get_db),
) -> QuestionRead:
    """Add a custom question (FR-35)."""
    return await question_service.create_custom_question(db, payload)


@router.delete("/{question_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_question(
    question_id: int,
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Delete a custom, unreferenced question (FR-36)."""
    await question_service.delete_custom_question(db, question_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
