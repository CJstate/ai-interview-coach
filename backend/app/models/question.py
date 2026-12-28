"""Question ORM model (SRS Appendix B; FR-33, FR-34, FR-35, FR-36).

Questions come from a pre-loaded seed bank (``custom = False``, read-only to the
Practitioner per BR-3) plus user-added custom questions (``custom = True``).
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import Boolean, DateTime, Enum, Text, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import Base
from app.models.enums import Difficulty, QuestionCategory

if TYPE_CHECKING:
    from app.models.answer import InterviewAnswer


class Question(Base):
    __tablename__ = "questions"

    id: Mapped[int] = mapped_column(primary_key=True)

    text: Mapped[str] = mapped_column(Text, nullable=False)
    category: Mapped[QuestionCategory] = mapped_column(
        Enum(QuestionCategory, native_enum=False, validate_strings=True), nullable=False
    )
    difficulty: Mapped[Difficulty] = mapped_column(
        Enum(Difficulty, native_enum=False, validate_strings=True), nullable=False
    )

    # False for seed questions (not deletable by the Practitioner), True for custom.
    custom: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    # Answers referencing this question. RESTRICT-style deletion is enforced in the
    # service layer (FR-36): a custom question referenced by any Answer cannot be
    # deleted. No cascade here on purpose.
    answers: Mapped[list["InterviewAnswer"]] = relationship(
        back_populates="question",
    )

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return (
            f"<Question id={self.id} category={self.category} "
            f"difficulty={self.difficulty} custom={self.custom}>"
        )
