"""AppConfig ORM model — local key/value store (SRS FR-38, NFR-11).

Holds single-user application settings, most importantly the BYOK Anthropic API
key. The key is stored locally only and must never be returned in API responses or
written to logs (NFR-11). Service code is responsible for masking on read.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base

# Well-known configuration keys (avoid magic strings at call sites).
KEY_ANTHROPIC_API_KEY = "anthropic_api_key"


class AppConfig(Base):
    __tablename__ = "app_config"

    key: Mapped[str] = mapped_column(String, primary_key=True)
    value: Mapped[str | None] = mapped_column(Text, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        # Never include the value in repr (could be a secret).
        return f"<AppConfig key={self.key!r}>"
