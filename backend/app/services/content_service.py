"""Content-quality analysis service (SRS FR-20, SI-4, BYOK).
Replaced Anthropic Claude with NVIDIA NIM (OpenAI compatible).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Literal

# 替换为 OpenAI 兼容库
from openai import OpenAI
from pydantic import BaseModel, Field

from app.config import settings
from app.models.enums import Persona, StarRating
from app.personas import get_system_prompt


class _ContentAssessment(BaseModel):
    """Schema the LLM is constrained to return."""
    quality_score: int = Field(ge=0, le=100, description="Overall answer quality, 0-100.")
    star_rating: Literal["none", "partial", "full"] = Field(
        description="How well the answer follows the STAR framework."
    )
    relevance: str = Field(description="One-sentence assessment of relevance to the question.")
    strengths: list[str] = Field(
        description=(
            "Specific things the answer did well. Each item MUST quote the candidate's "
            "exact words and explain why they worked."
        )
    )
    suggestions: list[str] = Field(
        description=(
            "Specific, actionable improvements. Each item MUST quote the candidate's "
            "exact words, name the missing or weak element, and give a concrete rewrite."
        )
    )


@dataclass(slots=True)
class ContentAnalysisResult:
    """Structured assessment of one answer."""
    quality_score: float
    star_rating: StarRating
    relevance: str
    feedback: str  # JSON: {"strengths": [...], "suggestions": [...]}


def _build_user_message(*, transcript: str, question_text: str, target_role: str) -> str:
    return (
        f"Target role: {target_role}\n"
        f"Interview question: {question_text}\n\n"
        "Candidate's spoken answer (auto-transcribed):\n"
        f'"""\n{transcript}\n"""\n\n'
        "Assess this answer."
    )


def analyze_content(
    *,
    transcript: str,
    question_text: str,
    target_role: str,
    persona: Persona,
    api_key: str,
    client=None,
    model: str | None = None,
) -> ContentAnalysisResult:
    """Assess answer quality via the configured OpenAI-compatible provider (FR-20).

    ``client`` / ``model`` are injected by ``backend_app.ai_bridge`` from the user's
    Settings configuration (base URL + key + model chosen in the Settings page).
    Both parameters are optional: when they are absent the legacy behavior is retained
    (hardcoded NVIDIA endpoint + Nemotron model), so the old callers are unaffected.
    """

    # 1. Client: the one passed in from the bridge (carrying the user configuration) takes priority;
    #    when absent, fall back to the legacy hardcoded construction.
    if client is None:
        client = OpenAI(
            base_url="https://integrate.api.nvidia.com/v1",
            api_key=api_key,
            timeout=120.0,  # 超时时间调长，因为 Nemotron 550B 响应较慢
            max_retries=2
        )
    if not model:
        model = "nvidia/nemotron-3-ultra-550b-a55b"

    # Scoring is the batch path that the report spinner waits on, and a long answer
    # produces a long prompt. The shared interactive client caps calls at 60s, which
    # turned slow-but-valid scores into `content_score_failed`; scoring gets a wider
    # budget without slowing down question generation, which uses the original client.
    if client is not None:
        client = client.with_options(timeout=120.0)

    # 2. 构建系统提示词，强制要求 JSON 输出
    system_prompt = get_system_prompt(persona)
    system_prompt += (
        "\n\nYou MUST return ONLY a valid JSON object matching this schema:\n"
        + json.dumps(_ContentAssessment.model_json_schema(), indent=2)
        + "\nDo NOT wrap the JSON in markdown code blocks. Output raw JSON only."
    )

    # 3. 发起请求
    try:
        response = client.chat.completions.create(
            model=model,  # 来自 Settings 模型配置（默认回退 Nemotron）
            max_tokens=settings.content_max_tokens,
            temperature=0.2,  # 评分场景温度调低，保证稳定性
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": _build_user_message(
                    transcript=transcript,
                    question_text=question_text,
                    target_role=target_role,
                )}
            ],
            # Same Nemotron reasoning knob as ai_bridge.nim_chat: reasoning models
            # otherwise spend the whole token budget thinking and return content=None.
            extra_body=(
                {"reasoning_effort": "none"}
                if "nvidia.com" in str(getattr(client, "base_url", ""))
                else None
            ),
        )

        content = (response.choices[0].message.content or "").strip()
        if not content:
            finish = getattr(response.choices[0], "finish_reason", None)
            raise ValueError(f"empty model response (finish_reason={finish})")
        
        # 4. 清理可能存在的 Markdown 代码块标记
        if content.startswith("```json"):
            content = content[7:]
        if content.startswith("```"):
            content = content[3:]
        if content.endswith("```"):
            content = content[:-3]
        content = content.strip()

        # 5. 解析 JSON 并校验（容忍模型在 JSON 前后附带说明文字或多个 JSON 块）
        try:
            assessment_data = json.loads(content)
        except json.JSONDecodeError:
            start = content.find("{")
            assessment_data, _ = json.JSONDecoder().raw_decode(content[start:]) if start >= 0 else (_ for _ in ()).throw(ValueError("no JSON object in model response"))
        assessment = _ContentAssessment(**assessment_data)

        return ContentAnalysisResult(
            quality_score=float(assessment.quality_score),
            star_rating=StarRating(assessment.star_rating),
            relevance=assessment.relevance,
            feedback=json.dumps(
                {"strengths": assessment.strengths, "suggestions": assessment.suggestions}
            ),
        )

    except Exception as e:
        raise RuntimeError(f"NVIDIA NIM content analysis failed: {e}")