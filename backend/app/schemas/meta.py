"""Metadata schemas — enum option lists for the UI (supports UI-2, UI-6)."""

from __future__ import annotations

from pydantic import BaseModel

from app.models.enums import Persona


class EnumOption(BaseModel):
    """A selectable enum value plus a human-readable label."""

    value: str
    label: str


class PersonaOption(BaseModel):
    """Persona choice for Session Setup (FR-3)."""

    value: Persona
    label: str
    description: str


class MetaResponse(BaseModel):
    """Option lists the frontend needs to render setup/filter controls."""

    personas: list[PersonaOption]
    categories: list[EnumOption]
    difficulties: list[EnumOption]
