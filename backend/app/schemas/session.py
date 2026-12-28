"""Session + Answer schemas (SRS Features 4.1, 4.4; FR-6, FR-23/24)."""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import AnswerStatus, Persona, SessionStatus, StarRating
from app.schemas.question import QuestionRead


class SessionCreate(BaseModel):
    """Payload to start a Session (FR-6).

    ``question_ids`` is the ordered, final list selected during Session Setup (the
    frontend resolves category/difficulty filters and count down to explicit IDs).
    """

    target_role: str = Field(min_length=1, max_length=200)
    persona: Persona
    question_ids: list[int] = Field(min_length=1)


class AnswerRead(BaseModel):
    """Full Answer view, including all pipeline metrics (mostly null until analysed)."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    order_index: int
    status: AnswerStatus
    question: QuestionRead

    video_path: str | None
    duration_seconds: float | None

    # Body language (FR-17)
    eye_contact_score: float | None
    head_pose_forward_ratio: float | None
    vision_warning: bool

    # Speech (FR-18, FR-19)
    transcript: str | None
    speaking_pace_wpm: float | None
    speech_duration_seconds: float | None
    filler_word_count: int | None
    word_count: int | None

    # Content (FR-20)
    content_quality_score: float | None
    star_rating: StarRating | None
    content_relevance: str | None
    content_feedback: str | None
    content_error: str | None

    analysis_error: str | None
    created_at: datetime
    analyzed_at: datetime | None


class SessionRead(BaseModel):
    """Full Session view with its ordered Answers (used by the Session Report)."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    status: SessionStatus
    target_role: str
    persona: Persona
    created_at: datetime
    completed_at: datetime | None
    answers: list[AnswerRead]


class SessionSummary(BaseModel):
    """Lightweight Session row for the Dashboard list (FR-29)."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    status: SessionStatus
    target_role: str
    persona: Persona
    created_at: datetime
    completed_at: datetime | None
    question_count: int
