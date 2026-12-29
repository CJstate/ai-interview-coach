"""Persistence for the user's chosen LLM provider / model / API keys.

Stored as a single JSON file (``backend/data/llm_config.json``) rather than in the
database: it is a local, single-user app, the file is easy to inspect and to delete, and
it keeps the SQLite schema untouched.

Security note: API keys are stored in plain text. That is a deliberate choice for a
self-hosted local tool (the same file already lives inside the gitignored ``backend/data``
folder and the backend binds to localhost). Anyone exposing this backend to a network
should replace this with real secret storage.

Resolution order for a key (highest priority first):
    1. an explicit argument (e.g. the Settings test endpoint)
    2. this config file
    3. the process environment
    4. ``backend/.env``
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import uuid
from pathlib import Path
from typing import Any

from backend_app.services import providers as providers_registry

logger = logging.getLogger("backend_app.llm_config")

BACKEND_DIR = Path(__file__).resolve().parents[2]
CONFIG_PATH = BACKEND_DIR / "data" / "llm_config.json"

_lock = threading.RLock()

_EMPTY_PROVIDER = {"api_key": "", "base_url": "", "enabled": False, "models": [], "headers": {}}
_SLUG_RE = re.compile(r"[^a-z0-9_-]+")


def default_config() -> dict[str, Any]:
    """A fresh config with every built-in provider pre-seeded at its registry defaults."""
    return {
        "active_provider": providers_registry.DEFAULT_PROVIDER_ID,
        "active_model": (
            providers_registry.PROVIDERS[providers_registry.DEFAULT_PROVIDER_ID][
                "default_models"
            ][0]
            if providers_registry.PROVIDERS[providers_registry.DEFAULT_PROVIDER_ID]["default_models"]
            else ""
        ),
        "active_vision_model": "",
        "providers": {
            provider_id: {
                "api_key": "",
                "base_url": provider["base_url"],
                "enabled": False,
                "models": [],
                "headers": {},
            }
            for provider_id, provider in providers_registry.PROVIDERS.items()
        },
        # User-defined OpenAI-compatible gateways/proxies (e.g. secondary Magpie,
        # corporate LiteLLM, self-hosted vLLM cluster).
        "custom_providers": {},
    }


def load_config() -> dict[str, Any]:
    """Read the config file, merging in any registry defaults it does not mention."""
    config = default_config()
    if CONFIG_PATH.exists():
        try:
            stored = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(stored, dict):
                config.update(
                    {
                        k: v
                        for k, v in stored.items()
                        if k not in ("providers", "custom_providers")
                    }
                )
                stored_providers = stored.get("providers")
                if isinstance(stored_providers, dict):
                    for provider_id, values in stored_providers.items():
                        if provider_id in config["providers"] and isinstance(values, dict):
                            config["providers"][provider_id].update(values)
                stored_custom = stored.get("custom_providers")
                if isinstance(stored_custom, dict):
                    config["custom_providers"] = {
                        k: dict(v)
                        for k, v in stored_custom.items()
                        if isinstance(v, dict)
                    }
        except Exception as exc:  # noqa: BLE001 - a bad file must not break startup
            logger.warning("llm_config.json could not be read (%s); using defaults", exc)
    return config


def save_config(config: dict[str, Any]) -> dict[str, Any]:
    """Persist the config atomically and return what was written."""
    with _lock:
        CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = CONFIG_PATH.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(config, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp_path.replace(CONFIG_PATH)
        try:  # best effort: keep API keys private on disk
            if os.name == "nt":
                import subprocess

                subprocess.run(["attrib", "+h", str(CONFIG_PATH)], check=False, capture_output=True)
            else:
                os.chmod(CONFIG_PATH, 0o600)
        except Exception:
            pass
    logger.info("llm config saved to %s", CONFIG_PATH)
    return config


def _provider_entry(config: dict[str, Any], provider_id: str) -> dict[str, Any]:
    custom = (config.get("custom_providers") or {}).get(provider_id)
    if isinstance(custom, dict):
        for key, value in _EMPTY_PROVIDER.items():
            custom.setdefault(key, value if not isinstance(value, (list, dict)) else type(value)())
        return custom
    entry = config.setdefault("providers", {}).setdefault(provider_id, dict(_EMPTY_PROVIDER))
    for key, value in _EMPTY_PROVIDER.items():
        entry.setdefault(key, value if not isinstance(value, (list, dict)) else type(value)())
    return entry


def get_provider_definition(provider_id: str, config: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """Return metadata for either a built-in provider or a user-created custom provider."""
    pid = (provider_id or "").strip()
    builtin = providers_registry.get_provider(pid)
    if builtin is not None:
        builtin.setdefault("requires_key", True)
        builtin.setdefault("category", "global")
        builtin["is_custom"] = False
        return builtin

    cfg = config if config is not None else load_config()
    custom = (cfg.get("custom_providers") or {}).get(pid)
    if isinstance(custom, dict):
        return {
            "id": pid,
            "label": custom.get("label") or pid,
            "base_url": providers_registry.normalize_base_url(custom.get("base_url")),
            "key_env": "",
            "key_prefix": None,
            "requires_key": bool(custom.get("requires_key", False)),
            "category": "custom",
            "docs_url": custom.get("docs_url") or "",
            "default_models": list(custom.get("default_models") or custom.get("models") or []),
            "headers": dict(custom.get("headers") or {}),
            "is_custom": True,
        }
    return None


def list_all_providers() -> list[dict[str, Any]]:
    """Return all built-in providers followed by any user-created custom providers."""
    cfg = load_config()
    items = [get_provider_definition(pid, cfg) for pid in providers_registry.provider_ids()]
    custom_map = cfg.get("custom_providers") or {}
    for pid in custom_map:
        defn = get_provider_definition(pid, cfg)
        if defn is not None:
            items.append(defn)
    return [item for item in items if item is not None]


# --------------------------------------------------------------------------------
# Environment / .env fallbacks (the lowest-priority key sources)
# --------------------------------------------------------------------------------

def _key_from_env(provider_id: str) -> str:
    provider = providers_registry.get_provider(provider_id) or {}
    candidates = [provider.get("key_env")] if provider.get("key_env") else []
    for name in candidates:
        value = (os.getenv(name) or "").strip()
        if value:
            return value
    return ""


def _key_from_env_file(provider_id: str) -> str:
    provider = providers_registry.get_provider(provider_id) or {}
    env_name = (provider.get("key_env") or "").strip()
    if not env_name:
        return ""
    env_file = BACKEND_DIR / ".env"
    if not env_file.exists():
        return ""
    try:
        for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            if key.strip().upper() == env_name.upper() and value.strip():
                return value.strip().strip('"').strip("'")
    except Exception:  # pragma: no cover
        pass
    return ""


def resolve_api_key(provider_id: str, explicit: str | None = None) -> str:
    """config file -> environment -> .env file. Returns '' if no explicit key is stored."""
    if explicit and explicit.strip():
        return explicit.strip()
    try:
        cfg = load_config()
        entry = _provider_entry_readonly(cfg, provider_id)
        stored = (entry.get("api_key") or "").strip()
        if stored:
            return stored
    except Exception:  # pragma: no cover
        pass
    return _key_from_env(provider_id) or _key_from_env_file(provider_id)


def _provider_entry_readonly(config: dict[str, Any], provider_id: str) -> dict[str, Any]:
    custom = (config.get("custom_providers") or {}).get(provider_id)
    if isinstance(custom, dict):
        return custom
    return (config.get("providers") or {}).get(provider_id) or {}


def resolve_effective_base_url(provider_id: str, explicit_base_url: str | None = None) -> str:
    if explicit_base_url and explicit_base_url.strip():
        return providers_registry.normalize_base_url(explicit_base_url)
    cfg = load_config()
    defn = get_provider_definition(provider_id, cfg) or {}
    stored = _provider_entry_readonly(cfg, provider_id)
    raw = stored.get("base_url") or defn.get("base_url") or ""
    return providers_registry.normalize_base_url(raw)


def is_provider_configured(
    provider_id: str,
    explicit_key: str | None = None,
    explicit_base_url: str | None = None,
) -> bool:
    """True if the provider has a key, OR is a key-optional local/custom endpoint with a URL."""
    if resolve_api_key(provider_id, explicit_key):
        return True
    defn = get_provider_definition(provider_id)
    if defn is None:
        return False
    if not defn.get("requires_key", True):
        return bool(resolve_effective_base_url(provider_id, explicit_base_url))
    return False


def resolve_client_api_key(
    provider_id: str,
    explicit_key: str | None = None,
    explicit_base_url: str | None = None,
) -> str:
    """Return a real API key, or a safe placeholder when ``requires_key`` is False."""
    real = resolve_api_key(provider_id, explicit_key)
    if real:
        return real
    defn = get_provider_definition(provider_id)
    if defn is not None and not defn.get("requires_key", True):
        if resolve_effective_base_url(provider_id, explicit_base_url):
            return "local-no-key"
    return ""


# --------------------------------------------------------------------------------
# Public helpers
# --------------------------------------------------------------------------------

def get_provider_config(provider_id: str) -> dict[str, Any]:
    """Registry defaults merged with whatever the user saved."""
    cfg = load_config()
    provider = get_provider_definition(provider_id, cfg)
    if provider is None:
        return {}
    stored = _provider_entry_readonly(cfg, provider_id)
    merged = dict(provider)
    merged.update({k: v for k, v in stored.items() if v not in ("", None)})
    merged["base_url"] = providers_registry.normalize_base_url(merged.get("base_url"))
    merged["api_key_configured"] = is_provider_configured(provider_id)
    merged["has_stored_key"] = bool(resolve_api_key(provider_id))
    # Never leak the key itself.
    merged.pop("api_key", None)
    return merged


def get_active_llm() -> dict[str, Any]:
    """The provider/model the application should use right now."""
    config = load_config()
    provider_id = config.get("active_provider") or providers_registry.DEFAULT_PROVIDER_ID
    provider = get_provider_definition(provider_id, config) or get_provider_definition(
        providers_registry.DEFAULT_PROVIDER_ID, config
    )
    provider_id = provider["id"]

    entry = _provider_entry_readonly(config, provider_id)
    base_url = providers_registry.normalize_base_url(
        entry.get("base_url") or provider.get("base_url") or ""
    )

    model = (config.get("active_model") or "").strip()
    if not model:
        env_model = (os.getenv("CONTENT_MODEL") or "").strip()
        if env_model:
            model = env_model

    if not model:
        models = list(entry.get("models") or provider.get("default_models") or [])
        model = models[0] if models else ""

    real_key = resolve_api_key(provider_id)
    client_key = resolve_client_api_key(provider_id)
    configured = is_provider_configured(provider_id)
    requires_key = bool(provider.get("requires_key", True))

    return {
        "provider": provider_id,
        "provider_label": provider.get("label", provider_id),
        "model": model,
        "base_url": base_url,
        "api_key": client_key,
        "has_stored_key": bool(real_key),
        "requires_key": requires_key,
        "key_configured": configured,
        "headers": dict(entry.get("headers") or provider.get("headers") or {}),
    }


def _default_model_for(provider_id: str) -> str:
    cfg = load_config()
    provider = get_provider_definition(provider_id, cfg) or {}
    entry = _provider_entry_readonly(cfg, provider_id)
    models = list(entry.get("models") or provider.get("default_models") or [])
    return models[0] if models else ""


def set_active_llm(provider_id: str, model: str | None = None) -> dict[str, Any]:
    config = load_config()
    if get_provider_definition(provider_id, config) is None:
        raise ValueError(f"unknown provider: {provider_id}")
    config["active_provider"] = provider_id
    if model and model.strip():
        config["active_model"] = model.strip()
    else:
        config["active_model"] = _default_model_for(provider_id)
    entry = _provider_entry(config, provider_id)
    entry["enabled"] = True
    save_config(config)
    logger.info("active LLM set: provider=%s model=%s", provider_id, config["active_model"])
    return get_active_llm()


def set_vision_model(model: str) -> dict[str, Any]:
    """Store the vision-analysis model. Empty string resets to "follow the text model"."""
    config = load_config()
    config["active_vision_model"] = (model or "").strip()
    save_config(config)
    logger.info("vision model set: %r", config["active_vision_model"])
    return config


def get_vision_model() -> str:
    """The vision-analysis model id, or '' when it should follow the text model."""
    try:
        return (load_config().get("active_vision_model") or "").strip()
    except Exception:  # noqa: BLE001 - never let config break a call
        return ""


def set_provider_key(
    provider_id: str,
    api_key: str | None = None,
    base_url: str | None = None,
    models: list[str] | None = None,
    headers: dict[str, str] | None = None,
    requires_key: bool | None = None,
    label: str | None = None,
) -> dict[str, Any]:
    """Save a provider's key / base URL / models and mark it configured."""
    config = load_config()
    if get_provider_definition(provider_id, config) is None:
        raise ValueError(f"unknown provider: {provider_id}")
    entry = _provider_entry(config, provider_id)
    if api_key is not None:
        entry["api_key"] = (api_key or "").strip()
    if base_url is not None:
        entry["base_url"] = providers_registry.normalize_base_url(base_url)
    if models is not None:
        cleaned_models = [str(m).strip() for m in models if str(m).strip()]
        entry["models"] = cleaned_models
        if provider_id in (config.get("custom_providers") or {}):
            entry["default_models"] = cleaned_models
    if headers is not None:
        entry["headers"] = {
            str(k).strip(): str(v).strip()
            for k, v in headers.items()
            if str(k).strip() and str(v).strip()
        }
    if requires_key is not None and provider_id in (config.get("custom_providers") or {}):
        entry["requires_key"] = bool(requires_key)
    if label is not None and label.strip() and provider_id in (config.get("custom_providers") or {}):
        entry["label"] = label.strip()
    entry["enabled"] = bool(entry.get("api_key") or entry.get("base_url"))
    save_config(config)
    logger.info("provider configured: id=%s has_key=%s", provider_id, bool(entry.get("api_key")))
    return get_provider_config(provider_id)


def add_custom_provider(
    *,
    label: str,
    base_url: str,
    api_key: str = "",
    default_model: str = "",
    models: list[str] | None = None,
    requires_key: bool = False,
    headers: dict[str, str] | None = None,
    provider_id: str | None = None,
) -> dict[str, Any]:
    """Create or update a user-defined OpenAI-compatible provider entry."""
    clean_label = (label or "").strip()
    clean_url = providers_registry.normalize_base_url(base_url)
    if not clean_label:
        raise ValueError("Provider name is required")
    if not clean_url:
        raise ValueError("Base URL is required")

    config = load_config()
    custom_map = config.setdefault("custom_providers", {})

    if provider_id and provider_id.strip():
        pid = provider_id.strip()
        if providers_registry.get_provider(pid) is not None:
            raise ValueError(f"Cannot overwrite built-in provider id: {pid}")
    else:
        slug = _SLUG_RE.sub("-", clean_label.lower()).strip("-") or "endpoint"
        pid = f"custom_{slug[:24]}"
        if pid in custom_map or providers_registry.get_provider(pid) is not None:
            pid = f"{pid}_{uuid.uuid4().hex[:6]}"

    merged_models = list(models or [])
    if default_model and default_model.strip() and default_model.strip() not in merged_models:
        merged_models.insert(0, default_model.strip())
    merged_models = [str(m).strip() for m in merged_models if str(m).strip()]

    clean_headers = {
        str(k).strip(): str(v).strip()
        for k, v in (headers or {}).items()
        if str(k).strip() and str(v).strip()
    }

    existing = custom_map.get(pid) or {}
    final_key = (api_key or "").strip() or (existing.get("api_key") or "")

    custom_map[pid] = {
        "id": pid,
        "label": clean_label,
        "base_url": clean_url,
        "api_key": final_key,
        "requires_key": bool(requires_key),
        "default_models": merged_models,
        "models": merged_models,
        "headers": clean_headers,
        "enabled": True,
        "docs_url": "",
    }
    save_config(config)
    logger.info("custom provider saved: id=%s label=%s url=%s", pid, clean_label, clean_url)
    return get_provider_config(pid)


def delete_custom_provider(provider_id: str) -> bool:
    """Delete a user-created custom provider. Built-in providers cannot be deleted."""
    pid = (provider_id or "").strip()
    if providers_registry.get_provider(pid) is not None:
        raise ValueError("Built-in providers cannot be deleted")
    config = load_config()
    custom_map = config.get("custom_providers") or {}
    if pid not in custom_map:
        return False
    del custom_map[pid]
    if config.get("active_provider") == pid:
        config["active_provider"] = providers_registry.DEFAULT_PROVIDER_ID
        config["active_model"] = _default_model_for(providers_registry.DEFAULT_PROVIDER_ID)
    save_config(config)
    logger.info("custom provider deleted: id=%s", pid)
    return True


def clear_provider_key(provider_id: str) -> dict[str, Any]:
    config = load_config()
    if get_provider_definition(provider_id, config) is None:
        raise ValueError(f"unknown provider: {provider_id}")
    entry = _provider_entry(config, provider_id)
    entry["api_key"] = ""
    entry["enabled"] = False
    save_config(config)
    logger.info("provider key cleared: id=%s", provider_id)
    return get_provider_config(provider_id)


def save_models(provider_id: str, models: list[str]) -> None:
    """Cache a provider's discovered model list so /models works while offline."""
    config = load_config()
    entry = _provider_entry(config, provider_id)
    cleaned = [str(m).strip() for m in models if str(m).strip()]
    entry["models"] = cleaned
    if provider_id in (config.get("custom_providers") or {}) and cleaned:
        existing_defaults = list(entry.get("default_models") or [])
        for m in cleaned:
            if m not in existing_defaults:
                existing_defaults.append(m)
        entry["default_models"] = existing_defaults
    save_config(config)


def cached_models(provider_id: str) -> list[str]:
    cfg = load_config()
    entry = _provider_entry_readonly(cfg, provider_id)
    return list(entry.get("models") or [])


def config_file_path() -> str:
    return str(CONFIG_PATH)
