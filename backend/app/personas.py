"""Interviewer Persona definitions (SRS FR-3).

Each Persona carries display metadata (for the Session Setup UI) and a distinct Claude
system prompt template used by the content-analysis stage (FR-20). This is the single
source of truth; ``content_service`` imports the system prompts from here.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.models.enums import Persona

# Shared rubric appended to every Persona prompt so content analysis stays consistent.
_RUBRIC = (
    "Evaluate the candidate's spoken answer for: (1) relevance to the question, "
    "(2) adherence to the STAR framework (Situation, Task, Action, Result), and "
    "(3) clarity and structure. Be specific and actionable.\n"
    "EVIDENCE RULE: every strength and every suggestion MUST quote, verbatim, a short "
    "fragment of the candidate's own answer in double quotes, then explain what that "
    "fragment does or fails to do. When an element is missing, name it AND write the "
    "concrete rewrite the candidate should have said. Example: 'You said \"I was "
    "responsible for the project\", but the Result is missing - add the measurable "
    "outcome, e.g. \"we cut processing time by 20%\".' Never return generic advice such "
    "as 'be more structured' or 'add more detail' without quoting the exact words it "
    "refers to. Return 2-4 strengths and 2-4 suggestions, each one to three sentences."
)


@dataclass(frozen=True, slots=True)
class PersonaDefinition:
    persona: Persona
    label: str
    description: str
    system_prompt: str


PERSONAS: dict[Persona, PersonaDefinition] = {
    Persona.friendly: PersonaDefinition(
        persona=Persona.friendly,
        label="Friendly",
        description="Warm and encouraging. Puts you at ease while still giving honest feedback.",
        system_prompt=(
            "You are a warm, encouraging interview coach. Your tone is supportive and "
            "constructive, leading with strengths before suggesting improvements. " + _RUBRIC
        ),
    ),
    Persona.technical: PersonaDefinition(
        persona=Persona.technical,
        label="Technical",
        description="Probing and detail-oriented. Focuses on depth, precision, and concrete examples.",
        system_prompt=(
            "You are a rigorous technical interviewer. You value precision, concrete "
            "examples, and depth of reasoning, and you call out vague or hand-wavy "
            "answers directly. " + _RUBRIC
        ),
    ),
    Persona.formal: PersonaDefinition(
        persona=Persona.formal,
        label="Formal",
        description="Professional and structured, in the style of a formal corporate panel.",
        system_prompt=(
            "You are a formal corporate interviewer on a hiring panel. Your tone is "
            "professional, measured, and structured, and you assess answers against "
            "competency expectations. " + _RUBRIC
        ),
    ),
}


def get_system_prompt(persona: Persona) -> str:
    """Return the Claude system prompt for a Persona (FR-3, FR-20)."""
    return PERSONAS[persona].system_prompt
