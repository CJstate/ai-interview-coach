"""Adapter layer between ``backend_app`` (the API the frontend talks to) and the real AI
services that live in ``app.services`` (MediaPipe vision, faster-whisper, NVIDIA NIM).

Design rules followed here (see the integration brief):

* ``app/services/*`` is treated as read-only ground truth. Nothing in that package is
  modified; if a signature does not line up, this module wraps it.
* Every heavy import (``app.services.*`` -> mediapipe / cv2 / faster_whisper / openai)
  is **lazy**, performed inside the functions. Importing ``backend_app.main`` therefore
  never pays the ML import cost and never fails because a model is missing.
* Synchronous, CPU/network-bound service calls are exposed as coroutines that use
  ``asyncio.to_thread`` so they cannot block the FastAPI event loop.
* Failures degrade instead of exploding: a stage that cannot run records an error string
  and the pipeline continues, so the user still gets a report.

Filler-word scoring / STAR mapping / persona prompts all come from ``app`` - this module
only maps field names.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import os
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

logger = logging.getLogger("backend_app.ai_bridge")

# --- Runtime environment (must run before app.config is first imported) ----------
BACKEND_DIR: Path = Path(__file__).resolve().parents[2]
_HF_HOME = BACKEND_DIR / ".cache" / "huggingface"
os.environ.setdefault("HF_HOME", _HF_HOME.as_posix())
os.environ.setdefault("HF_HUB_CACHE", (_HF_HOME / "hub").as_posix())
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
_HF_HOME.mkdir(parents=True, exist_ok=True)

# --- Constants ------------------------------------------------------------------
DEFAULT_PERSONA = "friendly"
STAR_RATIO = {"none": 0.0, "partial": 0.5, "full": 1.0}
PERSONA_SYNONYMS = {
    "friendly": "friendly",
    "behavioral": "friendly",
    "general": "friendly",
    "warm": "friendly",
    "technical": "technical",
    "technical_interviewer": "technical",
    "formal": "formal",
    "hr": "formal",
    "hr_manager": "formal",
    "panel": "formal",
}

# Ideal spoken pace window (WPM) used for the derived confidence score.
IDEAL_WPM_LOW = 110.0
IDEAL_WPM_HIGH = 160.0
IDEAL_WORD_TARGET = 60  # words for a ~40 second answer


# ================================================================================
# Lazy accessors to the real AI services
# ================================================================================

def _transcription_service():
    from app.services import transcription_service  # noqa: PLC0415

    return transcription_service


def _content_service():
    from app.services import content_service  # noqa: PLC0415

    return content_service


def _persona_enum(name: str | None):
    """Map a free-form persona label onto ``app.models.enums.Persona``."""
    from app.models.enums import Persona  # noqa: PLC0415

    key = PERSONA_SYNONYMS.get((name or "").strip().lower())
    if key:
        return getattr(Persona, key)
    return Persona(DEFAULT_PERSONA)


def get_filler_words() -> list[str]:
    """Filler-word list from ``app.config.settings`` (single source of truth)."""
    try:
        from app.config import settings  # noqa: PLC0415

        return list(settings.filler_words)
    except Exception:  # pragma: no cover
        return ["um", "uh", "like", "you know", "so", "basically"]


# Priming prompts for Whisper's decoder.
#
# Whisper is far more steerable by its prompt than people expect: told about a domain's
# vocabulary, it reaches for those words when the audio is ambiguous instead of producing a
# fluent wrong sentence - which then gets scored as though the candidate really said it.
# These stay short and generic on purpose; a long list narrows the decoder's distribution
# rather than steering it.
ZH_TRANSCRIBE_PRIMER = (
    "以下是一段求职面试的口语记录，包含自我介绍、项目经历、技术方案与团队协作的讨论。"
)
EN_TRANSCRIBE_PRIMER = (
    "The following is a spoken job interview recording covering a self introduction, "
    "project experience, technical decisions and team collaboration."
)


def get_whisper_model_name() -> str:
    try:
        from app.config import settings  # noqa: PLC0415

        return settings.whisper_model
    except Exception:  # pragma: no cover
        return "base"


def count_fillers(text: str) -> int:
    """Filler-word count for a transcript, using the upstream filler list (FR-19).

    Needed when the transcript came from the browser rather than from our own
    transcription stage (the answer duration, not the audio, is then the only clock).
    """
    text = (text or "").strip()
    if not text:
        return 0
    try:
        return int(_transcription_service()._count_fillers(text, get_filler_words()))
    except Exception:  # pragma: no cover
        lowered = text.lower()
        return sum(
            len(re.findall(rf"\b{re.escape(word)}\b", lowered))
            for word in get_filler_words()
        )


# ================================================================================
# NVIDIA NIM API key resolution
# ================================================================================

_NIM_KEY_ENV_VARS = (
    "NVIDIA_API_KEY",
    "NIM_API_KEY",
    "NGC_API_KEY",
    "NVIDIA_NIM_API_KEY",
    "NVIDIA_INTEGRATE_API_KEY",
    "OPENAI_API_KEY",
)
# Local drop-in file so the key never has to be hardcoded in a module.
NIM_KEY_FILE: Path = BACKEND_DIR / "data" / "nim_api_key.txt"


def resolve_nim_api_key() -> str | None:
    """Return the API key of the ACTIVE provider from the Settings config.

    Resolution order:
      1. the active provider's key from ``llm_config.json`` (Settings -> 模型配置)
      2. the NVIDIA key chain: env / ``.env`` / ``data/nim_api_key.txt`` (legacy)

    Previously this only walked the NVIDIA chain, so a user who configured any other
    provider in Settings was still told "no API key" and silently handed the offline
    bank — the exact dead-end the Settings panel was supposed to remove. Nothing is
    logged (keys must never appear in logs).
    """
    # 1. Settings-configured key (or key-optional local/custom endpoint) for the active provider.
    try:
        from backend_app.services.llm_config import get_active_llm  # noqa: PLC0415

        active = get_active_llm()
        key = (active.get("api_key") or "").strip()
        if key:
            return key
        # If the user explicitly activated a key-optional local gateway (e.g. Magpie/Ollama)
        # that has a base_url configured, do NOT fall through to legacy NVIDIA env keys.
        if active.get("key_configured") and active.get("base_url"):
            return "local-no-key"
        if not active.get("requires_key", True) and not active.get("base_url"):
            return None
    except Exception as exc:  # noqa: BLE001 - fall through to the legacy chain
        logger.debug("llm_config key unavailable (%s); trying the NVIDIA chain", exc)

    # 2. Legacy NVIDIA chain (env -> .env -> data/nim_api_key.txt).
    for name in _NIM_KEY_ENV_VARS:
        value = (os.getenv(name) or "").strip()
        if value:
            return value

    env_file = BACKEND_DIR / ".env"
    if env_file.exists():
        try:
            for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, value = line.partition("=")
                if key.strip().upper() in _NIM_KEY_ENV_VARS and value.strip():
                    return value.strip().strip('"').strip("'")
        except Exception:  # pragma: no cover
            pass

    if NIM_KEY_FILE.exists():
        try:
            value = NIM_KEY_FILE.read_text(encoding="utf-8", errors="ignore").strip()
            if value:
                return value
        except Exception:  # pragma: no cover
            pass
    return None


def store_nim_api_key(api_key: str) -> bool:
    """Persist a key to ``data/nim_api_key.txt`` so the backend needs no restart."""
    api_key = (api_key or "").strip()
    if not api_key:
        return False
    NIM_KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
    NIM_KEY_FILE.write_text(api_key, encoding="utf-8")
    try:  # best-effort: keep API keys private on disk
        if os.name == "nt":
            import subprocess

            subprocess.run(["attrib", "+h", str(NIM_KEY_FILE)], check=False, capture_output=True)
        else:
            os.chmod(NIM_KEY_FILE, 0o600)
    except Exception:
        pass
    return True


# ================================================================================
# Shared LLM chat client (any OpenAI-compatible provider)
# ================================================================================
# One process-wide client per (provider, base_url, key) triple, created lazily and reused
# by every feature that needs the LLM (content scoring AND question generation).
# Constructing a client per call would rebuild the HTTP connection pool each time.
#
# Defaults are the historical NVIDIA NIM endpoint, and CONTENT_MODEL stays the bottom
# layer for the model name, so a fresh install with no Settings configuration behaves
# exactly as before.
NIM_BASE_URL: str = os.getenv("NIM_BASE_URL", "https://integrate.api.nvidia.com/v1")
NIM_DEFAULT_MODEL: str = "nvidia/nemotron-3-ultra-550b-a55b"

_clients: dict[tuple[str, str, str], object] = {}
_clients_lock = threading.Lock()


def get_nim_model() -> str:
    """Legacy helper: the active model id (kept for backwards compatibility)."""
    try:
        from backend_app.services.llm_config import get_active_llm  # noqa: PLC0415

        model = (get_active_llm().get("model") or "").strip()
        if model:
            return model
    except Exception as exc:  # noqa: BLE001 - never let config break an LLM call
        logger.debug("llm_config unavailable (%s); using CONTENT_MODEL", exc)
    return (os.getenv("CONTENT_MODEL") or "").strip() or NIM_DEFAULT_MODEL


def get_vision_model() -> str:
    """The vision-analysis model chosen in Settings ('' = follow the text model).

    摄像头画面分析目前由本地 MediaPipe 执行，不消耗任何模型；此函数把 Settings 里
    的"视觉模型"选择暴露出来，供未来多模态视觉评分接入时读取，避免再出现一处
    硬编码模型名。
    """
    try:
        from backend_app.services.llm_config import get_vision_model as _from_config  # noqa: PLC0415

        model = _from_config()
        if model:
            return model
    except Exception as exc:  # noqa: BLE001 - never let config break a call
        logger.debug("llm_config vision model unavailable (%s)", exc)
    return get_nim_model()


def get_llm_client(
    provider: str | None = None,
    base_url: str | None = None,
    api_key: str | None = None,
    headers: dict[str, str] | None = None,
):
    """Return a cached OpenAI-compatible client for ``provider``.

    Resolution: explicit arguments > the active provider from ``llm_config.json`` >
    the legacy NVIDIA NIM defaults. Supports key-optional local/custom gateways such as
    Magpie, Ollama, LM Studio, and custom OpenAI-compatible endpoints.
    """
    from backend_app.services import llm_config  # noqa: PLC0415 - avoids an import cycle
    from backend_app.services.providers import normalize_base_url  # noqa: PLC0415

    if provider or base_url or api_key or headers:
        provider_id = provider or llm_config.load_config().get("active_provider") or "nvidia_nim"
        prov_cfg = llm_config.get_provider_config(provider_id) or {}
        resolved_url = normalize_base_url(base_url) or normalize_base_url(
            prov_cfg.get("base_url") or NIM_BASE_URL
        )
        resolved_key = llm_config.resolve_client_api_key(provider_id, api_key, resolved_url)
        resolved_headers = dict(prov_cfg.get("headers") or {})
        if headers:
            resolved_headers.update(headers)
    else:
        active = llm_config.get_active_llm()
        provider_id = active.get("provider") or "nvidia_nim"
        resolved_url = normalize_base_url(active.get("base_url")) or NIM_BASE_URL
        resolved_key = active.get("api_key") or ""
        resolved_headers = dict(active.get("headers") or {})

    if not resolved_key:
        return None
    if not resolved_url:
        logger.warning("no base_url configured for provider %s", provider_id)
        return None

    headers_sig = tuple(sorted(resolved_headers.items()))
    cache_key = (provider_id, resolved_url, resolved_key, headers_sig)
    cached = _clients.get(cache_key)
    if cached is not None:
        return cached

    with _clients_lock:
        cached = _clients.get(cache_key)
        if cached is None:
            from openai import OpenAI  # noqa: PLC0415 - lazy, keeps import cheap

            client_kwargs = {
                "base_url": resolved_url,
                "api_key": resolved_key,
                "timeout": 60.0,
                "max_retries": 1,
            }
            if resolved_headers:
                client_kwargs["default_headers"] = resolved_headers

            cached = OpenAI(**client_kwargs)
            _clients[cache_key] = cached
            logger.info(
                "LLM client ready: provider=%s base_url=%s model=%s",
                provider_id,
                resolved_url,
                get_nim_model(),
            )
    return cached


def get_nim_client():
    """Backwards-compatible alias for :func:`get_llm_client`."""
    return get_llm_client()


class _StreamTransportError(RuntimeError):
    """The streaming attempt died with nothing received at all.

    Deliberately distinct from a fast failure like "this endpoint does not accept
    stream=True", which is what the non-streaming fallback exists for.
    """


def _nim_extra_body(client) -> dict | None:
    """Vendor knobs for the endpoint behind ``client``; ``None`` for a generic one.

    Nemotron 3 thinks out loud before answering. On the 9-question batch prompt that was
    5820 characters of ``reasoning_content`` in front of 1184 characters of actual answer -
    43s of a 61s call spent generating text that every caller then throws away in
    :func:`strip_reasoning`. That is what pushed batch generation into the routes' 60-90s
    budgets and made it fail. ``reasoning_effort: "none"`` removes it: the same prompt
    measured 17s, same 9 parseable Chinese questions, and the other two Nemotron models this
    account can reach accept the field too.

    Only sent to NVIDIA on purpose: it is a vendor extension, other OpenAI-compatible
    endpoints are free to reject an unknown field, and supporting a custom base_url is a
    point of this module.
    """
    return (
        {"reasoning_effort": "none"}
        if "nvidia.com" in str(getattr(client, "base_url", ""))
        else None
    )


def nim_chat(
    *,
    system_prompt: str,
    user_prompt: str,
    max_tokens: int = 2048,
    temperature: float = 0.4,
    timeout: float | None = None,
) -> str:
    """Blocking single-turn chat completion. Returns the raw assistant text.

    Signature unchanged from the NVIDIA-only original. Raises RuntimeError with a short,
    key-free message on any failure so callers can decide whether to degrade. Never logs
    the key or the prompt.

    STREAMING BY DEFAULT.
    ---------------------
    本项目的所有 LLM 端点都是交互式的（drill 出题、面试批量生成、评分），用户正盯着
    骨架屏等结果。非流式调用要等模型把完整回复生成完才返回第一个字节 —— 中途任何
    网络抖动（代理重置、连接被摘除）都让已生成的几百个 token 白白丢掉，前端只能
    整体重试。流式调用则：
      * 首 token 通常在 1-2s 内到达，连接保持活跃，中间设备不容易掐断空闲连接；
      * 异常发生时已经收到的部分文本仍可用于解析（extract_json_array 有 salvage
        逻辑，能从截断 JSON 里抢救出部分对象）；
      * 客户端 SDK 的 read timeout 从"整个回复的最大时长"变成"两个 chunk 之间的
        最大间隔"，同一个 60s 超时对流式宽松得多。

    解析交给下游的 extract_json_array / strip_reasoning，它们对"文本从哪来"无感知，
    所以把 chunk 拼回完整字符串再返回，调用方零改动。任何流式异常都回退到非流式
    调用 —— 有些 OpenAI 兼容端点不支持 stream=True，降级必须无缝。
    """
    client = get_llm_client()
    if client is None:
        raise RuntimeError(
            "missing_api_key: configure a provider in Settings, or set NVIDIA_API_KEY "
            "in the environment / backend/.env"
        )
    try:
        return _nim_chat_stream(client, system_prompt, user_prompt, max_tokens, temperature, timeout=timeout)
    except _StreamTransportError:
        # Zero bytes came back and the connection died - NVIDIA queued the request and then
        # dropped it without answering (httpx RemoteProtocolError, ~39s in, roughly one
        # call in five). Re-sending the same prompt non-streaming does not rescue that: it
        # just queues again for another 39s. Measured, that burn was 78s per attempt, which
        # by itself exceeded the 90s generation budget and surfaced as the reported 500/504.
        # Waiting for a retry is the useful response, and the caller owns that decision.
        raise
    except Exception as stream_exc:  # noqa: BLE001 - 其他流式失败都回退
        # 流式路径失败（端点不支持 stream=True、分块中途断开等）。非流式是完整的
        # 备用实现：再失败才把异常抛给上层重试逻辑。
        #
        # 注意这里不能 `except RuntimeError: raise`：_nim_chat_stream 的 transport
        # 失败正是以 RuntimeError 形态抛出的，那样写会让"端点不支持流式"直接穿透、
        # 永远走不到回退。流式的失败一律降级；最终失败以非流式的异常为准，
        # 它的 message 形状与旧版 nim_chat 完全一致。
        logger.info(
            "nim_chat streaming path failed (%s); retrying non-streaming",
            type(stream_exc).__name__,
        )
        return _nim_chat_blocking(client, system_prompt, user_prompt, max_tokens, temperature, timeout=timeout)


def _nim_chat_stream(client, system_prompt: str, user_prompt: str, max_tokens: int, temperature: float, timeout: float | None = None) -> str:
    """Streaming variant: accumulate chunks, return the full text.

    Raises the same exception shapes as the blocking variant so the caller's retry
    and degradation logic is shared.
    """
    # Declared before the request: the ``except`` below asks whether anything arrived, and
    # the request itself can be the thing that fails.
    parts: list[str] = []
    try:
        stream = client.chat.completions.create(
            model=get_nim_model(),
            max_tokens=max_tokens,
            temperature=temperature,
            stream=True,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            extra_body=_nim_extra_body(client),
            **({"timeout": timeout} if timeout else {}),
        )
        for chunk in stream:
            if not chunk.choices:
                continue
            delta = chunk.choices[0].delta
            piece = (delta.content or "") if delta is not None else ""
            if piece:
                parts.append(piece)
        content = "".join(parts).strip()
        if not content:
            raise RuntimeError("empty_response: the model returned no content")
        return content
    except RuntimeError:
        raise
    except Exception as exc:  # noqa: BLE001
        kind = type(exc).__name__
        logger.warning("NIM stream transport failure (%s): %s", kind, exc)
        # `parts` empty means the failure happened before the model sent a single token, so
        # there is nothing a non-streaming retry could preserve - see nim_chat.
        error = _StreamTransportError if not parts else RuntimeError
        raise error(f"NIM request failed ({kind}): {exc}") from exc


def _nim_chat_blocking(client, system_prompt: str, user_prompt: str, max_tokens: int, temperature: float, timeout: float | None = None) -> str:
    """Non-streaming fallback, byte-for-byte the original nim_chat body."""
    try:
        response = client.chat.completions.create(
            model=get_nim_model(),
            max_tokens=max_tokens,
            temperature=temperature,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            extra_body=_nim_extra_body(client),
            **({"timeout": timeout} if timeout else {}),
        )
        content = (response.choices[0].message.content or "").strip()
        if not content:
            raise RuntimeError("empty_response: the model returned no content")
        return content
    except RuntimeError:
        raise
    except Exception as exc:  # noqa: BLE001
        # Chain the original exception into the message. The bare `exc` collapses every
        # failure mode into the same one-line "Connection error.", which sent the previous
        # investigation chasing a language bug that the log never actually mentioned - the
        # real cause here was a transient transport failure that cleared on retry.
        kind = type(exc).__name__
        logger.warning("NIM transport failure (%s): %s", kind, exc)
        raise RuntimeError(
            f"NIM request failed ({kind}): {exc}"
        ) from exc


def strip_code_fence(text: str) -> str:
    """Remove a ```json ... ``` wrapper that models add despite instructions."""
    content = (text or "").strip()
    if content.startswith("```"):
        content = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", content)
        if content.endswith("```"):
            content = content[:-3]
    return content.strip()


# Reasoning models (nemotron *-super / *-reasoning) emit a thinking block before the
# answer, e.g. <think>...</think>  or  <reasoning>...</reasoning>. Drop those before we
# go looking for JSON.
_REASONING_BLOCK_RE = re.compile(
    r"<(think|thinking|reasoning|scratchpad)\b[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL
)
_REASONING_OPEN_RE = re.compile(
    r"<(think|thinking|reasoning|scratchpad)\b[^>]*>.*", re.IGNORECASE | re.DOTALL
)


def strip_reasoning(text: str) -> str:
    """Remove reasoning/thinking blocks a reasoning model may prepend to its answer."""
    content = text or ""
    content = _REASONING_BLOCK_RE.sub("", content)
    # Unterminated thinking block: everything from the tag onwards is scratch work.
    content = _REASONING_OPEN_RE.sub("", content)
    return content.strip()


def _iter_balanced_spans(text: str, open_ch: str, close_ch: str):
    """Yield every balanced ``open..close`` span in ``text`` (string-aware)."""
    index = 0
    length = len(text)
    while index < length:
        start = text.find(open_ch, index)
        if start == -1:
            return
        depth = 0
        in_string = False
        escaped = False
        for position in range(start, length):
            char = text[position]
            if in_string:
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == '"':
                    in_string = False
                continue
            if char == '"':
                in_string = True
            elif char == open_ch:
                depth += 1
            elif char == close_ch:
                depth -= 1
                if depth == 0:
                    yield text[start : position + 1]
                    index = position + 1
                    break
        else:
            # Never closed - the reply was truncated (usually max_tokens).
            return


def _first_balanced_json_array(text: str) -> str | None:
    """Return the first balanced ``[...]`` in ``text``, ignoring brackets in strings."""
    for span in _iter_balanced_spans(text, "[", "]"):
        return span
    return None


def _salvage_objects(text: str) -> list:
    """Recover individual question objects from a truncated array.

    When a long answer hits ``max_tokens`` the closing ``]`` never arrives. Rather than
    throwing away everything, parse each balanced ``{...}`` we can find.
    """
    objects: list = []
    for span in _iter_balanced_spans(text, "{", "}"):
        try:
            parsed = json.loads(span)
        except (ValueError, TypeError):
            continue
        if isinstance(parsed, dict):
            objects.append(parsed)
    return objects


def extract_json_array(text: str) -> list:
    """Parse a JSON array from a model reply, tolerating reasoning, prose and truncation.

    Order of attempts: strip reasoning -> strip code fences -> json.loads -> balanced
    ``[...]`` scan -> salvage individual ``{...}`` objects (truncated replies).
    """
    candidates = []
    cleaned = strip_code_fence(strip_reasoning(text or ""))
    candidates.append(cleaned)
    candidates.append(strip_code_fence(text or ""))

    for candidate in candidates:
        try:
            parsed = json.loads(candidate)
        except (ValueError, TypeError):
            parsed = None
        if parsed is None:
            bracket = _first_balanced_json_array(candidate)
            if bracket:
                try:
                    parsed = json.loads(bracket)
                except (ValueError, TypeError):
                    parsed = None
        if isinstance(parsed, list):
            return parsed
        if isinstance(parsed, dict):
            for key in ("questions", "data", "items", "results"):
                if isinstance(parsed.get(key), list):
                    return parsed[key]
            return [parsed]

    # Last resort: the reply was cut off mid-array - keep whatever parsed cleanly.
    for candidate in candidates:
        salvaged = _salvage_objects(candidate)
        if salvaged:
            logger.warning(
                "JSON array was truncated; salvaged %d complete object(s)", len(salvaged)
            )
            return salvaged

    raise ValueError("no JSON array of questions found in the model reply")


# ================================================================================
# Interview question generation
# ================================================================================
# Domain coverage requested for electrical / power / automation roles. Data, not code, so
# the coverage can be tuned without touching the prompt template.
ELECTRICAL_DOMAIN_TOPICS = [
    "circuit analysis (AC/DC, transient response, theorems, three-phase)",
    "motor and drive systems (DC/AC/PM motors, torque-speed, inverters, VFDs)",
    "power systems (transformers, transmission, protection, power quality)",
    "industrial control and automation (PLC, SCADA, HMI, ladder logic, industrial networks)",
    "EMC / EMI (emission, immunity, grounding, shielding, filtering)",
    "embedded control (microcontrollers, DSP, real-time firmware, sensor interfaces)",
    "C / Verilog / HDL (firmware, RTL, simulation, timing closure)",
    "safety and standards (IEC 61508, IEC 61800, NFPA 70E, GB/T, IEEE, functional safety)",
]

RESUME_CHAR_LIMIT = 3000
SELF_INTRO_CHAR_LIMIT = 2000

# Fixed opening question. Never model-generated: it must be identical on every run so
# the flow (and the downstream analysis) is deterministic.
SELF_INTRO_QUESTION = (
    "Please give a brief self-introduction."
)

SELF_INTRO_QUESTIONS_BY_LANG = {
    "en": "Please give a brief self-introduction.",
    "zh": "请做一个简短的自我介绍。",
}

# Strip prefixes like "情景模拟：" / "Scenario simulation:" so scenario questions stand alone.
_SCENARIO_PREFIX_RE = re.compile(
    r"^(?:情景模拟|场景模拟|情境模拟|模拟情景|情景题|Scenario\s+simulation|Scenario|Simulation)\s*[:：]\s*",
    re.I,
)


def strip_scenario_prefix(text: str) -> str:
    return _SCENARIO_PREFIX_RE.sub("", (text or "").strip())

TOTAL_QUESTIONS = 10  # 1 self-introduction + 9 generated


def is_electrical_role(target_role: str | None) -> bool:
    role = (target_role or "").lower()
    return "electrical" in role or "电气" in role or "electronics" in role


# The closing question is an industry convention, not model output. Every mode ends on it,
# so it is pinned here (and forced into the ninth generated slot) instead of hoping the
# prompt survives a provider hiccup.
CLOSING_QUESTIONS = {
    "en": "Do you have any questions for me?",
    "zh": "你有什么想问我的吗？",
}


def closing_question(language: str | None) -> str:
    return CLOSING_QUESTIONS["zh" if normalise_language(language) == "zh" else "en"]


_CLOSING_MARKERS = (
    "any questions for me",
    "questions for me",
    "ask me anything",
    "有什么想问",
    "有问题想问我",
    "想问我的",
)


def _is_closing_question(text: str) -> bool:
    lowered = (text or "").lower()
    return any(marker in lowered for marker in _CLOSING_MARKERS)


def force_closing_question(
    questions: list[dict], count: int, language: str | None
) -> list[dict]:
    """Pin the final generated question to the standard closing question.

    If the model already produced a closing question earlier in the list, it is swapped
    with the last entry rather than duplicated - the content question that would otherwise
    be overwritten survives one slot earlier.
    """
    expected = max(1, int(count or 1))
    if len(questions) < expected:
        return questions

    tagged = [dict(question) for question in questions[:expected]]
    closing = closing_question(language)
    if not _is_closing_question(tagged[-1].get("text", "")):
        earlier = next(
            (
                index
                for index, question in enumerate(tagged[:-1])
                if _is_closing_question(question.get("text", ""))
            ),
            None,
        )
        if earlier is not None:
            tagged[earlier], tagged[-1] = tagged[-1], tagged[earlier]
    tagged[-1] = {
        "text": closing,
        "category": "behavioral",
        "difficulty": "junior",
    }
    return tagged


# --------------------------------------------------------------------------------
# Resume -> target role extraction
# --------------------------------------------------------------------------------
# Deterministic first: a resume that literally says "电气工程师" or "Electrical Engineer"
# must never depend on a model call to be understood. The model is only a fallback for
# resumes whose title is phrased unusually.
_ROLE_TITLES = [
    {
        "zh": "电气工程师",
        "en": "Electrical Engineer",
        "aliases": ("电气工程师", "电力工程师", "强电工程师", "电气设计工程师", "electrical engineer", "power engineer"),
    },
    {
        "zh": "电子工程师",
        "en": "Electronics Engineer",
        "aliases": ("电子工程师", "electronics engineer"),
    },
    {
        "zh": "自动化工程师",
        "en": "Automation Engineer",
        "aliases": ("自动化工程师", "automation engineer", "control engineer", "controls engineer"),
    },
    {
        "zh": "嵌入式工程师",
        "en": "Embedded Engineer",
        "aliases": ("嵌入式工程师", "嵌入式软件工程师", "embedded engineer", "embedded software engineer", "firmware engineer"),
    },
    {
        "zh": "硬件工程师",
        "en": "Hardware Engineer",
        "aliases": ("硬件工程师", "hardware engineer"),
    },
    {
        "zh": "机械工程师",
        "en": "Mechanical Engineer",
        "aliases": ("机械工程师", "mechanical engineer"),
    },
    {
        "zh": "软件工程师",
        "en": "Software Engineer",
        "aliases": ("软件工程师", "软件开发工程师", "software engineer", "software development engineer", "software developer"),
    },
    {
        "zh": "前端工程师",
        "en": "Frontend Engineer",
        "aliases": ("前端工程师", "前端开发工程师", "frontend engineer", "front-end engineer", "frontend developer"),
    },
    {
        "zh": "后端工程师",
        "en": "Backend Engineer",
        "aliases": ("后端工程师", "后端开发工程师", "backend engineer", "back-end engineer", "backend developer"),
    },
    {
        "zh": "全栈工程师",
        "en": "Full Stack Engineer",
        "aliases": ("全栈工程师", "full stack engineer", "full-stack engineer", "full stack developer"),
    },
    {
        "zh": "算法工程师",
        "en": "Algorithm Engineer",
        "aliases": ("算法工程师", "algorithm engineer", "machine learning engineer", "ml engineer"),
    },
    {
        "zh": "测试工程师",
        "en": "QA Engineer",
        "aliases": ("测试工程师", "qa engineer", "quality assurance engineer", "test engineer"),
    },
    {
        "zh": "运维工程师",
        "en": "DevOps Engineer",
        "aliases": ("运维工程师", "devops engineer", "site reliability engineer", "sre"),
    },
    {
        "zh": "数据分析师",
        "en": "Data Analyst",
        "aliases": ("数据分析师", "data analyst"),
    },
    {
        "zh": "数据科学家",
        "en": "Data Scientist",
        "aliases": ("数据科学家", "data scientist"),
    },
    {
        "zh": "产品经理",
        "en": "Product Manager",
        "aliases": ("产品经理", "product manager"),
    },
    {
        "zh": "项目经理",
        "en": "Project Manager",
        "aliases": ("项目经理", "project manager"),
    },
]

# An explicit "target role / 求职意向" line outranks frequency: a resume can mention a past
# software job many times while clearly targeting electrical engineering.
_ROLE_LINE_RE = re.compile(
    r"(?:target\s+(?:role|position)|desired\s+(?:role|position)|position\s+applied(?:\s+for)?|"
    r"job\s+objective|objective|求职意向|目标岗位|意向岗位|应聘职位|目标职位|求职岗位|应聘岗位|职位名称)"
    r"\s*[:：\-]\s*([^\n]{2,80})",
    re.IGNORECASE,
)


def _has_cjk(text: str) -> bool:
    return any("一" <= character <= "鿿" for character in text)


def _role_match(text: str) -> str | None:
    """Return the canonical title of the best-matching role alias in ``text``."""
    lowered = (text or "").lower()
    best: tuple[int, int] | None = None
    best_label: str | None = None
    for entry in _ROLE_TITLES:
        for alias in entry["aliases"]:
            count = lowered.count(alias)
            if not count:
                continue
            # Frequency first, longer alias second: "embedded software engineer" must beat
            # the generic "software engineer" it contains.
            score = (count, len(alias))
            if best is None or score > best:
                best = score
                best_label = entry["zh"] if _has_cjk(alias) else entry["en"]
    return best_label


def _clean_role(value: str | None) -> str | None:
    role = re.sub(r"\s+", " ", str(value or "")).strip(" .,;:，。；：\"'`")
    if not role or len(role) > 80:
        return None
    # Reject sentences; a job title is short. CJK titles have no spaces, so the word limit
    # only applies to Latin text.
    if not _has_cjk(role) and len(role.split()) > 8:
        return None
    return role


def extract_resume_role(
    resume_text: str | None,
    *,
    language: str = "en",
    use_model: bool = True,
) -> str | None:
    """Derive the candidate's target role from a resume.

    Deterministic title matching runs first and is the only path when ``use_model`` is
    False. When a key is configured and no title was recognised, one short JSON call asks
    the model for the title; any failure is non-fatal because the role is useful but a
    resume without one must still be usable.
    """
    text = (resume_text or "").strip()
    if not text:
        return None

    # 1. Explicit target-role line.
    for match in _ROLE_LINE_RE.finditer(text[:4000]):
        labelled = _role_match(match.group(1))
        if labelled:
            return labelled
        cleaned = _clean_role(match.group(1))
        # A short, title-shaped line can be returned directly ("Senior Electrical Engineer").
        if cleaned and len(cleaned.split()) <= 5:
            return cleaned

    # 2. Headline / summary, then whole document by frequency.
    headline = _role_match(text[:600])
    if headline:
        return headline
    body = _role_match(text)
    if body:
        return body

    if not use_model or not resolve_nim_api_key():
        return None

    prompt = (
        "Identify the single job title this candidate is targeting, using the resume "
        "below.\n"
        "Rules:\n"
        "- The target role, desired position, headline, or most recent job title is "
        "authoritative.\n"
        "- Return the title as written in the resume's own language, e.g. "
        '"Electrical Engineer" or "电气工程师".\n'
        "- Never invent a role the resume does not support. If none can be determined, "
        'return an empty string.\n'
        '- Reply with ONLY this JSON: {"role": "<job title>"}\n\n'
        f"RESUME:\n{(resume_text or '')[:RESUME_CHAR_LIMIT]}"
    )
    try:
        raw = nim_chat(
            system_prompt="You extract a job title from a resume. Reply with raw JSON only.",
            user_prompt=prompt,
            max_tokens=80,
            temperature=0.0,
        )
        parsed = _drill_json(raw)
        return _clean_role((parsed or {}).get("role") if isinstance(parsed, dict) else None)
    except Exception as exc:  # noqa: BLE001 - role extraction is best-effort
        logger.info("resume role extraction via model failed: %s", exc)
        return None


def resume_text_is_usable(resume_text: str | None) -> bool:
    """Whether extracted resume text is substantial enough to ground questions in.

    A scanned PDF can yield a few stray characters or page numbers. Sending that to the
    model produces confident questions about a resume that does not actually exist, so the
    caller treats it as "no resume" and serves the default bank instead.
    """
    compact = re.sub(r"\s+", "", resume_text or "")
    if len(compact) < 60:
        return False
    return sum(1 for character in compact if character.isalnum()) >= 40


# Mandatory deduction rules appended to EVERY mode's focus.
#
# WHY THEY LIVE HERE: the production content scorer is `app/services/content_service.py`,
# which this module may not modify. Its user message is built from the question text, and
# ``scoring_focus`` is the one part of that text this module owns. Without an explicit rubric
# the model grades fluency: a polished non-answer lands in the 80s, which is the one outcome
# that makes the whole report untrustworthy. So the bands are stated, not left to taste.
_STRICT_SCORING_RULES = (
    " Apply these mandatory rules; none is optional. "
    "1) STAR (Situation/Task/Action/Result): deduct for EACH missing element. A missing "
    "Result costs the most, because it is the part an interviewer uses to judge impact. "
    "2) An answer under roughly 30 seconds spoken (~100 words) must be capped in the low "
    "band (70 or below); never give a short answer a high score. "
    "3) Without concrete numbers, percentages, metrics, timeframes or scale, deduct and "
    "state 'no data to support the claim' in the suggestions. "
    "4) Vague, generic, buzzword-only or role-irrelevant answers lose points. Fluent "
    "delivery never compensates for missing substance. "
    "Band definitions: 80+ requires complete STAR AND a quantified result AND specific "
    "details AND clear delivery - ready to take into a real interview. Most ordinary "
    "answers belong in 55-75. An answer with neither STAR nor data must not exceed 65. "
    "Choose the band first, then adjust within it."
)

# Per-mode scoring rubric emphasis. The persona still decides the voice (a technical
# persona means a tech lead), but the interview type decides what the interviewer is
# actually grading (Direction 4).
_MODE_SCORING_FOCUS = {
    "technical": (
        "Grade technical correctness FIRST: system design quality, algorithmic "
        "reasoning, knowledge of trade-offs, and the depth of troubleshooting. "
        "Communication scores should reflect how clearly the technical reasoning is "
        "articulated, not personality or cultural fit."
    ),
    "behavioral": (
        "Grade the STAR structure FIRST: was there a concrete past situation, a "
        "clearly owned task, a specific action the candidate took, and a measurable "
        "result. Reward reflection on failure and explicit collaboration. Do not reward "
        "buzzwords without an underlying specific event."
    ),
    "general": (
        "Grade answer substance first: relevance to the question, specific examples, "
        "and a clear result."
    ),
}


def scoring_focus(interview_type: str | None) -> str:
    return _MODE_SCORING_FOCUS.get(
        (interview_type or "general").strip().lower(), _MODE_SCORING_FOCUS["general"]
    ) + _STRICT_SCORING_RULES


def normalise_language(language: str | None) -> str:
    """Map any incoming language hint onto "en" or "zh".

    Conservative: anything unrecognised (including None, "auto", "") falls back to
    English so existing callers and stored sessions keep their current behaviour.
    """
    code = (language or "").strip().lower().replace("_", "-")
    if code.startswith("zh") or code in {"cn", "chinese", "中文"}:
        return "zh"
    return "en"


def build_remaining_questions_prompt(
    *,
    target_role: str,
    self_intro: str,
    resume_text: str | None = None,
    interview_type: str = "general",
    count: int = 9,
    is_electrical: bool | None = None,
    language: str = "en",
) -> str:
    """Prompt for the 9 follow-up questions (questions 2-10 of the interview).

    ``interview_type`` drives real differentiation (Direction 4): "technical" produces a
    systems/algorithms/troubleshooting set, "behavioral" a STAR-driven one. The generic
    "general" path keeps the previous mixed structure.

    ``language`` ("en" | "zh") decides the language of the generated questions. The
    *structure* rules stay in English on purpose: they are instructions to the model, and
    mixing translated instruction text with translated output rules adds failure modes
    without improving the questions. The output language is pinned by an explicit rule.
    """
    electrical = is_electrical_role(target_role) if is_electrical is None else is_electrical
    mode = (interview_type or "general").strip().lower()
    lang = normalise_language(language)

    closing = closing_question(lang)
    grounding_count = max(1, count - 1)

    if resume_text:
        # Combined interview WITH resume: blend resume deep-dives, situational simulations
        # and popular hot questions (never purely resume-only nor purely hot-only).
        if mode == "technical":
            structure_rule = (
                f"- questions 1-3: dig into 2-3 DIFFERENT concrete projects or skills "
                f"from the resume ('project' or 'technical' category). Name the project "
                f"or technology from the resume and probe the candidate's own decisions "
                f"and trade-offs\n"
                f"- questions 4-6: TECHNICAL DEPTH and SYSTEM TROUBLESHOOTING for this "
                f"role. At least 2 are SCENARIO SIMULATION ('situational') questions "
                f"set in a realistic incident or design crisis relevant to the "
                f"candidate's field. Write the scenario directly without any label or prefix\n"
                f"- questions 7-{grounding_count}: POPULAR / HOT interview questions "
                f"that interviewers most often ask for this role (category "
                f"'technical' or 'project' or 'behavioral'), practical and well-known\n"
                f'- question {count}: the closing question "{closing}" - nothing else\n\n'
                f"Technical-mode specifics:\n"
                f"- mix resume-specific deep dives with situational simulations and "
                f"popular role questions; do NOT make every question about the resume\n"
                f"- expect spoken technical reasoning: concrete technologies, metrics, "
                f"trade-offs\n"
            )
        elif mode == "behavioral":
            structure_rule = (
                f"- questions 1-3: STAR deep-dives into 2-3 different experiences, "
                f"projects or employers on the resume (category 'behavioral' or 'project')\n"
                f"- questions 4-6: SCENARIO SIMULATION ('situational') questions - "
                f"realistic workplace situations involving conflict, pressure, an "
                f"urgent deadline, a difficult client or a struggling teammate. "
                f"State the scenario and ask what they would do directly - never "
                f"add a '情景模拟：' or 'Scenario simulation:' prefix\n"
                f"- questions 7-{grounding_count}: POPULAR / HOT behavioural questions "
                f"most frequently asked in real interviews (teamwork, failure, "
                f"leadership, career motivation) - category 'behavioral'\n"
                f'- question {count}: the closing question "{closing}" - nothing else\n\n'
                f"Behavioural-mode specifics:\n"
                f"- blend resume experiences with hypothetical situational scenarios "
                f"and popular behavioural classics\n"
            )
        else:
            structure_rule = (
                f"- questions 1-3: RESUME DEEP-DIVE - dig into 2-3 different concrete "
                f"projects, employers or key skills from the resume (category "
                f"'project' or 'technical'), naming the resume detail\n"
                f"- questions 4-6: SCENARIO SIMULATION ('situational') - 2 to 3 "
                f"realistic scenario-simulation questions relevant to the target "
                f"role and the candidate's background (urgent production issue, "
                f"cross-team conflict, shifting client demand, tight deadline). "
                f"Write each scenario question directly with NO prefix or label "
                f"(never start with '情景模拟：' or 'Scenario simulation:')\n"
                f"- questions 7-{grounding_count}: POPULAR / HOT general interview "
                f"questions most commonly asked for this role (category "
                f"'behavioral' or 'technical'), e.g. strengths, career goals, "
                f"handling pressure, classic role-specific staples - these do NOT "
                f"need to mention resume details\n"
                f'- question {count}: the closing question "{closing}" - nothing else\n'
            )
    elif mode == "technical":
        structure_rule = (
            f"- questions 1-3: core technical fundamentals and system design for "
            f"this target role (category 'technical')\n"
            f"- questions 4-{grounding_count}: mix of SCENARIO SIMULATION "
            f"('situational', real-world troubleshooting or production incidents, "
            f"written directly with NO '情景模拟：' or 'Scenario simulation:' prefix), "
            f"project-design ('project') and popular hot technical questions "
            f"('technical')\n"
            f'- question {count}: the closing question "{closing}" - nothing else\n'
        )
    elif mode == "behavioral":
        structure_rule = (
            f"- questions 1-3: POPULAR / HOT behavioural interview staples (STAR "
            f"teamwork, conflict, failure, leadership - category 'behavioral')\n"
            f"- questions 4-{grounding_count}: mix of SCENARIO SIMULATION "
            f"('situational', workplace dilemmas written directly with NO '情景模拟：' "
            f"or 'Scenario simulation:' prefix) and popular behavioural "
            f"questions ('behavioral') for this role\n"
            f'- question {count}: the closing question "{closing}" - nothing else\n'
        )
    else:
        structure_rule = (
            f"- questions 1-3: POPULAR / HOT interview questions most commonly asked "
            f"for this role (mix of 'behavioral' and 'technical')\n"
            f"- questions 4-{grounding_count}: mix of SCENARIO SIMULATION "
            f"('situational', realistic workplace scenarios written directly with NO "
            f"'情景模拟：' or 'Scenario simulation:' prefix), project-thinking "
            f"('project') and classic hot behavioural questions ('behavioral')\n"
            f'- question {count}: the closing question "{closing}" - nothing else\n'
        )

    resume_block = ""
    if resume_text:
        resume_block = (
            f"\nCANDIDATE RESUME (excerpt, up to {RESUME_CHAR_LIMIT} characters):\n"
            f'"""\n{resume_text[:RESUME_CHAR_LIMIT]}\n"""\n'
            f"The interview COMBINES question types: resume deep-dives (questions "
            f"1-3), situational simulations (questions 4-6, inspired by the "
            f"candidate's field/background but not required to quote the resume) "
            f"and popular hot questions (questions 7-{grounding_count}, general "
            f"role staples without resume details).\n"
            f"Resume-grounded questions MUST name a real project, internship or employer, "
            f"technology or detail from this resume. Do NOT invent employers, "
            f"projects, tools or achievements that are not in the resume.\n"
            f"PRIORITY: Real interviewers mostly ask about INTERNSHIP / WORK EXPERIENCE "
            f"(实习经历、工作经历), real PROJECTS the candidate actually built, workplace "
            f"SCENARIO simulations, and behavioural situations - weight those heavily.\n"
            f"IMPORTANT COURSEWORK RULE: items listed under 主修课程 / 核心课程 / 专业课程 / "
            f"相关课程 / Coursework are university COURSES, NOT projects, systems or work "
            f"experience. Even if a course name contains words like '系统' or '控制' (e.g. "
            f"'计算机控制系统', '自动控制系统', '信号与系统'), it is STILL a course title - "
            f"NEVER write a scenario like '你负责的「计算机控制系统」上线前出现故障' and NEVER "
            f"treat a course as a system the candidate owns. Interviewers RARELY quiz pure "
            f"course theory ('讲讲《X》的知识框架/原理'); DO NOT dedicate standalone questions "
            f"to reciting course theory. If coursework relates to a question, fold it into "
            f"practical application within an internship or real project instead.\n"
        )
    else:
        resume_block = (
            "\nNo resume was provided. Ask POPULAR / HOT interview questions typical "
            "for this target role (including scenario-simulation questions), do not "
            "reference any resume or the self-introduction details.\n"
        )

    if electrical:
        topics = "\n".join(f"   - {topic}" for topic in ELECTRICAL_DOMAIN_TOPICS[:6])
        domain_rule = (
            f"\nThis is an Electrical Engineering role. Use practical electrical "
            f"engineering scenarios (protection settings, harmonic distortion, drive "
            f"commissioning, PLC fault diagnosis) for some technical/situational "
            f"questions where they fit naturally:\n{topics}\n"
            f"The target role is Electrical Engineering: never turn these into "
            f"software-only questions.\n"
        )
    else:
        domain_rule = (
            "\nTechnical questions must probe genuine professional depth for this "
            "role using concrete tools, methods and trade-offs. Never assume a "
            "software engineering background unless the role or resume indicates one.\n"
        )

    # Output-language rule. Pinned explicitly because a bilingual resume/self-introduction
    # otherwise pulls the model into answering in the document's language rather than the
    # language the interviewer is actually speaking.
    if lang == "zh":
        language_rule = (
            f"- WRITE EVERY QUESTION IN SIMPLIFIED CHINESE (zh-CN). The category and "
            f"difficulty values stay in English exactly as specified above. Phrase each "
            f"question naturally, as a Chinese-speaking interviewer would say it out "
            f"loud - do not translate the English instruction words literally.\n"
        )
    else:
        language_rule = (
            f"- WRITE EVERY QUESTION IN ENGLISH. The category and difficulty values must "
            f"be exactly as specified above.\n"
        )

    return (
        f"You are a senior technical interviewer who has just heard the candidate's "
        f"self-introduction.\n"
        f"Target role: {target_role}\n"
        f"Interview type: {interview_type or 'general'}\n\n"
        f"CANDIDATE SELF-INTRODUCTION (auto-transcribed speech, may contain "
        f"recogniser errors - read it charitably):\n"
        f'"""\n{(self_intro or "")[:SELF_INTRO_CHAR_LIMIT]}\n"""\n'
        f"{resume_block}"
        f"{domain_rule}\n"
        f"Generate exactly {count} follow-up questions (this is question 2 through "
        f"question {count + 1} of the interview).\n\n"
        f"Required structure:\n"
        f"{structure_rule}"
        f"\n"
        f"Rules:\n"
        f"- category must be one of: technical, behavioral, situational, project\n"
        f"- difficulty must be one of: junior, mid, senior\n"
        f"- each question is ONE self-contained sentence or two, written as it would "
        f"be spoken out loud, and must not reference the other questions\n"
        f"- Ask like a real interviewer: direct, concise questions or imperative requests "
        f"(e.g. '请讲讲你最近一段实习经历', 'What was your specific role in this project?'). "
        f"Do NOT use hesitant or overly polite filler openings such as '我们先从…开始', "
        f"'可以讲讲…吗', '能不能分享一下', '你愿意谈谈吗', 'Could you please tell me a little bit about', "
        f"or 'Would you mind sharing'. Do NOT label questions with prefixes like "
        f"'情景模拟：' or 'Scenario simulation:'. NEVER put a university course name "
        f"(主修课程/核心课程 such as 《计算机控制系统》) inside a situational scenario as a "
        f"product/system/project the candidate is responsible for - base scenarios on real "
        f"workplace settings (a production line, a client deliverable, a software service, "
        f"an internship team), or on an actual project/internship from the resume.\n"
        f"- do not repeat the self-introduction question\n"
        f"- follow the category mix in Required structure strictly: include BOTH "
        f"scenario-simulation questions ('situational') AND popular hot questions, "
        f"do not make every question the same type\n"
        f'- question {count} must be exactly the closing question "{closing}"\n'
        f"{language_rule}"
        f"\n"
        f"Return ONLY a JSON array of exactly {count} objects. No markdown fences, no "
        f"commentary, no reasoning:\n"
        f'[{{"text": "...", "category": "technical", "difficulty": "mid"}}, ...]'
    )


_VALID_CATEGORIES = {"technical", "behavioral", "situational", "project"}
_VALID_DIFFICULTIES = {"junior", "mid", "senior"}


def normalise_questions(raw: list, count: int) -> list[dict]:
    """Coerce whatever the model returned into our strict shape, dropping junk."""
    cleaned: list[dict] = []
    for item in raw:
        if isinstance(item, str):
            text, category, difficulty = item, "behavioral", "mid"
        elif isinstance(item, dict):
            text = (
                item.get("text")
                or item.get("question")
                or item.get("question_text")
                or ""
            )
            category = str(item.get("category") or item.get("type") or "behavioral").lower()
            difficulty = str(item.get("difficulty") or "mid").lower()
        else:
            continue

        text = strip_scenario_prefix(str(text).strip())
        if not text or len(text) < 8:
            continue
        cleaned.append(
            {
                "text": text,
                "category": category if category in _VALID_CATEGORIES else "behavioral",
                "difficulty": difficulty if difficulty in _VALID_DIFFICULTIES else "mid",
            }
        )
        if len(cleaned) >= count:
            break
    return cleaned


def _is_course_misuse_text(q_text: str, courses: list[str]) -> bool:
    t = (q_text or "").strip()
    if not t:
        return True
    # English questions mentioning "course" theory recitation ("in your course Computer Control Systems")
    if re.search(r"\bcourse(s)?\b|\b coursework \b", t, re.I) and not re.search(r"internship|work experience", t, re.I):
        # Allow "during your studies / coursework project" only if clearly a project, not course theory
        if not re.search(r"project|built|develop", t, re.I):
            return True
    compact = re.sub(r"\s+", "", t).lower()
    course_keys = [re.sub(r"\s+", "", c).lower() for c in courses if len(c) >= 2]
    for ck in course_keys:
        if ck and ck in compact:
            if re.search(r"[「《【\"']" + re.escape(ck) + r"[」》】\"']", compact) or re.search(r"负责的.*" + re.escape(ck), compact):
                return True
            if re.search(r"(知识框架|核心原理|这门课|课程内容|这门课程|《.+》.*(概念|原理|公式|考点))", t) and not re.search(r"实习|项目|工作|岗位", t):
                return True
    return False


def filter_course_misuse_questions(
    questions: list[dict],
    *,
    resume_text: str,
    role: str,
    interview_type: str,
    language: str,
    count: int,
) -> list[dict]:
    """Drop generated questions that treat a course as a system/project or quiz pure course theory.

    Refill dropped slots from resume-grounded internship/project/situational templates so
    the interview still returns exactly `count` diverse, real-interviewer questions.
    """
    courses = extract_courses_from_resume(resume_text or "")
    if not courses:
        return questions[:count]

    course_keys = [re.sub(r"\s+", "", c).lower() for c in courses if len(c) >= 2]
    _bad = lambda q_text: _is_course_misuse_text(q_text, courses)

    kept = [q for q in questions if not _bad(q.get("text", ""))]
    dropped = len(questions) - len(kept)
    if dropped <= 0:
        return questions[:count]

    # Pull replacement questions (prioritising internships/projects/situational, avoiding courses)
    replacements = build_local_resume_questions(
        resume_text=resume_text,
        role=role,
        interview_type=interview_type or "general",
        asked=[q.get("text", "") for q in kept],
        language=language,
        count=dropped + 8,
        categories=["behavioral", "situational", "project", "technical"],
    )
    for r in replacements:
        if len(kept) >= count:
            break
        rt = r.get("text", "")
        if not rt or _bad(rt) or not question_matches_language(rt, language):
            continue
        if _drill_dedup_key(rt) in {_drill_dedup_key(x.get("text", "")) for x in kept}:
            continue
        kept.append(r)
    return kept[:count]


def generate_remaining_questions(
    *,
    target_role: str,
    self_intro: str,
    resume_text: str | None = None,
    interview_type: str = "general",
    persona: str | None = None,
    count: int = 9,
    attempts: int = 3,
    language: str = "en",
) -> list[dict]:
    """Blocking single NIM call that returns the 9 follow-up questions.

    Reuses the shared NIM client. The NIM endpoint intermittently answers
    ``503 Service temporarily overloaded`` under load; because this call sits in the
    critical path of the interview we retry it at the application level (on top of the
    client's own ``max_retries``) rather than dropping the candidate onto the fallback
    bank for what is usually a transient outage.

    Raises RuntimeError (key-free message) once every attempt has failed.
    """
    count = max(1, min(int(count or 9), 12))

    try:
        from app.personas import get_system_prompt  # noqa: PLC0415 - lazy

        system_prompt = get_system_prompt(_persona_enum(persona))
    except Exception:  # noqa: BLE001 - persona is a nicety, not a requirement
        system_prompt = "You are a senior technical interviewer."

    # Hard language lock on the system prompt, stated in the strongest terms.
    #
    # The reported symptom was "I picked Chinese and the questions were still English".
    # Both instructions below say the same thing; that redundancy is deliberate - the
    # system prompt is what the model treats as its governing instruction, and the user
    # prompt below restates the rule next to the actual task.
    if (language or "").startswith("zh"):
        system_prompt += (
            "\n\nCRITICAL: You MUST write every question in Simplified Chinese "
            "(简体中文). Do not use English."
        )
    elif (language or "").startswith("en"):
        system_prompt += "\n\nCRITICAL: You MUST write every question in English only."

    # Language lock on the SYSTEM prompt too, not only in the user prompt.
    #
    # A Chinese resume or self-introduction otherwise pulls the model into replying in that
    # language regardless of the requested output language - the exact symptom reported as
    # "I selected Chinese but the questions were still English". Saying it here as well as
    # in the user prompt removes the ambiguity about which instruction wins.
    if normalise_language(language) == "zh":
        system_prompt += (
            "\n\nLanguage rule: you MUST respond in Simplified Chinese (zh-CN) only. "
            "Never write the question text in English."
        )
    else:
        system_prompt += (
            "\n\nLanguage rule: you MUST respond in English only. Never write the "
            "question text in any other language."
        )

    system_prompt += (
        "\n\nOutput rules: reply with a raw JSON array only. Never wrap it in markdown "
        "code fences, never explain your choices, never include reasoning or thinking."
    )

    user_prompt = build_remaining_questions_prompt(
        target_role=target_role,
        self_intro=self_intro,
        resume_text=resume_text,
        interview_type=interview_type,
        count=count,
        language=language,
    )

    last_error: Exception | None = None
    attempt_count = max(1, attempts)
    for attempt in range(1, attempt_count + 1):
        try:
            raw_text = nim_chat(
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                # 9 long, specific questions can run past 4k tokens; a truncated reply
                # loses its closing bracket and cannot be parsed at all.
                max_tokens=8192,
                temperature=0.6,
            )
            parsed = extract_json_array(raw_text)
            questions = normalise_questions(parsed, count)
            if resume_text:
                questions = filter_course_misuse_questions(
                    questions,
                    resume_text=resume_text,
                    role=target_role,
                    interview_type=interview_type,
                    language=language,
                    count=count,
                )
            questions = force_closing_question(questions, count, language)
            if not questions:
                raise ValueError("the model returned no usable questions")
            if attempt > 1:
                logger.info("question generation succeeded on attempt %d", attempt)
            return questions
        except Exception as exc:  # noqa: BLE001 - retried below
            last_error = exc
            # Full traceback on the final attempt: the caller turns this into an HTTP 500
            # (or the fallback bank), and without it the cause is unrecoverable after the
            # fact.
            log = logger.exception if attempt == attempt_count else logger.warning
            log(
                "question generation attempt %d/%d failed: %s",
                attempt,
                attempt_count,
                exc,
            )
            if attempt < attempt_count:
                time.sleep(2 * attempt)  # 2s, 4s, ... short backoff

    raise RuntimeError(
        f"NIM request failed after {attempt_count} attempts: {last_error}"
    )


# ================================================================================
# Enhanced vision scoring (independent MediaPipe + OpenCV implementation)
# ================================================================================
# ``app.services.vision_service`` is the upstream ground truth and is NOT modified. This
# module adds a stricter, four-dimension score computed from the same MediaPipe model:
#
#   A. Eye Contact        40%  iris offset from the eye corners, ~1s rolling window
#   B. Head Stability     25%  std-dev of yaw / pitch / roll
#   C. Facial Engagement  20%  eyebrow / eyelid / mouth-corner activity
#   D. Composure          15%  low head jitter + low facial jitter
#
# Grading bands for eye contact: 90-100 Mastery, 70-89 Proficiency, 50-69 Developing,
# 0-49 Inadequate.

# --- MediaPipe landmark indices (shared with the browser implementation) -----------
_LM = {
    "left_eye_outer": 33,
    "left_eye_inner": 133,
    "left_iris": 468,
    "right_eye_outer": 263,
    "right_eye_inner": 362,
    "right_iris": 473,
    "left_brow": (105, 107, 66),
    "right_brow": (334, 336, 296),
    "left_lid": (159, 145),
    "right_lid": (386, 374),
    "mouth": (61, 291),
}

VISION_WEIGHTS = {
    "eye_contact_score": 0.40,
    "head_stability_score": 0.25,
    "facial_engagement_score": 0.20,
    "composure_score": 0.15,
}

# ======================================================================================
# ATTENTION RULES.
#
# The eye-contact curve above maps a RATIO, and a ratio cannot see time. Three one-second
# glances spread across a minute and thirty unbroken seconds of looking at the wall produce
# the same number, and an interviewer experiences them as completely different people.
#
# These penalties run on top of the ratio scores, using the per-frame series already collected
# for it. Thresholds are deliberately one-sided: a ceiling only ever lowers a score, so a
# candidate who did nothing wrong can never be penalised by this block.
# ======================================================================================

# Seconds represented by one sampled frame. The sampler walks the clip at a fixed interval, so
# index distance is a time proxy. Kept in one place so the gap rule cannot drift from the maths.
_VISION_SAMPLE_SECONDS = 1.0 / 3.0

# A single unbroken absence of gaze this long is disengagement, not thinking.
ATTENTION_GAP_SECONDS = 3.0
ATTENTION_GAP_CEILING = 55.0

# Share of the answer spent with eyes off camera.
NOT_LOOKING_MILD = 0.30
NOT_LOOKING_MILD_CEILING = 60.0
NOT_LOOKING_SEVERE = 0.50
NOT_LOOKING_SEVERE_CEILING = 35.0

# Share of the answer spent outside the forward-facing head zone.
# 任务书里的"正前方"= yaw 在 ±30° 以内；超出即算偏头。
HEAD_FORWARD_ZONE_DEG = 30.0
HEAD_OFF_CENTER_SHARE = 0.40
HEAD_OFF_CENTER_CEILING = 50.0

# Share of the clip with no face at all. Above this the vision dimension as a whole is capped:
# if the camera could not see the candidate, what little was measured is not a result.
FACE_ABSENT_SHARE = 0.30
FACE_ABSENT_VISION_CEILING = 40.0

# Blinking is normal and free up to this share. Beyond it, 2 points per extra percentage point.
EYES_CLOSED_FREE = 0.15
EYES_CLOSED_PENALTY_PER_POINT = 2.0

EYE_CONTACT_WINDOW = 30        # ~1s at 30fps, per the spec
IRIS_TOLERANCE = 0.08          # +/-8% of half-eye-width counts as perfect
IRIS_FALLOFF = 0.62            # ...reaching zero at 70% of half-eye-width
HEAD_YAW_TOLERANCE_DEG = 10.0  # |yaw| <= 10 deg -> 100
HEAD_YAW_FALLOFF_DEG = 15.0    # ...reaching zero at +/-25 deg
CONTINUITY_WINDOW_SECONDS = 2  # continuity measured over the last 2 seconds
EYE_CLOSED_THRESHOLD = 0.18    # EAR below this is a closed eye
STABILITY_PERFECT_DEG = 5.0    # std <= 5 deg  -> 100
STABILITY_ZERO_DEG = 30.0      # std >= 30 deg -> 0
ENGAGEMENT_TARGET = 0.05       # normalised movement that reads as "engaged"
ENGAGEMENT_CEILING = 0.18      # beyond this reads as jitter, not expression
COMPOSURE_HEAD_MOTION_LIMIT = 0.5   # deg per frame
COMPOSURE_JITTER_LIMIT = 0.04

# Strict eye contact = 0.5 * iris_alignment + 0.3 * head_pose + 0.2 * continuity
EYE_CONTACT_FACTORS = {
    "iris": 0.5,
    "head_pose": 0.3,
    "continuity": 0.2,
}

# EAR landmark pairs: two vertical lid pairs over a horizontal eye-corner distance.
_EAR_POINTS = {
    "left": {"vertical": ((159, 145), (158, 153)), "horizontal": (33, 133)},
    "right": {"vertical": ((386, 374), (385, 380)), "horizontal": (362, 263)},
}


def eye_contact_from_ratio(ratio: float) -> float:
    """Map a share of on-camera frames onto an in-person-interview score.

    ``ratio`` is the fraction of frames where the candidate's face was visible AND their
    gaze was on the camera.

    The bands encode what a human interviewer would actually conclude, rather than a linear
    scale. Ordinary behaviour - blinking, thinking while glancing down, checking notes -
    keeps the ratio in the 0.5-0.8 band, and that band maps to "proficient / developing",
    which is what it deserves. Reaching the bottom tier requires sustained inattention.

    Two hard ceilings sit on top of the curve. Below half of frames on camera an interviewer
    is effectively interviewing someone who is not there, and below a third the candidate has
    made no attempt at contact at all. Returning 65 or 45 in those states - which is what the
    shaped curve alone did - overstated them, because both of those bands still read as
    "acceptable" on the report.
    """
    if ratio < 0.30:
        return min(40.0, max(0.0, 100.0 * ratio / 0.30 * 0.40))
    if ratio < 0.50:
        return min(60.0, max(0.0, 40.0 + (ratio - 0.30) / 0.20 * 20.0))
    if ratio >= 0.85:
        return 95.0  # sustained attention
    if ratio >= 0.70:
        return 80.0  # normal, attentive
    return 65.0  # acceptable, drifting


def eye_contact_band(score: float) -> str:
    """Mastery / Proficient / Developing / Needs Work / Inadequate."""
    if score >= 90:
        return "Mastery"
    if score >= 75:
        return "Proficient"
    if score >= 60:
        return "Developing"
    if score >= 40:
        return "Needs Work"
    return "Inadequate"


def _landmark_point(landmarks, index):
    """Fetch one landmark, tolerating short arrays and None entries."""
    try:
        point = landmarks[index]
    except (IndexError, TypeError):
        return None
    return point


def _landmark_distance(landmarks, a: int, b: int) -> float | None:
    """3D euclidean distance between two landmarks, normalised-camera units."""
    pa = _landmark_point(landmarks, a)
    pb = _landmark_point(landmarks, b)
    if pa is None or pb is None:
        return None
    return math.sqrt(
        (pa.x - pb.x) ** 2 + (pa.y - pb.y) ** 2 + ((pa.z or 0.0) - (pb.z or 0.0)) ** 2
    )


def compute_ear(landmarks, eye: str = "left") -> float | None:
    """Eye Aspect Ratio for one eye.

    ``EAR = (d(p1,p2) + d(p3,p4)) / (2 * d(p5,p6))``

    Open eyes sit around 0.25-0.35, closed around 0.05-0.12.
    """
    spec = _EAR_POINTS.get(eye)
    if spec is None:
        return None
    (v1a, v1b), (v2a, v2b) = spec["vertical"]
    h_a, h_b = spec["horizontal"]
    d1 = _landmark_distance(landmarks, v1a, v1b)
    d2 = _landmark_distance(landmarks, v2a, v2b)
    horizontal = _landmark_distance(landmarks, h_a, h_b)
    if d1 is None or d2 is None or not horizontal or horizontal <= 1e-6:
        return None
    return (d1 + d2) / (2.0 * horizontal)


def is_eye_closed(landmarks, threshold: float = EYE_CLOSED_THRESHOLD) -> dict:
    """Closed-eye verdict from the averaged EAR of both eyes."""
    left_ear = compute_ear(landmarks, "left")
    right_ear = compute_ear(landmarks, "right")
    usable = [value for value in (left_ear, right_ear) if value is not None]
    if not usable:
        return {"closed": False, "avg": None, "left_ear": None, "right_ear": None}
    avg = sum(usable) / len(usable)
    return {
        "closed": avg < threshold,
        "avg": avg,
        "left_ear": left_ear,
        "right_ear": right_ear,
    }


def vision_band(score: float) -> str:
    """Band for a composite vision score.

    Thresholds are deliberately high. The previous ladder started calling 70-84 "Strong",
    which put an ordinary, unremarkable sitting in the same band as a candidate who held
    steady eye contact with an unmoving head and visibly engaged expression - so the report's
    praise was not backed by anything distinctive in the footage. "Proficient" now requires
    80, which is roughly the top third of real performance.
    """
    if score >= 90:
        return "Excellent"
    if score >= 80:
        return "Strong"
    if score >= 65:
        return "Adequate"
    if score >= 50:
        return "Weak"
    if score > 0:
        return "Poor"
    return "Not measured"


def _clamp(value: float, low: float = 0.0, high: float = 100.0) -> float:
    return max(low, min(high, value))


def _euler_from_matrix(matrix) -> tuple[float, float, float]:
    """(pitch, yaw, roll) in degrees from MediaPipe's 4x4 facial transform."""
    import numpy as np  # noqa: PLC0415 - lazy

    r = np.asarray(matrix)[:3, :3]
    sy = math.sqrt(r[0, 0] ** 2 + r[1, 0] ** 2)
    if sy >= 1e-6:
        pitch = math.degrees(math.atan2(r[2, 1], r[2, 2]))
        yaw = math.degrees(math.atan2(-r[2, 0], sy))
        roll = math.degrees(math.atan2(r[1, 0], r[0, 0]))
    else:
        pitch = math.degrees(math.atan2(-r[1, 2], r[1, 1]))
        yaw = math.degrees(math.atan2(-r[2, 0], sy))
        roll = 0.0
    return pitch, yaw, roll


def _frame_iris_alignment(landmarks) -> float | None:
    """Factor A, 0-100: how centred the irises sit inside the eye openings."""
    scores = []
    for outer_i, inner_i, iris_i in (
        (_LM["left_eye_outer"], _LM["left_eye_inner"], _LM["left_iris"]),
        (_LM["right_eye_outer"], _LM["right_eye_inner"], _LM["right_iris"]),
    ):
        outer = _landmark_point(landmarks, outer_i)
        inner = _landmark_point(landmarks, inner_i)
        iris = _landmark_point(landmarks, iris_i)
        if outer is None or inner is None or iris is None:
            continue
        half = abs(outer.x - inner.x) / 2.0
        if half <= 1e-6:
            continue
        centre = (outer.x + inner.x) / 2.0
        ratio = abs(iris.x - centre) / half
        if ratio <= IRIS_TOLERANCE:
            scores.append(100.0)
        else:
            scores.append(_clamp(100.0 * (1.0 - (ratio - IRIS_TOLERANCE) / IRIS_FALLOFF)))
    if not scores:
        return None
    return sum(scores) / len(scores)


def _frame_head_pose_contribution(yaw: float | None) -> float | None:
    """Factor B, 0-100: full marks within +/-10 deg of yaw, zero by +/-25 deg."""
    if yaw is None:
        return None
    magnitude = abs(yaw)
    if magnitude <= HEAD_YAW_TOLERANCE_DEG:
        return 100.0
    return _clamp(
        100.0 * (1.0 - (magnitude - HEAD_YAW_TOLERANCE_DEG) / HEAD_YAW_FALLOFF_DEG)
    )


def _frame_expression_activity(landmarks, interocular: float) -> float:
    """Normalised motion of brows / lids / mouth corners versus the running baseline."""
    import numpy as np  # noqa: PLC0415 - lazy

    if interocular <= 1e-6 or not landmarks:
        return 0.0
    indices = (
        _LM["left_brow"] + _LM["right_brow"] + _LM["left_lid"] + _LM["right_lid"] + _LM["mouth"]
    )
    deltas = []
    for index in indices:
        try:
            point = landmarks[index]
        except (IndexError, TypeError):
            continue
        if point is None:
            continue
        baseline = _EXPRESSION_BASELINE.get(index)
        if baseline is None:
            continue
        deltas.append(
            math.hypot(point.x - baseline[0], point.y - baseline[1]) / interocular
        )
    return sum(deltas) / len(deltas) if deltas else 0.0


# Running baseline of the expression landmarks, updated very slowly so that slow,
# genuine expressions are not mistaken for "no movement".
_EXPRESSION_BASELINE: dict[int, tuple[float, float]] = {}


def _empty_vision_result(error: str | None = None) -> dict[str, Any]:
    """The result of vision that produced no numbers - the ONE shape every failure returns.

    Kept as a single factory because three different failure modes (a missing file, a codec
    that cannot decode, and an exception thrown before the analysis loop) all have to arrive
    downstream looking identical: an honest empty result the report can render, never an
    exception and never a half-filled dict.
    """
    return {
        "eye_contact_score": None,
        "head_stability_score": None,
        "facial_engagement_score": None,
        "composure_score": None,
        "vision_score": None,
        "duration_seconds": 0.0,
        "frames_analyzed": 0,
        "frames_with_face": 0,
        "vision_warning": True,
        "vision_error": error,
        "details": {},
    }


def analyze_video_enhanced(video_path: str | Path) -> dict:
    """Strict four-dimension vision analysis of a recorded clip.

    Independent MediaPipe + OpenCV implementation: ``app/services/vision_service.py`` is
    left untouched. Always returns a dict; on failure the scores are ``None`` and
    ``vision_warning`` is set rather than raising, so the report can degrade honestly.
    """
    result: dict[str, Any] = _empty_vision_result()

    import cv2  # noqa: PLC0415 - lazy
    import numpy as np  # noqa: PLC0415 - lazy

    resolved = Path(video_path)
    if not resolved.is_absolute():
        resolved = resolved.resolve() if resolved.exists() else BACKEND_DIR / resolved
    path = str(resolved)
    if not Path(path).exists():
        logger.warning("Vision: media file missing: %s", path)
        result["vision_error"] = "video_missing"
        return result

    if not _opencv_can_read(path):
        try:
            path = convert_to_mp4(path)
        except Exception as exc:  # noqa: BLE001
            # The exception goes to the LOG, never into `vision_error`.
            #
            # `vision_error` is persisted on the answer row and rendered on the report page,
            # so a raw `f"opencv_decode_failed: {exc}"` put an OpenCV/PyAV traceback - with
            # absolute file paths - in front of the candidate, in red, under a name nothing
            # in the UI could translate. A CODE is the contract here: it survives the trip
            # through the database, it is the same string the UI already maps to a sentence,
            # and the diagnostic detail stays where diagnostics belong.
            logger.warning("Vision: transcode failed for %s: %s", path, exc)
            result["vision_error"] = "video_decode_failed"
            return result

    from app.config import settings  # noqa: PLC0415 - lazy

    # Frame sampling interval.
    #
    # Analysing every frame of a 30 fps clip is the single most expensive thing this stage
    # does, and the eye-contact windows average over ~1 s anyway, so sampling every 3rd
    # frame costs no measurable accuracy on a clip of any real length.
    #
    # IMPORTANT: sampling can only ever REDUCE the number of frames a detector sees. A short
    # clip (a candidate answering for a few seconds) can therefore end up with too few
    # sampled frames to contain the face, which surfaces as the misleading
    # "face not visible in most frames" report. That is why there is a second, exhaustive
    # pass below whenever the sampled pass comes back empty - see `_analyze_pass` usage.
    interval = max(1, int(getattr(settings, "cv_frame_sample_interval", 1) or 1))

    capture = cv2.VideoCapture(path)
    if not capture.isOpened():
        result["vision_error"] = f"could not open {path}"
        return result
    fps = capture.get(cv2.CAP_PROP_FPS) or 30.0

    options = vision_face_landmarker_options()

    # Only OPEN-eye frames enter the continuity/contact windows. A closed frame is excluded
    # from the sample set entirely rather than contributing a 0, so a blink or a moment of
    # closed eyes cannot drag the score down - it is reported separately as
    # eyes_closed_ratio. This matches the live HUD, which likewise skips closed frames in
    # both counters. The per-pass bookkeeping lives inside `_analyze_pass`.

    """
    One decode + detect pass over the clip at a given sampling interval.

    Returns a dict of the raw per-pass measurements. Splitting this out is what makes the
    retry below possible: the whole pass is re-runnable, and the accumulators no longer
    depend on closure state, so a second pass starts from a clean slate.
    """
    def _analyze_pass(source_path: str, sample_interval: int, fps_value: float) -> dict:
        counters = {
            "frame_index": 0,
            "frames_analyzed": 0,
            "frames_with_face": 0,
            "closed_frames": 0,
            "ear_samples": [],
            "eye_window": [],
            "angles": [],
            "activity": [],
            "contact_flags": [],
        }
        last_timestamp_s = 0.0

        def continuity_score(now_s: float) -> float:
            """Factor C, 0-100: share of the last CONTINUITY_WINDOW_SECONDS spent in contact."""
            cutoff = now_s - CONTINUITY_WINDOW_SECONDS
            window = [hit for stamp, hit in counters["contact_flags"] if stamp >= cutoff]
            if not window:
                return 100.0
            return _clamp(100.0 * sum(1 for hit in window if hit) / len(window))

        pass_capture = cv2.VideoCapture(source_path)
        if not pass_capture.isOpened():
            return {"error": f"could not open {source_path}"}

        try:
            with create_face_landmarker(options) as landmarker:
                while True:
                    ok, frame_bgr = pass_capture.read()
                    if not ok:
                        break
                    frame_index = counters["frame_index"]
                    if frame_index % sample_interval == 0:
                        counters["frames_analyzed"] += 1
                        rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
                        timestamp_ms = int(frame_index / fps_value * 1000)
                        detected = landmarker.detect_for_video(
                            mediapipe_image(rgb), timestamp_ms
                        )
                        landmarks = getattr(detected, "face_landmarks", None)
                        matrices = getattr(detected, "facial_transformation_matrixes", None)
                        if landmarks and matrices:
                            points = landmarks[0]
                            counters["frames_with_face"] += 1
                            last_timestamp_s = timestamp_ms / 1000.0

                            pitch, yaw, roll = _euler_from_matrix(matrices[0])
                            counters["angles"].append((pitch, yaw, roll))

                            # --- EAR: closed frames never count as eye contact ---
                            eye_state = is_eye_closed(points)
                            if eye_state["closed"]:
                                counters["closed_frames"] += 1
                            if eye_state["avg"] is not None:
                                counters["ear_samples"].append(eye_state["avg"])

                            continuity = continuity_score(last_timestamp_s)
                            if eye_state["closed"]:
                                # Skipped, not zeroed: a closed frame must not appear in the
                                # sample set at all, otherwise involuntary blinks would cost
                                # the candidate points. eyes_closed_ratio is the honest channel
                                # for that signal.
                                #
                                # 这一行原来还会 `contact_flags.append((ts, False))`，也就是把闭眼
                                # 同时记成"没看镜头"：比率被它拉低，注意力惩罚拿它触发"连续 3 秒
                                # 没看镜头"的上限，闭眼惩罚再扣一次 vision_score。同一个行为算三遍。
                                # 闭眼不入序列，只由 eyes_closed_ratio / 闭眼惩罚承担。
                                contact = None
                            else:
                                iris = _frame_iris_alignment(points)
                                pose = _frame_head_pose_contribution(yaw)
                                contact = (
                                    None
                                    if (iris is None or pose is None)
                                    else _clamp(
                                        EYE_CONTACT_FACTORS["iris"] * iris
                                        + EYE_CONTACT_FACTORS["head_pose"] * pose
                                        + EYE_CONTACT_FACTORS["continuity"] * continuity
                                    )
                                )

                            if contact is not None:
                                counters["eye_window"].append(contact)
                                if len(counters["eye_window"]) > EYE_CONTACT_WINDOW:
                                    counters["eye_window"].pop(0)
                                counters["contact_flags"].append(
                                    (last_timestamp_s, contact >= 60.0)
                                )

                            try:
                                interocular = abs(
                                    points[_LM["right_eye_outer"]].x
                                    - points[_LM["left_eye_outer"]].x
                                )
                            except (IndexError, TypeError, AttributeError):
                                interocular = 0.0

                            for index in (
                                _LM["left_brow"]
                                + _LM["right_brow"]
                                + _LM["left_lid"]
                                + _LM["right_lid"]
                                + _LM["mouth"]
                            ):
                                try:
                                    point = points[index]
                                except (IndexError, TypeError):
                                    continue
                                if point is None:
                                    continue
                                stored = _EXPRESSION_BASELINE.get(index)
                                if stored is None:
                                    _EXPRESSION_BASELINE[index] = (point.x, point.y)
                                else:
                                    # Slow drift so sustained expressions still register.
                                    _EXPRESSION_BASELINE[index] = (
                                        stored[0] * 0.98 + point.x * 0.02,
                                        stored[1] * 0.98 + point.y * 0.02,
                                    )
                            counters["activity"].append(
                                _frame_expression_activity(points, interocular)
                            )
                    counters["frame_index"] += 1
        finally:
            pass_capture.release()
            _EXPRESSION_BASELINE.clear()

        counters["last_timestamp_s"] = last_timestamp_s
        return counters

    try:
        pass_data = _analyze_pass(path, interval, fps)
        if pass_data.get("error"):
            result["vision_error"] = pass_data["error"]
            return result

        # Exhaustive retry.
        #
        # Sampling every 3rd frame is fine for a clip of any length, but a SHORT clip (a
        # candidate who answers briefly) can lose the face between samples, and the result
        # would be reported as "face not visible in most frames" - which is wrong and
        # unactionable. When the sampled pass sees no face at all, re-run on every frame
        # before concluding anything. Cost is bounded by a clip that already failed.
        if pass_data["frames_with_face"] == 0 and interval > 1:
            logger.info(
                "[vision] sampled pass (interval=%d) found no face in %d frames; "
                "retrying exhaustively",
                interval,
                pass_data["frames_analyzed"],
            )
            retry = _analyze_pass(path, 1, fps)
            if not retry.get("error") and retry["frames_with_face"] > 0:
                logger.info(
                    "[vision] exhaustive retry found a face in %d/%d frames",
                    retry["frames_with_face"],
                    retry["frames_analyzed"],
                )
                pass_data = retry
    except Exception as exc:  # noqa: BLE001 - degrade, never 500 the report
        result["vision_error"] = str(exc)[:500]
        return result
    finally:
        capture.release()
        _EXPRESSION_BASELINE.clear()

    frame_index = pass_data["frame_index"]
    frames_analyzed = pass_data["frames_analyzed"]
    frames_with_face = pass_data["frames_with_face"]
    eye_window = pass_data["eye_window"]
    angles = pass_data["angles"]
    activity = pass_data["activity"]
    contact_flags = pass_data["contact_flags"]
    ear_samples = pass_data["ear_samples"]
    closed_frames = pass_data["closed_frames"]

    result["duration_seconds"] = round(frame_index / fps, 2) if fps else 0.0
    result["frames_total"] = frame_index
    result["frames_analyzed"] = frames_analyzed
    result["frames_with_face"] = frames_with_face

    face_ratio = (frames_with_face / frames_analyzed) if frames_analyzed else 0.0

    # One diagnostic log so any zero can be traced without guesswork.
    logger.info(
        "[vision] file=%s duration=%.2fs frames_total=%d frames_read=%d frames_with_face=%d "
        "face_ratio=%.2f interval=%d",
        os.path.basename(path),
        result["duration_seconds"],
        frame_index,
        frames_analyzed,
        frames_with_face,
        face_ratio,
        interval,
    )

    if frames_analyzed == 0 or frames_with_face == 0 or face_ratio <= 0.5:
        # WHY it failed, stated precisely. The old single string ("no face in more than half
        # of the frames") was wrong for two of these three cases and sent debugging in the
        # wrong direction.
        if frames_analyzed == 0:
            reason = "video_decode_failed"
            human = "The clip could not be decoded - no frames were readable."
        elif frames_with_face == 0:
            reason = "no_face_detected"
            human = (
                "No face was detected in any frame - the camera may not have been "
                "recording, or the candidate was out of frame."
            )
        else:
            reason = "face_visible_in_most_frames"
            human = (
                f"A face was detected in only {face_ratio:.0%} of frames, which is below "
                "the 50% needed for a reliable measurement."
            )
        logger.warning("[vision] not measured: %s (%s)", reason, human)
        result["vision_warning"] = True
        # Explicitly None, never 0: "not measured" and "scored zero" are different findings.
        result["vision_error"] = reason
        result["details"] = {
            "face_ratio": round(face_ratio, 3),
            "reason": reason,
            "human_reason": human,
        }
        return result

    result["vision_warning"] = False

    # --- A. eye contact ---------------------------------------------------------
    # Ratio of OPEN frames that were actually on-camera.
    #
    # The denominator is `frames_with_face` minus the closed ones, NOT `frames_analyzed`. A
    # candidate who turns to read something off-screen should not be penalised as "not looking
    # at you": those frames simply are not contact samples. Dividing by every analysed frame is
    # what made a perfectly present candidate score near zero.
    #
    # CLOSED FRAMES ARE NOT CONTACT SAMPLES EITHER, and the headline above always said so - the
    # code just did not do it. They were pushed into `contact_flags` as `False`, which counts
    # them as "eyes off camera" here AND subtracts from vision_score in the eyes-closed block
    # further down: one behaviour charged twice, which is what the sampler's own comment
    # ("a closed frame must not appear in the sample set at all... eyes_closed_ratio is the
    # honest channel for that signal") forbids. The flag stays in the series - the gap and
    # continuity rules read it as a time series - but it no longer decides the ratio.
    #
    # BANDED rather than linear. A raw ratio mapped onto 0-100 punishes ordinary behaviour:
    # blinking, thinking while looking down, glancing at notes. In a real in-person interview
    # sustained eye contact around 70-90% of the time is normal and reads as attentive. The
    # bands below encode that: only sustained inattention reaches the bottom tier.
    raw_looking_ratio = None
    eye_contact = None
    # `eye_window` holds the frames that produced an actual gaze measurement, so an empty window
    # means "this clip never measured eye contact" - eyes shut the whole time being the case that
    # happens in practice. Without this guard the ratio below is 0/20 = 0 and the candidate is
    # scored 0 on a dimension that was never observed, which is the exact confusion
    # `None means not measured` exists to prevent (the eyes-closed penalty still applies on top
    # of vision_score, so a genuinely shut-eyed answer is not let off).
    if frames_with_face and eye_window:
        judged_frames = max(1, frames_with_face - closed_frames)
        raw_looking_ratio = sum(1 for _, hit in pass_data["contact_flags"] if hit) / judged_frames
        eye_contact = eye_contact_from_ratio(raw_looking_ratio)

    # --- B. head stability -------------------------------------------------------
    head_stability = None
    head_std = None
    if len(angles) >= 2:
        arr = np.asarray(angles, dtype=float)
        stds = arr.std(axis=0)
        head_std = [round(float(value), 2) for value in stds]
        # Use the WORST axis, not the mean: a head that is rock-steady in yaw but
        # rocking ±12 deg in roll is not a stable head, and averaging would hide it.
        worst_std = float(stds.max())
        # Natural conversation includes nodding and small emphasis movements, so the
        # gradient is gentle: 5 deg -> 100, 15 deg -> 80, 30 deg -> 40. The previous
        # 120 - 4x curve hit 0 at 30 deg, i.e. a firm "no" scored as complete failure.
        head_stability = round(_clamp(120.0 - 2.67 * worst_std), 1)

    # --- C. facial engagement ----------------------------------------------------
    # A person speaking moves their face constantly; the previous curve treated anything
    # above ENGAGEMENT_TARGET as *less* engaged, so an animated, engaged speaker scored
    # worse than a still one. Engagement is now monotonic - more expression is better - with
    # a gentle top end so that jitter is not rewarded.
    engagement = None
    mean_activity = None
    if activity:
        mean_activity = float(np.mean(activity))
        if mean_activity <= ENGAGEMENT_TARGET:
            # Flat affect: score it low but not zero.
            engagement = round(_clamp(40.0 * mean_activity / ENGAGEMENT_TARGET), 1)
        else:
            span = max(ENGAGEMENT_CEILING - ENGAGEMENT_TARGET, 1e-6)
            engagement = round(
                _clamp(70.0 + 30.0 * min(1.0, (mean_activity - ENGAGEMENT_TARGET) / span)),
                1,
            )

    # --- D. composure ------------------------------------------------------------
    composure = None
    head_motion = 0.0
    jitter = 0.0
    if len(angles) >= 2:
        deltas = np.abs(np.diff(np.asarray(angles, dtype=float), axis=0)).mean()
        head_motion = float(deltas)
    if len(activity) >= 2:
        jitter = float(np.std(activity))
    # Floored rather than allowed to reach zero: being calm is the norm, so the neutral
    # state must sit in the middle of the scale instead of at the bottom. Nervous fidgeting
    # still costs points, but ordinary stillness no longer reads as a failure.
    motion_score = _clamp(
        55.0 + 45.0 * (1.0 - min(1.0, head_motion / COMPOSURE_HEAD_MOTION_LIMIT))
    )
    jitter_score = _clamp(
        55.0 + 45.0 * (1.0 - min(1.0, jitter / COMPOSURE_JITTER_LIMIT))
    )
    composure = round(0.6 * motion_score + 0.4 * jitter_score, 1)

    parts = {
        "eye_contact_score": eye_contact,
        "head_stability_score": head_stability,
        "facial_engagement_score": engagement,
        "composure_score": composure,
    }

    # ==================================================================================
    # ATTENTION PENALTIES - the time dimension the ratio curves cannot express.
    # ==================================================================================
    #
    # WHY THIS IS NEEDED
    # ------------------
    # Everything above scores a CANDIDATE-INDEPENDENT RATIO. A candidate who glances away for
    # three one-second beats spread across a whole minute and a candidate who stares at the wall
    # for thirty straight seconds produce the same `raw_looking_ratio`, and therefore the same
    # eye_contact score. An interviewer does not experience them the same way at all: the
    # second one is disengaged, the first one is thinking.
    #
    # So a single long absence is penalised on TOP of the ratio score, using the per-frame
    # `contact_flags` series that was already collected for the ratio in the first place. No
    # new data is required.
    #
    # `contact_flags` is a list of (frame_index, looking) sampled at a fixed interval, so index
    # distance is a proxy for time. The exact seconds-per-sample is carried alongside it.

    attention_findings: list[str] = []

    # --- longest continuous run of not-looking, in seconds -------------------------
    longest_gap_seconds = 0.0
    if pass_data.get("contact_flags"):
        run = 0
        for _, hit in pass_data["contact_flags"]:
            if hit:
                run = 0
            else:
                run += 1
                longest_gap_seconds = max(longest_gap_seconds, run * _VISION_SAMPLE_SECONDS)

    if longest_gap_seconds >= ATTENTION_GAP_SECONDS and eye_contact is not None:
        eye_contact = round(min(eye_contact, ATTENTION_GAP_CEILING), 1)
        attention_findings.append(
            f"lost camera contact for {longest_gap_seconds:.0f}s in a row"
        )

    # --- share of the answer spent NOT looking ------------------------------------
    # `raw_looking_ratio` is None when the clip never produced a gaze measurement; there is no
    # "share spent not looking" to derive from a measurement that does not exist.
    not_looking_share = None
    if raw_looking_ratio is not None:
        not_looking_share = 1.0 - raw_looking_ratio
        if not_looking_share > NOT_LOOKING_SEVERE and eye_contact is not None:
            eye_contact = round(min(eye_contact, NOT_LOOKING_SEVERE_CEILING), 1)
            attention_findings.append(
                f"not looking at the camera for {not_looking_share * 100:.0f}% of the answer"
            )
        elif not_looking_share > NOT_LOOKING_MILD and eye_contact is not None:
            eye_contact = round(min(eye_contact, NOT_LOOKING_MILD_CEILING), 1)
            attention_findings.append(
                f"eyes off camera for {not_looking_share * 100:.0f}% of the answer"
            )

    # --- head deviation share -----------------------------------------------------
    # 任务书要的是"偏离正前方 30 度以上占多少时间"。`angles` 里逐帧存了 (pitch, yaw, roll)，
    # 所以这个比例直接数得出来 —— 数 yaw 超出 ±30° 的帧占比。
    #
    # 这里原本是一个没有定义的 `head_pose_forward_ratio`：NameError 会把整个
    # analyze_video_enhanced 掀掉，前端报告页只剩 `[object Object]`。现在由 angles 现算，
    # 没有可用帧时保持 None（"没测到" 而不是 "0 分"），下面的惩罚块自然跳过。
    off_center_share = None
    if angles:
        yaw_abs = [abs(float(yaw)) for _pitch, yaw, _roll in angles]
        off_center_share = sum(1 for yaw in yaw_abs if yaw > HEAD_FORWARD_ZONE_DEG) / len(yaw_abs)
        if off_center_share > HEAD_OFF_CENTER_SHARE and head_stability is not None:
            head_stability = round(min(head_stability, HEAD_OFF_CENTER_CEILING), 1)
            attention_findings.append(
                f"head outside the forward zone for {off_center_share * 100:.0f}% of the answer"
            )

    # --- face absent --------------------------------------------------------------
    face_absent_share = 1.0 - face_ratio
    if face_absent_share > FACE_ABSENT_SHARE:
        attention_findings.append(
            f"no face detected for {face_absent_share * 100:.0f}% of the recording"
        )

    # --- eyes closed --------------------------------------------------------------
    # 只有份额在这里算，惩罚本身在下面 vision_score 出来之后才施加 —— 原因见那里的注释。
    closed_share = 0.0
    if frames_with_face:
        closed_share = closed_frames / frames_with_face

    # The recomputed eye contact / head stability must replace the pre-penalty values.
    parts["eye_contact_score"] = eye_contact
    parts["head_stability_score"] = head_stability

    vision_score = 0.0
    weight_total = 0.0
    for key, weight in VISION_WEIGHTS.items():
        value = parts[key]
        if value is not None:
            vision_score += float(value) * weight
            weight_total += weight
    # `None` means "not measured", never 0. A zero here is indistinguishable from "the
    # candidate was terrible", which is the opposite of what happened: there were simply no
    # usable frames. The report and the overall-score weighting both key off None.
    vision_score = round(vision_score / weight_total, 1) if weight_total else None

    # --- eyes closed: the penalty, now that there is a score to take it off ---------
    #
    # This block used to sit ABOVE the weighted average, subtracting from a `vision_score` that
    # did not exist yet. Python decides a name is local from the assignment, not the order, so
    # the read raised mid-function:
    #
    #     UnboundLocalError: cannot access local variable 'vision_score'
    #
    # which turned the whole /analyze call into a 500 and left the report page showing
    # `[object Object]`. It fired for anyone who spent more than 15% of the answer with their
    # eyes closed - i.e. exactly the reading-a-note, looking-down case the penalty exists for.
    # A penalty has to be applied to a score, so it goes after the score is built.
    if closed_share > EYES_CLOSED_FREE and vision_score is not None:
        vision_score = round(
            max(
                0.0,
                vision_score - (closed_share - EYES_CLOSED_FREE) * 100 * EYES_CLOSED_PENALTY_PER_POINT,
            ),
            1,
        )
        attention_findings.append(
            f"eyes closed or nearly shut for {closed_share * 100:.0f}% of the answer"
        )

    # A face that was absent for most of the clip caps the WHOLE vision dimension, not just
    # eye contact: if the camera could not see the candidate, nothing about their presence was
    # measured, and an average of whatever few frames did land should not report as a result.
    if face_absent_share > FACE_ABSENT_SHARE and vision_score is not None:
        vision_score = round(min(vision_score, FACE_ABSENT_VISION_CEILING), 1)

    result.update(
        {
            "eye_contact_score": round(eye_contact, 1) if eye_contact is not None else None,
            "head_stability_score": head_stability,
            "facial_engagement_score": round(engagement, 1) if engagement is not None else None,
            "composure_score": composure,
            "vision_score": vision_score,
            # Attention findings, in the candidate's own terms, so the report can say what is
            # wrong instead of leaving the reader to infer it from a number.
            "attention_findings": attention_findings[:4],
            "attention_longest_gap_seconds": round(longest_gap_seconds, 1),
            "attention_not_looking_share": (
                round(not_looking_share, 3) if not_looking_share is not None else None
            ),
            "attention_off_center_share": (
                round(off_center_share, 3) if off_center_share is not None else None
            ),
            "attention_face_absent_share": round(face_absent_share, 3),
            "attention_eyes_closed_share": round(closed_share, 3),
            # Explicit frame accounting so a 0 can always be traced to a cause.
            "frames_total": pass_data["frame_index"],
            "frames_read": pass_data["frames_analyzed"],
            "frames_with_face": frames_with_face,
            "vision_error": None,
            "details": {
                "face_ratio": round(face_ratio, 3),
                "raw_looking_ratio": (
                    round(raw_looking_ratio, 3) if raw_looking_ratio is not None else None
                ),
                "eye_contact_band": eye_contact_band(eye_contact) if eye_contact is not None else "Not measured",
                "vision_band": vision_band(vision_score) if vision_score is not None else "Not measured",
                # --- eye closure (EAR) ---
                "eyes_closed_ratio": (
                    round(closed_frames / frames_with_face, 3) if frames_with_face else 0.0
                ),
                "eyes_closed_frames": closed_frames,
                "ear_threshold": EYE_CLOSED_THRESHOLD,
                "mean_ear": (
                    round(sum(ear_samples) / len(ear_samples), 4) if ear_samples else None
                ),
                "eye_contact_factors": EYE_CONTACT_FACTORS,
                "head_std_deg": head_std,
                "head_motion_deg_per_frame": round(head_motion, 3),
                "expression_activity": round(mean_activity, 4) if mean_activity is not None else None,
                "facial_jitter": round(jitter, 4),
                "weights": VISION_WEIGHTS,
                "frame_sample_interval": interval,
            },
        }
    )
    logger.info(
        "[vision] raw_looking_ratio=%s -> eye_contact=%s | stability=%s engagement=%s "
        "composure=%s -> vision_score=%s",
        (
            f"{raw_looking_ratio:.2f}"
            if raw_looking_ratio is not None
            else "n/a"
        ),
        eye_contact if eye_contact is not None else "not measured",
        head_stability,
        engagement,
        composure,
        vision_score,
    )
    return result


def vision_face_landmarker_options():
    """FaceLandmarker options with blendshapes + transform matrices enabled."""
    import mediapipe as mp
    from mediapipe.tasks.python import vision
    from mediapipe.tasks.python.core.base_options import BaseOptions

    model_path = str(ensure_mediapipe_model())
    return vision.FaceLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=model_path),
        running_mode=vision.RunningMode.VIDEO,
        num_faces=1,
        output_face_blendshapes=True,
        output_facial_transformation_matrixes=True,
    )


def create_face_landmarker(options):
    from mediapipe.tasks.python import vision

    return vision.FaceLandmarker.create_from_options(options)


def mediapipe_image(rgb_array):
    import mediapipe as mp

    return mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb_array)


def ensure_mediapipe_model() -> Path:
    """Path to the local face_landmarker.task, downloading it on first use."""
    from app.config import settings  # noqa: PLC0415 - lazy

    path = Path(settings.mediapipe_model_path)
    if path.exists():
        return path
    import urllib.request

    path.parent.mkdir(parents=True, exist_ok=True)
    url = (
        "https://storage.googleapis.com/mediapipe-models/face_landmarker/"
        "face_landmarker/float16/1/face_landmarker.task"
    )
    logger.info("downloading MediaPipe face model to %s", path)
    urllib.request.urlretrieve(url, path)
    return path


async def analyze_vision_enhanced(video_path: str | Path) -> dict:
    """Async wrapper: the implementation is CPU-bound and must not block the loop.

    THE CATCH-ALL BELONGS HERE, and this is the only place it can be complete.

    The analysis function handles its own decode failures, but its SETUP runs outside any
    handler: `import cv2`, resolving the face-landmarker options and opening the capture all
    happen before the frame loop's try. A missing codec, a native crash in the landmarker or
    a file that vanishes mid-analysis therefore escaped as a raised exception, and no caller
    wraps this - `session_analysis.analyze_answer` calls it directly - so the exception
    travelled up and out to whatever was rendering at the time.

    One try around the whole pipeline turns every one of those into the same empty result the
    rest of the system already knows how to store and display.
    """
    try:
        return await asyncio.to_thread(analyze_video_enhanced, str(video_path))
    except Exception as exc:  # noqa: BLE001 - vision must never take the report down
        logger.exception("Vision pipeline failed for %s: %s", video_path, exc)
        return _empty_vision_result("vision_failed")


# ================================================================================
# Media helpers
# ================================================================================

AUDIO_SUFFIXES = {".webm", ".mp4", ".m4a", ".mp3", ".wav", ".ogg", ".opus", ".mkv", ".mov"}


def guess_media_suffix(filename: str | None, fallback: str = ".webm") -> str:
    """Return a suffix PyAV/faster-whisper can decode for an uploaded blob."""
    if filename:
        suffix = Path(filename).suffix.lower()
        if suffix in AUDIO_SUFFIXES:
            return suffix
        if suffix in {".webm", ".m4v"}:
            return ".webm"
    return fallback


def resolve_media_path(stored: str | None) -> Path | None:
    """Resolve a stored ``video_path`` (absolute, legacy ``../data/...``, or bare name)."""
    if not stored:
        return None
    raw = str(stored).strip().strip('"')
    if not raw:
        return None
    candidate = Path(raw)
    candidates: list[Path] = []
    if candidate.is_absolute():
        candidates.append(candidate)
    else:
        candidates.extend(
            [
                (Path.cwd() / candidate),
                (BACKEND_DIR / candidate),
                (BACKEND_DIR.parent / candidate),
                (BACKEND_DIR / "data" / "videos" / candidate.name),
            ]
        )
    for item in candidates:
        try:
            if item.exists():
                return item.resolve()
        except OSError:  # pragma: no cover
            continue
    return candidates[0] if candidates else None


# ================================================================================
# Stage 1 - speech transcription (faster-whisper)
# ================================================================================

#: Substrings that identify "the speech model could not be obtained" rather than "this
#: particular clip could not be decoded". The former is an environment problem the user can
#: fix; the latter is per-request. They must not share a status code.
#:
#: This list lives here, next to the code that RAISES the exceptions it matches, rather than
#: in the route that has to classify them. It used to live in the route - which only worked
#: while the raw exception text was being forwarded all the way up. Now that a failure is
#: reported as a code, the discrimination has to happen where the exception still exists.
MODEL_FAILURE_MARKERS = (
    "huggingface",
    "hf_hub",
    "local_entry_not_found",
    "couldn't connect",
    "connectionerror",
    "repository not found",
    "no such file or directory",
    "model not found",
    "whisper",
    "openai/whisper",
)


def looks_like_model_failure(message: str) -> bool:
    """True when an exception message means "no model", not "bad clip"."""
    lowered = str(message).lower()
    return any(marker in lowered for marker in MODEL_FAILURE_MARKERS)


@dataclass(slots=True)
class SpeechMetrics:
    transcript: str = ""
    word_count: int = 0
    speech_duration_seconds: float = 0.0
    media_duration_seconds: float = 0.0
    speaking_pace_wpm: float = 0.0
    filler_word_count: int = 0
    language: str = "en"
    media_has_audio: bool = True
    error: str | None = None


def probe_has_audio(media_path: str | Path) -> bool:
    """True when the container carries a decodable audio stream.

    faster-whisper raises ``IndexError`` on video-only files, which would otherwise turn
    a silent/ camera-only recording into an HTTP 500. Probing first lets us return an
    honest "no audio" result instead.
    """
    try:
        import av  # noqa: PLC0415 - lazy

        with av.open(str(media_path)) as container:
            return len(list(container.streams.audio)) > 0
    except Exception:  # noqa: BLE001 - let the real transcode attempt report the problem
        return True


def _transcribe_sync(
    media_path: str,
    prompt: str | None,
    language: str | None = None,
) -> SpeechMetrics:
    """Blocking speech stage.

    Reuses the shared model instance from ``transcription_service`` for every clip. The old
    two-branch version fell back to ``transcribe_clip`` when no prompt was supplied, which
    meant the good decoder settings below only ran when Web Speech had already succeeded -
    i.e. precisely when they were not needed. Everything now goes through one path.

    ``language`` pins the decoding language. It is normalised first, so only a clean "en"/"zh"
    reaches faster-whisper and anything else still auto-detects as before.
    """
    service = _transcription_service()

    if not probe_has_audio(media_path):
        logger.info("No audio track in %s; returning an empty transcript", media_path)
        return SpeechMetrics(media_has_audio=False)

    try:
        # ==================================================================================
        # WHY THIS ALWAYS DRIVES THE MODEL DIRECTLY
        # ==================================================================================
        # This used to fall through to `service.transcribe_clip(media_path)` whenever the
        # caller supplied no prompt - and the caller supplies a prompt only when the browser's
        # SpeechRecognition produced something.
        #
        # That is the exact condition under which recognition is failing. When Web Speech
        # returns nothing (an "en-US" recogniser fed Chinese, a denied permission, a browser
        # without the API), `prompt` is empty, so the clip took the legacy branch and was
        # decoded with NONE of the settings below: no VAD, no beam search, no language hint.
        #
        # So the better settings applied only when the better input already existed. The
        # branch is gone; every clip now gets the same decoder configuration.
        #
        # Nothing else changes: `_get_model()` is still the SINGLE shared instance (SI-3) and
        # `service._count_fillers` is still the upstream filler counter, so `app/services`
        # stays untouched and only one model is ever resident.
        # ==================================================================================
        model = service._get_model()  # shared, lazily loaded (SI-3)

        # Priming prompt.
        #
        # Whisper's decoder is steered by the prompt far more than by the audio alone, and an
        # interview vocabulary is a strong prior: told about "项目经历" and "技术方案", the model
        # reaches for those words when the audio is ambiguous, instead of emitting a fluent
        # wrong sentence that then gets scored as if the candidate had said it.
        #
        # The candidate's own partial transcript (the `prompt` argument) is APPENDED, because
        # it disambiguates names and jargon that no static priming list can guess.
        hint = normalise_language(language) if language else ""
        priming = ZH_TRANSCRIBE_PRIMER if hint == "zh" else EN_TRANSCRIBE_PRIMER
        initial_prompt = f"{priming} {prompt}"[-300:].strip() if prompt else priming

        whisper_kwargs: dict[str, Any] = {
            "beam_size": 5,
            "word_timestamps": True,
            "initial_prompt": initial_prompt,
            # Skip silence before decoding. faster-whisper hallucinates fluent sentences out
            # of pure silence when handed it unguarded, and those inventions are then scored
            # as if the candidate had said them. VAD removes the dead air first, so only real
            # speech reaches the model.
            "vad_filter": True,
            "vad_parameters": {
                # 500ms is long enough to ignore a pause between sentences and short enough
                # to keep "and then I..." intact. The default (2000ms) routinely truncated
                # short answers, because a candidate answering a question in one breath
                # produces internal pauses that a 2s gate reads as the end of speech.
                "min_silence_duration_ms": 500,
            },
            # Guard against the runaway single segment produced by a long trailing silence.
            "condition_on_previous_text": False,
        }
        # Pin the decoding language when the client told us which one to expect. Only a
        # normalised "en"/"zh" is forwarded; anything else leaves faster-whisper to
        # auto-detect, which is the previous behaviour.
        #
        # Pinning matters more than it looks: with no hint, faster-whisper decodes the first
        # few seconds to decide the language, and a candidate who opens with "so, um, yeah"
        # gives it nothing to go on - which is one way Chinese audio gets transcribed as English.
        if hint:
            whisper_kwargs["language"] = hint
            logger.info("Transcribing with language hint: %s", hint)
        segments, info = model.transcribe(media_path, **whisper_kwargs)
        segments = list(segments)
        transcript = " ".join(segment.text.strip() for segment in segments).strip()
        # CJK-aware: `len(transcript.split())` reports 1 for a complete Chinese answer
        # (no spaces), which zeroed out both the content score and the words-per-minute pace.
        word_count = count_words(transcript)
        speech_duration = (segments[-1].end - segments[0].start) if segments else 0.0
        wpm = (word_count / (speech_duration / 60.0)) if speech_duration > 0 else 0.0
        media_duration = float(getattr(info, "duration", 0.0) or speech_duration)
        return SpeechMetrics(
            transcript=transcript,
            word_count=word_count,
            speech_duration_seconds=round(speech_duration, 2),
            media_duration_seconds=round(media_duration, 2),
            speaking_pace_wpm=round(wpm, 1),
            filler_word_count=service._count_fillers(transcript, get_filler_words()),
            language=getattr(info, "language", "en"),
        )
    except Exception as exc:  # noqa: BLE001 - degrade to "no speech", never 500
        # A CODE, not the exception. This string is persisted and shown on the report; the
        # raw PyAV/faster-whisper message names internal files and absolute paths and is not
        # something a candidate can act on. The detail is logged instead.
        #
        # The code is classified HERE, while the exception still exists: a missing model is
        # an environment problem the user can fix and is answered with 503, whereas a bad clip
        # is per-request and answered with 422. That distinction used to be recovered
        # downstream from the raw text, which is no longer available once the message is a code.
        logger.warning("Transcription failed for %s: %s", media_path, exc)
        code = "speech_model_unavailable" if looks_like_model_failure(exc) else "audio_decode_failed"
        return SpeechMetrics(error=code)


async def transcribe_media(
    media_path: str | Path,
    prompt: str | None = None,
    language: str | None = None,
) -> SpeechMetrics:
    """Transcribe any audio/video container faster-whisper can decode (PyAV).

    ``language`` ("en" | "zh") is an optional decoding hint supplied by the client so a
    Chinese answer is not mis-detected. ``None`` keeps auto-detection.
    """
    return await asyncio.to_thread(_transcribe_sync, str(media_path), prompt, language)


# ================================================================================
# Stage 2 - body-language analysis (MediaPipe Face Landmarker)
# ================================================================================

def _opencv_can_read(path: str) -> bool:
    """True when cv2.VideoCapture can decode at least one frame of ``path``."""
    try:
        import cv2  # noqa: PLC0415 - lazy

        capture = cv2.VideoCapture(path)
        try:
            if not capture.isOpened():
                return False
            # Some WebM/VP9 files "open" but decode nothing; force a real frame.
            ok, _frame = capture.read()
            return bool(ok)
        finally:
            capture.release()
    except Exception:  # noqa: BLE001
        return False


def convert_to_mp4(src: str) -> str:
    """Transcode an undecodable clip to H.264/AAC MP4 with PyAV.

    Chrome's MediaRecorder emits VP8/VP9 + Opus inside WebM. Depending on how
    opencv-python was built, its bundled FFmpeg may refuse that combination even
    though the file is perfectly valid. Remuxing to MP4 keeps MediaPipe able to read
    the clip instead of silently returning "no face detected".
    """
    import av  # noqa: PLC0415 - lazy

    import cv2  # noqa: PLC0415 - lazy

    target_dir = BACKEND_DIR / "temp"
    target_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha1(f"{src}:{Path(src).stat().st_mtime_ns}".encode()).hexdigest()[:16]
    out_path = target_dir / f"converted_{digest}.mp4"
    if out_path.exists():
        return str(out_path)

    logger.info("Converting %s -> %s (OpenCV could not decode the original)", src, out_path.name)
    with av.open(src) as in_container, av.open(str(out_path), mode="w") as out_container:
        out_stream = out_container.add_stream("h264", rate=30)
        for frame in in_container.decode(video=0):
            for converted in out_stream.encode(frame):
                out_container.mux(converted)
        for converted in out_stream.encode():
            out_container.mux(converted)
    # Validate the conversion actually produced something OpenCV can read.
    if not _opencv_can_read(str(out_path)):
        raise RuntimeError(f"converted file is still unreadable by OpenCV: {out_path}")
    return str(out_path)


# ================================================================================
# Stage 3 - content quality (NVIDIA NIM, OpenAI-compatible)
# ================================================================================

#: Words that carry no answer content. An answer made ONLY of these is not a weak answer,
#: it is a non-answer, and it must not be allowed to collect points for the courtesy of
#: being polite. Both Latin and Chinese forms are included because the transcript may be in
#: either script, and Chinese answers are not whitespace-tokenised the way English ones are.
_FILLER_ONLY_TOKENS = frozenset(
    {
        # English
        "hello", "hi", "hey", "um", "uh", "ah", "oh", "ok", "okay", "yeah", "yes", "no",
        "sure", "thanks", "thank", "you", "mm", "hmm", "eh", "wow", "so", "well", "yeah",
        "haha", "right", "true", "fine", "good", "nice", "cool", "done", "yep", "nope",
        # Chinese
        "嗯", "啊", "哦", "呃", "唉", "好的", "是", "是的", "对", "对啊", "没有", "好", "行",
        "嗯嗯", "啊啊", "谢谢", "谢谢您", "就这样", "没有了", "可以", "没问题",
    }
)

#: Minimum words before an answer is judged on its merits, mapped to the ceiling that applies
#: up to the next threshold. A short answer cannot be a strong answer: there is no substance
#: to be strong ABOUT. This caps what the LLM's verdict can do without discarding it, so a
#: genuinely concise-but-good answer keeps its relative quality - it just cannot reach the
#: top band on three sentences.
_CONTENT_LENGTH_CEILINGS: tuple[tuple[int, float], ...] = (
    (10, 0.0),     # < 10 words  -> 0   (see below)
    (30, 25.0),    # < 30 words  -> 25
    (60, 50.0),    # < 60 words  -> 50
    (100, 70.0),   # < 100 words -> 70
    (200, 85.0),   # < 200 words -> 85
    # 200+ words -> no ceiling (100)
)

# Real interviewer calibration: what a one-minute answer can plausibly demonstrate.
#
# A candidate gets 60 seconds. An answer that reaches the top band has to have spent that
# minute on situation, task, action and result - there is no way to do that in thirty words
# however well chosen they are. The previous ladder (<10 -> 15, <30 -> 40, <60 -> 65,
# <100 -> 80) was far too generous in exactly the region where LLM graders are most
# generous: a polite thirty-word non-answer still scored "40", which reads as a D on the
# letter scale but still cleared the bar the report called "proficient".
#
# The <10 -> 0 rung is the important one. Under ten words is not a short answer, it is a
# non-answer, and it is scored as one. `is_filler_only` catches the literal "hello hello
# hello" case; this catches the subtler "yes, I did that" case that has real words in it.
_CONTENT_LENGTH_CEILINGS_NOTE = "banded by what is achievable in a 60-second answer"



def _tokenise_for_length(text: str) -> list[str]:
    """Split a transcript into comparable tokens.

    Chinese is written without spaces, so ``str.split()`` returns one enormous "word" and
    every Chinese answer would fall into the <10 bucket and be capped at 15 regardless of how
    much was actually said. CJK is therefore segmented into meaningful multi-character words
    where possible, and the filler check is run on whole clauses before segmentation so that
    "好的" is recognised as one token rather than two stray characters.
    """
    tokens: list[str] = []
    for chunk in (text or "").split():
        if not any("一" <= ch <= "鿿" for ch in chunk):
            tokens.append(chunk)
            continue
        # Pull the CJK runs out and segment each into words (a tiny greedy longest-match over
        # the filler vocabulary plus single characters for anything unrecognised).
        cjk_runs = re.findall(r"[一-鿿]+", chunk)
        for run in cjk_runs:
            tokens.extend(_segment_cjk(run))
        latin = re.sub(r"[一-鿿]+", "", chunk)
        if latin.strip():
            tokens.append(latin)
    return tokens


def count_words(text: str | None) -> int:
    """Word count that is correct for BOTH English and Chinese.

    WHY THIS EXISTS
    ---------------
    Three places used ``len(text.split())`` to count words. That is correct for English and
    catastrophically wrong for Chinese, which is written without spaces: a complete,
    well-answered Chinese reply comes back as ONE "word".

    That single line was the cause of the reported symptom "the answer timeline shows empty
    bars and 0w". The per-answer ``word_count`` was ~1, and because the content score, the
    speaking pace in words-per-minute and the session-wide ``total_words`` rollup are all
    derived from ``word_count``, an otherwise strong Chinese answer scored as though the
    candidate had said nothing.

    It never showed up in English, which is why it survived so long: the bug is invisible in
    exactly half the supported languages.

    The count is delegated to ``_tokenise_for_length``, the same CJK-aware segmenter the
    content-length buckets already use, so a word count and a length bucket can never disagree
    about what a word is.
    """
    return len(_tokenise_for_length(text or ""))


def _segment_cjk(run: str) -> list[str]:
    """Greedy longest-match segmentation of a CJK run against the known filler words."""
    tokens: list[str] = []
    index = 0
    # Longest filler phrase first, otherwise "好的" would always split as "好" + "的".
    vocabulary = sorted(_FILLER_ONLY_TOKENS, key=len, reverse=True)
    while index < len(run):
        for word in vocabulary:
            if word and run.startswith(word, index):
                tokens.append(word)
                index += len(word)
                break
        else:
            tokens.append(run[index])
            index += 1
    return tokens


def is_filler_only(text: str) -> bool:
    """True when an answer contains nothing but greetings/fillers."""
    tokens = [
        re.sub(r"^[.,!?;:。，！？、]+|[.,!?;:。，！？、]+$", "", t).lower()
        for t in _tokenise_for_length(text)
    ]
    tokens = [t for t in tokens if t]
    return bool(tokens) and all(t in _FILLER_ONLY_TOKENS for t in tokens)


def content_length_cap(transcript: str) -> float | None:
    """Highest score this answer may reach given its length, or None if long enough."""
    length = len(_tokenise_for_length(transcript or ""))
    for threshold, ceiling in _CONTENT_LENGTH_CEILINGS:
        if length < threshold:
            return ceiling
    return None


def apply_content_score_guard(transcript: str, ai_score: float | None) -> float | None:
    """Clamp an LLM content score to what the answer's length can actually support.

    WHY THIS EXISTS
    ---------------
    The reported failure was "I said hello a few times and got 31". The LLM is grading the
    text it is given and will happily return a mid-range score for politeness - it has no
    incentive to return 0 for a short reply, because a score is a score. But a score for a
    non-answer is a false signal: the report says "Developing" for someone who never
    answered, and the candidate is coached on a criticism of an answer they did not give.

    So the LLM's number is treated as an upper bound, not the verdict. It still decides the
    ordering between two equally short answers; length only decides the band they can reach.
    """
    if ai_score is None:
        return None
    text = (transcript or "").strip()
    if not text:
        return 0.0
    tokens = _tokenise_for_length(text)
    if is_filler_only(text):
        logger.info("[score] content gated to 0: answer is filler-only (%d tokens)", len(tokens))
        return 0.0
    # Under ten tokens is a non-answer regardless of how confidently it was phrased. This is
    # the rule that makes "I said hello a few times and got 31" impossible: the LLM's score is
    # discarded outright rather than capped, because a grade implies an assessment and there
    # is nothing here to assess.
    if len(tokens) < 10:
        logger.info("[score] content gated to 0: only %d tokens (< 10)", len(tokens))
        return 0.0
    cap = content_length_cap(text)
    if cap is not None and ai_score > cap:
        logger.info(
            "[score] content capped %.1f -> %.1f: answer has only %d tokens",
            ai_score, cap, len(tokens),
        )
        return cap
    return ai_score

@dataclass(slots=True)
class ContentMetrics:
    quality_score: float | None = None
    star_rating: str | None = None
    relevance: str | None = None
    strengths: list[str] = field(default_factory=list)
    suggestions: list[str] = field(default_factory=list)
    content_error: str | None = None


async def analyze_content_quality(
    *,
    transcript: str,
    question_text: str,
    target_role: str,
    persona: str | None = None,
    interview_type: str | None = None,
) -> ContentMetrics:
    """Score one answer with the real LLM. Never raises; errors come back as data.

    ``interview_type`` selects the rubric emphasis (Direction 4). The persona owns the
    voice (technical persona -> tech lead), while the interview type owns what is being
    graded, so Technical runs are not scored like behavioural ones.
    """
    transcript = (transcript or "").strip()
    if not transcript:
        return ContentMetrics(content_error="empty_transcript")

    api_key = resolve_nim_api_key()
    if not api_key:
        # A code, not an instruction: where the key goes is the Settings page's business, and
        # hardcoding a filesystem path into a string that is stored per answer and rendered on
        # the report is how a UI ends up telling candidates about backend/data/.
        return ContentMetrics(content_error="missing_api_key")

    try:
        content_service = _content_service()
        persona_enum = _persona_enum(persona)
        # The persona owns the interviewer's voice (technical -> tech lead); the
        # interview type owns what is being graded, so the rubric focus is appended to
        # the question text rather than replacing it.
        judged_question = (
            f"{question_text or 'General interview question'}\n\n"
            f"[Scoring focus for this "
            f"{(interview_type or 'general').strip().lower()} interview] "
            f"{scoring_focus(interview_type)}"
        )
        # The client and model now come from the Settings configuration
        # (get_llm_client -> llm_config.json), instead of the hardcoded NVIDIA
        # endpoint and model name inside content_service. Passing the client bypasses
        # the hardcoded OpenAI(...) construction in the latter. Passing None (when the
        # client cannot be constructed) means falling back to the legacy behavior, so
        # we will not crash just because the configuration file is missing.
        client = get_llm_client()
        result = await asyncio.to_thread(
            content_service.analyze_content,
            transcript=transcript,
            question_text=judged_question,
            target_role=target_role or "unspecified role",
            persona=persona_enum,
            api_key=api_key,
            client=client,
            model=get_nim_model(),
        )
    except Exception as exc:  # noqa: BLE001 - optional stage, never fatal
        # Code, not exception: `content_error` is stored on the answer and rendered on the
        # report. (The provider's own error message is already classified and surfaced by the
        # Settings page's connection test, which is the screen where it is actionable.)
        logger.warning("Content analysis failed: %s", exc)
        return ContentMetrics(content_error="content_score_failed")

    try:
        payload = json.loads(result.feedback)
        strengths = list(payload.get("strengths") or [])
        suggestions = list(payload.get("suggestions") or [])
    except (ValueError, TypeError, AttributeError):
        strengths, suggestions = [], []

    star_value = getattr(result.star_rating, "value", result.star_rating)
    final_score = apply_content_score_guard(transcript, result.quality_score)
    logger.info(
        "[score] words=%d | raw_ai=%s | final_content=%s",
        len(_tokenise_for_length(transcript)),
        result.quality_score,
        final_score,
    )
    return ContentMetrics(
        quality_score=final_score,
        star_rating=str(star_value) if star_value is not None else None,
        relevance=result.relevance,
        strengths=strengths,
        suggestions=suggestions,
    )


# ================================================================================
# Scoring / aggregation helpers (pure functions - easy to reason about and test)
# ================================================================================

# Outside this range an interviewer stops following the words, so pace is capped rather than
# merely penalised. The ideal band above is much narrower - this is the "unfollowable" band.
WPM_UNFOLLOWABLE_LOW = 80.0
WPM_UNFOLLOWABLE_HIGH = 220.0
WPM_UNFOLLOWABLE_CAP = 60.0

# Filler words as a share of everything said. Above one in ten the delivery stops sounding like
# an interview answer. Each percentage point beyond that costs 3 points.
FILLER_RATE_FREE = 0.10
FILLER_RATE_PENALTY_PER_POINT = 3.0


def pace_score(wpm: float) -> float:
    """0-100 fluency score from speaking pace.

    Two regimes. Inside a sane conversational range the existing shaped curve applies, so the
    ideal band is still worth the most. Outside ``WPM_UNFOLLOWABLE_LOW..HIGH`` - too slow to be
    an answer, or so fast the interviewer cannot track it - the score is capped hard at
    ``WPM_UNFOLLOWABLE_CAP`` instead of decaying further, because past that point the
    difference between 40 wpm and 20 wpm does not change the hire decision.
    """
    if not wpm or wpm <= 0:
        return 0.0
    if wpm < WPM_UNFOLLOWABLE_LOW or wpm > WPM_UNFOLLOWABLE_HIGH:
        return WPM_UNFOLLOWABLE_CAP
    if IDEAL_WPM_LOW <= wpm <= IDEAL_WPM_HIGH:
        return 100.0
    if wpm < IDEAL_WPM_LOW:
        span = max(IDEAL_WPM_LOW, 1.0)
        return max(0.0, 100.0 * (1.0 - (IDEAL_WPM_LOW - wpm) / span))
    span = max(IDEAL_WPM_HIGH, 1.0)
    return max(0.0, 100.0 * (1.0 - (wpm - IDEAL_WPM_HIGH) / (span * 2)))


def filler_penalty(word_count: int, filler_count: int) -> float:
    """Points to deduct for filler-word rate above ``FILLER_RATE_FREE``."""
    words = max(1, word_count or 1)
    rate = (filler_count or 0) / words
    if rate <= FILLER_RATE_FREE:
        return 0.0
    return (rate - FILLER_RATE_FREE) * 100.0 * FILLER_RATE_PENALTY_PER_POINT


def confidence_score(*, word_count: int, wpm: float, filler_count: int) -> float:
    """Derived 0-100 delivery-confidence proxy from the speech metrics."""
    length_component = min(1.0, (word_count or 0) / IDEAL_WORD_TARGET)
    pace_component = pace_score(wpm) / 100.0
    words = max(1, word_count or 1)
    filler_component = max(0.0, 1.0 - (filler_count or 0) / words * 6.0)
    score = 100.0 * (0.45 * length_component + 0.35 * pace_component + 0.20 * filler_component)
    # The filler component already fades smoothly; this is the hard, stated penalty on top of
    # it, so "too many fillers" is a rule rather than a curve.
    score -= filler_penalty(word_count, filler_count)
    return round(_clamp(score), 1)


def mean(values: Iterable[float | None]) -> float | None:
    """Average of the non-null values, or ``None`` when there are none."""
    cleaned = [float(v) for v in values if v is not None]
    if not cleaned:
        return None
    return sum(cleaned) / len(cleaned)


# Backwards-compatible private alias used by session_analysis.
_mean = mean


def _clamp(value: float, low: float = 0.0, high: float = 100.0) -> float:
    return max(low, min(high, value))


  # Weights mirror what a real interviewer actually decides on. Content is 50% because what
  # was SAID is the only dimension a candidate can fully control and the only one a hire
  # decision survives without. Vision is 30%: it matters, but a candidate who answers well
  # and looks uncomfortable is hireable, whereas a candidate who answers nothing and looks
  # great is not. Audio is the remaining 20%.
_CONTENT_WEIGHT = 0.50
_VISION_WEIGHT = 0.30
_AUDIO_WEIGHT = 0.20

# When a dimension is missing its weight is redistributed across the ones that remain - but
# content may never drop below this share. Without the floor, a candidate whose camera failed
# for the whole interview would be scored 20% content / 80% delivery and could reach "Hire"
# on an audio file, which is not an interview result.
_CONTENT_MIN_SHARE = 0.60

# Below this content score the interview cannot be a hire however well the candidate presented.
# A weak answer with perfect body language is a "Lean No Hire" at best.
_CONTENT_FAIL_THRESHOLD = 30.0
_CONTENT_FAIL_TOTAL_CAP = 40.0


def _reweighted(
    *, content: float | None, eye_contact: float | None, posture: float | None, confidence: float | None
) -> tuple[float, dict[str, float]]:
    """Sum the weighted parts, redistributing missing dimensions.

    Returns ``(total, breakdown)``. The breakdown is the per-dimension contribution actually
    used, so the report can show a candidate WHY a number came out the way it did instead of
    asking them to trust a single opaque total.
    """
    # Vision arrives as two separate numbers (gaze and posture); they share the vision budget.
    vision = None
    vision_parts = [v for v in (eye_contact, posture) if v is not None]
    if vision_parts:
        vision = sum(vision_parts) / len(vision_parts)

    present = {"content": content, "vision": vision, "audio": confidence}
    available = [k for k, v in present.items() if v is not None]
    missing = len(present) - len(available)

    if not available:
        return 0.0, {}

    base = {"content": _CONTENT_WEIGHT, "vision": _VISION_WEIGHT, "audio": _AUDIO_WEIGHT}
    total_weight = sum(base[k] for k in available)
    weights = {k: base[k] / total_weight for k in available}

    # Enforce the content floor by pulling the surplus back from the other dimensions.
    #
    # ONLY when something was actually redistributed. The floor is a guard on redistribution,
    # not a rewrite of the base weights: applying it unconditionally would quietly turn the
    # 50/30/20 base into 60/24/16 for every session, including the ones where all three
    # dimensions were measured and no rebalancing was needed.
    if missing and content is not None and weights["content"] < _CONTENT_MIN_SHARE and len(available) > 1:
        deficit = _CONTENT_MIN_SHARE - weights["content"]
        others = [k for k in available if k != "content"]
        pool = sum(weights[k] for k in others)
        if pool > 0:
            for k in others:
                weights[k] -= deficit * (weights[k] / pool)
            weights["content"] = _CONTENT_MIN_SHARE

    breakdown = {k: _clamp(present[k]) * weights[k] for k in available}
    return sum(breakdown.values()), {k: round(v, 2) for k, v in breakdown.items()}


def overall_score(
    *, content: float | None, eye_contact: float | None, posture: float | None, confidence: float | None
) -> float:
    """Weighted 0-100 total: content 50, vision 30, audio 20.

    Missing dimensions redistribute their weight, subject to a floor on content's share. A
    total below ``_CONTENT_FAIL_THRESHOLD`` in content is additionally capped, so presentation
    cannot rescue an answer that was not given.
    """
    total, _ = _reweighted(
        content=content, eye_contact=eye_contact, posture=posture, confidence=confidence
    )
    if content is not None and content < _CONTENT_FAIL_THRESHOLD:
        total = min(total, _CONTENT_FAIL_TOTAL_CAP)
    return round(_clamp(total), 1)


def overall_score_breakdown(
    *, content: float | None, eye_contact: float | None, posture: float | None, confidence: float | None
) -> dict[str, object]:
    """The weighted total plus the per-dimension contributions behind it."""
    total, breakdown = _reweighted(
        content=content, eye_contact=eye_contact, posture=posture, confidence=confidence
    )
    if content is not None and content < _CONTENT_FAIL_THRESHOLD:
        total = min(total, _CONTENT_FAIL_TOTAL_CAP)
    total = round(_clamp(total), 1)
    return {
        "total": total,
        "breakdown": breakdown,
        "weights": {
            "content": _CONTENT_WEIGHT,
            "vision": _VISION_WEIGHT,
            "audio": _AUDIO_WEIGHT,
        },
        "content_failed": content is not None and content < _CONTENT_FAIL_THRESHOLD,
    }


# Hire decisions, not letter grades. "B+" tells a candidate nothing actionable; "Lean Hire"
# tells them exactly where they stand and what would move them.
_HIRE_BANDS: tuple[tuple[float, str], ...] = (
    (90.0, "Strong Hire"),
    (75.0, "Hire"),
    (60.0, "Lean Hire"),
    (40.0, "Lean No Hire"),
    (0.0, "No Hire"),
)


def hire_decision(score: float) -> str:
    """Map a 0-100 total onto a hiring recommendation."""
    for threshold, label in _HIRE_BANDS:
        if score >= threshold:
            return label
    return "No Hire"


def letter_grade(score: float) -> str:
    """Kept for backwards compatibility; now returns the hire decision."""
    return hire_decision(score)



def compose_feedback(
    *,
    role: str,
    eye_contact: float | None,
    head_forward: float | None,
    wpm: float,
    filler_count: int,
    total_words: int,
    relevance: str | None,
    content_error: str | None,
    vision_error: str | None,
) -> str:
    """Human-readable debrief, assembled from real metrics only."""
    lines: list[str] = []
    lines.append(f"Role assessed: {role}.")
    if eye_contact is None:
        lines.append(
            "Body language: no face could be tracked in more than half of the frames, "
            "so eye contact could not be scored. Re-record with the camera on and your "
            "face centred."
        )
    else:
        lines.append(
            f"Body language: eye contact held on {eye_contact:.0f}% of tracked frames; "
            f"head stayed within the forward-facing zone on "
            f"{(head_forward or 0.0) * 100:.0f}% of frames."
        )
    if total_words:
        lines.append(
            f"Delivery: {total_words} words spoken at ~{wpm:.0f} words per minute "
            f"(ideal band {IDEAL_WPM_LOW:.0f}-{IDEAL_WPM_HIGH:.0f}) with "
            f"{filler_count} filler word(s)."
        )
    else:
        lines.append(
            "Delivery: no speech was detected in the recording, so delivery metrics are "
            "zero."
        )
    if relevance:
        lines.append(f"Relevance: {relevance}")
    if content_error:
        lines.append(f"Content scoring unavailable ({content_error}).")
    if vision_error:
        lines.append(f"Vision stage error: {vision_error}")
    return " ".join(lines)


def session_analysis_state() -> str:
    return "ready"


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def as_float(value: Any) -> float | None:
    try:
        if value is None:
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def dedupe(items: Iterable[str], limit: int = 8) -> list[str]:
    seen: set[str] = set()
    output: list[str] = []
    for item in items:
        text = (item or "").strip()
        if not text:
            continue
        key = re.sub(r"\s+", " ", text.lower())
        if key in seen:
            continue
        seen.add(key)
        output.append(text)
        if len(output) >= limit:
            break
    return output

# =============================================================================
# DRILL MODE  (added v37)
# =============================================================================
# Why these live here rather than in the drill router:
#
# This module already owns everything needed to talk to the model - key resolution, client
# construction, response cleanup (`strip_reasoning`, `strip_code_fence`), and JSON salvage.
# Re-implementing any of that in a router would give us a second, slightly different copy of
# the same fragile parsing - which is how a codebase ends up with three JSON extractors and
# no way to fix one bug.
#
# `backend/app/services/` is off-limits for this work, and the production content scorer
# lives there. Its internal signature is not something this module can safely assume, so
# drill scoring goes through `nim_chat` with a rubric written for a SPOKEN answer rather than
# a recorded one. It is a different score from the interview's, and the UI says so.

DRILL_MAX_RESUME_CHARS = 9000


def _drill_json(raw):
    """
    Pull one JSON object out of a model reply.

    Reuses this module's existing fence/reasoning strippers first, then falls back to a
    balanced-brace scan. Models wrap JSON in prose regardless of what the prompt says, so
    the strict parse fails often enough that it cannot be the only path.
    """
    if not raw:
        return None
    cleaned = strip_reasoning(strip_code_fence(raw))
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    start = cleaned.find("{")
    while start != -1:
        for end in range(len(cleaned), start, -1):
            try:
                parsed = json.loads(cleaned[start:end])
            except Exception:
                continue
            if isinstance(parsed, dict):
                return parsed
        start = cleaned.find("{", start + 1)
    return None


def _drill_text_list(value) -> list[str]:
    """Coerce a model list field into strings without dropping or shredding it.

    Models answer "improvements" with a bare string, a dict, or under a different key.
    Iterating a bare string used to yield one-character "suggestions", so the per-question
    advice silently vanished from the UI even though the model had produced it. Every
    accepted shape is flattened here, in the one place that parses the reply.
    """
    if value is None:
        return []
    if isinstance(value, str):
        value = [value]
    elif isinstance(value, dict):
        value = list(value.values())
    if not isinstance(value, (list, tuple)):
        return []
    return [str(item).strip() for item in value if str(item).strip()]


# Fallback bank, used when there is no API key or the model returns nothing usable.
#
# Deliberately small. The point of a fallback is that the feature still works without a key -
# not that it pretends to be the real thing. `source: "bank"` is returned so the UI can label
# it honestly instead of implying the model produced it.
_DRILL_BANK = {
    "behavioral": [
        {"text": "Walk me through a project you are proud of. What was your specific contribution, and what result did it produce?", "category": "project", "difficulty": "junior"},
        {"text": "Describe a decision you made on a project that you later reversed. What changed your mind?", "category": "behavioral", "difficulty": "mid"},
        {"text": "Tell me about a time you had to work with people outside your immediate team. How did you handle it?", "category": "behavioral", "difficulty": "mid"},
        {"text": "What part of a project you worked on would you redesign first, and why?", "category": "project", "difficulty": "senior"},
    ],
    "technical": [
        {"text": "Pick a technology you know well and explain what it does under the hood that a user would not see.", "category": "technical", "difficulty": "mid"},
        {"text": "What would break first if a system you know had to handle ten times its current traffic?", "category": "technical", "difficulty": "senior"},
        {"text": "How would you test the part of a project you are least confident about?", "category": "technical", "difficulty": "junior"},
        {"text": "Explain a technical decision a reviewer might reasonably disagree with.", "category": "technical", "difficulty": "senior"},
    ],
}


def _drill_bank_question(interview_type, asked, lang):
    """A question from the static bank, skipping anything already asked."""
    import random

    bank = _DRILL_BANK.get(interview_type, _DRILL_BANK["behavioral"])
    seen = set(q.strip().lower() for q in asked)
    fresh = [q for q in bank if q["text"].lower() not in seen] or bank
    chosen = random.choice(fresh)

    return {
        "text": chosen["text"],
        "category": chosen["category"],
        "difficulty": chosen["difficulty"],
        "source": "bank",
        "grounded": False,
        # False is the honest signal here: the bank cannot know whether a resume was
        # supplied, so it never claims to be grounded in one.
        "has_resume": False,
    }


# ---------------------------------------------------------------------------
# Fast resume-anchor extraction + local resume-grounded question builder
#
# WHY THIS EXISTS
# ---------------
# Before this, a drill with a resume asked ONE LLM-written question and then every
# "next question" silently fell back to the general bank, or blocked on a slow LLM
# call. Extracting concrete resume anchors (projects, employers, technologies,
# metrics) once per resume and building questions locally from them makes EVERY
# drill question resume-grounded and INSTANT (milliseconds, zero LLM latency), in
# multiple types (project / technical / behavioral / situational). It also works
# when no API key is configured or when the model is busy.
# ---------------------------------------------------------------------------

_RESUME_ANCHOR_CACHE: dict[str, dict] = {}

_TECH_SKILL_RE = re.compile(
    r"(?i)\b("
    r"python|java|c\+\+|c#|golang|go|rust|javascript|typescript|vue|react|angular|node\.js|nodejs|fastapi|django|flask|spring(?:boot)?|"
    r"sql|mysql|postgresql|postgres|mongodb|redis|elasticsearch|kafka|rabbitmq|rocketmq|"
    r"docker|kubernetes|k8s|linux|git|ci/cd|jenkins|terraform|aws|azure|gcp|"
    r"pytorch|tensorflow|opencv|llm|rag|lora|fine-tuning|transformer|bert|gpt|langchain|milvus|faiss|"
    r"plc|simatic|tia\s*portal|wincc|modbus|profinet|profibus|scada|dcs|cad|solidworks|autocad|matlab|etap|"
    r"hfss|cst|ansys|stm32|fpga|verilog|嵌入式|单片机|变频器|继电保护|谐波|plc|西门子|三菱"
    r")\b"
)
_STOPWORD_LINES = re.compile(
    r"^(姓名|性别|年龄|电话|手机|邮箱|地址|出生|政治面貌|民族|婚姻|现居|求职意向|期望薪资|联系电话|"
    r"name|gender|age|phone|email|tel|mobile|address|date\s*of\s*birth)\b",
    re.I,
)


_SECTION_HEADER_WORDS = (
    "求职意向", "教育背景", "工作经历", "项目经验", "项目经历", "实习经历", "技能清单",
    "专业技能", "个人总结", "自我评价", "荣誉奖励", "校园经历", "基本信息", "联系方式",
    "资格证书", "语言能力", "兴趣爱好", "研究方向", "主修课程", "核心课程", "专业课程",
    "相关课程", "主干课程", "修读课程", "课程", "课程作业",
)

_COURSE_SECTION_RE = re.compile(
    r"(主修课程|核心课程|专业课程|相关课程|主干课程|修读课程|所学课程|课程成绩|课程(?=\s*[:：])|"
    r"coursework|relevant\s+courses|core\s+courses|major\s+courses|courses(?=\s*[:：]))",
    re.I,
)
# Other resume sections that terminate a course block when they start a new line.
_OTHER_SECTION_RE = re.compile(
    r"^(教育背景|工作经历|项目经验|项目经历|实习经历|专业技能|技能清单|技能特长|个人总结|自我评价|"
    r"荣誉奖励|获奖情况|校园经历|学生工作|社会实践|科研经历|学术成果|论文发表|资格证书|语言能力|"
    r"兴趣爱好|基本信息|求职意向|研究方向|比赛经历|竞赛经历|"
    r"education|experience|projects?|internship|skills?|summary|awards?|honors|certifications?)\b",
    re.I,
)
_COURSE_NAME_RE = re.compile(
    r"^[\u4e00-\u9fa5A-Za-z0-9&＋+\-/（）()· ]{2,28}$"
)


_COURSE_SPLIT_SUFFIX_RE = re.compile(
    r"[\u4e00-\u9fa5A-Za-z0-9]{2,10}?(?:控制系统|控制|原理|技术|基础|电路|电子|信号|系统|仿真|设计|数学|力学|物理|化学|工程|学|概论)"
)


def _split_course_segment(seg: str) -> list[str]:
    """Split one course chunk that may contain space-separated Chinese course names."""
    seg = seg.strip()
    if not seg:
        return []
    # Explicit separators first
    chunks = [c.strip() for c in re.split(r"[、,，;；|]+", seg) if c.strip()]
    out: list[str] = []
    for ch in chunks:
        if " " in ch and re.search(r"[一-鿿]", ch) and not re.search(r"[A-Za-z]{3,}", ch):
            # e.g. "计算机控制系统 自动控制原理" -> course names ending in known suffixes
            toks = ch.split(" ")
            if all(_clean_course_name_piece(t) for t in toks):
                out.extend(toks)
                continue
            pieces = _COURSE_SPLIT_SUFFIX_RE.findall(ch)
            if pieces and "".join(pieces) == ch.replace(" ", ""):
                out.extend(pieces)
                continue
        out.append(ch)
    return out


def _clean_course_name_piece(t: str) -> str:
    t = re.sub(r"^[\s\d一二三四五六七八九十]+[\.、\)）:：\-—]*\s*", "", (t or "").strip())
    t = re.sub(r"[（(\s]*\s*(?:\d{2,3}(?:\.\d+)?\s*分?|[ABC][+-]?|优秀|良好|及格)\s*[）)]?\s*$", "", t)
    t = re.split(r"[:：/]", t, maxsplit=1)[0].strip(" ·•-—（）()")
    t = re.sub(r"\s*\d+课时$", "", t).strip()
    return t


def _clean_course_name(raw: str) -> str:
    t = _clean_course_name_piece(raw)
    t = re.split(r"[,，;；]", t, maxsplit=1)[0].strip()
    if not (2 <= len(t) <= 24) or not _COURSE_NAME_RE.match(t):
        return ""
    if any(w in t for w in ("课程", "GPA", "绩点", "排名", "专业", "大学", "学院", "学位", "学历", "能力", "学习", "负责", "熟悉", "掌握")):
        if t != "课程设计" and not t.endswith("课程设计"):
            return ""
    if re.fullmatch(r"(?i)english\s+proficiency|cet[- ]?[46]|ielts|toefl|gpa|major\s+gpa|skills?", t):
        return ""
    return t


def extract_courses_from_resume(text: str) -> list[str]:
    """Extract course names from 主修课程/核心课程/coursework sections."""
    courses: list[str] = []
    seen: set[str] = set()

    def _add(c: str) -> None:
        c = (c or "").strip(" 《》〈〉「」")
        key = re.sub(r"\s+", "", c).lower()
        if len(c) >= 2 and key and key not in seen and not re.search(r"大学|学院|本科|硕士|博士|GPA|绩点|排名|英语|四级|六级", c, re.I):
            seen.add(key)
            courses.append(c)

    lines = [re.sub(r"\s+", " ", ln).strip(" •·—-|\t") for ln in (text or "").splitlines()]
    in_block = False
    block_budget = 0
    for ln in lines:
        if not ln:
            continue
        m = _COURSE_SECTION_RE.search(ln)
        if m and m.start() <= 4:
            rest = ln[m.end():].lstrip(" ：:（(）)").strip()
            # Cut off if another section header follows inline on the same line
            m_other = _OTHER_SECTION_RE.search(rest)
            if m_other and m_other.start() > 0:
                rest = rest[:m_other.start()]
            in_block = True
            block_budget = 6
            if rest:
                for seg in re.split(r"[、,，;；|/]+|\s{2,}", rest):
                    for part in _split_course_segment(seg):
                        c = _clean_course_name(part)
                        if c:
                            _add(c)
            continue
        if in_block:
            head_label = re.split(r"[:：]", ln, maxsplit=1)[0].strip()
            if _OTHER_SECTION_RE.match(ln) or _OTHER_SECTION_RE.match(head_label) or re.match(r"^(?:\d+\.)?\s*(?:20\d{2}|19\d{2})[年./\-]", ln):
                in_block = False
                continue
            body = re.sub(r"^(?:主修课程|核心课程|专业课程|相关课程)\s*[:：]\s*", "", ln)
            parts = []
            for seg in re.split(r"[、,，;；|]+|\s{2,}|(?<=[A-Za-z])\s+(?=[A-Za-z]{2,})", body):
                parts.extend(_split_course_segment(seg))
            added = 0
            for part in parts:
                c = _clean_course_name(part)
                if c:
                    _add(c)
                    added += 1
            block_budget -= 1
            if added == 0 or block_budget <= 0:
                in_block = False

    return courses[:12]


_EMOJI_OR_PICTOGRAPH_RE = re.compile(
    "[\U0001F000-\U0001FAFF\U00002600-\U000027BF\uFE0E\uFE0F\u2B00-\u2BFF]"
)
_CONTACT_LABELS_RE = re.compile(
    r"(电话|手机|联系方式|联系电话|邮箱|邮件|微信|地址|现居|籍贯|出生|年龄|性别|姓名|民族|婚姻|政治面貌|"
    r"求职意向|期望薪资|期望地点|到岗时间|个人优势|自我评价|教育背景|毕业院校|最高学历|英语水平|兴趣爱好|"
    r"name|phone|tel|mobile|email|e-mail|wechat|qq|address|location|contact|gender|age|birthday|"
    r"objective|education|degree|major|gpa|hobby|hobbies|github|linkedin|website|blog|portfolio)",
    re.I,
)
_NON_PROJECT_SECTION_LABELS = set(_SECTION_HEADER_WORDS) | {
    "教育背景", "实习经历", "工作经历", "项目经历", "项目经验", "专业技能", "荣誉奖励",
    "获奖经历", "科研经历", "校园经历", "社会实践", "资格证书", "语言能力",
}


def question_matches_language(text: str, language: str) -> bool:
    """True when `text` is cleanly in `language` (no mixed Chinese/English sentences).

    - English question: must have NO Han characters at all (Chinese project/company names
      must be translated or described in English, never embedded verbatim) and enough
      Latin letters to be a real English question.
    - Chinese question: must be predominantly Han characters (technical acronyms such as
      PLC, C++, TCP/IP are fine, long English sentences are not).
    """
    t = (text or "").strip()
    if not t:
        return False
    cjk = len(re.findall(r"[\u4e00-\u9fff]", t))
    latin = len(re.findall(r"[A-Za-z]", t))
    if str(language or "en").lower().startswith("zh"):
        return cjk >= 6 and cjk >= latin * 1.5
    return latin >= 20 and cjk == 0


def _clean_project_name(raw: str) -> str:
    """Extract a concrete project title (never a generic noun like 控制系统 or a duty sentence)."""
    t = _EMOJI_OR_PICTOGRAPH_RE.sub("", (raw or ""))
    t = re.sub(r"^\s*[\d一二三四五六七八九十]+[\.、\)）]\s*", "", t.strip())
    t = t.strip(" ·•—-|")
    # Reject phone numbers, emails, URLs and pure date strings outright
    if re.search(r"(\d{7,}|@|https?://|www\.|20\d{2}[.\-/年])", t):
        return ""
    # Prefer the title part before an explicit separator
    head = re.split(r"[:：—–\-（(\[【|]", t, maxsplit=1)[0].strip(" ·•丨|")
    head_compact = re.sub(r"\s+", "", head)
    if len(head_compact) < 3:
        return ""
    if head_compact in _NON_PROJECT_SECTION_LABELS:
        return ""
    # A short label like "电话" / "Tel" / "Email" / "教育背景" is never a project name
    if len(head_compact) <= 8 and _CONTACT_LABELS_RE.search(head_compact):
        return ""
    # Project titles normally end in a domain noun or contain a concrete name; bare label
    # phrases like "个人优势" / "专业技能" / "实习" are rejected.
    if re.match(r"^(教育|实习|工作|项目|科研|实践|技能|荣誉|获奖|校园|社会|自我|个人|基本|联系|课程|主修)", head_compact) and len(head_compact) <= 6:
        return ""
    # Reject pure skill lists like "PLC、MATLAB、C++"
    parts = [p for p in re.split(r"[、,，;；/|]+", head) if p.strip()]
    if len(parts) >= 2 and all(len(p.strip()) <= 10 for p in parts) and not any(
        w in head for w in ("系统", "平台", "项目", "装置", "机器人", "引擎", "算法", "模型", "电路")
    ):
        return ""
    # Strip leading verbs (基于X的系统 -> X的系统, 负责XX项目 -> XX项目)
    head = re.sub(r"^(基于|面向|围绕)", "", head)
    # Remove generic duty verbs anywhere in head -> it's a duty sentence, not a title
    if re.search(r"(协助|参与完成|负责|独立完成|完成了|调试|排查|优化|提升|编写|搭建|维护|对接)", head) and len(head) > 10:
        # If there IS a strong system noun, extract just the noun phrase up to 系统/平台/项目
        m = re.search(r"([\u4e00-\u9fa5A-Za-z0-9]{2,16}(?:温控系统|控制系统设计|管理系统|平台|项目|引擎|框架|产品|网站|小程序|机器人|装置|设备|算法|模型|中台|网关|系统))", head)
        if not m:
            return ""
        head = m.group(1)
        head = re.sub(r"^(基于|面向|参与|负责|协助|完成|开发了|开发)", "", head)
    # Trim overly long descriptive heads down to the core project noun phrase
    m2 = re.search(r"([\u4e00-\u9fa5A-Za-z0-9]{2,22}(?:系统|平台|项目|引擎|框架|产品|网站|App|APP|小程序|机器人|装置|设备|模块|算法|模型|中台|网关|电路))$", head)
    if len(head) > 24:
        if not m2:
            return ""
        head = m2.group(1)
        head = re.sub(r"^(基于|面向)", "", head)

    # Reject bare generic nouns with no concrete subject ("控制系统", "管理系统", "系统开发", "平台")
    bare = re.sub(r"(?:控制|管理|信息|智能|数字|网络|自动)+$", "", head)
    if head in {
        "系统", "控制系统", "管理系统", "信息系统", "自动化系统", "控制工程",
        "平台", "项目", "系统开发", "软件开发", "控制系统开发", "项目管理",
    }:
        return ""
    # Must retain a real subject once generic suffix words are removed (e.g. 温控系统 -> 温控)
    core = re.sub(r"(?:系统|平台|项目|引擎|框架|产品|网站|装置|设备|模块|算法|模型|中台|网关|电路)$", "", head)
    core = re.sub(r"(?:控制|管理)$", "", core) if len(core) <= 4 else core
    if len(core) < 2 and not re.search(r"[A-Za-z0-9]{2,}", head):
        return ""
    if len(head) < 4:
        return ""
    return head


def extract_resume_anchors(resume_text: str | None, role: str = "") -> dict:
    """Pull concrete projects, technologies, employers and metrics from a resume (cached)."""
    text = (resume_text or "").strip()
    cache_key = hashlib.md5((text[:24000] + "|" + (role or "")).encode("utf-8")).hexdigest()
    if cache_key in _RESUME_ANCHOR_CACHE:
        return _RESUME_ANCHOR_CACHE[cache_key]

    lines = [re.sub(r"\s+", " ", ln).strip(" •·—-|\t") for ln in text.splitlines()]
    lines = [
        ln for ln in lines
        if 4 <= len(ln) <= 160
        and not _STOPWORD_LINES.match(ln)
        and not (len(ln) <= 40 and _CONTACT_LABELS_RE.search(ln.split("：")[0].split(":")[0]) and "项目" not in ln)
        and not (len(ln) <= 12 and any(ln.startswith(w) for w in _SECTION_HEADER_WORDS))
        and not _COURSE_SECTION_RE.search(ln)
    ]

    # Technologies / tools
    skills: list[str] = []
    seen_skills = set()
    for m in _TECH_SKILL_RE.finditer(text[:24000]):
        s = m.group(0).strip()
        key = s.lower().replace(" ", "")
        if key not in seen_skills:
            seen_skills.add(key)
            skills.append(s)

    projects: list[str] = []
    employers: list[str] = []
    internships: list[str] = []
    _raw_lines = [re.sub(r"\s+", " ", ln).strip(" •·—-|\t") for ln in text[:24000].splitlines()]
    _in_intern = False
    _intern_budget = 0
    _INTERN_HEADER_RE = re.compile(r"^(实习经历|实习经验|实践经历|internships?|work\s+experience|work\s+history|实习)\s*[:：]?$", re.I)
    for _ln in _raw_lines:
        if not _ln:
            continue
        if _INTERN_HEADER_RE.match(_ln):
            _in_intern = True
            _intern_budget = 8
            continue
        if _in_intern:
            _hl = re.split(r"[:：]", _ln, maxsplit=1)[0].strip()
            if _OTHER_SECTION_RE.match(_ln) or _OTHER_SECTION_RE.match(_hl) or _COURSE_SECTION_RE.search(_ln):
                _in_intern = False
                continue
            _intern_budget -= 1
            if _intern_budget <= 0:
                _in_intern = False
            for _cm in re.finditer(r"([\u4e00-\u9fa5]{2,16}(?:有限公司|股份有限公司|科技有限公司|集团|研究院|研究所|公司|设计院|中心|事业部)|[A-Z][A-Za-z0-9&\.]*(?:\s+[A-Z][A-Za-z0-9&\.]*){1,4}\s+(?:Inc\.?|Ltd\.?|LLC|Corp\.?|Technologies|Systems|Automation|Group))", _ln):
                _comp = _cm.group(1).strip()
                if len(_comp) >= 4 and not re.search(r"大学|学院|本科|硕士|课程|项目经历", _comp) and _comp not in internships:
                    internships.append(_comp)
    achievements: list[str] = []
    seen_proj: set[str] = set()
    courses = extract_courses_from_resume(text[:24000])
    course_keys = {re.sub(r"\s+", "", c).lower() for c in courses}

    company_re = re.compile(
        r"([\u4e00-\u9fa5]{2,14}(?:有限公司|股份有限公司|科技有限公司|集团|研究院|研究所|公司|设计院)|[A-Z][A-Za-z0-9&\.\s]{1,30}(?:Inc\.?|Ltd\.?|LLC|Corp\.?))"
    )
    metric_re = re.compile(r"(\d+(?:\.\d+)?\s*(?:%|％|倍|ms|毫秒|万|亿|人|台|项|次))")
    numbered_re = re.compile(r"^(?:[\d]{1,2}[\.、\)）]|[一二三四五六七八九十]+[\.、])\s*(.+)$")

    def _add_project(name: str) -> None:
        name = (name or "").strip(" ·•:：-—（）()「」")
        key = name.lower()
        compact_key = re.sub(r"\s+", "", key)
        if re.search(r"(\d{7,}|@|https?://)", name) or _CONTACT_LABELS_RE.search(name[:10]):
            return
        if (
            len(name) >= 3
            and not _EMOJI_OR_PICTOGRAPH_RE.search(name)
            and key not in seen_proj
            and compact_key not in course_keys
            and not any(w in name for w in _SECTION_HEADER_WORDS)
            and not re.search(r"大学|本科|硕士|博士|求职|意向|课程|原理$|基础$|控制理论|信号与系统", name)
        ):
            # Course-section lines and ANY course name (e.g. 计算机控制系统) must never
            # become "projects" or scenarios just because they end in "系统"/"控制".
            # Also block the shortened core (strip generic suffixes) matching a course.
            _bare_name = re.sub(r"(?:技术|工程|基础|原理|控制|系统)+$", "", compact_key)
            _course_hit = any(c in name for c in courses if len(c) >= 4) or any(
                _bare_name and len(_bare_name) >= 4 and (_bare_name in ck or ck in re.sub(r"\s+", "", name).lower())
                for ck in course_keys
            )
            if _COURSE_SECTION_RE.search(name) or _course_hit or compact_key in course_keys:
                return
            seen_proj.add(key)
            projects.append(name)

    _PROJECT_SEC_RE = re.compile(r"^(项目经历|项目经验|科研经历|项目实践|科研与项目|projects?|project\s+experience|research\s+projects?)\s*[:：]?$", re.I)
    _NON_PROJ_SEC_RE = re.compile(r"^(教育背景|实习经历|实习经验|工作经历|专业技能|技能清单|技能特长|个人总结|自我评价|荣誉奖励|获奖情况|主修课程|核心课程|相关课程|语言能力|兴趣爱好|education|experience|internship|work\s+experience|skills?|summary|awards?|honors|certifications?)\b", re.I)
    _in_proj_sec = False
    for _raw in _raw_lines:
        _ln = re.sub(r"\s+", " ", _raw).strip(" •·—-|\t")
        if not _ln:
            continue
        _hl = re.split(r"[:：]", _ln, maxsplit=1)[0].strip()
        if _PROJECT_SEC_RE.match(_ln) or _PROJECT_SEC_RE.match(_hl):
            _in_proj_sec = True
            continue
        if _NON_PROJ_SEC_RE.match(_ln) or _NON_PROJ_SEC_RE.match(_hl) or _COURSE_SECTION_RE.search(_ln):
            _in_proj_sec = False
            continue
        if len(_ln) < 4 or len(_ln) > 200 or _STOPWORD_LINES.match(_ln):
            continue
        for cm in company_re.finditer(_ln):
            comp = cm.group(1).strip()
            if len(comp) >= 4 and comp not in employers:
                employers.append(comp)
        if metric_re.search(_ln) and 12 <= len(_ln) <= 130:
            achievements.append(_ln)
        m_num = numbered_re.match(_ln)
        # Only treat as a project title when it is a numbered item, a titled entry
        # (Title：details / Title — details), or a short standalone heading inside a
        # project section. Never pull bare nouns out of middle-of-sentence duty text.
        head_label = re.split(r"[：:—–\-]", _EMOJI_OR_PICTOGRAPH_RE.sub("", _ln), maxsplit=1)[0].strip()
        if len(head_label) <= 10 and _CONTACT_LABELS_RE.search(head_label):
            continue
        has_title_sep = bool(re.match(r"^[^：:—–\-]{3,26}[：:—–\-]\s*\S+", _ln))
        short_heading = _in_proj_sec and len(_ln) <= 28 and not re.search(r"[，,。；;]", _ln) and bool(re.search(r"系统|平台|项目|产品|引擎|装置|机器人|App|算法|模型|电路|软件|网站|小程序", _ln))
        if m_num or has_title_sep or short_heading:
            cand = _clean_project_name(m_num.group(1) if m_num else _ln)
            if cand:
                _add_project(cand)

    metrics: list[str] = []
    for m in metric_re.finditer(text[:24000]):
        v = m.group(0).strip()
        if v not in metrics:
            metrics.append(v)

    merged_employers: list[str] = []
    for _e in list(internships) + list(employers):
        if _e and _e not in merged_employers:
            merged_employers.append(_e)

    result = {
        "skills": skills[:24],
        "projects": projects[:8],
        "employers": merged_employers[:5],
        "internships": internships[:5],
        "courses": courses[:12],
        "achievements": achievements[:8],
        "metrics": metrics[:16],
    }
    if len(_RESUME_ANCHOR_CACHE) > 32:
        _RESUME_ANCHOR_CACHE.clear()
    _RESUME_ANCHOR_CACHE[cache_key] = result
    return result


def _drill_dedup_key(text: str) -> str:
    return re.sub(r"\s+", "", text or "").lower()


def build_local_resume_questions(
    *,
    resume_text: str,
    role: str = "",
    interview_type: str = "behavioral",
    asked: list[str] | None = None,
    language: str = "en",
    count: int = 1,
    categories: list[str] | None = None,
    avoid_anchors: list[str] | None = None,
) -> list[dict]:
    """Instantly build resume-grounded questions across multiple question types.

    Returns up to `count` unasked questions ({text, category, difficulty, source:'resume',
    grounded:True, has_resume:True}). Never invents projects or employers.
    """
    anchors = extract_resume_anchors(resume_text, role)
    skills = anchors["skills"]
    projects = anchors["projects"]
    employers = anchors["employers"]
    achievements = anchors["achievements"]
    zh = str(language or "en").lower().startswith("zh")
    raw_role = (role or "").strip()
    if zh:
        r = raw_role or "应聘岗位"
    else:
        # Never splice a Chinese job title into an English sentence
        r = raw_role if (raw_role and not re.search(r"[\u4e00-\u9fff]", raw_role)) else "this role"

    seen = {_drill_dedup_key(a) for a in (asked or []) if a}
    used_anchor = {_drill_dedup_key(a) for a in (avoid_anchors or []) if a}

    # Each entry: (category, difficulty, zh_text, en_text, anchor)
    pool: list[tuple[str, str, str, str, str]] = []

    courses = anchors.get("courses") or []

    for i, p in enumerate(projects):
        diff = "junior" if i == 0 else ("mid" if i < 4 else "senior")
        pool.extend([
            ("project", diff,
             f"请讲讲「{p}」这个项目的背景、你负责的具体模块和最终成果。",
             f"Walk me through \"{p}\": the problem it solved, the part you personally built, and the final result.", p),
            ("project", "mid",
             f"在「{p}」这个项目里，你独立负责的核心模块是什么？遇到过最大的困难是怎么解决的？",
             f"In \"{p}\", which part did you own personally, and how did you solve its hardest technical obstacle?", p),
            ("project", "mid",
             f"「{p}」当时有没有做技术或方案选型？你为什么选这个方案，对比过哪些替代方案？",
             f"What key technical trade-offs did you make on \"{p}\", and which alternatives did you rule out?", p),
            ("project", "senior",
             f"如果让你现在重新做一遍「{p}」，你会在哪些地方做得不一样？为什么？",
             f"If you could rebuild \"{p}\" from scratch today, what would you do differently and why?", p),
        ])

    # Do NOT generate standalone "recite your course theory" questions: real interviewers
    # focus on internships, real projects and workplace scenarios instead.

    for s in skills:
        pool.append((
            "technical", "mid",
            f"讲讲你在使用 {s} 时的实际经验：主要用它解决什么问题，踩过哪些坑？" if projects else
            f"请讲讲 {s} 的核心用途和典型应用场景，以及初学者最容易忽略的点。",
            f"How have you used {s} in practice, what problems did it solve, and what pitfalls did you hit?" if projects else
            f"Explain the main use cases of {s} and the pitfalls people most often overlook.",
            s,
        ))
        pool.append((
            "technical", "senior",
            f"结合你的经历，深入讲讲 {s} 的底层原理或核心机制，以及你在调优或排障时用过什么方法？",
            f"Explain the core principles of {s} and how you have debugged or optimised it in practice.",
            s,
        ))

    proj0 = projects[0] if projects else ""
    emp0 = employers[0] if employers else ""
    sk0 = skills[0] if skills else ("核心技术栈" if zh else "your core stack")
    proj1 = projects[min(1, len(projects) - 1)] if projects else proj0
    sit_entries = [
        ("situational", "mid",
         f"假设你负责的「{proj0}」明天就要上线，今晚突然爆发严重故障，而核心负责人联系不上，你会怎么处理？" if projects else
         f"假设你参与的一个系统在上线前夜突然爆发严重故障，而核心负责人联系不上，你会怎么处理？",
         f"\"{proj0}\" goes live tomorrow, and tonight a critical incident breaks out while the lead owner is unreachable. What do you do?" if projects else
         "A system you worked on breaks down the night before launch and the lead owner is unreachable. What do you do?",
         proj0 or emp0 or sk0),
        ("situational", "mid",
         f"客户临时要求在 {sk0} 方案基础上加一个大需求，但离交付只剩两天，你会怎么评估和沟通？",
         f"A client demands a major extra feature on top of your {sk0} work with only two days left before delivery. How do you assess and respond?",
         sk0),
        ("situational", "senior",
         f"你之前做过的系统要扩展到十倍用户量，结合你简历里写的 {sk0} 等技术栈，最先可能崩掉的是哪一环？怎么改造？",
         f"A system you built with {sk0} suddenly faces 10x traffic. Which layer breaks first, and how do you scale it?",
         sk0),
        ("situational", "mid",
         f"你刚接手一个和「{proj1}」类似、但文档几乎为零的系统，你第一周会怎么快速上手并稳住线上？" if projects else
         "你刚接手一个业务复杂但文档几乎为零的老系统，你第一周会怎么快速上手？",
         f"You inherit a system similar to \"{proj1}\" with almost zero documentation. How do you ramp up in week one?" if projects else
         "You inherit a complex legacy system with almost zero documentation. How do you ramp up in your first week?",
         proj1 if projects else sk0),
    ]
    sit_entries.extend([
        ("situational", "mid",
         "如果你负责的模块在交付前一天被发现还有关键缺陷，而团队人手不足，你会如何安排处理？",
         "If a critical defect surfaces in your module the day before delivery and the team is short-staffed, how would you handle it?",
         "general_sit_deadline"),
        ("situational", "mid",
         "在跨部门协作时，对方团队迟迟不配合提供你需要的接口或数据，眼看进度要延误，你会怎么推动？",
         "During cross-team collaboration, another team keeps delaying the interface or data you need and your schedule is slipping. How do you push it forward?",
         "general_sit_cross_team"),
        ("situational", "mid",
         "如果你提出的技术方案在评审时被资深同事当场否定，你会怎么应对？",
         "If a senior colleague shoots down your technical proposal in a review meeting, how do you respond?",
         "general_sit_review"),
        ("situational", "mid",
         "同时接手多项紧急任务、时间完全不够用时，你会按什么标准排优先级？请举例说明。",
         "When you are assigned several urgent tasks at once and time is tight, how do you prioritise? Give an example.",
         "general_sit_priority"),
    ])
    pool.extend(sit_entries)

    for emp in employers:
        pool.append((
            "behavioral", "mid",
            f"请讲讲你在「{emp}」实习/工作期间具体负责的工作内容，以及你独立推进过的一件事。",
            f"Walk me through what you were responsible for during your time at \"{emp}\", and one initiative you drove yourself.",
            emp,
        ))
        pool.append((
            "behavioral", "mid",
            f"在「{emp}」的这段经历中，讲一次你和同事或上级意见严重分歧的具体事件，你当时是怎么沟通并推动落地的？",
            f"During your time at \"{emp}\", tell me about a serious disagreement with a teammate or manager and how you resolved it.",
            emp,
        ))
        pool.append((
            "situational", "mid",
            f"假设你在「{emp}」的团队里负责的一项交付明天就要交给客户，今晚却发现核心环节出了严重问题、负责人又联系不上，你会怎么处理？" if projects or employers else "",
            f"At \"{emp}\", a deliverable your team owns is due to a client tomorrow morning, but tonight a critical part fails and the owner is unreachable. What do you do?",
            emp,
        ))
    for a in achievements[:5]:
        snippet = re.split(r"[，,；;。]", a, maxsplit=1)[-1] if "：" in a or ":" in a else a
        if len(snippet) < 8:
            snippet = a
        short_a = snippet[:42] if zh else snippet[:70]
        pool.append((
            "behavioral", "mid",
            f"你简历里写到「{short_a}」，这背后的结果是怎么做到的？请用 STAR 结构讲讲你个人起到的关键作用。",
            f"Your resume states \"{short_a}\". Walk me through the STAR story behind that result and your personal contribution.",
            a[:20],
        ))
    setback_zh = (
        f"结合你在「{proj0}」中的经历，讲一次你遇到重大挫折或进度严重落后的经历，你是怎么扛过来并复盘的？"
        if projects
        else (f"结合你在「{emp0}」的实习经历，讲一次你遇到重大困难或进度落后的经历，你是怎么解决的？" if emp0
              else "讲一次你在实习或项目中遇到重大困难或进度严重落后的经历，你是怎么扛过来并复盘的？")
    )
    setback_en = (
        f"Tell me about a major setback you faced while working on \"{proj0}\" and how you recovered."
        if projects
        else (f"Tell me about a major setback during your internship at \"{emp0}\" and how you solved it." if emp0
              else "Tell me about a major setback during an internship or project and how you recovered.")
    )
    pool.append(("behavioral", "mid", setback_zh, setback_en, proj0 or emp0 or r))

    # If there are NO projects on the resume at all, synthesise extra internship + situational
    # angles so candidates with internship-heavy resumes still get rich, non-course questions.
    if not projects and employers:
        for idx_e, emp in enumerate(employers[:4]):
            pool.append((
                "project", "mid",
                f"在「{emp}」的实习中，你参与过的最具体的一项任务是什么？请讲讲任务目标、你的做法和产出。",
                f"In your internship at \"{emp}\", what was the most concrete task you worked on? Describe the goal, your approach and the deliverable.",
                emp,
            ))
            pool.append((
                "situational", "mid",
                f"在「{emp}」这样的工作节奏下，如果带教老师临时交给你的任务和原定计划冲突，且两边都很急，你会怎么协调？",
                f"During a busy week at \"{emp}\", your mentor gives you an urgent task that clashes with your existing plan. How do you handle both?",
                f"{emp}#{idx_e}",
            ))

    # Language purity filter: never emit an English template quoting a Chinese project,
    # company or achievement snippet, and never emit an English sentence in a Chinese drill.
    pool = [
        c for c in pool
        if c[2] and c[3]
        and question_matches_language(c[2], "zh")
        and question_matches_language(c[3], "en")
    ]
    wanted_cats = [c for c in (categories or ["project", "technical", "behavioral", "situational"]) if c in {"project", "technical", "behavioral", "situational"}]
    if not wanted_cats:
        wanted_cats = ["project", "technical", "behavioral", "situational"]
    by_cat: dict[str, list] = {}
    for item in pool:
        by_cat.setdefault(item[0], []).append(item)

    # Rotate categories by least-used in recent asked questions so types stay varied
    out: list[dict] = []
    picked_keys: set[str] = set()
    cat_cursor = 0
    max_iters = count * 20
    it = 0
    while len(out) < count and it < max_iters:
        it += 1
        cat = wanted_cats[cat_cursor % len(wanted_cats)]
        cat_cursor += 1
        cands = by_cat.get(cat) or pool
        chosen = None
        for pref_unused in (True, False):
            for c in cands:
                key = _drill_dedup_key(c[2])
                if key in seen or key in picked_keys:
                    continue
                if pref_unused and used_anchor and _drill_dedup_key(c[4]) in used_anchor:
                    continue
                if not (c[2] and c[2].strip()):
                    continue
                chosen = c
                break
            if chosen:
                break
        if chosen is None:
            # Try any remaining category that still has fresh questions
            alt = None
            for other_cands in by_cat.values():
                for c in other_cands:
                    if _drill_dedup_key(c[2]) not in seen and _drill_dedup_key(c[2]) not in picked_keys:
                        alt = c
                        break
                if alt:
                    break
            if alt is None:
                break
            chosen = alt
        picked_keys.add(_drill_dedup_key(chosen[2]))
        text = chosen[2] if zh else chosen[3]
        if not question_matches_language(text, language):
            continue
        out.append({
            "text": text[:600],
            "category": chosen[0],
            "difficulty": chosen[1],
            "source": "resume",
            "grounded": True,
            "has_resume": True,
        })
    return out

def _drill_norm_compare(text: str) -> str:
    return re.sub(r"[\s，。！？、,.!?;:：；'\"`()（）\[\]【】—\-「」《》]+", "", (text or "").lower())


def _drill_local_resume_fallback(
    *,
    resume_text: str,
    role: str,
    interview_type: str,
    asked: list[str],
    language: str,
    categories: list[str] | None,
) -> dict | None:
    qs = build_local_resume_questions(
        resume_text=resume_text,
        role=role,
        interview_type=interview_type or "behavioral",
        asked=asked,
        language=language,
        count=1,
        categories=categories,
        avoid_anchors=None,
    )
    for q in qs or []:
        text = strip_scenario_prefix(q.get("text", ""))
        if question_matches_language(text, language):
            return {
                **q,
                "text": text,
                "source": "resume",
                "grounded": True,
                "has_resume": True,
            }
    return None


def _drill_default_bank_question(
    *,
    interview_type: str,
    role: str,
    asked: list[str],
    asked_categories: list[str] | None,
    language: str,
    prefer_online: bool = False,
) -> dict:
    """Default popular high-frequency question bank when there is NO resume.

    Uses interview_bank's large bilingual pool so Chinese drills get pure Chinese popular
    questions and English drills get pure English popular questions (never the old 8-item
    English-only `_DRILL_BANK` under a Chinese language setting).
    """
    try:
        from backend_app.services import interview_bank  # noqa: PLC0415
    except Exception:  # noqa: BLE001
        interview_bank = None

    if interview_bank is not None:
        order = ["project", "technical", "behavioral", "situational"]
        recent = [c for c in (asked_categories or [])[-8:] if c in order]
        counts = {c: recent.count(c) for c in order}
        ordered_cats = sorted(order, key=lambda c: (counts[c], order.index(c)))
        for cat in ordered_cats:
            q = interview_bank.pick_general_question(
                interview_type=interview_type or "behavioral",
                role=role or "",
                asked=asked,
                language=language,
                prefer_online=False,
                category=cat,
            )
            text = strip_scenario_prefix(q.get("text", ""))
            if not question_matches_language(text, language):
                continue
            # Reject pure 自我介绍 duplicate / interview-closing admin questions in drill
            if _drill_norm_compare(text) in {_drill_norm_compare(a) for a in asked}:
                continue
            diff = str(q.get("difficulty") or "medium").lower()
            return {
                "text": text,
                "category": q.get("category") or cat,
                "difficulty": {"easy": "junior", "medium": "mid", "hard": "senior"}.get(diff, diff if diff in ("junior", "mid", "senior") else "mid"),
                "source": q.get("source") or "bank",
                "grounded": False,
                "has_resume": False,
            }
    fb = _drill_bank_question(interview_type, asked, language)
    if str(language or "en").lower().startswith("zh") and question_matches_language(fb["text"], "en"):
        return {
            "text": "请挑一段你最熟悉的实习或项目经历，讲讲你的具体职责、遇到的最大困难以及最终成果。",
            "category": "project",
            "difficulty": "mid",
            "source": "bank",
            "grounded": False,
            "has_resume": False,
        }
    return fb


def generate_drill_question(
    *,
    role,
    interview_type="behavioral",
    resume_text=None,
    asked=None,
    language="en",
    categories=None,
    asked_categories=None,
    prefer_online=False,
    llm_timeout: float = 26.0,
):
    """
    Generate ONE Drill question.

    - WITH a usable resume: let the LLM spend real thinking time analysing the candidate's
      actual internships, real projects and high-frequency interview/situational themes.
      Enforces strict single-language purity (no Chinese inside an English question, no
      English sentences inside a Chinese question), forbids treating university courses or
      contact info as projects, forbids polite filler openers and "情景模拟：" prefixes.
      Falls back to clean language-pure local resume questions only if the LLM is
      unreachable or keeps failing validation.
    - WITHOUT a resume: serve the default popular high-frequency question bank directly
      in the requested language.
    """
    asked = list(asked or [])
    lang = "zh" if str(language or "en").lower().startswith("zh") else "en"
    zh = lang == "zh"
    resume = (resume_text or "").strip()
    has_resume = resume_text_is_usable(resume)

    if not has_resume:
        return _drill_default_bank_question(
            interview_type=interview_type,
            role=role or "",
            asked=asked,
            asked_categories=asked_categories,
            language=lang,
            prefer_online=prefer_online,
        )

    resume_for_prompt = resume[:DRILL_MAX_RESUME_CHARS]
    anchors = extract_resume_anchors(resume, role or "")
    courses = anchors.get("courses") or []
    asked_norms = {_drill_norm_compare(a) for a in asked if a}

    if not get_llm_client():
        local = _drill_local_resume_fallback(
            resume_text=resume,
            role=role or "",
            interview_type=interview_type,
            asked=asked,
            language=lang,
            categories=categories,
        )
        if local:
            return local

    cat_names = ["project", "technical", "behavioral", "situational"]
    pref_cats = [c for c in (categories or []) if c in cat_names] or cat_names
    itype_hint = "technical deep-dive" if str(interview_type).lower() == "technical" else "behavioral/competency"
    lang_rule = (
        "OUTPUT LANGUAGE: Simplified Chinese (简体中文) ONLY. Do NOT write English sentences. "
        "Common technical acronyms (e.g. PLC, C++, Python, Modbus) are fine, but Chinese project "
        "and company names stay in Chinese and the whole question is a natural Chinese interview question."
        if zh else
        "OUTPUT LANGUAGE: English ONLY. ZERO Chinese characters are allowed anywhere in the question. "
        "If you reference a Chinese-named project, internship duty or company from the resume, translate "
        "or paraphrase it naturally into English (e.g. 'the temperature-control system you built' or "
        "'your internship at the automation equipment company'). Never paste Chinese characters into an English question."
    )

    system_prompt = (
        "You are an experienced, direct interviewer running a focused mock practice session. "
        "You think carefully about the candidate's real background and ask ONE sharp, realistic "
        "interview question at a time. You return ONLY a single raw JSON object."
    )

    forbidden_courses = "、".join(courses[:12]) if courses else "(none extracted)"
    real_projects = " | ".join(anchors.get("projects") or []) or "(none extracted)"
    real_emp = " | ".join(anchors.get("employers") or []) or "(none extracted)"

    base_user = f"""Target role: {(role or '').strip() or 'unspecified'}
Interview type: {interview_type or 'behavioral'} ({itype_hint})
Preferred question-type priority order for THIS question: {', '.join(pref_cats[:3])}

RESUME (authoritative source of facts — never invent employers, projects or metrics):
{resume_for_prompt}

Structured facts parsed from resume (use these to stay grounded, not verbatim strings):
- Real projects found: {real_projects}
- Employers / internship companies: {real_emp}
- University courses (FORBIDDEN as project subjects): {forbidden_courses}

MOST IMPORTANT RULES (a question violating ANY of these is rejected):
1. Ground the question in the candidate's REAL internship/work experience, REAL personal projects, or realistic workplace scenarios a top interviewer frequently asks. Roughly half of good picks come straight from a specific internship task or project on this resume, and half are classic high-frequency workplace scenario/behavioural questions tailored to their field (deadline crunch, cross-team pushback, urgent production/line fault, requirement changes, technical trade-offs, stakeholder communication).
2. NEVER treat a university course (e.g. {forbidden_courses}) as a project/system the candidate owns, and NEVER ask pure textbook course-recitation questions. University coursework is NOT project experience.
3. NEVER use contact info, personal details, section headings, skill lists or generic nouns ("控制系统", "管理系统", "this system") as a quoted project name. Only reference concrete real experiences that clearly appear in the resume.
4. Do NOT repeat or closely paraphrase ANY of these already-asked questions:
{chr(10).join('- ' + a for a in asked[-40:]) or '(none yet)'}
5. Write like a real interviewer speaking aloud: direct, concise, natural, concrete (1–2 sentences, at most ~90 English words or ~110 Chinese characters). Do NOT start with polite hedging ("我们先从…开始", "可以讲讲…吗", "Could you please tell me", "I'd like you to"), and NEVER add labels/prefixes such as "情景模拟：", "情景题：", "Scenario simulation:", "Question:".
6. Do NOT ask weird, contrived or gimmicky hypotheticals. Ask things a real hiring manager would actually ask a candidate with THIS resume for THIS target role.
7. {lang_rule}

Reply with ONLY this JSON (no markdown fences, no explanation):
{{"text": "<the question>", "category": "<project|technical|behavioral|situational>", "difficulty": "<junior|mid|senior>"}}"""

    for attempt in range(3):
        try:
            user_prompt = base_user
            if attempt > 0:
                user_prompt += (
                    f"\n\nYour previous attempt was rejected (language mismatch / course misuse / "
                    f"duplicate / prefix). Try a DIFFERENT angle, focusing on category "
                    f"'{pref_cats[min(attempt, len(pref_cats) - 1)]}'."
                )
            raw = nim_chat(
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                max_tokens=1200,
                temperature=0.75 if attempt == 0 else 0.85,
                timeout=llm_timeout,
            )
            parsed = _drill_json(raw)
            if not parsed or not isinstance(parsed.get("text"), str):
                continue
            text = strip_scenario_prefix(parsed["text"].strip().strip('"'))
            text = re.sub(r"^(问题|题目|Question)\s*[\d一二三四五六七八九十]*\s*[:：.、]\s*", "", text)
            if len(text) < 12 or len(text) > 600:
                continue
            if not question_matches_language(text, lang):
                logger.info("[drill] rejected model question for language mixing (%s): %s", lang, text[:80])
                continue
            if _is_course_misuse_text(text, courses):
                logger.info("[drill] rejected model question for course misuse: %s", text[:80])
                continue
            norm = _drill_norm_compare(text)
            if norm in asked_norms:
                continue
            # Block near-duplicate stems (same first 28 normalised chars)
            if len(norm) >= 28 and any(norm[:28] == k[:28] for k in asked_norms if len(k) >= 28):
                continue
            cat = str(parsed.get("category") or pref_cats[0]).lower().strip()
            diff = str(parsed.get("difficulty") or "mid").lower().strip()
            return {
                "text": text,
                "category": cat if cat in cat_names else pref_cats[0],
                "difficulty": diff if diff in ("junior", "mid", "senior") else "mid",
                "source": "model",
                "grounded": True,
                "has_resume": True,
            }
        except Exception as exc:  # noqa: BLE001 - try next attempt / fallback
            logger.info("[drill] LLM drill question attempt %d/3 failed: %s", attempt + 1, type(exc).__name__)

    local = _drill_local_resume_fallback(
        resume_text=resume,
        role=role or "",
        interview_type=interview_type,
        asked=asked,
        language=lang,
        categories=categories,
    )
    if local:
        return local

    # Pool of resume templates exhausted: serve default popular questions (in matching language)
    # rather than anything language-mixed.
    return _drill_default_bank_question(
        interview_type=interview_type,
        role=role or "",
        asked=asked,
        asked_categories=asked_categories,
        language=lang,
        prefer_online=True,
    )


def score_drill_answer(*, question, transcript, role="", language="en"):
    """
    Score one spoken drill answer.

    Always returns a usable shape. Without a key, or on any upstream failure, `scored` is
    False with a reason - and the deterministic metrics the caller computes alongside are
    still returned, because words-per-minute and filler rate are worth showing regardless of
    whether a model is reachable.
    """
    import logging

    text = (transcript or "").strip()

    def _fail(reason):
        return {
            "scored": False,
            "reason": reason,
            "score": None,
            "grade": None,
            "summary": None,
            "strengths": [],
            "improvements": [],
        }

    # Fewer than eight words is a fragment, not an answer. Returning a number here would
    # read as "you scored badly" for what is actually "we did not hear you". `count_words`
    # rather than `split()` because Chinese has no spaces: a full Chinese answer counted as
    # one word here and was rejected as too short before the model ever saw it.
    if count_words(text) < 8:
        return _fail("transcript_too_short")

    if not resolve_nim_api_key():
        return _fail("no_api_key")

    zh = (language or "en").lower().startswith("zh")

    if zh:
        system = "你是面试教练，严格但公正。只针对候选人实际说出的内容给建议，不要泛泛而谈。"
        user = "目标职位：%s\n\n问题：%s\n\n候选人的回答：\n%s\n\n" % (
            role or "未指定",
            question,
            text[:6000],
        )
        user += (
            "评分必须严格，逐条执行以下强制扣分规则：\n"
            "1. STAR 法则（Situation/Task/Action/Result）每缺一项明确扣分；缺 Result 扣得最重，"
            "因为面试官靠它判断实际影响。\n"
            "2. 回答过于简短（口语约 30 秒以下 / 少于约 100 词）：直接限制在低分区间（不高于 70 分），"
            "不得给出高分。\n"
            "3. 缺乏具体数据或量化支撑（没有数字、百分比、指标、时间、规模）：扣分，"
            "并在 improvements 中明确写出“没有数据支撑”。\n"
            "4. 泛泛而谈、空话套话、与目标岗位无关：扣分，表达流畅不能补偿内容空洞。\n"
            "分档定义：80 分以上必须同时满足 STAR 完整 + 有量化结果 + 有具体细节 + 表达清晰，"
            "属于“可以直接拿去面试”的水平；绝大多数普通回答应落在 55–75 区间；"
            "无 STAR 且无数据的回答不得高于 65 分。先定档，再在档内微调。\n\n"
            '只返回 JSON：{"score": <0-100 整数>, "summary": "<不超过 25 字>", '
            '"strengths": ["<不超过 20 字>"], '
            '"improvements": ["<2-4 条，每条 15-40 字：先指出缺了什么，再给出具体改法>"]}'
        )
    else:
        system = (
            "You are a strict but fair interview coach. Every point you make must be "
            "specific to what the candidate actually said - never generic advice."
        )
        user = "TARGET ROLE: %s\n\nQUESTION: %s\n\nTHE ANSWER:\n%s\n\n" % (
            role or "unspecified",
            question,
            text[:6000],
        )
        user += (
            "Scoring is strict. Apply every rule below; none is optional:\n"
            "1. STAR (Situation/Task/Action/Result): deduct for EACH missing element. A "
            "missing Result costs the most - it is how an interviewer judges impact.\n"
            "2. Too short (under roughly 30 seconds spoken / under ~100 words): cap the "
            "answer in the low band (70 or below). Never give a short answer a high score.\n"
            "3. No concrete data or quantification (no numbers, percentages, metrics, "
            'timeframes or scale): deduct, and state "no data to support the claim" '
            "explicitly in improvements.\n"
            "4. Vague, generic, buzzword-only or role-irrelevant answers: deduct. Fluent "
            "delivery never compensates for missing substance.\n"
            "Band definitions: 80+ requires complete STAR AND a quantified result AND "
            "specific details AND clear delivery - ready to take into a real interview. "
            "Most ordinary answers belong in 55-75. An answer with neither STAR nor data "
            "must not exceed 65. Choose the band first, then adjust within it.\n\n"
            'Reply with ONLY JSON: {"score": <int 0-100>, "summary": "<max 20 words>", '
            '"strengths": ["<max 12 words>"], '
            '"improvements": ["<2-4 items, 15-30 words each: name WHAT was missing, then '
            'HOW to fix it>"]}'
        )

    try:
        raw = nim_chat(system_prompt=system, user_prompt=user, max_tokens=400, temperature=0.3)
        parsed = _drill_json(raw)
        if not parsed:
            return _fail("unparsable_model_output")

        try:
            score = max(0, min(100, int(float(parsed.get("score")))))
        except Exception:
            return _fail("unparsable_model_output")

        # The prompt states the length rule; this enforces it. Even under an explicit rubric
        # the model still hands a polished 40-word answer a 78, and the full interview's
        # content score already goes through this same guard - so the two cannot drift.
        guarded = apply_content_score_guard(text, score)
        score = int(round(guarded)) if guarded is not None else 0

        if score >= 80:
            grade = "Strong"
        elif score >= 65:
            grade = "Solid"
        elif score >= 45:
            grade = "Developing"
        else:
            grade = "Needs work"

        summary = str(parsed.get("summary") or "").strip()[:240]
        strengths = [x[:90] for x in _drill_text_list(parsed.get("strengths"))][:4]
        # The UI reads these as the per-question improvement list. A model that labels the
        # field "suggestions" or "advice" must not silently produce an empty panel, so the
        # known aliases all funnel into one list rather than being dropped.
        improvements = [
            x[:160]
            for x in _drill_text_list(
                parsed.get("improvements")
                or parsed.get("suggestions")
                or parsed.get("improvement_suggestions")
                or parsed.get("advice")
            )
        ][:4]

        return {
            "scored": True,
            "reason": None,
            "score": score,
            "grade": grade,
            "summary": summary or None,
            "strengths": strengths,
            "improvements": improvements,
        }
    except Exception as exc:  # noqa: BLE001
        logging.getLogger(__name__).info("drill scoring failed: %s", exc)
        return _fail("model_unavailable")


def generate_ideal_answer_rewrite(
    *,
    question_text: str,
    transcript: str,
    job_role: str | None = None,
    language: str = "en",
) -> dict:
    """Generate a high-scoring STAR benchmark rewrite + key upgrades for one Q&A turn."""
    lang = normalise_language(language)
    role = (job_role or "").strip() or ("目标岗位" if lang == "zh" else "Target Role")
    q = (question_text or "").strip()
    ans = (transcript or "").strip()

    def _fallback(reason: str) -> dict:
        if lang == "zh":
            return {
                "available": False,
                "reason": reason,
                "ideal_answer": (
                    f"【STAR 高分参考框架 · {role}】\n"
                    "• Situation（背景）：用一句话交代业务规模、系统约束与当时面临的瓶颈。\n"
                    "• Task（任务）：明确你个人承担的目标与量化指标（如延迟降低 X%、吞吐提升 Y%）。\n"
                    "• Action（行动）：说明你做了哪 2-3 个关键技术或协同决策，以及为什么放弃备选方案。\n"
                    "• Result（结果）：给出可验证的上线收益与事后复盘沉淀。"
                ),
                "star_breakdown": {
                    "situation": "补充项目规模、流量/负载基线与业务痛点",
                    "task": "明确个人职责边界与预期量化目标",
                    "action": "聚焦关键取舍与落地步骤（避免泛泛而谈）",
                    "result": "量化最终收益（延迟/成本/准确率/交付周期）",
                },
                "key_upgrades": [
                    "补充具体的量化指标与时间周期",
                    "说明方案取舍原因（为什么选 A 不选 B）",
                ],
            }
        return {
            "available": False,
            "reason": reason,
            "ideal_answer": (
                f"[95+ STAR Benchmark Framework · {role}]\n"
                "• Situation: Frame the production scale, constraint, or failure mode in one crisp sentence.\n"
                "• Task: State your direct ownership and target metric.\n"
                "• Action: Detail 2-3 concrete engineering or leadership trade-offs you drove and why.\n"
                "• Result: Close with quantified business/system impact and a lasting takeaway."
            ),
            "star_breakdown": {
                "situation": "Establish concrete context, scale, and constraints",
                "task": "Clarify your direct ownership and success metric",
                "action": "Highlight specific trade-offs and execution steps",
                "result": "Quantify measurable outcome (latency, revenue, reliability)",
            },
            "key_upgrades": [
                "Add hard numbers (scale, latency, %, or timeframe)",
                "Explain why you chose this approach over alternatives",
            ],
        }

    if not resolve_nim_api_key():
        return _fallback("missing_api_key")

    if lang == "zh":
        system = "你是资深技术/行为面试官与表达教练。请严格输出合法 JSON，不要附带任何 Markdown 代码块或额外解释。"
        user = (
            f"目标岗位：{role}\n"
            f"面试问题：{q}\n"
            f"候选人原始回答：{ans or '（候选人未作答或未识别到语音）'}\n\n"
            "请基于候选人的原始回答事实（若未作答则基于目标岗位给出示范），将其升级为一版 95+ 分的 STAR 高分示范回答，"
            "并给出 STAR 四维拆解和 2-3 条最关键的改进点。\n"
            '仅返回 JSON：{"ideal_answer": "<120-220字自然口语化的高分示范回答>", '
            '"star_breakdown": {"situation": "<15-30字>", "task": "<15-30字>", "action": "<20-40字>", "result": "<15-30字>"}, '
            '"key_upgrades": ["<12-25字>", "<12-25字>"]}'
        )
    else:
        system = "You are a principal interviewer and executive speech coach. Output ONLY valid JSON with no markdown fences."
        user = (
            f"Target role: {role}\n"
            f"Interview question: {q}\n"
            f"Candidate transcript: {ans or '(no speech captured)'}\n\n"
            "Upgrade the candidate's answer into a concise, spoken-ready 95+ STAR benchmark answer "
            "(preserving their facts when present, or modeling an authentic senior answer if blank), "
            "plus a 4-part STAR breakdown and 2-3 high-leverage upgrades.\n"
            'Reply with ONLY JSON: {"ideal_answer": "<110-180 words spoken benchmark>", '
            '"star_breakdown": {"situation": "<10-22 words>", "task": "<10-22 words>", "action": "<14-28 words>", "result": "<10-22 words>"}, '
            '"key_upgrades": ["<10-20 words>", "<10-20 words>"]}'
        )

    try:
        raw = nim_chat(system_prompt=system, user_prompt=user, max_tokens=700, temperature=0.35)
        parsed = _drill_json(raw)
        if not parsed or not parsed.get("ideal_answer"):
            return _fallback("unparsable_model_output")
        sb = parsed.get("star_breakdown") if isinstance(parsed.get("star_breakdown"), dict) else {}
        return {
            "available": True,
            "reason": None,
            "ideal_answer": str(parsed.get("ideal_answer") or "").strip()[:2000],
            "star_breakdown": {
                "situation": str(sb.get("situation") or "").strip()[:240],
                "task": str(sb.get("task") or "").strip()[:240],
                "action": str(sb.get("action") or "").strip()[:280],
                "result": str(sb.get("result") or "").strip()[:240],
            },
            "key_upgrades": _drill_text_list(parsed.get("key_upgrades"))[:4],
        }
    except Exception as exc:  # noqa: BLE001
        logger.info("ideal answer rewrite failed: %s", exc)
        return _fallback("model_unavailable")