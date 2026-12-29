"""Registry of OpenAI-compatible LLM providers.

Every provider here exposes an OpenAI ``/v1/chat/completions`` endpoint, so the whole
application talks to all of them through the single ``openai`` SDK - there are no
vendor-specific SDKs in this codebase.

``base_url`` / ``key_env`` / ``default_models`` are only *defaults*: everything can be
overridden at runtime from the Settings screen and persisted in ``data/llm_config.json``.
Users can also add unlimited named custom endpoints (such as Magpie, Ollama, LM Studio,
OneAPI, LiteLLM, or private vLLM clusters) directly from Settings.
"""

from __future__ import annotations

import re

from urllib.parse import urlparse

_CHAT_SUFFIX_RE = re.compile(r"/chat/completions/?$", re.IGNORECASE)
_ALLOWED_BASE_SCHEMES = {"http", "https"}


def normalize_base_url(url: str | None) -> str:
    """Clean a user-supplied base URL so ``OpenAI(base_url=...)`` targets ``.../v1``."""
    cleaned = (url or "").strip()
    if not cleaned:
        return ""
    cleaned = _CHAT_SUFFIX_RE.sub("", cleaned)
    return cleaned.rstrip("/")


def validate_base_url(url: str | None) -> str:
    """Normalize and validate that a provider base URL uses http(s) with a host."""
    cleaned = normalize_base_url(url)
    if not cleaned:
        raise ValueError("base_url must not be empty")
    if any(ch.isspace() or ord(ch) < 32 for ch in cleaned):
        raise ValueError("base_url must not contain whitespace or control characters")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in _ALLOWED_BASE_SCHEMES:
        raise ValueError(f"base_url scheme must be http or https, got {parsed.scheme!r}")
    if not parsed.netloc or not parsed.hostname:
        raise ValueError("base_url must include a hostname")
    return cleaned


PROVIDERS: dict[str, dict] = {
    # --- Local Gateways & Self-Hosted Engines ---
    "magpie": {
        "id": "magpie",
        "label": "Magpie AI Gateway",
        "base_url": "http://127.0.0.1:3425/v1",
        "key_env": "MAGPIE_API_KEY",
        "requires_key": False,
        "category": "local",
        "docs_url": "https://usemagpie.ai",
        "default_models": [
            "claude-sonnet-4-20250514",
            "gpt-4o",
            "gemini-2.5-pro",
            "deepseek-chat",
        ],
    },
    "ollama": {
        "id": "ollama",
        "label": "Ollama (Local)",
        "base_url": "http://localhost:11434/v1",
        "key_env": "OLLAMA_API_KEY",
        "requires_key": False,
        "category": "local",
        "docs_url": "https://ollama.com",
        "default_models": [
            "llama3.3",
            "qwen2.5:14b",
            "deepseek-r1:8b",
            "mistral",
        ],
    },
    "lmstudio": {
        "id": "lmstudio",
        "label": "LM Studio",
        "base_url": "http://localhost:1234/v1",
        "key_env": "LMSTUDIO_API_KEY",
        "requires_key": False,
        "category": "local",
        "docs_url": "https://lmstudio.ai",
        "default_models": ["local-model"],
    },

    # --- Global Frontier & Cloud ---
    "nvidia_nim": {
        "id": "nvidia_nim",
        "label": "NVIDIA NIM",
        "base_url": "https://integrate.api.nvidia.com/v1",
        "key_env": "NVIDIA_API_KEY",
        "key_prefix": "nvapi-",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://build.nvidia.com",
        "default_models": [
            "nvidia/nemotron-3-super-120b-a12b",
            "nvidia/nemotron-3-ultra-550b-a55b",
            "nvidia/nemotron-3.5-lightning-30b-a3b",
        ],
    },
    "openai": {
        "id": "openai",
        "label": "OpenAI",
        "base_url": "https://api.openai.com/v1",
        "key_env": "OPENAI_API_KEY",
        "key_prefix": "sk-",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://platform.openai.com/api-keys",
        "default_models": ["gpt-4.1", "gpt-4o", "gpt-4o-mini", "o3-mini"],
    },
    "anthropic": {
        "id": "anthropic",
        "label": "Anthropic Claude",
        "base_url": "https://api.anthropic.com/v1",
        "key_env": "ANTHROPIC_API_KEY",
        "key_prefix": "sk-ant-",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://console.anthropic.com",
        "default_models": [
            "claude-sonnet-4-20250514",
            "claude-3-7-sonnet-20250219",
            "claude-3-5-sonnet-20241022",
            "claude-3-5-haiku-20241022",
        ],
    },
    "google_gemini": {
        "id": "google_gemini",
        "label": "Google Gemini",
        "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
        "key_env": "GEMINI_API_KEY",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://aistudio.google.com/app/apikey",
        "default_models": [
            "gemini-2.5-pro",
            "gemini-2.5-flash",
            "gemini-2.0-flash",
            "gemini-1.5-pro",
        ],
    },
    "xai": {
        "id": "xai",
        "label": "xAI Grok",
        "base_url": "https://api.x.ai/v1",
        "key_env": "XAI_API_KEY",
        "key_prefix": "xai-",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://console.x.ai",
        "default_models": ["grok-3", "grok-3-mini", "grok-2-latest"],
    },
    "groq": {
        "id": "groq",
        "label": "Groq",
        "base_url": "https://api.groq.com/openai/v1",
        "key_env": "GROQ_API_KEY",
        "key_prefix": "gsk_",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://console.groq.com/keys",
        "default_models": [
            "llama-3.3-70b-versatile",
            "llama-3.1-8b-instant",
        ],
    },
    "mistral": {
        "id": "mistral",
        "label": "Mistral AI",
        "base_url": "https://api.mistral.ai/v1",
        "key_env": "MISTRAL_API_KEY",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://console.mistral.ai/api-keys",
        "default_models": ["mistral-large-latest", "mistral-small-latest"],
    },
    "openrouter": {
        "id": "openrouter",
        "label": "OpenRouter",
        "base_url": "https://openrouter.ai/api/v1",
        "key_env": "OPENROUTER_API_KEY",
        "key_prefix": "sk-or-",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://openrouter.ai/keys",
        "default_models": [
            "openai/gpt-4o",
            "anthropic/claude-sonnet-4",
            "google/gemini-2.5-pro",
            "deepseek/deepseek-chat-v3-0324",
        ],
    },
    "together": {
        "id": "together",
        "label": "Together AI",
        "base_url": "https://api.together.xyz/v1",
        "key_env": "TOGETHER_API_KEY",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://api.together.xyz/settings/api-keys",
        "default_models": ["meta-llama/Llama-3.3-70B-Instruct-Turbo"],
    },
    "fireworks": {
        "id": "fireworks",
        "label": "Fireworks AI",
        "base_url": "https://api.fireworks.ai/inference/v1",
        "key_env": "FIREWORKS_API_KEY",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://fireworks.ai/account/api-keys",
        "default_models": ["accounts/fireworks/models/llama-v3p3-70b-instruct"],
    },
    "cerebras": {
        "id": "cerebras",
        "label": "Cerebras",
        "base_url": "https://api.cerebras.ai/v1",
        "key_env": "CEREBRAS_API_KEY",
        "key_prefix": "csk-",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://cloud.cerebras.ai",
        "default_models": ["llama3.3-70b", "llama3.1-8b"],
    },
    "perplexity": {
        "id": "perplexity",
        "label": "Perplexity Sonar",
        "base_url": "https://api.perplexity.ai",
        "key_env": "PERPLEXITY_API_KEY",
        "key_prefix": "pplx-",
        "requires_key": True,
        "category": "global",
        "docs_url": "https://www.perplexity.ai/settings/api",
        "default_models": ["sonar-pro", "sonar"],
    },

    # --- China & Asia Cloud ---
    "deepseek": {
        "id": "deepseek",
        "label": "DeepSeek",
        "base_url": "https://api.deepseek.com/v1",
        "key_env": "DEEPSEEK_API_KEY",
        "key_prefix": "sk-",
        "requires_key": True,
        "category": "china",
        "docs_url": "https://platform.deepseek.com",
        "default_models": ["deepseek-chat", "deepseek-reasoner"],
    },
    "dashscope": {
        "id": "dashscope",
        "label": "Alibaba Qwen (百炼)",
        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "key_env": "DASHSCOPE_API_KEY",
        "key_prefix": "sk-",
        "requires_key": True,
        "category": "china",
        "docs_url": "https://bailian.console.aliyun.com",
        "default_models": [
            "qwen-max",
            "qwen-plus",
            "qwen-turbo",
            "qwen2.5-72b-instruct",
        ],
    },
    "zhipu": {
        "id": "zhipu",
        "label": "Zhipu GLM (智谱)",
        "base_url": "https://open.bigmodel.cn/api/paas/v4",
        "key_env": "ZHIPU_API_KEY",
        "requires_key": True,
        "category": "china",
        "docs_url": "https://open.bigmodel.cn",
        "default_models": ["glm-4-plus", "glm-4-air", "glm-4-flash"],
    },
    "moonshot": {
        "id": "moonshot",
        "label": "Moonshot Kimi",
        "base_url": "https://api.moonshot.cn/v1",
        "key_env": "MOONSHOT_API_KEY",
        "key_prefix": "sk-",
        "requires_key": True,
        "category": "china",
        "docs_url": "https://platform.moonshot.cn",
        "default_models": ["kimi-latest", "moonshot-v1-32k", "moonshot-v1-8k"],
    },
    "siliconflow": {
        "id": "siliconflow",
        "label": "SiliconFlow (硅基流动)",
        "base_url": "https://api.siliconflow.cn/v1",
        "key_env": "SILICONFLOW_API_KEY",
        "key_prefix": "sk-",
        "requires_key": True,
        "category": "china",
        "docs_url": "https://cloud.siliconflow.cn",
        "default_models": [
            "Qwen/Qwen2.5-72B-Instruct",
            "deepseek-ai/DeepSeek-V3",
            "deepseek-ai/DeepSeek-R1",
        ],
    },
    "volcengine": {
        "id": "volcengine",
        "label": "Volcengine Ark (火山方舟)",
        "base_url": "https://ark.cn-beijing.volces.com/api/v3",
        "key_env": "ARK_API_KEY",
        "requires_key": True,
        "category": "china",
        "docs_url": "https://console.volcengine.com/ark",
        "default_models": ["doubao-1-5-pro-32k-250115", "deepseek-v3-241226"],
    },
    "minimax": {
        "id": "minimax",
        "label": "MiniMax",
        "base_url": "https://api.minimax.chat/v1",
        "key_env": "MINIMAX_API_KEY",
        "requires_key": True,
        "category": "china",
        "docs_url": "https://platform.minimaxi.com",
        "default_models": ["MiniMax-Text-01", "abab6.5s-chat"],
    },

    # --- Custom Fallback Slot ---
    "custom": {
        "id": "custom",
        "label": "Custom (OpenAI-compatible)",
        "base_url": "",
        "key_env": "CUSTOM_API_KEY",
        "requires_key": False,
        "category": "custom",
        "docs_url": "",
        "default_models": [],
    },
}

DEFAULT_PROVIDER_ID = "nvidia_nim"


def get_provider(provider_id: str) -> dict | None:
    """Return a copy of one built-in provider entry, or ``None`` when unknown."""
    provider = PROVIDERS.get((provider_id or "").strip())
    return dict(provider) if provider else None


def list_providers() -> list[dict]:
    """All built-in providers, each with a ``has_default_key`` hint for the UI."""
    return [
        dict(provider, has_default_key=bool(provider.get("key_env")))
        for provider in PROVIDERS.values()
    ]


def provider_ids() -> list[str]:
    return list(PROVIDERS.keys())


def key_prefix(provider_id: str) -> str | None:
    provider = PROVIDERS.get((provider_id or "").strip())
    return provider.get("key_prefix") if provider else None
