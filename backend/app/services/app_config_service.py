"""Local application configuration / BYOK key management (SRS FR-37..40, NFR-11).

The Anthropic API key is stored in the ``app_config`` table and is never returned in
plain text by the API — callers receive a masked representation only.
"""

from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from app.models.app_config import KEY_ANTHROPIC_API_KEY, AppConfig

_VALID_PREFIXES = ("nvapi-", "sk-ant-")

def is_valid_format(key: str | None) -> bool:
    """Return True if the key matches an accepted prefix (NVIDIA nvapi- or Anthropic sk-ant-)."""
    return bool(key) and key.startswith(_VALID_PREFIXES)


def mask_key(key: str) -> str:
    """Mask a key for display, revealing only the prefix and last 4 chars (NFR-11)."""
    if len(key) <= 11:
        return "•" * len(key)
    return f"{key[:7]}{'•' * 8}{key[-4:]}"


async def get_api_key(db: AsyncSession) -> str | None:
    """Return the stored BYOK key, or None if unset."""
    row = await db.get(AppConfig, KEY_ANTHROPIC_API_KEY)
    return row.value if row else None


async def set_api_key(db: AsyncSession, api_key: str) -> None:
    """Store (or replace) the BYOK key locally (FR-37, FR-38)."""
    row = await db.get(AppConfig, KEY_ANTHROPIC_API_KEY)
    if row is None:
        db.add(AppConfig(key=KEY_ANTHROPIC_API_KEY, value=api_key))
    else:
        row.value = api_key
    await db.commit()


async def clear_api_key(db: AsyncSession) -> None:
    """Remove the stored BYOK key; content analysis is disabled afterwards (FR-40)."""
    row = await db.get(AppConfig, KEY_ANTHROPIC_API_KEY)
    if row is not None:
        await db.delete(row)
        await db.commit()
