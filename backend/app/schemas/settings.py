"""Settings schemas (SRS UI-5, FR-37..40, FR-44)."""

from __future__ import annotations

from pydantic import BaseModel, Field


class ApiKeyUpdate(BaseModel):
    """Payload to save the BYOK Anthropic API key (FR-37)."""

    api_key: str = Field(min_length=1, max_length=500)


class SettingsRead(BaseModel):
    """Settings view — never includes the raw key (NFR-11)."""

    api_key_present: bool
    api_key_valid_format: bool
    api_key_masked: str | None
    content_model: str
    whisper_model: str
