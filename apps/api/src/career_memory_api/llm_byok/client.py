"""Stdlib OpenAI-compatible HTTP client for allowlisted BYOK LLM providers (SSRF & secret safe)."""

from __future__ import annotations

import json
import re
import socket
import ssl
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from .models import (
    ALLOWED_BYOK_ENDPOINT_URLS,
    BYOK_PROVIDER_DEFAULT_MODELS,
    BYOK_PROVIDER_MODELS_ENDPOINTS,
    BYOK_PROVIDER_PRESET_MODELS,
    _MODEL_ID_RE,
    AiConnectionModelsResponse,
    AiConnectionTestResponse,
    ByokErrorCode,
    ByokLlmConfig,
    ByokLlmError,
    ByokProvider,
    is_known_deprecated_model,
    redact_byok_secrets,
)

DEFAULT_BYOK_TIMEOUT_SECONDS = 20.0
DEFAULT_BYOK_TEST_TIMEOUT_SECONDS = 12.0
DEFAULT_BYOK_MODELS_TIMEOUT_SECONDS = 8.0
DEFAULT_BYOK_MAX_RESPONSE_BYTES = 512 * 1024
_MAX_DISCOVERED_MODELS = 40

_NON_CHAT_MODEL_SUBSTRINGS: tuple[str, ...] = (
    "embed",
    "whisper",
    "tts",
    "dall-e",
    "imagen",
    "image",
    "nano-banana",
    "audio",
    "moderation",
    "realtime",
    "live",
    "transcribe",
    "guard",
    "veo",
    "lyria",
    "aqa",
    "babbage",
    "davinci",
    "rerank",
    "computer-use",
    "deep-research",
    "robotics",
    "translate",
    "decision",
    "customtools",
    "omni",
    "sora",
    "search",
    "codex",
    "compound",
)

_INACTIVE_MODEL_STATUSES: frozenset[str] = frozenset(
    {
        "deprecated",
        "decommissioned",
        "retired",
        "sunset",
        "disabled",
        "inactive",
        "shutdown",
    }
)

_DEPRECATED_DESCRIPTION_MARKERS: tuple[str, ...] = (
    "deprecated",
    "decommissioned",
    "no longer available",
    "discontinued",
    "has been retired",
    "will be shut down",
)


def _is_model_missing_or_deprecated_detail(lower_detail: str) -> bool:
    return (
        "model_not_found" in lower_detail
        or "model_decommissioned" in lower_detail
        or "decommissioned" in lower_detail
        or "no longer available" in lower_detail
        or "discontinued" in lower_detail
        or (
            "model" in lower_detail
            and (
                "not found" in lower_detail
                or "does not exist" in lower_detail
                or "deprecated" in lower_detail
            )
        )
    )


def _is_entry_deprecated_or_inactive(entry: Mapping[str, Any]) -> bool:
    if entry.get("active") is False:
        return True
    if (
        entry.get("deprecated") is True
        or entry.get("is_deprecated") is True
        or entry.get("decommissioned") is True
    ):
        return True
    for status_key in ("status", "lifecycle_status", "state"):
        raw_status = entry.get(status_key)
        if isinstance(raw_status, str) and raw_status.strip().lower() in _INACTIVE_MODEL_STATUSES:
            return True
    desc = entry.get("description")
    if isinstance(desc, str):
        lower_desc = desc.lower()
        if any(marker in lower_desc for marker in _DEPRECATED_DESCRIPTION_MARKERS):
            return True
    return False


def _is_entry_non_chat_by_metadata(entry: Mapping[str, Any]) -> bool:
    methods = entry.get("supportedGenerationMethods")
    if isinstance(methods, list) and methods:
        normalized_methods = {str(m).strip() for m in methods}
        if "generateContent" not in normalized_methods:
            return True
    return False


def _rank_discovered_models(provider: ByokProvider, candidates: list[str]) -> list[str]:
    preset_order = {
        model_id.lower(): idx
        for idx, model_id in enumerate(BYOK_PROVIDER_PRESET_MODELS.get(provider, ()))
    }

    if provider is ByokProvider.GEMINI:
        def _gemini_key(m: str) -> tuple[int, int, int, int, str]:
            low = m.lower()
            if low in preset_order:
                return (0, preset_order[low], 0, 0, low)
            is_gemini = 0 if low.startswith("gemini-") else 1
            is_flash = 0 if "flash" in low else 1
            is_unstable = (
                1
                if ("preview" in low or "exp" in low or "latest" in low)
                else 0
            )
            # Keep Gemini 3.x flash models above experimental/paid-only 4.x codenames
            tier = 0 if low.startswith("gemini-3") else (1 if low.startswith("gemini-") else 2)
            return (1, is_gemini, tier, is_flash * 2 + is_unstable, low)

        return sorted(candidates, key=_gemini_key)

    if provider is ByokProvider.GROQ:
        def _groq_key(m: str) -> tuple[int, int, str]:
            low = m.lower()
            if low in preset_order:
                return (0, preset_order[low], low)
            if low.startswith("openai/gpt-oss"):
                return (1, 0, low)
            if low.startswith("qwen/"):
                return (1, 1, low)
            return (2, 0, low)

        return sorted(candidates, key=_groq_key)

    if provider is ByokProvider.CEREBRAS:
        def _cerebras_key(m: str) -> tuple[int, int, str]:
            low = m.lower()
            if low in preset_order:
                return (0, preset_order[low], low)
            return (1, 0, low)

        return sorted(candidates, key=_cerebras_key)

    if provider is ByokProvider.OPENAI:
        def _openai_key(m: str) -> tuple[int, int, int, str]:
            low = m.lower()
            if low in preset_order:
                return (0, preset_order[low], 0, low)
            is_dated = 1 if re.search(r"-202\d-", low) else 0
            if low.startswith("gpt-6"):
                return (1, 0, is_dated, low)
            if low.startswith("o4-"):
                return (1, 1, is_dated, low)
            if low.startswith(("gpt-4.1", "gpt-4o")):
                return (1, 2, is_dated, low)
            return (2, 0, is_dated, low)

        return sorted(candidates, key=_openai_key)

    return candidates

_CODE_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)

_ERROR_MESSAGES_KO: dict[ByokErrorCode, str] = {
    ByokErrorCode.AI_CONSENT_REQUIRED: "AI 외부 전송 동의가 필요합니다.",
    ByokErrorCode.AI_PROVIDER_UNSUPPORTED: "지원되지 않는 AI 공급자입니다.",
    ByokErrorCode.AI_INVALID_CONFIG: "AI 연결 설정이 올바르지 않습니다.",
    ByokErrorCode.AI_AUTH_INVALID: "API 키 인증에 실패했습니다. 키를 확인해 주세요.",
    ByokErrorCode.AI_RATE_LIMITED: "AI 공급자 요청 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
    ByokErrorCode.AI_MODEL_NOT_FOUND: "요청한 모델을 찾을 수 없습니다. 모델 ID를 확인해 주세요.",
    ByokErrorCode.AI_TIMEOUT: "AI 공급자 응답 시간이 초과되었습니다.",
    ByokErrorCode.AI_UPSTREAM_ERROR: "AI 공급자 호출 중 오류가 발생했습니다.",
    ByokErrorCode.AI_RESPONSE_INVALID: "AI 응답 형식을 해석할 수 없습니다.",
}


@dataclass(frozen=True, slots=True)
class ByokWireResponse:
    """Raw HTTP response returned by a BYOK wire transport."""

    status_code: int
    body: bytes
    headers: Mapping[str, str] | None = None


ByokWireTransport = Callable[[str, dict[str, str], bytes, float], ByokWireResponse]


@dataclass(frozen=True, slots=True)
class ByokChatResult:
    """Parsed JSON result and non-sensitive telemetry from one BYOK completion call."""

    parsed_json: dict[str, Any]
    latency_ms: int
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Fail-closed redirect blocker preventing 3xx SSRF pivots."""

    def redirect_request(  # type: ignore[override]
        self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str
    ) -> None:
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            "HTTP redirects are forbidden for BYOK LLM endpoints.",
            headers,
            fp,
        )


def assert_allowlisted_byok_url(url: str) -> str:
    """Enforce strict HTTPS exact-match allowlist for BYOK provider URLs (SSRF fence)."""
    cleaned = (url or "").strip()
    parts = urlsplit(cleaned)
    if parts.scheme != "https" or cleaned not in ALLOWED_BYOK_ENDPOINT_URLS:
        raise ByokLlmError(
            error_code=ByokErrorCode.AI_PROVIDER_UNSUPPORTED,
            message="Target URL is not in the official BYOK provider allowlist.",
        )
    return cleaned


_SHARED_BYOK_SSL_CONTEXT: ssl.SSLContext | None = None


def _get_shared_ssl_context() -> ssl.SSLContext:
    global _SHARED_BYOK_SSL_CONTEXT
    if _SHARED_BYOK_SSL_CONTEXT is None:
        _SHARED_BYOK_SSL_CONTEXT = ssl.create_default_context()
    return _SHARED_BYOK_SSL_CONTEXT


def urllib_byok_wire_transport(
    url: str,
    headers: dict[str, str],
    body_bytes: bytes,
    timeout_seconds: float,
    *,
    max_bytes: int = DEFAULT_BYOK_MAX_RESPONSE_BYTES,
) -> ByokWireResponse:
    """Default stdlib TLS-verified, redirect-blocked HTTP GET/POST transport for BYOK providers."""
    safe_url = assert_allowlisted_byok_url(url)
    is_get = len(body_bytes) == 0
    req = urllib.request.Request(
        safe_url,
        data=None if is_get else body_bytes,
        headers=headers,
        method="GET" if is_get else "POST",
    )
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=_get_shared_ssl_context()),
        _NoRedirectHandler(),
    )
    try:
        with opener.open(req, timeout=timeout_seconds) as resp:
            raw = resp.read(max_bytes + 1)
            if len(raw) > max_bytes:
                raise ByokLlmError(
                    error_code=ByokErrorCode.AI_UPSTREAM_ERROR,
                    message="AI provider response exceeded maximum allowed size.",
                    http_status=502,
                )
            resp_headers = {str(k).lower(): str(v) for k, v in resp.headers.items()}
            return ByokWireResponse(
                status_code=int(resp.status),
                body=raw,
                headers=resp_headers,
            )
    except urllib.error.HTTPError as exc:
        err_body = b""
        try:
            err_body = exc.read(64 * 1024)
        except Exception:  # noqa: BLE001
            err_body = b""
        err_headers = {str(k).lower(): str(v) for k, v in (exc.headers.items() if exc.headers else ())}
        return ByokWireResponse(
            status_code=int(exc.code),
            body=err_body,
            headers=err_headers,
        )
    except (TimeoutError, socket.timeout) as exc:
        raise ByokLlmError(
            error_code=ByokErrorCode.AI_TIMEOUT,
            message="AI provider request timed out.",
            retryable=True,
        ) from exc
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, (TimeoutError, socket.timeout)):
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_TIMEOUT,
                message="AI provider request timed out.",
                retryable=True,
            ) from exc
        raise ByokLlmError(
            error_code=ByokErrorCode.AI_UPSTREAM_ERROR,
            message=f"AI provider network error: {type(exc.reason).__name__}.",
            retryable=True,
        ) from exc
    except OSError as exc:
        raise ByokLlmError(
            error_code=ByokErrorCode.AI_UPSTREAM_ERROR,
            message=f"AI provider transport error: {type(exc).__name__}.",
            retryable=True,
        ) from exc


def extract_json_object_from_text(text: str, *, api_key_to_redact: str | None = None) -> dict[str, Any]:
    """Parse a JSON object from raw LLM output, handling markdown fences and surrounding prose."""
    cleaned = (text or "").strip()
    if not cleaned:
        raise ByokLlmError(
            error_code=ByokErrorCode.AI_RESPONSE_INVALID,
            message="AI provider returned empty completion content.",
            api_key_to_redact=api_key_to_redact,
        )

    # 1. Direct parse
    try:
        direct = json.loads(cleaned)
        if isinstance(direct, dict):
            return direct
    except ValueError:
        pass

    # 2. Markdown code fences (```json ... ``` or ``` ... ```)
    for match in _CODE_FENCE_RE.finditer(cleaned):
        candidate = match.group(1).strip()
        if not candidate:
            continue
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            continue

    # 3. Balanced top-level {...} scan
    start_idx = cleaned.find("{")
    if start_idx != -1:
        depth = 0
        in_str = False
        escape = False
        for idx in range(start_idx, len(cleaned)):
            ch = cleaned[idx]
            if in_str:
                if escape:
                    escape = False
                elif ch == "\\":
                    escape = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    snippet = cleaned[start_idx : idx + 1]
                    try:
                        parsed = json.loads(snippet)
                        if isinstance(parsed, dict):
                            return parsed
                    except ValueError:
                        break

    raise ByokLlmError(
        error_code=ByokErrorCode.AI_RESPONSE_INVALID,
        message="AI provider completion did not contain a valid JSON object.",
        api_key_to_redact=api_key_to_redact,
    )


def _extract_assistant_content(envelope: Mapping[str, Any]) -> str:
    choices = envelope.get("choices")
    if not isinstance(choices, list) or not choices:
        raise ValueError("Missing choices in OpenAI-compatible response.")
    first = choices[0]
    if not isinstance(first, Mapping):
        raise ValueError("Invalid choice object in OpenAI-compatible response.")
    msg = first.get("message")
    if not isinstance(msg, Mapping):
        raise ValueError("Missing message in OpenAI-compatible choice.")
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, Mapping) and isinstance(block.get("text"), str):
                parts.append(block["text"])
        return "\n".join(parts)
    raise ValueError("Missing text content in OpenAI-compatible assistant message.")


def _extract_token_usage(envelope: Mapping[str, Any]) -> tuple[int | None, int | None, int | None]:
    usage = envelope.get("usage")
    if not isinstance(usage, Mapping):
        return None, None, None

    def _safe_int(val: Any) -> int | None:
        if isinstance(val, bool) or not isinstance(val, int):
            return None
        return val if val >= 0 else None

    return (
        _safe_int(usage.get("prompt_tokens")),
        _safe_int(usage.get("completion_tokens")),
        _safe_int(usage.get("total_tokens")),
    )


def _parse_retry_after_seconds(
    headers: Mapping[str, str] | None, *, default_seconds: float
) -> float:
    if not headers:
        return default_seconds
    raw = headers.get("retry-after") or headers.get("Retry-After")
    if not raw:
        return default_seconds
    try:
        parsed = float(str(raw).strip())
        if parsed > 0:
            return min(10.0, max(1.0, parsed))
    except ValueError:
        pass
    return default_seconds


def _classify_http_error(
    status_code: int,
    body_bytes: bytes,
    *,
    api_key: str,
) -> ByokLlmError:
    raw_snippet = ""
    try:
        decoded = body_bytes.decode("utf-8", errors="replace")
        try:
            parsed = json.loads(decoded)
            if isinstance(parsed, Mapping):
                err_obj = parsed.get("error")
                if isinstance(err_obj, Mapping) and isinstance(err_obj.get("message"), str):
                    raw_snippet = err_obj["message"]
                elif isinstance(parsed.get("message"), str):
                    raw_snippet = parsed["message"]
                else:
                    raw_snippet = decoded[:240]
            else:
                raw_snippet = decoded[:240]
        except ValueError:
            raw_snippet = decoded[:240]
    except Exception:  # noqa: BLE001
        raw_snippet = ""

    safe_detail = redact_byok_secrets(raw_snippet[:240], api_key=api_key).strip()

    if status_code in (401, 403):
        return ByokLlmError(
            error_code=ByokErrorCode.AI_AUTH_INVALID,
            message=f"AI provider rejected credentials (HTTP {status_code}).",
            http_status=status_code,
            retryable=False,
            api_key_to_redact=api_key,
        )
    if status_code == 429:
        return ByokLlmError(
            error_code=ByokErrorCode.AI_RATE_LIMITED,
            message="AI provider rate limit exceeded (HTTP 429).",
            http_status=429,
            retryable=True,
            api_key_to_redact=api_key,
        )
    if status_code == 404:
        return ByokLlmError(
            error_code=ByokErrorCode.AI_MODEL_NOT_FOUND,
            message="Requested AI model was not found (HTTP 404).",
            http_status=404,
            retryable=False,
            api_key_to_redact=api_key,
        )
    # Some providers (e.g. OpenAI/Groq) return 400 with "model ... does not exist" / "model_decommissioned"
    lower_detail = safe_detail.lower()
    if status_code == 400 and _is_model_missing_or_deprecated_detail(lower_detail):
        return ByokLlmError(
            error_code=ByokErrorCode.AI_MODEL_NOT_FOUND,
            message="Requested AI model was not found or has been deprecated.",
            http_status=404,
            retryable=False,
            api_key_to_redact=api_key,
        )

    msg = f"AI provider returned HTTP {status_code}"
    if safe_detail:
        msg = f"{msg}: {safe_detail}"
    return ByokLlmError(
        error_code=ByokErrorCode.AI_UPSTREAM_ERROR,
        message=msg,
        http_status=status_code,
        retryable=status_code >= 500,
        api_key_to_redact=api_key,
    )


class ByokOpenAiCompatibleClient:
    """OpenAI-compatible HTTPS client supporting Gemini, Groq, Cerebras, and OpenAI."""

    def __init__(
        self,
        *,
        wire_transport: ByokWireTransport | None = None,
        timeout_seconds: float = DEFAULT_BYOK_TIMEOUT_SECONDS,
        max_bytes: int = DEFAULT_BYOK_MAX_RESPONSE_BYTES,
    ) -> None:
        self._wire_transport = wire_transport
        self._timeout_seconds = float(timeout_seconds)
        self._max_bytes = int(max_bytes)

    def _send(
        self,
        *,
        url: str,
        headers: dict[str, str],
        body_bytes: bytes,
        timeout_seconds: float,
        api_key: str,
    ) -> ByokWireResponse:
        safe_url = assert_allowlisted_byok_url(url)
        try:
            if self._wire_transport is not None:
                resp = self._wire_transport(safe_url, headers, body_bytes, timeout_seconds)
                if len(resp.body) > self._max_bytes:
                    raise ByokLlmError(
                        error_code=ByokErrorCode.AI_UPSTREAM_ERROR,
                        message="AI provider response exceeded maximum allowed size.",
                        http_status=502,
                        api_key_to_redact=api_key,
                    )
                return resp
            return urllib_byok_wire_transport(
                safe_url,
                headers,
                body_bytes,
                timeout_seconds,
                max_bytes=self._max_bytes,
            )
        except ByokLlmError:
            raise
        except (TimeoutError, socket.timeout) as exc:
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_TIMEOUT,
                message="AI provider request timed out.",
                retryable=True,
                api_key_to_redact=api_key,
            ) from exc
        except Exception as exc:  # noqa: BLE001
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_UPSTREAM_ERROR,
                message=f"AI provider call failed: {redact_byok_secrets(str(exc), api_key=api_key)}",
                retryable=False,
                api_key_to_redact=api_key,
            ) from exc

    def complete_json(
        self,
        config: ByokLlmConfig,
        *,
        system_prompt: str,
        user_prompt: str,
        max_tokens: int = 1024,
        temperature: float = 0.1,
        timeout_seconds: float | None = None,
        max_429_retries: int = 2,
    ) -> ByokChatResult:
        """Execute 1 OpenAI-compatible Chat Completions call expecting a JSON object."""
        if not config.consent_acknowledged:
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_CONSENT_REQUIRED,
                message="Explicit AI data transfer consent acknowledgement is required.",
                api_key_to_redact=config.api_key,
            )

        endpoint_url = assert_allowlisted_byok_url(config.endpoint_url)
        effective_timeout = (
            float(timeout_seconds) if timeout_seconds is not None else self._timeout_seconds
        )
        headers = {
            "Authorization": f"Bearer {config.api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "CareerMemory-BYOK/1.0",
        }

        base_payload: dict[str, Any] = {
            "model": config.model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": temperature,
            "max_tokens": max_tokens,
        }

        t0 = time.perf_counter()
        # First try with response_format={"type": "json_object"}
        payload_with_fmt = {**base_payload, "response_format": {"type": "json_object"}}
        body_bytes = json.dumps(payload_with_fmt, ensure_ascii=False).encode("utf-8")
        resp = self._send(
            url=endpoint_url,
            headers=headers,
            body_bytes=body_bytes,
            timeout_seconds=effective_timeout,
            api_key=config.api_key,
        )

        # Auto-retry ONCE without response_format (and temperature if rejected) on HTTP 400
        if resp.status_code == 400:
            err_preview = resp.body.decode("utf-8", errors="replace").lower()
            is_model_missing = _is_model_missing_or_deprecated_detail(err_preview)
            if not is_model_missing:
                retry_payload = dict(base_payload)
                if "temperature" in err_preview:
                    retry_payload.pop("temperature", None)
                retry_bytes = json.dumps(retry_payload, ensure_ascii=False).encode("utf-8")
                resp = self._send(
                    url=endpoint_url,
                    headers=headers,
                    body_bytes=retry_bytes,
                    timeout_seconds=effective_timeout,
                    api_key=config.api_key,
                )

        # Auto-retry ONCE on transient HTTP 503 (e.g. Gemini 3.8 Flash temporary overload)
        if resp.status_code == 503 and (time.perf_counter() - t0) < max(1.0, effective_timeout - 2.0):
            if self._wire_transport is None:
                time.sleep(0.5)
            resp = self._send(
                url=endpoint_url,
                headers=headers,
                body_bytes=body_bytes,
                timeout_seconds=max(2.0, effective_timeout - (time.perf_counter() - t0)),
                api_key=config.api_key,
            )

        # Bounded auto-retry on HTTP 429 (free-tier RPM bursts) honoring Retry-After
        retry_429_attempt = 0
        while resp.status_code == 429 and retry_429_attempt < max(0, max_429_retries):
            elapsed = time.perf_counter() - t0
            remaining = effective_timeout - elapsed
            wait_seconds = _parse_retry_after_seconds(
                resp.headers,
                default_seconds=2.5 * (2**retry_429_attempt),
            )
            if remaining < (wait_seconds + 2.5):
                break
            retry_429_attempt += 1
            if self._wire_transport is None:
                time.sleep(wait_seconds)
            resp = self._send(
                url=endpoint_url,
                headers=headers,
                body_bytes=body_bytes,
                timeout_seconds=max(2.0, effective_timeout - (time.perf_counter() - t0)),
                api_key=config.api_key,
            )

        latency_ms = max(0, int(round((time.perf_counter() - t0) * 1000.0)))

        if resp.status_code < 200 or resp.status_code >= 300:
            raise _classify_http_error(resp.status_code, resp.body, api_key=config.api_key)

        try:
            envelope = json.loads(resp.body.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_RESPONSE_INVALID,
                message="AI provider returned non-JSON HTTP response body.",
                api_key_to_redact=config.api_key,
            ) from exc

        if not isinstance(envelope, Mapping):
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_RESPONSE_INVALID,
                message="AI provider returned non-object JSON envelope.",
                api_key_to_redact=config.api_key,
            )

        try:
            content_text = _extract_assistant_content(envelope)
        except ValueError as exc:
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_RESPONSE_INVALID,
                message=str(exc),
                api_key_to_redact=config.api_key,
            ) from exc

        parsed_json = extract_json_object_from_text(
            content_text, api_key_to_redact=config.api_key
        )
        prompt_tok, comp_tok, total_tok = _extract_token_usage(envelope)
        return ByokChatResult(
            parsed_json=parsed_json,
            latency_ms=latency_ms,
            prompt_tokens=prompt_tok,
            completion_tokens=comp_tok,
            total_tokens=total_tok,
        )

    def _fetch_and_filter_models(
        self,
        config: ByokLlmConfig,
        *,
        timeout_seconds: float = DEFAULT_BYOK_MODELS_TIMEOUT_SECONDS,
    ) -> tuple[list[str], list[str], int]:
        """Query allowlisted provider ``/models`` and return ``(active_ranked, deprecated_removed, latency_ms)``."""
        models_url = BYOK_PROVIDER_MODELS_ENDPOINTS.get(config.provider)
        if not models_url:
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_PROVIDER_UNSUPPORTED,
                message=f"Unsupported AI provider: {config.provider.value}.",
                api_key_to_redact=config.api_key,
            )

        headers = {
            "Authorization": f"Bearer {config.api_key}",
            "Accept": "application/json",
            "User-Agent": "CareerMemory-BYOK/1.0",
        }
        t0 = time.perf_counter()
        resp = self._send(
            url=models_url,
            headers=headers,
            body_bytes=b"",
            timeout_seconds=timeout_seconds,
            api_key=config.api_key,
        )
        latency_ms = max(0, int(round((time.perf_counter() - t0) * 1000.0)))

        if resp.status_code < 200 or resp.status_code >= 300:
            raise _classify_http_error(resp.status_code, resp.body, api_key=config.api_key)

        try:
            payload = json.loads(resp.body.decode("utf-8", errors="replace"))
        except ValueError as exc:
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_RESPONSE_INVALID,
                message="AI provider models endpoint returned non-JSON response.",
                api_key_to_redact=config.api_key,
            ) from exc
        if not isinstance(payload, Mapping):
            raise ByokLlmError(
                error_code=ByokErrorCode.AI_RESPONSE_INVALID,
                message="AI provider models endpoint returned non-object payload.",
                api_key_to_redact=config.api_key,
            )

        raw_items = payload.get("data")
        if not isinstance(raw_items, list):
            raw_items = payload.get("models")
        if not isinstance(raw_items, list):
            return [], [], latency_ms

        seen: set[str] = set()
        seen_deprecated: set[str] = set()
        candidates: list[str] = []
        deprecated_removed: list[str] = []

        for entry in raw_items:
            raw_id: Any = None
            entry_map: Mapping[str, Any] | None = None
            if isinstance(entry, Mapping):
                entry_map = entry
                raw_id = entry.get("id") or entry.get("name")
            elif isinstance(entry, str):
                raw_id = entry
            if not isinstance(raw_id, str):
                continue

            cleaned = raw_id.strip()
            if cleaned.startswith("models/"):
                cleaned = cleaned[len("models/") :]
            if not cleaned or not _MODEL_ID_RE.match(cleaned):
                continue

            lower = cleaned.lower()
            if any(substr in lower for substr in _NON_CHAT_MODEL_SUBSTRINGS):
                continue
            if entry_map is not None and _is_entry_non_chat_by_metadata(entry_map):
                continue

            is_deprecated = is_known_deprecated_model(config.provider, cleaned) or (
                entry_map is not None and _is_entry_deprecated_or_inactive(entry_map)
            )
            if is_deprecated:
                if cleaned not in seen_deprecated:
                    seen_deprecated.add(cleaned)
                    deprecated_removed.append(cleaned)
                continue

            if cleaned in seen:
                continue
            seen.add(cleaned)
            candidates.append(cleaned)

        ranked = _rank_discovered_models(config.provider, candidates)
        return ranked, deprecated_removed, latency_ms

    def list_available_models(
        self,
        config: ByokLlmConfig,
        *,
        timeout_seconds: float = DEFAULT_BYOK_MODELS_TIMEOUT_SECONDS,
    ) -> list[str]:
        """Query the allowlisted provider ``/models`` endpoint and return active chat-capable model IDs."""
        try:
            ranked, _, _ = self._fetch_and_filter_models(
                config, timeout_seconds=timeout_seconds
            )
        except Exception:  # noqa: BLE001
            return []
        return ranked[:_MAX_DISCOVERED_MODELS]

    def discover_models_report(
        self,
        config: ByokLlmConfig,
        *,
        current_model: str | None = None,
        timeout_seconds: float = DEFAULT_BYOK_MODELS_TIMEOUT_SECONDS,
    ) -> AiConnectionModelsResponse:
        """Fetch live models from provider, strip deprecated/non-chat entries, and evaluate current model."""
        requested_model = (current_model or "").strip() or None
        fallback_models = list(BYOK_PROVIDER_PRESET_MODELS.get(config.provider, ()))
        fallback_default = BYOK_PROVIDER_DEFAULT_MODELS[config.provider]
        t0 = time.perf_counter()

        try:
            ranked, deprecated_removed, latency_ms = self._fetch_and_filter_models(
                config, timeout_seconds=timeout_seconds
            )
        except ByokLlmError as exc:
            elapsed_ms = max(0, int(round((time.perf_counter() - t0) * 1000.0)))
            safe_detail = redact_byok_secrets(exc.message, api_key=config.api_key).strip()
            safe_msg = _ERROR_MESSAGES_KO.get(exc.error_code, safe_detail)
            if exc.error_code is ByokErrorCode.AI_UPSTREAM_ERROR and safe_detail:
                safe_msg = f"{safe_msg} ({safe_detail[:140]})"
            return AiConnectionModelsResponse(
                ok=False,
                provider=config.provider.value,
                models=fallback_models,
                default_model=fallback_default,
                deprecated_removed=[],
                current_model=requested_model,
                current_model_available=None,
                recommended_model=fallback_default,
                source="fallback",
                latency_ms=elapsed_ms,
                error_code=exc.error_code.value,
                message=safe_msg,
            )

        if not ranked:
            return AiConnectionModelsResponse(
                ok=True,
                provider=config.provider.value,
                models=fallback_models,
                default_model=fallback_default,
                deprecated_removed=deprecated_removed[:20],
                current_model=requested_model,
                current_model_available=None,
                recommended_model=fallback_default,
                source="fallback",
                latency_ms=latency_ms,
                error_code=None,
                message="공급자에서 활성 채팅 모델을 찾지 못해 기본 추천 목록을 표시합니다.",
            )

        active_set = set(ranked)
        displayed = ranked[:_MAX_DISCOVERED_MODELS]
        current_available: bool | None = None
        if requested_model is not None:
            current_available = requested_model in active_set
            if current_available and requested_model not in displayed:
                displayed = [*displayed[:-1], requested_model]
            elif not current_available and requested_model not in deprecated_removed:
                deprecated_removed = [requested_model, *deprecated_removed]

        recommended = displayed[0]
        removed_count = len(deprecated_removed)
        if removed_count > 0:
            msg = (
                f"실시간 사용 가능한 모델 {len(displayed)}개를 불러왔습니다. "
                f"(중단·비추천 모델 {removed_count}건 자동 제외)"
            )
        else:
            msg = f"실시간 사용 가능한 모델 {len(displayed)}개를 불러왔습니다."

        return AiConnectionModelsResponse(
            ok=True,
            provider=config.provider.value,
            models=displayed,
            default_model=recommended,
            deprecated_removed=deprecated_removed[:20],
            current_model=requested_model,
            current_model_available=current_available,
            recommended_model=recommended,
            source="live",
            latency_ms=latency_ms,
            error_code=None,
            message=msg,
        )

    def test_connection(
        self,
        config: ByokLlmConfig,
        *,
        timeout_seconds: float = DEFAULT_BYOK_TEST_TIMEOUT_SECONDS,
    ) -> AiConnectionTestResponse:
        """Perform 1 minimal OpenAI-compatible Chat Completions probe (max_tokens=256 for thinking models)."""
        t0 = time.perf_counter()
        try:
            result = self.complete_json(
                config,
                system_prompt='You are a connectivity check endpoint. Reply strictly with JSON: {"ok": true}.',
                user_prompt='Return JSON {"ok": true}.',
                max_tokens=256,
                temperature=0.0,
                timeout_seconds=timeout_seconds,
                max_429_retries=0,
            )
            return AiConnectionTestResponse(
                ok=True,
                provider=config.provider.value,
                model=config.model,
                latency_ms=result.latency_ms,
                error_code=None,
                message="연결이 확인되었습니다.",
            )
        except ByokLlmError as exc:
            elapsed_ms = max(0, int(round((time.perf_counter() - t0) * 1000.0)))
            safe_detail = redact_byok_secrets(exc.message, api_key=config.api_key).strip()
            safe_msg = _ERROR_MESSAGES_KO.get(exc.error_code, safe_detail)
            if exc.error_code is ByokErrorCode.AI_UPSTREAM_ERROR:
                if exc.http_status == 503:
                    safe_msg = (
                        "AI 공급자 서버가 일시적으로 혼잡합니다(HTTP 503). "
                        "잠시 후 다시 시도하거나 아래 사용 가능한 다른 모델을 선택해 주세요."
                    )
                elif safe_detail:
                    safe_msg = f"{safe_msg} ({safe_detail[:180]})"
            elif exc.error_code is ByokErrorCode.AI_RESPONSE_INVALID and safe_detail:
                safe_msg = f"{safe_msg} ({safe_detail[:140]})"
            discovered: list[str] = []
            if (
                exc.error_code is ByokErrorCode.AI_MODEL_NOT_FOUND
                or (exc.error_code is ByokErrorCode.AI_UPSTREAM_ERROR and exc.http_status == 503)
            ):
                try:
                    discovered = self.list_available_models(config)
                except Exception:  # noqa: BLE001
                    discovered = []
                if exc.error_code is ByokErrorCode.AI_MODEL_NOT_FOUND and discovered:
                    safe_msg = (
                        f"요청한 모델({config.model})을 찾을 수 없거나 지원이 종료되었습니다. "
                        "아래 사용 가능한 최신 모델 중 하나를 선택해 주세요."
                    )
            return AiConnectionTestResponse(
                ok=False,
                provider=config.provider.value,
                model=config.model,
                latency_ms=elapsed_ms,
                error_code=exc.error_code.value,
                message=safe_msg,
                available_models=discovered,
            )


__all__ = [
    "DEFAULT_BYOK_MAX_RESPONSE_BYTES",
    "DEFAULT_BYOK_TEST_TIMEOUT_SECONDS",
    "DEFAULT_BYOK_TIMEOUT_SECONDS",
    "ByokChatResult",
    "ByokOpenAiCompatibleClient",
    "ByokWireResponse",
    "ByokWireTransport",
    "assert_allowlisted_byok_url",
    "extract_json_object_from_text",
    "urllib_byok_wire_transport",
]
