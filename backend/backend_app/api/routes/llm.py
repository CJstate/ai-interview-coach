"""LLM provider management endpoints.

Lets the Settings screen list providers, store API keys, manage unlimited custom
OpenAI-compatible endpoints (including Magpie, Ollama, LM Studio, OneAPI, LiteLLM),
discover model lists, run a minimal connectivity test and choose the active
provider/model - all without restarting the backend.

Keys are never echoed back: every response reports *whether* a key is configured, never
the key itself.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from backend_app.services import llm_config
from backend_app.services import providers as providers_registry

logger = logging.getLogger("backend_app.llm")

router = APIRouter()

MODELS_FETCH_TIMEOUT = 20.0
TEST_TIMEOUT = 60.0


# ================================================================================
# Schemas
# ================================================================================

class ConfigureProviderRequest(BaseModel):
    api_key: Optional[str] = None
    base_url: Optional[str] = None
    models: Optional[list[str]] = None
    headers: Optional[dict[str, str]] = None
    requires_key: Optional[bool] = None
    label: Optional[str] = None


class CreateCustomProviderRequest(BaseModel):
    id: Optional[str] = None
    label: str = Field(..., min_length=1, max_length=80)
    base_url: str = Field(..., min_length=4, max_length=500)
    api_key: Optional[str] = ""
    default_model: Optional[str] = ""
    models: Optional[list[str]] = None
    requires_key: bool = False
    headers: Optional[dict[str, str]] = None


class SetActiveRequest(BaseModel):
    provider: str = Field(..., description="Provider id from /api/llm/providers")
    model: Optional[str] = None
    vision_model: Optional[str] = None


class TestRequest(BaseModel):
    provider: Optional[str] = None
    model: Optional[str] = None
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    headers: Optional[dict[str, str]] = None
    prompt: str = "Say OK"


class ProviderModel(BaseModel):
    id: str
    label: str
    base_url: str
    docs_url: str = ""
    key_env: str = ""
    key_prefix: Optional[str] = None
    requires_key: bool = True
    category: str = "global"
    is_custom: bool = False
    default_models: list[str] = []
    models: list[str] = []
    headers: dict[str, str] = {}
    configured: bool = False
    key_configured: bool = False
    has_stored_key: bool = False
    models_cached: int = 0
    is_active: bool = False


class ProviderListResponse(BaseModel):
    providers: list[ProviderModel]
    active_provider: str
    active_model: str
    config_file: str


class ModelsResponse(BaseModel):
    provider: str
    models: list[str]
    source: str  # api | cache | defaults | empty
    count: int


class ActiveResponse(BaseModel):
    provider: str
    provider_label: str
    model: str
    base_url: str
    key_configured: bool
    requires_key: bool = True
    vision_model: str = ""


class TestResponse(BaseModel):
    success: bool
    provider: str
    model: str
    latency_ms: Optional[int] = None
    response: Optional[str] = None
    error: Optional[str] = None
    error_type: Optional[str] = None  # auth | network | timeout | model_not_found | unknown


class HealthResponse(BaseModel):
    status: str
    provider: str
    model: str
    base_url: str
    key_configured: bool
    providers_configured: list[str]
    provider_count: int


# ================================================================================
# Helpers
# ================================================================================

def _require_provider(provider_id: str) -> dict:
    provider = llm_config.get_provider_definition(provider_id)
    if provider is None:
        raise HTTPException(status_code=404, detail=f"Unknown provider: {provider_id}")
    return provider


def _client_for(
    provider_id: str,
    base_url: str | None = None,
    api_key: str | None = None,
    headers: dict[str, str] | None = None,
):
    from backend_app.services import ai_bridge  # noqa: PLC0415 - lazy, avoids an import cycle

    return ai_bridge.get_llm_client(
        provider=provider_id,
        base_url=base_url,
        api_key=api_key,
        headers=headers,
    )


def _classify_error(exc: Exception, model: str = "") -> str:
    """Bucket an exception into one of a few UI-friendly categories."""
    from openai import (
        APITimeoutError,
        APIConnectionError,
        APIStatusError,
        AuthenticationError,
        NotFoundError,
        PermissionDeniedError,
    )

    if isinstance(exc, (AuthenticationError, PermissionDeniedError)):
        return "auth"
    if isinstance(exc, (APITimeoutError, TimeoutError)):
        return "timeout"
    if isinstance(exc, NotFoundError):
        return "model_not_found"
    if isinstance(exc, (APIConnectionError, ConnectionError)):
        return "network"
    if isinstance(exc, APIStatusError):
        status = getattr(exc, "status_code", None)
        if status in (401, 403):
            return "auth"
        if status == 404:
            return "model_not_found"
        if status in (408, 429):
            return "timeout"
    text = f"{exc}".lower()
    if any(word in text for word in ("api key", "unauthorized", "authentication", "401", "403")):
        return "auth"
    if any(word in text for word in ("timeout", "timed out", "rate limit", "429")):
        return "timeout"
    if "model" in text and ("not found" in text or "does not exist" in text):
        return "model_not_found"
    if any(word in text for word in ("connection", "network", "dns", "resolve", "ssl", "refused")):
        return "network"
    return "unknown"


# Keep model discovery snappy: offline local servers (Ollama / LM Studio) and unreachable
# hosts previously hung for 9-45s on the default 60s client timeout (with retries).
_MODELS_TIMEOUT_S = 4.0
_MODELS_CACHE_TTL_S = 10 * 60
_MODEL_FETCH_SLOTS = threading.BoundedSemaphore(6)
_MODELS_FETCHED_AT: dict[str, float] = {}


def _fetch_models_sync(provider_id: str, base_url: str | None = None, api_key: str | None = None):
    """Blocking ``GET {base_url}/models``; returns ``(models, source, error)``."""
    client = _client_for(provider_id, base_url, api_key)
    if client is None:
        return [], "empty", "no API key or base URL configured"
    if not _MODEL_FETCH_SLOTS.acquire(timeout=0.5):
        return [], "busy", "too many concurrent model list requests"
    try:
        import httpx  # noqa: PLC0415 - lazy

        response = client.with_options(
            timeout=httpx.Timeout(_MODELS_TIMEOUT_S, connect=2.0),
            max_retries=0,
        ).models.list()
        ids = []
        for item in getattr(response, "data", []) or []:
            model_id = getattr(item, "id", None) or (
                item.get("id") if isinstance(item, dict) else None
            )
            if model_id:
                ids.append(str(model_id))
        ids = sorted(set(ids))
        if ids:
            _MODELS_FETCHED_AT[provider_id] = time.monotonic()
            return ids, "api", None
        return [], "empty", "provider returned an empty model list"
    except Exception as exc:  # noqa: BLE001 - reported, never raised
        logger.warning("model discovery failed for %s: %s", provider_id, exc)
        return [], "error", f"{_classify_error(exc)}: {exc}"
    finally:
        _MODEL_FETCH_SLOTS.release()


# ================================================================================
# Endpoints
# ================================================================================

@router.get("/providers", response_model=ProviderListResponse)
async def list_providers():
    """Every registered + custom provider plus whether the user has configured it."""
    config = llm_config.load_config()
    active = config.get("active_provider")
    resolved_active = llm_config.get_active_llm()

    payload: list[ProviderModel] = []
    for provider in llm_config.list_all_providers():
        provider_id = provider["id"]
        is_custom = bool(provider.get("is_custom"))
        stored = (
            (config.get("custom_providers") or {}).get(provider_id)
            if is_custom
            else (config.get("providers") or {}).get(provider_id)
        ) or {}
        configured = llm_config.is_provider_configured(provider_id)
        has_stored_key = bool(llm_config.resolve_api_key(provider_id))
        default_models = list(stored.get("default_models") or provider.get("default_models") or [])
        cached_list = list(stored.get("models") or [])

        payload.append(
            ProviderModel(
                id=provider_id,
                label=stored.get("label") or provider["label"],
                base_url=providers_registry.normalize_base_url(
                    stored.get("base_url") or provider["base_url"] or ""
                ),
                docs_url=provider.get("docs_url") or "",
                key_env=provider.get("key_env") or "",
                key_prefix=provider.get("key_prefix"),
                requires_key=bool(provider.get("requires_key", True)),
                category=provider.get("category") or "global",
                is_custom=is_custom,
                default_models=default_models,
                models=cached_list,
                headers=dict(stored.get("headers") or provider.get("headers") or {}),
                configured=configured,
                key_configured=configured,
                has_stored_key=has_stored_key,
                models_cached=len(cached_list),
                is_active=provider_id == active,
            )
        )

    return ProviderListResponse(
        providers=payload,
        active_provider=resolved_active.get("provider") or active or "",
        active_model=resolved_active.get("model") or "",
        config_file=llm_config.config_file_path(),
    )


@router.post("/custom-providers")
async def create_custom_provider(payload: CreateCustomProviderRequest):
    """Create or update a named custom OpenAI-compatible provider."""
    try:
        validated_url = providers_registry.validate_base_url(payload.base_url)
        created = await asyncio.to_thread(
            llm_config.add_custom_provider,
            label=payload.label,
            base_url=validated_url,
            api_key=payload.api_key or "",
            default_model=payload.default_model or "",
            models=payload.models,
            requires_key=payload.requires_key,
            headers=payload.headers,
            provider_id=payload.id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"provider": created.get("id"), "config": created, "message": "Custom provider saved"}


@router.delete("/custom-providers/{provider_id}")
async def remove_custom_provider(provider_id: str):
    """Delete a user-created custom provider."""
    try:
        removed = await asyncio.to_thread(llm_config.delete_custom_provider, provider_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not removed:
        raise HTTPException(status_code=404, detail=f"Custom provider not found: {provider_id}")
    return {"deleted": True, "provider": provider_id}


@router.post("/providers/{provider_id}/configure")
async def configure_provider(provider_id: str, payload: ConfigureProviderRequest):
    """Store an API key and/or base URL / headers for a provider."""
    _require_provider(provider_id)
    try:
        validated_url = (
            providers_registry.validate_base_url(payload.base_url)
            if payload.base_url is not None and payload.base_url.strip() != ""
            else payload.base_url
        )
        result = await asyncio.to_thread(
            llm_config.set_provider_key,
            provider_id,
            api_key=payload.api_key,
            base_url=validated_url,
            models=payload.models,
            headers=payload.headers,
            requires_key=payload.requires_key,
            label=payload.label,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"provider": provider_id, "config": result, "message": "Saved"}


@router.delete("/providers/{provider_id}/key")
async def clear_provider_key(provider_id: str):
    """Forget the stored API key for a provider."""
    _require_provider(provider_id)
    try:
        result = await asyncio.to_thread(llm_config.clear_provider_key, provider_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"provider": provider_id, "config": result, "message": "Key cleared"}


@router.get("/providers/{provider_id}/models", response_model=ModelsResponse)
async def list_models(provider_id: str):
    """Discover a provider's models: fresh cache first, then live API, then defaults."""
    provider = _require_provider(provider_id)

    fetched_at = _MODELS_FETCHED_AT.get(provider_id, 0)
    cached = llm_config.cached_models(provider_id)
    if cached and (time.monotonic() - fetched_at) < _MODELS_CACHE_TTL_S:
        return ModelsResponse(
            provider=provider_id, models=cached, source="cache", count=len(cached)
        )

    models, source, error = await asyncio.to_thread(_fetch_models_sync, provider_id)

    if models:
        await asyncio.to_thread(llm_config.save_models, provider_id, models)
        return ModelsResponse(provider=provider_id, models=models, source=source, count=len(models))

    cached = llm_config.cached_models(provider_id)
    if cached:
        logger.info("model list for %s served from cache (%d)", provider_id, len(cached))
        return ModelsResponse(
            provider=provider_id, models=cached, source="cache", count=len(cached)
        )

    defaults = list(provider.get("default_models") or [])
    return ModelsResponse(
        provider=provider_id,
        models=defaults,
        source="defaults" if defaults else "empty",
        count=len(defaults),
    )


@router.post("/providers/{provider_id}/models/refresh", response_model=ModelsResponse)
async def refresh_models(provider_id: str):
    """Force a fresh model discovery, ignoring the cache."""
    provider = _require_provider(provider_id)
    models, source, error = await asyncio.to_thread(_fetch_models_sync, provider_id)

    if models:
        await asyncio.to_thread(llm_config.save_models, provider_id, models)
        return ModelsResponse(provider=provider_id, models=models, source=source, count=len(models))

    cached = llm_config.cached_models(provider_id)
    if cached:
        return ModelsResponse(
            provider=provider_id, models=cached, source="cache", count=len(cached)
        )

    defaults = list(provider.get("default_models") or [])
    return ModelsResponse(
        provider=provider_id,
        models=defaults,
        source="defaults" if defaults else "empty",
        count=len(defaults),
    )


def _test_model_sync(
    provider_id: str,
    model: str,
    base_url: str | None,
    api_key: str | None,
    headers: dict[str, str] | None,
    prompt: str,
):
    client = _client_for(provider_id, base_url, api_key, headers)
    if client is None:
        return TestResponse(
            success=False,
            provider=provider_id,
            model=model,
            error="No API key or Base URL configured for this provider",
            error_type="auth",
        )

    started = time.perf_counter()
    try:
        response = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": prompt}],
            max_tokens=10,
        )
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        content = ""
        try:
            content = (response.choices[0].message.content or "").strip()
        except Exception:  # noqa: BLE001 - some gateways return a different shape
            content = str(response)[:200]
        return TestResponse(
            success=True,
            provider=provider_id,
            model=model,
            latency_ms=elapsed_ms,
            response=content[:200],
        )
    except Exception as exc:  # noqa: BLE001 - every failure becomes a structured result
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        error_type = _classify_error(exc, model)
        logger.warning("model test failed (%s/%s): %s -> %s", provider_id, model, error_type, exc)
        return TestResponse(
            success=False,
            provider=provider_id,
            model=model,
            latency_ms=elapsed_ms,
            error=str(exc)[:400],
            error_type=error_type,
        )


@router.post("/test", response_model=TestResponse)
async def test_model(payload: TestRequest):
    """Send the smallest possible request and report latency + a classified error."""
    config = llm_config.load_config()
    provider_id = payload.provider or config.get("active_provider") or providers_registry.DEFAULT_PROVIDER_ID
    provider = _require_provider(provider_id)

    model = (payload.model or "").strip()
    if not model and provider_id == config.get("active_provider"):
        model = (config.get("active_model") or "").strip()
    if not model:
        cached = llm_config.cached_models(provider_id)
        models = cached or list(provider.get("default_models") or [])
        model = models[0] if models else ""
    if not model:
        raise HTTPException(
            status_code=400,
            detail=f"No model specified and provider {provider_id} has no default model",
        )

    logger.info("llm test requested: provider=%s model=%s", provider_id, model)
    return await asyncio.to_thread(
        _test_model_sync,
        provider_id,
        model,
        payload.base_url,
        payload.api_key,
        payload.headers,
        payload.prompt,
    )


@router.post("/active", response_model=ActiveResponse)
async def set_active(payload: SetActiveRequest):
    """Choose which provider/model the application should use."""
    _require_provider(payload.provider)
    try:
        active = await asyncio.to_thread(
            llm_config.set_active_llm, payload.provider, payload.model
        )
        if payload.vision_model is not None:
            await asyncio.to_thread(llm_config.set_vision_model, payload.vision_model)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return ActiveResponse(
        provider=active["provider"],
        provider_label=active.get("provider_label") or active["provider"],
        model=active["model"],
        base_url=active.get("base_url") or "",
        key_configured=bool(active.get("key_configured")),
        requires_key=bool(active.get("requires_key", True)),
        vision_model=llm_config.get_vision_model(),
    )


@router.get("/active", response_model=ActiveResponse)
async def get_active():
    """The provider/model currently in use."""
    active = await asyncio.to_thread(llm_config.get_active_llm)
    return ActiveResponse(
        provider=active["provider"],
        provider_label=active.get("provider_label") or active["provider"],
        model=active["model"],
        base_url=active.get("base_url") or "",
        key_configured=bool(active.get("key_configured")),
        requires_key=bool(active.get("requires_key", True)),
        vision_model=llm_config.get_vision_model(),
    )


@router.get("/health", response_model=HealthResponse)
async def llm_health():
    """Summary of the active configuration and how many providers are configured."""
    active = await asyncio.to_thread(llm_config.get_active_llm)
    all_providers = await asyncio.to_thread(llm_config.list_all_providers)

    configured = [
        p["id"]
        for p in all_providers
        if llm_config.is_provider_configured(p["id"])
    ]
    return HealthResponse(
        status="ok" if active.get("key_configured") else "missing_api_key",
        provider=active["provider"],
        model=active["model"],
        base_url=active.get("base_url") or "",
        key_configured=bool(active.get("key_configured")),
        providers_configured=configured,
        provider_count=len(all_providers),
    )
