"""Async database engine and session factory (SRS SI-5).

Uses SQLAlchemy 2.0's async engine over ``aiosqlite``. ``get_db`` is a FastAPI
dependency that yields a request-scoped ``AsyncSession``.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator

from sqlalchemy import event
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.config import settings

# A single engine for the whole process; SQLite connections are managed by the pool.
engine = create_async_engine(
    settings.database_url,
    echo=settings.sql_echo,
    future=True,
)


@event.listens_for(engine.sync_engine, "connect")
def _enable_sqlite_foreign_keys(dbapi_connection, _connection_record) -> None:
    """Enforce foreign keys on every SQLite connection.

    SQLite disables FK enforcement by default per-connection. Without this, the
    ``ON DELETE CASCADE`` on InterviewAnswer.session_id (FR-21) and the reference
    check behind FR-36 would not be honoured at the database level.
    """
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()

AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autoflush=False,
)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency yielding a request-scoped async session."""
    async with AsyncSessionLocal() as session:
        yield session
