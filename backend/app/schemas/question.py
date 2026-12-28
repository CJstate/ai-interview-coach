"""Question schemas (SRS FR-34, FR-35)."""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import Difficulty, QuestionCategory


class QuestionCreate(BaseModel):
    """Payload for adding a custom question (FR-35). Always becomes ``custom=True``."""

    text: str = Field(min_length=1, max_length=2000)
    category: QuestionCategory
    difficulty: Difficulty


class QuestionRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    text: str
    category: QuestionCategory
    difficulty: Difficulty
    custom: bool
    created_at: datetime
