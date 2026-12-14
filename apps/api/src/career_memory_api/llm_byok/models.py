"""Typed configuration, allowlisted endpoints, secret redaction, and wire models for BYOK LLM."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from career_memory_api.auth.redaction import REDACTED_VALUE, redact_text
from career_memory_api.facts.models import FactSummaryItem

BYOK_PROVIDER_HEADER = "X-CM-AI-Provider"
BYOK_MODEL_HEADER = "X-CM-AI-Model"
BYOK_API_KEY_HEADER = "X-CM-AI-Api-Key"
BYOK_CONSENT_ACK_HEADER = "X-CM-AI-Consent-Ack"

BYOK_HEADER_NAMES: frozenset[str] = frozenset(
    {
        BYOK_PROVIDER_HEADER.lower(),
        BYOK_MODEL_HEADER.lower(),
        BYOK_API_KEY_HEADER.lower(),
        BYOK_CONSENT_ACK_HEADER.lower(),
    }
)

_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,80}$")
_PROVIDER_KEY_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bsk-[A-Za-z0-9._-]{4,}"),
    re.compile(r"\bAIza[A-Za-z0-9._-]{8,}"),
    re.compile(r"\bAQ\.[A-Za-z0-9._-]{10,}"),
    re.compile(r"\bgsk_[A-Za-z0-9._-]{4,}"),
    re.compile(r"\bcsk-[A-Za-z0-9._-]{4,}"),
)

_FORBIDDEN_CUSTOM_URL_KEYS: frozenset[str] = frozenset(
    {
        "base_url",
        "baseurl",
        "api_base",
        "apibase",
        "endpoint",
        "endpoint_url",
        "url",
        "custom_url",
        "host",
        "target_url",
    }
)


class ByokProvider(StrEnum):
    """Curated official OpenAI-compatible LLM providers allowed for ephemeral BYOK calls."""

    GEMINI = "gemini"
    GROQ = "groq"
    CEREBRAS = "cerebras"
    OPENAI = "openai"


# Strictly hardcoded official HTTPS Chat Completions & Models URLs (SSRF allowlist — never user-configurable).
BYOK_PROVIDER_ENDPOINTS: dict[ByokProvider, str] = {
    ByokProvider.GEMINI: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    ByokProvider.GROQ: "https://api.groq.com/openai/v1/chat/completions",
    ByokProvider.CEREBRAS: "https://api.cerebras.ai/v1/chat/completions",
    ByokProvider.OPENAI: "https://api.openai.com/v1/chat/completions",
}

BYOK_PROVIDER_MODELS_ENDPOINTS: dict[ByokProvider, str] = {
    ByokProvider.GEMINI: "https://generativelanguage.googleapis.com/v1beta/openai/models",
    ByokProvider.GROQ: "https://api.groq.com/openai/v1/models",
    ByokProvider.CEREBRAS: "https://api.cerebras.ai/v1/models",
    ByokProvider.OPENAI: "https://api.openai.com/v1/models",
}

ALLOWED_BYOK_ENDPOINT_URLS: frozenset[str] = frozenset(
    (*BYOK_PROVIDER_ENDPOINTS.values(), *BYOK_PROVIDER_MODELS_ENDPOINTS.values())
)

BYOK_PROVIDER_DEFAULT_MODELS: dict[ByokProvider, str] = {
    ByokProvider.GEMINI: "gemini-3.5-flash-lite",
    ByokProvider.GROQ: "openai/gpt-oss-120b",
    ByokProvider.CEREBRAS: "gpt-oss-120b",
    ByokProvider.OPENAI: "gpt-6-luna",
}

BYOK_PROVIDER_PRESET_MODELS: dict[ByokProvider, tuple[str, ...]] = {
    ByokProvider.GEMINI: (
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.8-flash",
    ),
    ByokProvider.GROQ: (
        "openai/gpt-oss-120b",
        "openai/gpt-oss-20b",
    ),
    ByokProvider.CEREBRAS: (
        "gpt-oss-120b",
        "qwen-3.8-27b",
        "inkling-2-small",
    ),
    ByokProvider.OPENAI: (
        "gpt-6-luna",
        "gpt-6.2-sol",
    ),
}

# Confirmed retired / shut-down / unavailable-to-new-users model IDs & prefixes per provider
# (some providers keep retired models in `/models` even though chat completions return 404/400).
_KNOWN_DEPRECATED_EXACT: dict[ByokProvider, frozenset[str]] = {
    ByokProvider.GEMINI: frozenset(
        {
            "gemini-pro",
            "gemini-pro-vision",
            "gemini-ultra",
            "gemini-4-argon",
        }
    ),
    ByokProvider.GROQ: frozenset(
        {
            "llama-3.3-70b-versatile",
            "llama-3.1-8b-instant",
            "qwen/qwen3-32b",
            "meta-llama/llama-4-scout-17b-16e-instruct",
            "moonshotai/kimi-k2-instruct-0905",
        }
    ),
    ByokProvider.CEREBRAS: frozenset(
        {
            "llama3.1-8b",
            "llama-3.3-70b",
            "qwen-3-32b",
            "gemma-4-31b",
        }
    ),
    ByokProvider.OPENAI: frozenset(
        {
            "gpt-4-turbo-preview",
            "gpt-5",
            "gpt-5-mini",
            "gpt-5-nano",
            "gpt-5-pro",
            "o1-preview",
            "o1-mini",
            "o3",
            "o3-mini",
        }
    ),
}

_KNOWN_DEPRECATED_PREFIXES: dict[ByokProvider, tuple[str, ...]] = {
    ByokProvider.GEMINI: (
        "gemini-1.",
        "gemini-2.0-",
        "gemini-2.5-",
        "gemini-4-argon-",
    ),
    ByokProvider.GROQ: (
        "llama3-",
        "llama-3.1-",
        "llama-3.2-",
        "llama-3.3-",
        "mixtral-",
        "gemma-",
        "gemma2-",
    ),
    ByokProvider.CEREBRAS: (
        "llama3.1-",
        "llama-3.3-",
        "qwen-3-235b-",
        "qwen-3-coder-",
        "zai-glm-",
    ),
    ByokProvider.OPENAI: (
        "gpt-3.5-",
        "gpt-4-0",
        "gpt-4-32k",
        "gpt-4-vision",
        "gpt-5-2025-",
        "gpt-5-mini-2025-",
        "gpt-5-nano-2025-",
        "gpt-5-pro-2025-",
    ),
}


def is_known_deprecated_model(provider: ByokProvider, model_id: str) -> bool:
    """Return True if ``model_id`` is a confirmed retired/decommissioned model for ``provider``."""
    lower = (model_id or "").strip().lower()
    if not lower:
        return False
    if lower in _KNOWN_DEPRECATED_EXACT.get(provider, frozenset()):
        return True
    return any(lower.startswith(prefix) for prefix in _KNOWN_DEPRECATED_PREFIXES.get(provider, ()))


class ByokErrorCode(StrEnum):
    """Stable machine-readable BYOK error codes aligned with Track A/C wire contracts."""

    AI_CONSENT_REQUIRED = "AI_CONSENT_REQUIRED"
    AI_PROVIDER_UNSUPPORTED = "AI_PROVIDER_UNSUPPORTED"
    AI_INVALID_CONFIG = "AI_INVALID_CONFIG"
    AI_AUTH_INVALID = "AI_AUTH_INVALID"
    AI_RATE_LIMITED = "AI_RATE_LIMITED"
    AI_MODEL_NOT_FOUND = "AI_MODEL_NOT_FOUND"
    AI_TIMEOUT = "AI_TIMEOUT"
    AI_UPSTREAM_ERROR = "AI_UPSTREAM_ERROR"
    AI_RESPONSE_INVALID = "AI_RESPONSE_INVALID"


def redact_byok_secrets(value: str, *, api_key: str | None = None) -> str:
    """Strip user API keys and known provider key prefixes from any string."""
    if not value:
        return value
    masked = value
    if api_key and api_key.strip():
        masked = masked.replace(api_key.strip(), REDACTED_VALUE)
    for pattern in _PROVIDER_KEY_PATTERNS:
        masked = pattern.sub(REDACTED_VALUE, masked)
    masked = redact_text(masked)
    return masked


class ByokLlmError(Exception):
    """Safe, strictly redacted exception raised on BYOK config or upstream LLM errors."""

    def __init__(
        self,
        *,
        error_code: ByokErrorCode,
        message: str,
        http_status: int | None = None,
        retryable: bool = False,
        api_key_to_redact: str | None = None,
    ) -> None:
        safe_message = redact_byok_secrets(message, api_key=api_key_to_redact)
        self.error_code = error_code
        self.message = safe_message
        self.http_status = http_status
        self.retryable = retryable
        super().__init__(f"{error_code.value}: {safe_message}")

    def __repr__(self) -> str:
        return (
            f"ByokLlmError(error_code={self.error_code.value!r}, "
            f"http_status={self.http_status!r}, retryable={self.retryable!r}, "
            f"message={self.message!r})"
        )


@dataclass(frozen=True, slots=True)
class ByokLlmConfig:
    """Ephemeral per-request BYOK LLM configuration (NEVER persisted, API key masked)."""

    provider: ByokProvider
    model: str
    api_key: str = field(repr=False)
    consent_acknowledged: bool

    def __post_init__(self) -> None:
        if self.provider not in BYOK_PROVIDER_ENDPOINTS:
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_PROVIDER_UNSUPPORTED,
                message=f"Unsupported AI provider: {self.provider!r}.",
                api_key_to_redact=self.api_key,
            )
        if not self.consent_acknowledged:
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_CONSENT_REQUIRED,
                message="Explicit AI data transfer consent acknowledgement is required.",
                api_key_to_redact=self.api_key,
            )
        if not _MODEL_ID_RE.match(self.model):
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_INVALID_CONFIG,
                message="Invalid AI model identifier format.",
                api_key_to_redact=self.api_key,
            )
        if (
            not self.api_key
            or len(self.api_key) > 256
            or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in self.api_key)
        ):
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_INVALID_CONFIG,
                message="Invalid AI API key format.",
                api_key_to_redact=self.api_key,
            )

    @property
    def endpoint_url(self) -> str:
        return BYOK_PROVIDER_ENDPOINTS[self.provider]

    @property
    def model_label(self) -> str:
        return f"byok:{self.provider.value}/{self.model}"

    def __repr__(self) -> str:
        return (
            f"ByokLlmConfig(provider={self.provider.value!r}, model={self.model!r}, "
            f"api_key={REDACTED_VALUE!r}, consent_acknowledged={self.consent_acknowledged!r})"
        )

    def __str__(self) -> str:
        return self.__repr__()


@dataclass(frozen=True, slots=True)
class ByokHeaderParseResult:
    """Outcome of parsing ephemeral ``X-CM-AI-*`` request headers (or body + headers)."""

    present: bool
    config: ByokLlmConfig | None = None
    error_code: ByokErrorCode | None = None
    error_message: str | None = None
    raw_provider: str | None = None
    raw_model: str | None = None


def _get_header_ci(headers: Mapping[str, str], name: str) -> str | None:
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            cleaned = str(v).strip()
            return cleaned if cleaned else None
    return None


def _validate_and_build_config(
    *,
    raw_provider: str | None,
    raw_model: str | None,
    raw_api_key: str | None,
    consent_acknowledged: bool,
) -> ByokHeaderParseResult:
    if not consent_acknowledged:
        return ByokHeaderParseResult(
            present=True,
            config=None,
            error_code=ByokErrorCode.AI_CONSENT_REQUIRED,
            error_message="AI 외부 전송 동의가 필요합니다.",
            raw_provider=raw_provider,
            raw_model=raw_model,
        )

    norm_provider = (raw_provider or "").strip().lower()
    if not norm_provider:
        return ByokHeaderParseResult(
            present=True,
            config=None,
            error_code=ByokErrorCode.AI_PROVIDER_UNSUPPORTED,
            error_message="지원되지 않는 AI 공급자입니다.",
            raw_provider=raw_provider,
            raw_model=raw_model,
        )
    try:
        provider = ByokProvider(norm_provider)
    except ValueError:
        return ByokHeaderParseResult(
            present=True,
            config=None,
            error_code=ByokErrorCode.AI_PROVIDER_UNSUPPORTED,
            error_message="지원되지 않는 AI 공급자입니다. (gemini, groq, cerebras, openai 중 선택하세요.)",
            raw_provider=norm_provider[:64],
            raw_model=raw_model,
        )

    model = (raw_model or "").strip() or BYOK_PROVIDER_DEFAULT_MODELS[provider]
    if not _MODEL_ID_RE.match(model):
        return ByokHeaderParseResult(
            present=True,
            config=None,
            error_code=ByokErrorCode.AI_INVALID_CONFIG,
            error_message="모델 ID 형식이 올바르지 않습니다.",
            raw_provider=provider.value,
            raw_model=None,
        )

    api_key = (raw_api_key or "").strip()
    if (
        not api_key
        or len(api_key) > 256
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in api_key)
    ):
        return ByokHeaderParseResult(
            present=True,
            config=None,
            error_code=ByokErrorCode.AI_INVALID_CONFIG,
            error_message="API 키 형식이 올바르지 않습니다.",
            raw_provider=provider.value,
            raw_model=model,
        )

    cfg = ByokLlmConfig(
        provider=provider,
        model=model,
        api_key=api_key,
        consent_acknowledged=True,
    )
    return ByokHeaderParseResult(
        present=True,
        config=cfg,
        error_code=None,
        error_message=None,
        raw_provider=provider.value,
        raw_model=model,
    )


def parse_byok_headers(headers: Mapping[str, str]) -> ByokHeaderParseResult:
    """Parse ephemeral ``X-CM-AI-*`` headers; returns ``present=False`` when none are supplied."""
    raw_provider = _get_header_ci(headers, BYOK_PROVIDER_HEADER)
    raw_model = _get_header_ci(headers, BYOK_MODEL_HEADER)
    raw_api_key = _get_header_ci(headers, BYOK_API_KEY_HEADER)
    raw_consent = _get_header_ci(headers, BYOK_CONSENT_ACK_HEADER)

    if (
        raw_provider is None
        and raw_model is None
        and raw_api_key is None
        and raw_consent is None
    ):
        return ByokHeaderParseResult(present=False)

    consent_ok = (raw_consent or "").strip().lower() == "true"
    return _validate_and_build_config(
        raw_provider=raw_provider,
        raw_model=raw_model,
        raw_api_key=raw_api_key,
        consent_acknowledged=consent_ok,
    )


def parse_byok_config_from_body_and_headers(
    headers: Mapping[str, str],
    body: Mapping[str, Any] | None = None,
) -> ByokHeaderParseResult:
    """Parse BYOK config for ``POST /v1/ai-connections/test`` (body overrides/supplements headers)."""
    body_map: Mapping[str, Any] = body if isinstance(body, Mapping) else {}

    # Reject any SSRF attempt to supply a custom base URL or endpoint
    for key in body_map:
        if str(key).strip().lower() in _FORBIDDEN_CUSTOM_URL_KEYS:
            return ByokHeaderParseResult(
                present=True,
                config=None,
                error_code=ByokErrorCode.AI_INVALID_CONFIG,
                error_message="사용자 지정 엔드포인트 URL은 허용되지 않습니다.",
            )

    hdr_provider = _get_header_ci(headers, BYOK_PROVIDER_HEADER)
    hdr_model = _get_header_ci(headers, BYOK_MODEL_HEADER)
    hdr_api_key = _get_header_ci(headers, BYOK_API_KEY_HEADER)
    hdr_consent = _get_header_ci(headers, BYOK_CONSENT_ACK_HEADER)

    raw_provider = (
        str(body_map["provider"]).strip()
        if "provider" in body_map and body_map["provider"] is not None
        else hdr_provider
    )
    raw_model = (
        str(body_map["model"]).strip()
        if "model" in body_map and body_map["model"] is not None
        else hdr_model
    )
    raw_api_key = (
        str(body_map["api_key"]).strip()
        if "api_key" in body_map and body_map["api_key"] is not None
        else hdr_api_key
    )

    if "consent_acknowledged" in body_map:
        consent_ok = body_map["consent_acknowledged"] is True
    else:
        consent_ok = (hdr_consent or "").strip().lower() == "true"

    return _validate_and_build_config(
        raw_provider=raw_provider,
        raw_model=raw_model,
        raw_api_key=raw_api_key,
        consent_acknowledged=consent_ok,
    )


# =============================================================================
# HTTP Wire Models (include_in_schema=False routes)
# =============================================================================
class AiConnectionTestResponse(BaseModel):
    """Response for ``POST /v1/ai-connections/test`` (never echoes api_key)."""

    model_config = ConfigDict(extra="forbid")

    ok: bool
    provider: str | None = None
    model: str | None = None
    latency_ms: int = Field(..., ge=0)
    error_code: str | None = None
    message: str
    available_models: list[str] = Field(default_factory=list)


class AiConnectionModelsResponse(BaseModel):
    """Response for ``POST /v1/ai-connections/models`` (live model discovery + deprecation filter)."""

    model_config = ConfigDict(extra="forbid")

    ok: bool
    provider: str | None = None
    models: list[str] = Field(default_factory=list)
    default_model: str | None = None
    deprecated_removed: list[str] = Field(default_factory=list)
    current_model: str | None = None
    current_model_available: bool | None = None
    recommended_model: str | None = None
    source: Literal["live", "fallback"] = "fallback"
    latency_ms: int = Field(..., ge=0)
    error_code: str | None = None
    message: str


class ByokFactExtractionRequest(BaseModel):
    """Request body for ``POST /v1/facts/extractions``."""

    model_config = ConfigDict(extra="forbid")

    event_id: str = Field(..., min_length=1)


class ByokFactExtractionResponse(BaseModel):
    """Response for ``POST /v1/facts/extractions``."""

    model_config = ConfigDict(extra="forbid")

    event_id: str = Field(..., min_length=1)
    status: Literal["SUCCEEDED", "FAILED", "MANUAL_ONLY_BLOCKED"]
    reason_code: str | None = None
    facts_created: int = Field(..., ge=0)
    facts: list[FactSummaryItem] = Field(default_factory=list)


__all__ = [
    "ALLOWED_BYOK_ENDPOINT_URLS",
    "BYOK_API_KEY_HEADER",
    "BYOK_CONSENT_ACK_HEADER",
    "BYOK_HEADER_NAMES",
    "BYOK_MODEL_HEADER",
    "BYOK_PROVIDER_DEFAULT_MODELS",
    "BYOK_PROVIDER_ENDPOINTS",
    "BYOK_PROVIDER_HEADER",
    "BYOK_PROVIDER_MODELS_ENDPOINTS",
    "BYOK_PROVIDER_PRESET_MODELS",
    "AiConnectionModelsResponse",
    "AiConnectionTestResponse",
    "ByokErrorCode",
    "ByokFactExtractionRequest",
    "ByokFactExtractionResponse",
    "ByokHeaderParseResult",
    "ByokLlmConfig",
    "ByokLlmError",
    "ByokProvider",
    "is_known_deprecated_model",
    "parse_byok_config_from_body_and_headers",
    "parse_byok_headers",
    "redact_byok_secrets",
]
