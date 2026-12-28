"""Settings routes — BYOK key management (SRS UI-5, FR-37..40).

The raw key is write-only: it is accepted on PUT but never returned (NFR-11). GET
reports presence, format validity, and a masked representation only.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.session import get_db
from app.schemas.settings import ApiKeyUpdate, SettingsRead
from app.services import app_config_service

router = APIRouter(prefix="/api/settings", tags=["settings"])


async def _build_settings_read(db: AsyncSession) -> SettingsRead:
    key = await app_config_service.get_api_key(db)
    return SettingsRead(
        api_key_present=key is not None,
        api_key_valid_format=app_config_service.is_valid_format(key),
        api_key_masked=app_config_service.mask_key(key) if key else None,
        content_model=settings.content_model,
        whisper_model=settings.whisper_model,
    )


@router.get("", response_model=SettingsRead)
async def get_settings(db: AsyncSession = Depends(get_db)) -> SettingsRead:
    """Return current settings and BYOK key status (FR-39, FR-44)."""
    return await _build_settings_read(db)


@router.put("/api-key", response_model=SettingsRead)
async def save_api_key(
    payload: ApiKeyUpdate,
    db: AsyncSession = Depends(get_db),
) -> SettingsRead:
    """Save/replace the Anthropic API key locally (FR-37, FR-38)."""
    await app_config_service.set_api_key(db, payload.api_key.strip())
    return await _build_settings_read(db)


@router.delete("/api-key", response_model=SettingsRead)
async def clear_api_key(db: AsyncSession = Depends(get_db)) -> SettingsRead:
    """Remove the stored key; content analysis is disabled afterwards (FR-40)."""
    await app_config_service.clear_api_key(db)
    return await _build_settings_read(db)
