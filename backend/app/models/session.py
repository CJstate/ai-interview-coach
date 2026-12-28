"""InterviewSession ORM model (SRS Appendix B.1; FR-6, FR-14, FR-21).

A Session is a complete interview practice run. It stores only metadata and
lifecycle state; aggregate scores are *computed* from its Answers at report time
(FR-23) rather than denormalised here.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import DateTime, Enum, String, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import Base
from app.models.enums import Persona, SessionStatus

if TYPE_CHECKING:
    from app.models.answer import InterviewAnswer


class InterviewSession(Base):
    __tablename__ = "interview_sessions"

    id: Mapped[int] = mapped_column(primary_key=True)

    # Lifecycle
    status: Mapped[SessionStatus] = mapped_column(
        Enum(SessionStatus, native_enum=False, validate_strings=True),
        default=SessionStatus.in_progress,
        nullable=False,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    completed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # Setup configuration (FR-2, FR-3)
    target_role: Mapped[str] = mapped_column(String, nullable=False)
    persona: Mapped[Persona] = mapped_column(
        Enum(Persona, native_enum=False, validate_strings=True), nullable=False
    )

    # One-to-many; deleting a Session cascades to its Answers (FR-21, BR-4).
    answers: Mapped[list["InterviewAnswer"]] = relationship(
        back_populates="session",
        cascade="all, delete-orphan",
        order_by="InterviewAnswer.order_index",
        passive_deletes=True,
    )

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return (
            f"<InterviewSession id={self.id} role={self.target_role!r} "
            f"persona={self.persona} status={self.status}>"
        )
