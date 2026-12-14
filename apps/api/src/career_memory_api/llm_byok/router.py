"""FastAPI router for ``POST /v1/ai-connections/test`` and ``POST /v1/ai-connections/models`` (include_in_schema=False)."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Depends, Request, Response
from starlette.concurrency import run_in_threadpool

from career_memory_api.authz import WorkspaceAccessContext
from career_memory_api.contracts_api.models import (
    PRIVATE_NO_STORE_HEADER,
    assert_no_prohibited_project_id,
)
from career_memory_api.dependencies import (
    get_auth_credentials,
    get_workspace_access_guard,
)

from .client import ByokOpenAiCompatibleClient
from .models import (
    BYOK_CONSENT_ACK_HEADER,
    BYOK_MODEL_HEADER,
    AiConnectionModelsResponse,
    AiConnectionTestResponse,
    ByokErrorCode,
    parse_byok_config_from_body_and_headers,
)

AccessResolver = Callable[[Request], WorkspaceAccessContext]


def _default_guard_access_resolver(request: Request) -> WorkspaceAccessContext:
    guard = get_workspace_access_guard(request)
    credentials = get_auth_credentials(
        authorization=request.headers.get("Authorization"),
    )
    target_ws = (request.headers.get("X-Workspace-ID") or "").strip()
    return guard.require_workspace_access(
        credentials=credentials,
        target_workspace_id=target_ws,
    )


def _resolve_request_id(request: Request) -> str:
    return (request.headers.get("X-Request-ID") or "").strip() or str(uuid.uuid4())


def create_ai_connections_router(
    *,
    client: ByokOpenAiCompatibleClient,
    resolve_access: AccessResolver | None = None,
) -> APIRouter:
    """Create the internal-schema BYOK connectivity probe router (``POST /v1/ai-connections/test``)."""
    access_resolver: AccessResolver = (
        _default_guard_access_resolver if resolve_access is None else resolve_access
    )

    def _get_access(request: Request) -> WorkspaceAccessContext:
        return access_resolver(request)

    router = APIRouter(tags=["ai-connections"])

    @router.post(
        "/v1/ai-connections/test",
        status_code=200,
        response_model=AiConnectionTestResponse,
        include_in_schema=False,
    )
    async def test_ai_connection_route(
        request: Request,
        response: Response,
        access: WorkspaceAccessContext = Depends(_get_access),
    ) -> AiConnectionTestResponse:
        del access
        assert_no_prohibited_project_id(dict(request.query_params))
        request_id = _resolve_request_id(request)
        response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
        response.headers["CDN-Cache-Control"] = "no-store"
        response.headers["X-Request-ID"] = request_id

        raw_bytes = await request.body()
        body_obj: dict[str, Any] | None = None
        if raw_bytes.strip():
            try:
                parsed_json = await request.json()
            except ValueError:
                return AiConnectionTestResponse(
                    ok=False,
                    provider=None,
                    model=None,
                    latency_ms=0,
                    error_code=ByokErrorCode.AI_INVALID_CONFIG.value,
                    message="요청 본문이 올바른 JSON 형식이 아닙니다.",
                )
            if not isinstance(parsed_json, dict):
                return AiConnectionTestResponse(
                    ok=False,
                    provider=None,
                    model=None,
                    latency_ms=0,
                    error_code=ByokErrorCode.AI_INVALID_CONFIG.value,
                    message="요청 본문은 JSON 객체여야 합니다.",
                )
            body_obj = parsed_json

        parsed = parse_byok_config_from_body_and_headers(request.headers, body_obj)
        if parsed.config is None:
            err_code = (
                parsed.error_code.value
                if parsed.error_code is not None
                else ByokErrorCode.AI_INVALID_CONFIG.value
            )
            return AiConnectionTestResponse(
                ok=False,
                provider=parsed.raw_provider,
                model=parsed.raw_model,
                latency_ms=0,
                error_code=err_code,
                message=parsed.error_message or "AI 연결 설정이 올바르지 않습니다.",
            )

        return await run_in_threadpool(client.test_connection, parsed.config)

    @router.post(
        "/v1/ai-connections/models",
        status_code=200,
        response_model=AiConnectionModelsResponse,
        include_in_schema=False,
    )
    async def list_ai_models_route(
        request: Request,
        response: Response,
        access: WorkspaceAccessContext = Depends(_get_access),
    ) -> AiConnectionModelsResponse:
        del access
        assert_no_prohibited_project_id(dict(request.query_params))
        request_id = _resolve_request_id(request)
        response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
        response.headers["CDN-Cache-Control"] = "no-store"
        response.headers["X-Request-ID"] = request_id

        raw_bytes = await request.body()
        body_obj: dict[str, Any] = {}
        if raw_bytes.strip():
            try:
                parsed_json = await request.json()
            except ValueError:
                return AiConnectionModelsResponse(
                    ok=False,
                    provider=None,
                    latency_ms=0,
                    error_code=ByokErrorCode.AI_INVALID_CONFIG.value,
                    message="요청 본문이 올바른 JSON 형식이 아닙니다.",
                )
            if not isinstance(parsed_json, dict):
                return AiConnectionModelsResponse(
                    ok=False,
                    provider=None,
                    latency_ms=0,
                    error_code=ByokErrorCode.AI_INVALID_CONFIG.value,
                    message="요청 본문은 JSON 객체여야 합니다.",
                )
            body_obj = dict(parsed_json)

        # Listing provider model catalogs transmits zero repository/user data.
        effective_headers = dict(request.headers)
        if (
            "consent_acknowledged" not in body_obj
            and BYOK_CONSENT_ACK_HEADER.lower() not in {k.lower() for k in effective_headers}
        ):
            effective_headers[BYOK_CONSENT_ACK_HEADER] = "true"

        explicit_model: str | None = None
        if isinstance(body_obj.get("model"), str) and body_obj["model"].strip():
            explicit_model = body_obj["model"].strip()
        else:
            hdr_model = request.headers.get(BYOK_MODEL_HEADER)
            if hdr_model and hdr_model.strip():
                explicit_model = hdr_model.strip()

        parsed = parse_byok_config_from_body_and_headers(effective_headers, body_obj)
        if parsed.config is None:
            err_code = (
                parsed.error_code.value
                if parsed.error_code is not None
                else ByokErrorCode.AI_INVALID_CONFIG.value
            )
            return AiConnectionModelsResponse(
                ok=False,
                provider=parsed.raw_provider,
                current_model=explicit_model,
                latency_ms=0,
                error_code=err_code,
                message=parsed.error_message or "AI 연결 설정이 올바르지 않습니다.",
            )

        return await run_in_threadpool(
            client.discover_models_report,
            parsed.config,
            current_model=explicit_model,
        )

    return router


__all__ = ["create_ai_connections_router"]
