"""Unit tests for BYOK provider allowlist, SSRF defense, secret redaction, consent, and client."""

from __future__ import annotations

import json
import uuid
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from career_memory_api.auth.postgres_guard import WorkspaceRole
from career_memory_api.authz import (
    AuthenticatedUser,
    AuthSubject,
    WorkspaceAccessContext,
    WorkspaceMembership,
)
from career_memory_api.llm_byok import (
    BYOK_API_KEY_HEADER,
    BYOK_CONSENT_ACK_HEADER,
    BYOK_MODEL_HEADER,
    BYOK_PROVIDER_DEFAULT_MODELS,
    BYOK_PROVIDER_ENDPOINTS,
    BYOK_PROVIDER_HEADER,
    ByokErrorCode,
    ByokLlmConfig,
    ByokLlmError,
    ByokOpenAiCompatibleClient,
    ByokProvider,
    ByokWireResponse,
    assert_allowlisted_byok_url,
    create_ai_connections_router,
    extract_json_object_from_text,
    parse_byok_config_from_body_and_headers,
    parse_byok_headers,
    redact_byok_secrets,
)


def _openai_envelope(content: str, *, usage: dict[str, int] | None = None) -> bytes:
    payload: dict[str, Any] = {
        "id": "chatcmpl-test-1",
        "object": "chat.completion",
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": content},
                "finish_reason": "stop",
            }
        ],
    }
    if usage is not None:
        payload["usage"] = usage
    return json.dumps(payload).encode("utf-8")


def _fake_access(_request: Any) -> WorkspaceAccessContext:
    ws_id = str(uuid.uuid4())
    uid = str(uuid.uuid4())
    return WorkspaceAccessContext(
        user=AuthenticatedUser(
            user_id=uid,
            auth_subject=AuthSubject(issuer="https://auth.example.test", subject="sub-1"),
        ),
        membership=WorkspaceMembership(
            workspace_id=ws_id,
            user_id=uid,
            role=WorkspaceRole.OWNER,
        ),
    )


def test_provider_allowlist_and_ssrf_rejection() -> None:
    expected = {
        ByokProvider.GEMINI: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        ByokProvider.GROQ: "https://api.groq.com/openai/v1/chat/completions",
        ByokProvider.CEREBRAS: "https://api.cerebras.ai/v1/chat/completions",
        ByokProvider.OPENAI: "https://api.openai.com/v1/chat/completions",
    }
    assert BYOK_PROVIDER_ENDPOINTS == expected
    for provider, url in expected.items():
        assert assert_allowlisted_byok_url(url) == url
        cfg = ByokLlmConfig(
            provider=provider,
            model=BYOK_PROVIDER_DEFAULT_MODELS[provider],
            api_key="sk-test-1234567890",
            consent_acknowledged=True,
        )
        assert cfg.endpoint_url == url

    bad_urls = [
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8080/v1/chat/completions",
        "https://evil.example.com/v1/chat/completions",
        "https://api.openai.com/v1/chat/completions?redirect=evil",
        "http://api.openai.com/v1/chat/completions",
        "file:///etc/passwd",
        "",
    ]
    for bad in bad_urls:
        with pytest.raises(ByokLlmError) as exc_info:
            assert_allowlisted_byok_url(bad)
        assert exc_info.value.error_code is ByokErrorCode.AI_PROVIDER_UNSUPPORTED


def test_secret_redaction_in_config_errors_and_text() -> None:
    keys = [
        "sk-proj-SUPERSECRET1234567890",
        "AIzaSyD-TOPSECRET-GEMINI-KEY-98765",
        "AQ.Ab8FAKE-GEMINI-EXPRESS-SECRET-99999",
        "gsk_GROQ_SECRET_TOKEN_ABCDEF1234",
        "csk-CEREBRAS-SECRET-KEY-XYZ7890",
    ]
    for key in keys:
        cfg = ByokLlmConfig(
            provider=ByokProvider.OPENAI,
            model="gpt-4o-mini",
            api_key=key,
            consent_acknowledged=True,
        )
        assert key not in repr(cfg)
        assert key not in str(cfg)
        assert "[REDACTED]" in repr(cfg)

        err = ByokLlmError(
            error_code=ByokErrorCode.AI_AUTH_INVALID,
            message=f"Upstream rejected Authorization: Bearer {key} (key={key})",
            http_status=401,
            api_key_to_redact=key,
        )
        assert key not in str(err)
        assert key not in repr(err)
        assert key not in err.message

        redacted = redact_byok_secrets(f"leaked {key} in log")
        assert key not in redacted
        assert "[REDACTED]" in redacted


def test_header_parsing_consent_enforcement_and_validation() -> None:
    # No headers -> present=False (default OFF_MANUAL_ONLY preserved)
    empty = parse_byok_headers({"Authorization": "Bearer jwt-token"})
    assert empty.present is False
    assert empty.config is None

    # Headers present WITHOUT consent -> AI_CONSENT_REQUIRED
    no_consent = parse_byok_headers(
        {
            BYOK_PROVIDER_HEADER: "gemini",
            BYOK_MODEL_HEADER: "gemini-2.5-flash-lite",
            BYOK_API_KEY_HEADER: "AIzaSyValidKey1234567890",
        }
    )
    assert no_consent.present is True
    assert no_consent.config is None
    assert no_consent.error_code is ByokErrorCode.AI_CONSENT_REQUIRED

    # Consent = false -> AI_CONSENT_REQUIRED
    false_consent = parse_byok_headers(
        {
            BYOK_PROVIDER_HEADER: "groq",
            BYOK_MODEL_HEADER: "llama-3.3-70b-versatile",
            BYOK_API_KEY_HEADER: "gsk_ValidKey1234567890",
            BYOK_CONSENT_ACK_HEADER: "false",
        }
    )
    assert false_consent.error_code is ByokErrorCode.AI_CONSENT_REQUIRED

    # Unsupported provider -> AI_PROVIDER_UNSUPPORTED
    bad_prov = parse_byok_headers(
        {
            BYOK_PROVIDER_HEADER: "ollama-local",
            BYOK_MODEL_HEADER: "llama3",
            BYOK_API_KEY_HEADER: "sk-12345678",
            BYOK_CONSENT_ACK_HEADER: "true",
        }
    )
    assert bad_prov.error_code is ByokErrorCode.AI_PROVIDER_UNSUPPORTED

    # Invalid model ID -> AI_INVALID_CONFIG
    bad_model = parse_byok_headers(
        {
            BYOK_PROVIDER_HEADER: "openai",
            BYOK_MODEL_HEADER: "gpt-4o; drop table facts",
            BYOK_API_KEY_HEADER: "sk-12345678",
            BYOK_CONSENT_ACK_HEADER: "true",
        }
    )
    assert bad_model.error_code is ByokErrorCode.AI_INVALID_CONFIG

    # Whitespace in API key -> AI_INVALID_CONFIG
    bad_key = parse_byok_headers(
        {
            BYOK_PROVIDER_HEADER: "openai",
            BYOK_MODEL_HEADER: "gpt-4o-mini",
            BYOK_API_KEY_HEADER: "sk-1234 5678",
            BYOK_CONSENT_ACK_HEADER: "true",
        }
    )
    assert bad_key.error_code is ByokErrorCode.AI_INVALID_CONFIG

    # Custom URL attempt in body -> AI_INVALID_CONFIG (SSRF rejected)
    ssrf_body = parse_byok_config_from_body_and_headers(
        {},
        {
            "provider": "openai",
            "model": "gpt-4o-mini",
            "api_key": "sk-12345678",
            "consent_acknowledged": True,
            "base_url": "http://169.254.169.254/latest/meta-data/",
        },
    )
    assert ssrf_body.config is None
    assert ssrf_body.error_code is ByokErrorCode.AI_INVALID_CONFIG

    # Valid headers (case-insensitive consent, default model fallback)
    valid = parse_byok_headers(
        {
            "x-cm-ai-provider": "CEREBRAS",
            "x-cm-ai-api-key": "csk-valid-key-12345",
            "x-cm-ai-consent-ack": "TRUE",
        }
    )
    assert valid.present is True
    assert valid.config is not None
    assert valid.config.provider is ByokProvider.CEREBRAS
    assert valid.config.model == "gpt-oss-120b"


def test_json_extraction_variants() -> None:
    assert extract_json_object_from_text('{"ok": true}') == {"ok": True}
    assert extract_json_object_from_text('```json\n{"ok": true, "n": 1}\n```') == {"ok": True, "n": 1}
    assert extract_json_object_from_text('Here is the result:\n{"facts": []}\nDone.') == {"facts": []}
    with pytest.raises(ByokLlmError) as exc_info:
        extract_json_object_from_text("not json at all")
    assert exc_info.value.error_code is ByokErrorCode.AI_RESPONSE_INVALID


def test_client_response_format_retry_and_error_classification() -> None:
    seen_payloads: list[dict[str, Any]] = []

    def _retry_transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del url, headers, timeout
        parsed = json.loads(body.decode("utf-8"))
        seen_payloads.append(parsed)
        if "response_format" in parsed:
            return ByokWireResponse(
                status_code=400,
                body=b'{"error":{"message":"response_format json_object not supported"}}',
            )
        return ByokWireResponse(
            status_code=200,
            body=_openai_envelope('```json\n{"ok": true}\n```', usage={"total_tokens": 12}),
        )

    cfg = ByokLlmConfig(
        provider=ByokProvider.GROQ,
        model="llama-3.3-70b-versatile",
        api_key="gsk_test_retry_secret_999",
        consent_acknowledged=True,
    )
    client = ByokOpenAiCompatibleClient(wire_transport=_retry_transport)
    res = client.complete_json(cfg, system_prompt="sys", user_prompt="usr")
    assert res.parsed_json == {"ok": True}
    assert res.total_tokens == 12
    assert len(seen_payloads) == 2
    assert "response_format" in seen_payloads[0]
    assert "response_format" not in seen_payloads[1]

    # Error classification matrix
    cases = [
        (401, b'{"error":{"message":"Invalid key gsk_test_retry_secret_999"}}', ByokErrorCode.AI_AUTH_INVALID),
        (403, b'{"error":{"message":"Forbidden"}}', ByokErrorCode.AI_AUTH_INVALID),
        (429, b'{"error":{"message":"Rate limit"}}', ByokErrorCode.AI_RATE_LIMITED),
        (404, b'{"error":{"message":"Model not found"}}', ByokErrorCode.AI_MODEL_NOT_FOUND),
        (502, b'{"error":{"message":"Bad gateway"}}', ByokErrorCode.AI_UPSTREAM_ERROR),
    ]
    for code, body, expected_err in cases:
        err_client = ByokOpenAiCompatibleClient(
            wire_transport=lambda _u, _h, _b, _t, c=code, bd=body: ByokWireResponse(c, bd)
        )
        test_res = err_client.test_connection(cfg)
        assert test_res.ok is False
        assert test_res.error_code == expected_err.value
        assert cfg.api_key not in test_res.message

    # Timeout classification
    def _timeout_transport(_u: str, _h: dict[str, str], _b: bytes, _t: float) -> ByokWireResponse:
        raise TimeoutError("timed out")

    timeout_client = ByokOpenAiCompatibleClient(wire_transport=_timeout_transport)
    timeout_res = timeout_client.test_connection(cfg)
    assert timeout_res.ok is False
    assert timeout_res.error_code == ByokErrorCode.AI_TIMEOUT.value


def test_ai_connections_test_route_headers_body_consent_and_no_openapi_leak() -> None:
    calls: list[str] = []

    def _ok_transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del body, timeout
        calls.append(url)
        assert headers["Authorization"].startswith("Bearer ")
        return ByokWireResponse(200, _openai_envelope('{"ok": true}'))

    client = ByokOpenAiCompatibleClient(wire_transport=_ok_transport)
    app = FastAPI()
    app.include_router(create_ai_connections_router(client=client, resolve_access=_fake_access))

    # Must NOT appear in OpenAPI schema
    schema = app.openapi()
    assert "/v1/ai-connections/test" not in schema.get("paths", {})

    tc = TestClient(app)
    secret_key = "AIzaSyTestRouteSecretKey99999"

    # 1. Missing consent -> 200 OK with ok=False, AI_CONSENT_REQUIRED, 0 external calls
    r_no_consent = tc.post(
        "/v1/ai-connections/test",
        json={
            "provider": "gemini",
            "model": "gemini-2.5-flash-lite",
            "api_key": secret_key,
            "consent_acknowledged": False,
        },
    )
    assert r_no_consent.status_code == 200
    assert r_no_consent.headers["cache-control"] == "private, no-store"
    body_nc = r_no_consent.json()
    assert body_nc["ok"] is False
    assert body_nc["error_code"] == "AI_CONSENT_REQUIRED"
    assert secret_key not in r_no_consent.text
    assert len(calls) == 0

    # 2. Body mode success
    r_ok = tc.post(
        "/v1/ai-connections/test",
        json={
            "provider": "gemini",
            "model": "gemini-2.5-flash-lite",
            "api_key": secret_key,
            "consent_acknowledged": True,
        },
    )
    assert r_ok.status_code == 200
    assert r_ok.headers["cache-control"] == "private, no-store"
    body_ok = r_ok.json()
    assert body_ok["ok"] is True
    assert body_ok["provider"] == "gemini"
    assert body_ok["model"] == "gemini-2.5-flash-lite"
    assert body_ok["error_code"] is None
    assert secret_key not in r_ok.text
    assert calls == [BYOK_PROVIDER_ENDPOINTS[ByokProvider.GEMINI]]

    # 3. Header mode success (Groq)
    r_hdr = tc.post(
        "/v1/ai-connections/test",
        headers={
            BYOK_PROVIDER_HEADER: "groq",
            BYOK_MODEL_HEADER: "llama-3.3-70b-versatile",
            BYOK_API_KEY_HEADER: "gsk_header_secret_12345",
            BYOK_CONSENT_ACK_HEADER: "true",
        },
    )
    assert r_hdr.status_code == 200
    assert r_hdr.json()["ok"] is True
    assert r_hdr.json()["provider"] == "groq"
    assert "gsk_header_secret_12345" not in r_hdr.text
    assert calls[-1] == BYOK_PROVIDER_ENDPOINTS[ByokProvider.GROQ]


def test_test_connection_404_triggers_live_models_discovery_and_filters_non_chat() -> None:
    from career_memory_api.llm_byok import BYOK_PROVIDER_MODELS_ENDPOINTS

    seen_calls: list[tuple[str, bytes]] = []
    secret_key = "AIzaSyLiveDiscoverySecret987654"

    def _transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del timeout
        assert headers["Authorization"] == f"Bearer {secret_key}"
        seen_calls.append((url, body))
        if url == BYOK_PROVIDER_ENDPOINTS[ByokProvider.GEMINI]:
            return ByokWireResponse(
                404,
                b'{"error":{"message":"models/gemini-old is not found"}}',
            )
        if url == BYOK_PROVIDER_MODELS_ENDPOINTS[ByokProvider.GEMINI]:
            assert body == b""
            return ByokWireResponse(
                200,
                json.dumps(
                    {
                        "object": "list",
                        "data": [
                            {"id": "models/text-embedding-004"},
                            {"id": "models/gemma-3-27b-it"},
                            {"id": "models/imagen-3.0-generate"},
                            {"id": "models/gemini-3.5-flash-lite"},
                            {"id": "models/gemini-3.8-flash"},
                            {"id": "models/gemini-3.5-flash-lite"},
                            {"id": "invalid model id!"},
                        ],
                    }
                ).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected URL: {url}")

    client = ByokOpenAiCompatibleClient(wire_transport=_transport)
    cfg = ByokLlmConfig(
        provider=ByokProvider.GEMINI,
        model="gemini-old",
        api_key=secret_key,
        consent_acknowledged=True,
    )
    res = client.test_connection(cfg)
    assert res.ok is False
    assert res.error_code == ByokErrorCode.AI_MODEL_NOT_FOUND.value
    assert secret_key not in res.message
    assert "gemini-old" in res.message
    assert res.available_models == [
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemma-3-27b-it",
    ]
    assert seen_calls == [
        (BYOK_PROVIDER_ENDPOINTS[ByokProvider.GEMINI], seen_calls[0][1]),
        (BYOK_PROVIDER_MODELS_ENDPOINTS[ByokProvider.GEMINI], b""),
    ]


def test_test_connection_thinking_model_budget_and_503_retry_and_upstream_detail() -> None:
    seen_payloads: list[dict[str, Any]] = []
    secret_key = "AIzaSyThinkingModelSecret99999"

    def _flaky_503_transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del url, headers, timeout
        parsed = json.loads(body.decode("utf-8"))
        seen_payloads.append(parsed)
        if len(seen_payloads) == 1:
            return ByokWireResponse(
                503,
                b'{"error":{"message":"The model is overloaded. Please try again later."}}',
            )
        return ByokWireResponse(200, _openai_envelope('{"ok": true}'))

    cfg = ByokLlmConfig(
        provider=ByokProvider.GEMINI,
        model="gemini-3.8-flash",
        api_key=secret_key,
        consent_acknowledged=True,
    )
    ok_res = ByokOpenAiCompatibleClient(wire_transport=_flaky_503_transport).test_connection(cfg)
    assert ok_res.ok is True
    assert len(seen_payloads) == 2
    # Must give thinking models enough output+thinking headroom
    assert seen_payloads[0]["max_tokens"] >= 256

    # Persistent 503 gives clear Korean overload guidance without leaking key
    always_503 = ByokOpenAiCompatibleClient(
        wire_transport=lambda _u, _h, _b, _t: ByokWireResponse(
            503,
            f'{{"error":{{"message":"overloaded for {secret_key}"}}}}'.encode("utf-8"),
        )
    ).test_connection(cfg)
    assert always_503.ok is False
    assert always_503.error_code == ByokErrorCode.AI_UPSTREAM_ERROR.value
    assert "503" in always_503.message
    assert secret_key not in always_503.message

    # Upstream 400 detail is safely redacted and included in Korean message
    bad_400 = ByokOpenAiCompatibleClient(
        wire_transport=lambda _u, _h, _b, _t: ByokWireResponse(
            400,
            f'{{"error":{{"message":"unsupported param for {secret_key}"}}}}'.encode("utf-8"),
        )
    ).test_connection(cfg)
    assert bad_400.ok is False
    assert bad_400.error_code == ByokErrorCode.AI_UPSTREAM_ERROR.value
    assert "HTTP 400" in bad_400.message
    assert "unsupported param" in bad_400.message
    assert secret_key not in bad_400.message


def test_client_bounded_429_retry_on_complete_json_and_fast_fail_on_test_connection() -> None:
    attempts = {"count": 0}

    def _flaky_429_transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del url, headers, body, timeout
        attempts["count"] += 1
        if attempts["count"] <= 2:
            return ByokWireResponse(
                429,
                b'{"error":{"message":"Quota exceeded, retry later"}}',
                headers={"Retry-After": "1"},
            )
        return ByokWireResponse(200, _openai_envelope('{"facts": []}'))

    cfg = ByokLlmConfig(
        provider=ByokProvider.GEMINI,
        model="gemini-2.5-flash-lite",
        api_key="AIzaSy429RetrySecret12345",
        consent_acknowledged=True,
    )
    client = ByokOpenAiCompatibleClient(wire_transport=_flaky_429_transport)
    res = client.complete_json(cfg, system_prompt="sys", user_prompt="usr")
    assert res.parsed_json == {"facts": []}
    assert attempts["count"] == 3

    # test_connection must NOT sleep/loop on 429 (max_429_retries=0)
    test_attempts = {"count": 0}

    def _always_429(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del url, headers, body, timeout
        test_attempts["count"] += 1
        return ByokWireResponse(
            429,
            b'{"error":{"message":"Too many requests"}}',
            headers={"Retry-After": "3"},
        )

    test_res = ByokOpenAiCompatibleClient(wire_transport=_always_429).test_connection(cfg)
    assert test_res.ok is False
    assert test_res.error_code == ByokErrorCode.AI_RATE_LIMITED.value
    assert test_attempts["count"] == 1


def test_discover_models_filters_deprecated_non_chat_and_route_contract() -> None:
    from career_memory_api.llm_byok import (
        BYOK_PROVIDER_MODELS_ENDPOINTS,
        BYOK_PROVIDER_PRESET_MODELS,
        is_known_deprecated_model,
    )

    # Known deprecated models across all 4 providers are recognized deterministically
    assert is_known_deprecated_model(ByokProvider.GEMINI, "gemini-2.5-flash") is True
    assert is_known_deprecated_model(ByokProvider.GEMINI, "gemini-4-argon") is True
    assert is_known_deprecated_model(ByokProvider.GEMINI, "gemini-3.5-flash-lite") is False
    assert is_known_deprecated_model(ByokProvider.GROQ, "llama-3.3-70b-versatile") is True
    assert is_known_deprecated_model(ByokProvider.GROQ, "openai/gpt-oss-120b") is False
    assert is_known_deprecated_model(ByokProvider.CEREBRAS, "gemma-4-31b") is True
    assert is_known_deprecated_model(ByokProvider.CEREBRAS, "gpt-oss-120b") is False
    assert is_known_deprecated_model(ByokProvider.OPENAI, "gpt-5") is True
    assert is_known_deprecated_model(ByokProvider.OPENAI, "gpt-6-luna") is False

    secret_key = "AIzaSyDiscoverModelsSecretKey987654"

    def _models_transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del timeout
        assert headers["Authorization"] == f"Bearer {secret_key}"
        assert body == b""
        if url == BYOK_PROVIDER_MODELS_ENDPOINTS[ByokProvider.GEMINI]:
            return ByokWireResponse(
                200,
                json.dumps(
                    {
                        "object": "list",
                        "data": [
                            {"id": "models/gemini-2.5-flash"},
                            {"id": "models/gemini-2.5-flash-lite"},
                            {"id": "models/gemini-4-argon"},
                            {"id": "models/nano-banana-pro-preview"},
                            {"id": "models/gemini-3.5-flash-image"},
                            {"id": "models/gemini-3.5-live"},
                            {"id": "models/groq/compound-beta"},
                            {"id": "models/gemini-custom-retired", "deprecated": True},
                            {"id": "models/gemini-disabled", "active": False},
                            {"id": "models/gemini-sunset", "status": "decommissioned"},
                            {"id": "models/gemini-3.8-flash"},
                            {"id": "models/gemini-3.1-flash-lite"},
                            {"id": "models/gemini-3.5-flash-lite"},
                        ],
                    }
                ).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected URL: {url}")

    client = ByokOpenAiCompatibleClient(wire_transport=_models_transport)
    app = FastAPI()
    app.include_router(create_ai_connections_router(client=client, resolve_access=_fake_access))

    # Must NOT leak into immutable OpenAPI schema
    schema = app.openapi()
    assert "/v1/ai-connections/models" not in schema.get("paths", {})

    tc = TestClient(app)
    r = tc.post(
        "/v1/ai-connections/models",
        headers={
            BYOK_PROVIDER_HEADER: "gemini",
            BYOK_MODEL_HEADER: "gemini-2.5-flash",
            BYOK_API_KEY_HEADER: secret_key,
        },
        json={},
    )
    assert r.status_code == 200
    assert r.headers["cache-control"] == "private, no-store"
    assert secret_key not in r.text
    body = r.json()
    assert body["ok"] is True
    assert body["source"] == "live"
    assert body["models"] == [
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.8-flash",
    ]
    assert body["default_model"] == "gemini-3.5-flash-lite"
    assert body["recommended_model"] == "gemini-3.5-flash-lite"
    assert body["current_model"] == "gemini-2.5-flash"
    assert body["current_model_available"] is False
    for retired in (
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
        "gemini-4-argon",
        "gemini-custom-retired",
        "gemini-disabled",
        "gemini-sunset",
    ):
        assert retired in body["deprecated_removed"]
        assert retired not in body["models"]

    # Auth failure falls back to presets safely without flagging model deprecated
    auth_fail_client = ByokOpenAiCompatibleClient(
        wire_transport=lambda _u, _h, _b, _t: ByokWireResponse(
            401,
            f'{{"error":{{"message":"Bad key {secret_key}"}}}}'.encode("utf-8"),
        )
    )
    fail_report = auth_fail_client.discover_models_report(
        ByokLlmConfig(
            provider=ByokProvider.GROQ,
            model="openai/gpt-oss-120b",
            api_key=secret_key,
            consent_acknowledged=True,
        ),
        current_model="openai/gpt-oss-120b",
    )
    assert fail_report.ok is False
    assert fail_report.source == "fallback"
    assert fail_report.error_code == ByokErrorCode.AI_AUTH_INVALID.value
    assert fail_report.current_model_available is None
    assert fail_report.models == list(BYOK_PROVIDER_PRESET_MODELS[ByokProvider.GROQ])
    assert secret_key not in fail_report.message


def test_groq_decommissioned_400_and_503_overload_return_live_alternatives() -> None:
    from career_memory_api.llm_byok import BYOK_PROVIDER_MODELS_ENDPOINTS

    secret_key = "gsk_groq_decommissioned_secret_999"

    def _groq_transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del headers, body, timeout
        if url == BYOK_PROVIDER_ENDPOINTS[ByokProvider.GROQ]:
            return ByokWireResponse(
                400,
                b'{"error":{"code":"model_decommissioned","message":"The model llama-3.3-70b-versatile has been decommissioned and is no longer supported."}}',
            )
        if url == BYOK_PROVIDER_MODELS_ENDPOINTS[ByokProvider.GROQ]:
            return ByokWireResponse(
                200,
                json.dumps(
                    {
                        "data": [
                            {"id": "llama-3.3-70b-versatile", "active": False},
                            {"id": "whisper-large-v3", "active": True},
                            {"id": "openai/gpt-oss-20b", "active": True},
                            {"id": "openai/gpt-oss-120b", "active": True},
                        ]
                    }
                ).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected URL: {url}")

    cfg = ByokLlmConfig(
        provider=ByokProvider.GROQ,
        model="llama-3.3-70b-versatile",
        api_key=secret_key,
        consent_acknowledged=True,
    )
    res = ByokOpenAiCompatibleClient(wire_transport=_groq_transport).test_connection(cfg)
    assert res.ok is False
    assert res.error_code == ByokErrorCode.AI_MODEL_NOT_FOUND.value
    assert res.available_models == ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]
    assert secret_key not in res.message

    # 503 overload also attaches healthy live alternatives
    def _overload_503_transport(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del headers, body, timeout
        if url == BYOK_PROVIDER_ENDPOINTS[ByokProvider.GEMINI]:
            return ByokWireResponse(503, b'{"error":{"message":"Service temporarily unavailable"}}')
        if url == BYOK_PROVIDER_MODELS_ENDPOINTS[ByokProvider.GEMINI]:
            return ByokWireResponse(
                200,
                json.dumps(
                    {
                        "data": [
                            {"id": "models/gemini-3.5-flash-lite"},
                            {"id": "models/gemini-3.1-flash-lite"},
                            {"id": "models/gemini-2.5-flash"},
                        ]
                    }
                ).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected URL: {url}")

    gem_cfg = ByokLlmConfig(
        provider=ByokProvider.GEMINI,
        model="gemini-3.8-flash",
        api_key="AIzaSyOverload503Secret12345",
        consent_acknowledged=True,
    )
    res_503 = ByokOpenAiCompatibleClient(wire_transport=_overload_503_transport).test_connection(
        gem_cfg
    )
    assert res_503.ok is False
    assert res_503.error_code == ByokErrorCode.AI_UPSTREAM_ERROR.value
    assert res_503.available_models == ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]


def test_atomizer_config_constant_not_metric_and_korean_ascii_match() -> None:
    from career_memory_api.claims.atomizer import (
        ClaimAtomDraftItem,
        deterministic_classify_atom_type,
        deterministic_split_claim_atoms,
    )
    from career_memory_api.claims.models import ClaimAtomStatus, ClaimAtomType
    from career_memory_api.claims.validator import (
        ClaimSupportValidationRequest,
        ClaimSupportValidator,
        DeterministicClaimValidatorAdapter,
        FactEvidenceSnapshot,
        FactSemanticAttributes,
    )
    from career_memory_api.facts.models import FactStatus, FactType
    from career_memory_api.llm_gate import (
        BoundedStageRunner,
        HostedLlmApprovalConfig,
        LlmPolicyGate,
        LlmProviderMode,
        StageBudgetPolicy,
    )
    from career_memory_api.schema_contracts.enums import ResourceVisibility

    # Config constants like "400 MB" without outcome/delta verb must NOT be misclassified as METRIC
    cfg_clause = (
        "Artifact Registry 롤백 여유 공간 확보를 위해 "
        "MAX_ARTIFACT_REGISTRY_MB 값을 400 MB로 정렬하고"
    )
    assert deterministic_classify_atom_type(cfg_clause) is ClaimAtomType.ACTION

    # True performance metrics WITH percentage or outcome verb remain METRIC
    assert (
        deterministic_classify_atom_type("checkout API p95 latency reduced by 400 ms")
        is ClaimAtomType.METRIC
    )
    assert (
        deterministic_classify_atom_type("Reduced checkout wait time by 25%")
        is ClaimAtomType.METRIC
    )

    # Korean compound clauses split cleanly
    full_ko = (
        "Artifact Registry 롤백 여유 공간 확보를 위해 MAX_ARTIFACT_REGISTRY_MB 값을 "
        "400 MB로 정렬하고, cd.yml에 동기식 배포 후 정리(prune) 기능을 추가했습니다."
    )
    clauses = deterministic_split_claim_atoms(full_ko)
    assert len(clauses) == 2
    assert "MAX_ARTIFACT_REGISTRY_MB" in clauses[0]["atom_text"]
    assert clauses[0]["atom_type"] == ClaimAtomType.ACTION.value
    assert "cd.yml" in clauses[1]["atom_text"]

    # Offline ClaimSupportValidator + DeterministicClaimValidatorAdapter binds faithful Korean edit
    # referencing English technical identifiers (MAX_ARTIFACT_REGISTRY_MB, 400 MB, cd.yml, prune)
    fact_id = "00000000-0000-4000-8000-000000000070"
    event_id = "00000000-0000-4000-8000-000000000001"
    fact = FactEvidenceSnapshot(
        fact_id=fact_id,
        event_id=event_id,
        version=1,
        fact_type=FactType.ACTION,
        status=FactStatus.SUPPORTED,
        predicate="aligned",
        object_text="MAX_ARTIFACT_REGISTRY_MB headroom to 400 MB and added sync post-deploy prune in cd.yml",
        subject_identity_id=None,
        normalized_value={},
        metric_details=None,
        semantic=FactSemanticAttributes(),
        active_direct_support_ids=("fs-1",),
        active_contradicts_support_ids=(),
        support_units={"fs-1": ("cu-1", "rev-1", "ACTIVE", False)},
    )
    adapter = DeterministicClaimValidatorAdapter(
        fact_snapshots={fact_id: fact}, contributions=()
    )
    validator = ClaimSupportValidator(
        stage_runner=BoundedStageRunner(
            policy_gate=LlmPolicyGate(approval_config=HostedLlmApprovalConfig())
        )
    )
    access = _fake_access(None)
    val_res = validator.validate(
        ClaimSupportValidationRequest(
            access=access,
            event_id=event_id,
            claim_id="00000000-0000-4000-8000-000000000099",
            claim_version=2,
            generator_run_id="run-3a",
            atomizer_run_id="run-3b",
            validation_run_id="run-3c",
            atoms=(
                ClaimAtomDraftItem(
                    ordinal=0,
                    atom_type=ClaimAtomType(clauses[0]["atom_type"]),
                    atom_text=clauses[0]["atom_text"],
                ),
                ClaimAtomDraftItem(
                    ordinal=1,
                    atom_type=ClaimAtomType(clauses[1]["atom_type"]),
                    atom_text=clauses[1]["atom_text"],
                ),
            ),
            fact_snapshots={fact_id: fact},
            contributions=(),
            identity_eligibilities={},
            matched_content_unit_ids=frozenset({"cu-1"}),
            source_resource_id="res-1",
            visibility=ResourceVisibility.PUBLIC,
            budget=StageBudgetPolicy(
                max_input_bytes=64 * 1024,
                max_calls=3,
                calls_used=0,
                max_repair_attempts=0,
                max_pre_spend_retries=0,
                overage_credit_disabled=True,
                quota_remaining_known_and_sufficient=True,
            ),
            adapter=adapter,
            provider_mode=LlmProviderMode.SYNTHETIC_FIXTURE_OFFLINE,
            allow_synthetic_fixture_mode=True,
        )
    )
    assert all(r.status is ClaimAtomStatus.SUPPORTED for r in val_res.atom_results)

