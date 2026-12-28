"""
Additive SQLite schema migration for ``backend_app``.

SQLite's ``CREATE TABLE IF NOT EXISTS`` silently skips tables that already exist, so
adding columns to ``backend_app.database.models`` would never reach an existing
``interview_coach.db``. This module inspects the live schema with ``PRAGMA table_info``
and issues ``ALTER TABLE ... ADD COLUMN`` for anything missing.

It is intentionally dependency-free and idempotent: safe to run on every startup.
"""

from sqlalchemy import inspect, text

from backend_app.database.database import engine
from backend_app.database.models import (
    NEW_ANSWER_COLUMNS,
    NEW_SESSION_COLUMNS,
    InterviewAnswer,
    InterviewSession,
)

# table name -> {column name: DDL type}
_EXPECTED_COLUMNS = {
    InterviewSession.__tablename__: NEW_SESSION_COLUMNS,
    InterviewAnswer.__tablename__: NEW_ANSWER_COLUMNS,
}


def _existing_columns(connection, table: str) -> set[str]:
    rows = connection.execute(text(f'PRAGMA table_info("{table}")')).fetchall()
    return {row[1] for row in rows}


def run_lightweight_migrations(engine_override=None) -> dict[str, list[str]]:
    """Add any columns declared in ``models.py`` that the SQLite file lacks.

    Returns a ``{table: [added_columns]}`` report (empty values mean "already current").
    """
    target_engine = engine_override or engine
    report: dict[str, list[str]] = {}
    inspector = inspect(target_engine)
    existing_tables = set(inspector.get_table_names())

    with target_engine.begin() as connection:
        for table, desired in _EXPECTED_COLUMNS.items():
            report[table] = []
            if table not in existing_tables:
                continue  # create_all will build it complete
            present = _existing_columns(connection, table)
            for column, ddl_type in desired.items():
                if column in present:
                    continue
                try:
                    connection.execute(
                        text(f'ALTER TABLE "{table}" ADD COLUMN "{column}" {ddl_type}')
                    )
                    report[table].append(column)
                except Exception:  # pragma: no cover - never break startup
                    pass

        # Indexes the new query paths rely on (cheap, idempotent).
        for statement in (
            'CREATE INDEX IF NOT EXISTS ix_answers_session ON "interview_answers" (session_id)',
            'CREATE INDEX IF NOT EXISTS ix_answers_question ON "interview_answers" (question_id)',
        ):
            try:
                connection.execute(text(statement))
            except Exception:  # pragma: no cover
                pass

    return report