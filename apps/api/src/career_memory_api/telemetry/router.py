"""FastAPI router for developer troubleshooting telemetry & granular SyncRun progress.

All routes are mounted with ``include_in_schema=False`` so frozen M0/M1 OpenAPI
contracts remain 100% untouched. Every response sets ``Cache-Control: private, no-store``
and echoes ``X-Request-ID`` when provided.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response

from career_memory_api.authz import WorkspaceAccessContext
from career_memory_api.contracts_api.models import PRIVATE_NO_STORE_HEADER
from career_memory_api.sync_runs.models import SyncRunApiError
from career_memory_api.telemetry.models import parse_iso_timestamp
from career_memory_api.telemetry.service import PostgresDevTelemetryQueryService

AccessResolver = Callable[[Request], WorkspaceAccessContext]

_ALLOWED_STATUS_FILTERS: frozenset[str] = frozenset(
    {"ALL", "SUCCESS", "FAIL", "RUNNING", "PENDING"}
)


def _apply_no_store_and_request_id(request: Request, response: Response) -> None:
    response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
    response.headers["CDN-Cache-Control"] = "no-store"
    req_id = (request.headers.get("X-Request-ID") or "").strip()
    if req_id:
        response.headers["X-Request-ID"] = req_id


def create_dev_telemetry_router(
    *,
    service: PostgresDevTelemetryQueryService,
    resolve_access: AccessResolver,
) -> APIRouter:
    """Create the hidden-schema router exposing ``/v1/dev/jobs*`` and ``/v1/sync-runs/{id}/progress``."""
    router = APIRouter()

    def _get_access(request: Request) -> WorkspaceAccessContext:
        return resolve_access(request)

    @router.get("/v1/dev/jobs", status_code=200, include_in_schema=False)
    def list_dev_jobs_route(
        request: Request,
        response: Response,
        job_id: str | None = Query(default=None),
        status: str = Query(default="ALL"),
        from_ts: str | None = Query(default=None),
        to_ts: str | None = Query(default=None),
        q: str | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=100),
        access: WorkspaceAccessContext = Depends(_get_access),
    ) -> dict[str, Any]:
        norm_status = (status or "ALL").strip().upper()
        if norm_status not in _ALLOWED_STATUS_FILTERS:
            raise SyncRunApiError(status_code=422)
        try:
            parsed_from = parse_iso_timestamp(from_ts) if from_ts else None
            parsed_to = parse_iso_timestamp(to_ts) if to_ts else None
        except ValueError:
            raise SyncRunApiError(status_code=422) from None

        payload = service.list_dev_jobs(
            access,
            job_id=job_id,
            status=norm_status,
            from_ts=parsed_from,
            to_ts=parsed_to,
            q=q,
            limit=limit,
        )
        _apply_no_store_and_request_id(request, response)
        return payload

    @router.get("/v1/dev/jobs/{job_id}", status_code=200, include_in_schema=False)
    def get_dev_job_detail_route(
        job_id: str,
        request: Request,
        response: Response,
        access: WorkspaceAccessContext = Depends(_get_access),
    ) -> dict[str, Any]:
        detail = service.get_dev_job_detail(access, job_id=job_id)
        _apply_no_store_and_request_id(request, response)
        return detail.to_dict()

    @router.get("/v1/sync-runs/{id}/progress", status_code=200, include_in_schema=False)
    def get_sync_run_progress_route(
        id: str,
        request: Request,
        response: Response,
        access: WorkspaceAccessContext = Depends(_get_access),
    ) -> dict[str, Any]:
        progress = service.get_sync_run_progress(access, sync_run_id=id)
        _apply_no_store_and_request_id(request, response)
        return progress.to_dict()

    return router


__all__ = [
    "create_dev_telemetry_router",
]
