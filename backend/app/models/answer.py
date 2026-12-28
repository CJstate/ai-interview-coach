"""InterviewAnswer ORM model (SRS Appendix B; Features 4.2-4.4).

A single recorded response to one Question within a Session. Holds the raw clip
reference plus every metric produced by the post-answer analysis pipeline
(Feature 4.3). Results are written *incrementally* per stage (NFR-8), so individual
metric columns are nullable until their stage completes.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import (
    DateTime,
    Enum,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import Base
from app.models.enums import AnswerStatus, StarRating

if TYPE_CHECKING:
    from app.models.question import Question
    from app.models.session import InterviewSession


class InterviewAnswer(Base):
    __tablename__ = "interview_answers"

    id: Mapped[int] = mapped_column(primary_key=True)

    # --- Real foreign-key relationships (continuation note: replace integer FKs) ---
    session_id: Mapped[int] = mapped_column(
        ForeignKey("interview_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    question_id: Mapped[int] = mapped_column(
        ForeignKey("questions.id"), nullable=False, index=True
    )

    # Position of this answer within its Session's ordered question list (FR-6).
    order_index: Mapped[int] = mapped_column(Integer, nullable=False)

    status: Mapped[AnswerStatus] = mapped_column(
        Enum(AnswerStatus, native_enum=False, validate_strings=True),
        default=AnswerStatus.pending,
        nullable=False,
    )

    # --- Raw recording (FR-15) ---
    video_path: Mapped[str | None] = mapped_column(String, nullable=True)
    duration_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)

    # --- Body-language metrics (FR-17). Null when no face detected (vision_warning). ---
    eye_contact_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    head_pose_forward_ratio: Mapped[float | None] = mapped_column(Float, nullable=True)
    vision_warning: Mapped[bool] = mapped_column(default=False, nullable=False)

    # --- Speech transcription + metrics (FR-18, FR-19) ---
    transcript: Mapped[str | None] = mapped_column(Text, nullable=True)
    speaking_pace_wpm: Mapped[float | None] = mapped_column(Float, nullable=True)
    speech_duration_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    filler_word_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    word_count: Mapped[int | None] = mapped_column(Integer, nullable=True)

    # --- Content-quality analysis (FR-20, BYOK/optional) ---
    content_quality_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    star_rating: Mapped[StarRating | None] = mapped_column(
        Enum(StarRating, native_enum=False, validate_strings=True), nullable=True
    )
    content_relevance: Mapped[str | None] = mapped_column(Text, nullable=True)
    content_feedback: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Reason the optional content stage was skipped/failed (4.8); distinct from a hard
    # pipeline failure recorded in ``analysis_error``.
    content_error: Mapped[str | None] = mapped_column(Text, nullable=True)

    # --- Pipeline bookkeeping ---
    analysis_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    analyzed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # --- Relationships ---
    session: Mapped["InterviewSession"] = relationship(back_populates="answers")
    question: Mapped["Question"] = relationship(back_populates="answers")

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return (
            f"<InterviewAnswer id={self.id} session_id={self.session_id} "
            f"order={self.order_index} status={self.status}>"
        )
