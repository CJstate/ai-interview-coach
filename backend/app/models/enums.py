"""Enumerated value types used across the data model.

Each enum subclasses ``str`` so its members serialise to plain strings in JSON and
are stored as VARCHAR in SQLite. Columns use ``Enum(..., native_enum=False)`` which
persists ``member.value`` and adds a CHECK constraint for integrity.
"""

from __future__ import annotations

import enum


class SessionStatus(str, enum.Enum):
    """Lifecycle state of an interview Session (Glossary; FR-6, FR-14)."""

    in_progress = "in_progress"
    completed = "completed"


class AnswerStatus(str, enum.Enum):
    """Lifecycle state of a single Answer within a Session.

    pending          -> stub created at Session setup, not yet recorded (FR-6)
    analyzing        -> clip uploaded, analysis pipeline running (Feature 4.3)
    analyzed         -> pipeline completed successfully
    skipped          -> Practitioner skipped the question (FR-12)
    analysis_failed  -> a non-optional pipeline stage failed (4.3.2)
    """

    pending = "pending"
    analyzing = "analyzing"
    analyzed = "analyzed"
    skipped = "skipped"
    analysis_failed = "analysis_failed"


class Persona(str, enum.Enum):
    """Interviewer archetype selected during Session setup (FR-3)."""

    friendly = "friendly"
    technical = "technical"
    formal = "formal"


class QuestionCategory(str, enum.Enum):
    """Question category (FR-34)."""

    behavioral = "behavioral"
    technical = "technical"
    situational = "situational"
    leadership = "leadership"


class Difficulty(str, enum.Enum):
    """Question difficulty level (FR-34)."""

    easy = "easy"
    medium = "medium"
    hard = "hard"


class StarRating(str, enum.Enum):
    """STAR-framework adherence rating from content analysis (FR-20)."""

    none = "none"
    partial = "partial"
    full = "full"
