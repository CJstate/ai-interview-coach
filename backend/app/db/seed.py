"""Question-bank seed data (SRS FR-33, BR-3).

Idempotently inserts the pre-loaded (``custom = False``) question bank. Safe to run
multiple times: it only inserts when the questions table is empty.

Run (from the ``backend/`` directory, after migrations):

    python -m app.db.seed
"""

from __future__ import annotations

import asyncio

from sqlalchemy import func, select

from app.db.session import AsyncSessionLocal
from app.logging_config import configure_logging, get_logger
from app.models.enums import Difficulty, QuestionCategory
from app.models.question import Question

logger = get_logger(__name__)

# (text, category, difficulty). Seed bank kept intentionally small for the foundation;
# exact final count is TBD-1 in the SRS. Expand freely — these are read-only to users.
SEED_QUESTIONS: list[tuple[str, QuestionCategory, Difficulty]] = [
    # Behavioral
    ("Tell me about yourself.", QuestionCategory.behavioral, Difficulty.easy),
    ("Describe a time you faced a significant challenge at work and how you handled it.",
     QuestionCategory.behavioral, Difficulty.medium),
    ("Tell me about a time you failed. What did you learn?",
     QuestionCategory.behavioral, Difficulty.medium),
    ("Give an example of a goal you reached and how you achieved it.",
     QuestionCategory.behavioral, Difficulty.easy),
    ("Describe a situation where you had to work with a difficult teammate.",
     QuestionCategory.behavioral, Difficulty.hard),
    # Situational
    ("How would you prioritise tasks if you had multiple urgent deadlines on the same day?",
     QuestionCategory.situational, Difficulty.medium),
    ("What would you do if you disagreed with your manager's decision?",
     QuestionCategory.situational, Difficulty.medium),
    ("Imagine a project is behind schedule. How would you get it back on track?",
     QuestionCategory.situational, Difficulty.hard),
    # Leadership
    ("Describe a time you led a team through a difficult period.",
     QuestionCategory.leadership, Difficulty.hard),
    ("How do you motivate team members who are underperforming?",
     QuestionCategory.leadership, Difficulty.medium),
    # Technical
    ("Walk me through how you would design a URL-shortening service.",
     QuestionCategory.technical, Difficulty.hard),
    ("Explain a technical concept you know well to a non-technical audience.",
     QuestionCategory.technical, Difficulty.medium),
    ("How do you approach debugging a problem you have never seen before?",
     QuestionCategory.technical, Difficulty.easy),
]


async def seed_questions() -> int:
    """Insert seed questions if none exist. Returns the number inserted."""
    async with AsyncSessionLocal() as session:
        existing = await session.scalar(select(func.count()).select_from(Question))
        if existing:
            logger.info("Question bank already has %d rows; skipping seed.", existing)
            return 0
        session.add_all(
            Question(text=text, category=category, difficulty=difficulty, custom=False)
            for text, category, difficulty in SEED_QUESTIONS
        )
        await session.commit()
        logger.info("Seeded %d questions.", len(SEED_QUESTIONS))
        return len(SEED_QUESTIONS)


def main() -> None:
    configure_logging()
    asyncio.run(seed_questions())


if __name__ == "__main__":
    main()
