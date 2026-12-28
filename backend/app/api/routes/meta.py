"""Metadata route — enum option lists for the frontend (supports UI-2, UI-6)."""

from __future__ import annotations

from fastapi import APIRouter

from app.models.enums import Difficulty, QuestionCategory
from app.personas import PERSONAS
from app.schemas.meta import EnumOption, MetaResponse, PersonaOption

router = APIRouter(prefix="/api", tags=["meta"])


@router.get("/meta", response_model=MetaResponse)
async def get_meta() -> MetaResponse:
    """Return selectable Personas, categories, and difficulties (FR-3, FR-34)."""
    return MetaResponse(
        personas=[
            PersonaOption(value=d.persona, label=d.label, description=d.description)
            for d in PERSONAS.values()
        ],
        categories=[
            EnumOption(value=c.value, label=c.value.capitalize()) for c in QuestionCategory
        ],
        difficulties=[
            EnumOption(value=d.value, label=d.value.capitalize()) for d in Difficulty
        ],
    )
