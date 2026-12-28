"""Pydantic v2 request/response schemas (SRS SI-6, NFR-13).

API boundary models, kept separate from ORM models. Read models enable
``from_attributes`` so ORM instances serialise directly.
"""

from app.schemas.meta import EnumOption, MetaResponse, PersonaOption
from app.schemas.question import QuestionCreate, QuestionRead
from app.schemas.session import (
    AnswerRead,
    SessionCreate,
    SessionRead,
    SessionSummary,
)

__all__ = [
    "EnumOption",
    "MetaResponse",
    "PersonaOption",
    "QuestionCreate",
    "QuestionRead",
    "AnswerRead",
    "SessionCreate",
    "SessionRead",
    "SessionSummary",
]
