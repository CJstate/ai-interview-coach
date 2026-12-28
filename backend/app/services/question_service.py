"""Question-bank business logic (SRS Feature 4.6; FR-34, FR-35, FR-36).

Pure data operations over the ORM; raises typed ``AppError`` subclasses for
business-rule violations so route handlers stay thin (NFR-16) and return structured
errors (FR-43).
"""

from __future__ import annotations

from collections.abc import Sequence

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.errors import ConflictError, NotFoundError, ValidationError
from app.models.answer import InterviewAnswer
from app.models.enums import Difficulty, QuestionCategory
from app.models.question import Question
from app.schemas.question import QuestionCreate


async def list_questions(
    db: AsyncSession,
    *,
    category: QuestionCategory | None = None,
    difficulty: Difficulty | None = None,
    custom: bool | None = None,
) -> Sequence[Question]:
    """Return questions, optionally filtered by category/difficulty/custom (FR-34)."""
    stmt = select(Question)
    if category is not None:
        stmt = stmt.where(Question.category == category)
    if difficulty is not None:
        stmt = stmt.where(Question.difficulty == difficulty)
    if custom is not None:
        stmt = stmt.where(Question.custom == custom)
    stmt = stmt.order_by(Question.id)
    return (await db.scalars(stmt)).all()


async def create_custom_question(db: AsyncSession, data: QuestionCreate) -> Question:
    """Create a user-added custom question (FR-35)."""
    question = Question(
        text=data.text,
        category=data.category,
        difficulty=data.difficulty,
        custom=True,
    )
    db.add(question)
    await db.commit()
    await db.refresh(question)
    return question


async def delete_custom_question(db: AsyncSession, question_id: int) -> None:
    """Delete a custom question that is not referenced by any Answer (FR-36, BR-3).

    Raises ``NotFoundError`` if absent, ``ConflictError`` if it is a seed question or
    is referenced by an existing Answer.
    """
    question = await db.get(Question, question_id)
    if question is None:
        raise NotFoundError(f"Question {question_id} not found")
    if not question.custom:
        raise ConflictError("Seed questions are read-only and cannot be deleted")

    references = await db.scalar(
        select(func.count())
        .select_from(InterviewAnswer)
        .where(InterviewAnswer.question_id == question_id)
    )
    if references:
        raise ConflictError(
            f"Question is referenced by {references} answer(s) and cannot be deleted"
        )

    await db.delete(question)
    await db.commit()


async def resolve_questions(db: AsyncSession, ids: Sequence[int]) -> list[Question]:
    """Validate that every id exists; return the matching questions (FR-6 setup).

    Raises ``ValidationError`` if any id is unknown.
    """
    unique_ids = list(dict.fromkeys(ids))
    found = (await db.scalars(select(Question).where(Question.id.in_(unique_ids)))).all()
    found_ids = {q.id for q in found}
    missing = [i for i in unique_ids if i not in found_ids]
    if missing:
        raise ValidationError(f"Unknown question id(s): {missing}")
    return list(found)
