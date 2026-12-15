"""PostgreSQL 18 RLS-isolated query service for ``/v1/dev/jobs`` and ``/v1/sync-runs/{id}/progress``."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import psycopg

from career_memory_api.auth.postgres_guard import workspace_scoped_transaction
from career_memory_api.authz import WorkspaceAccessContext, WorkspaceMembershipDeniedError
from career_memory_api.jobs.postgres_runtime import is_deletion_fence_active
from career_memory_api.sync_runs.models import SyncRunApiError
from career_memory_api.telemetry.models import (
    ACTION_JOB_STEP_LOG,
    ACTION_PIPELINE_TELEMETRY_SPAN,
    TARGET_TYPE_JOB,
    BottleneckSummary,
    DevJobDetail,
    DevJobNormalizedStatus,
    DevJobSummary,
    JobStepLogEntry,
    PipelineTelemetrySpan,
    StageCategory,
    SyncRunGranularProgress,
    SyncRunStageProgress,
    format_utc_iso,
    normalize_job_status,
    parse_iso_timestamp,
    sanitize_telemetry_dict,
    sanitize_telemetry_text,
)

ConnectionFactory = Callable[[], AbstractContextManager[psycopg.Connection]]

_STAGE_WEIGHTS: dict[str, float] = {
    "preflight_check": 0.10,
    "commits_collect": 0.25,
    "pull_requests_collect": 0.30,
    "event_candidates_build": 0.20,
    "derived_units_index": 0.15,
}


def _parse_uuid_or_none(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError, AttributeError):
        return None


def _ensure_utc(ts: datetime | None) -> datetime | None:
    if ts is None:
        return None
    return ts.replace(tzinfo=UTC) if ts.tzinfo is None else ts.astimezone(UTC)


def _ms_between(start: datetime | None, end: datetime | None) -> int:
    if start is None or end is None:
        return 0
    s = _ensure_utc(start)
    e = _ensure_utc(end)
    assert s is not None and e is not None
    return max(0, int(round((e - s).total_seconds() * 1000.0)))


@dataclass(frozen=True, slots=True)
class _RawUnifiedJobRow:
    job_id: str
    workspace_id: str
    job_type: str
    target_sync_run_id: str | None
    repository_name: str | None
    raw_status: str
    attempt: int
    max_attempts: int
    created_at: datetime
    started_at: datetime | None
    completed_at: datetime | None
    updated_at: datetime
    error_code: str | None
    checkpoint: dict[str, Any]
    sync_run_failure_reason: str | None
    failure_summary: dict[str, Any]


def _parse_audit_events(
    job_id: str,
    rows: list[tuple[str, str, dict[str, Any], datetime]],
    *,
    job_started_at: datetime | None,
) -> tuple[list[JobStepLogEntry], list[PipelineTelemetrySpan]]:
    step_logs: list[JobStepLogEntry] = []
    raw_spans: list[tuple[str, StageCategory, str, datetime, datetime, int, str, str | None, dict[str, Any]]] = []

    for idx, (ev_id, action, meta_raw, created_at) in enumerate(rows, start=1):
        meta = dict(meta_raw or {})
        ev_ts = _ensure_utc(created_at) or datetime.now(UTC)

        if action == ACTION_JOB_STEP_LOG:
            parsed_ts = parse_iso_timestamp(meta.get("timestamp")) or ev_ts
            step_order_raw = meta.get("step_order")
            step_order = int(step_order_raw) if isinstance(step_order_raw, int) else idx
            step_status = "FAIL" if str(meta.get("status", "")).upper() == "FAIL" else "SUCCESS"
            prog_raw = meta.get("progress_percent")
            stage_prog_raw = meta.get("stage_progress_percent")
            metrics_raw = meta.get("metrics")
            step_logs.append(
                JobStepLogEntry(
                    log_id=str(ev_id),
                    job_id=job_id,
                    timestamp=parsed_ts,
                    step_name=str(meta.get("step_name") or "STEP"),
                    step_order=step_order,
                    status=step_status,
                    progress_percent=int(prog_raw) if isinstance(prog_raw, (int, float)) else None,
                    stage_progress_percent=(
                        int(stage_prog_raw) if isinstance(stage_prog_raw, (int, float)) else None
                    ),
                    error_code=sanitize_telemetry_text(meta.get("error_code"), max_length=120)
                    if meta.get("error_code")
                    else None,
                    error_detail=sanitize_telemetry_text(meta.get("error_detail"))
                    if meta.get("error_detail")
                    else None,
                    metrics=sanitize_telemetry_dict(metrics_raw)
                    if isinstance(metrics_raw, dict)
                    else {},
                )
            )
        elif action == ACTION_PIPELINE_TELEMETRY_SPAN:
            cat_raw = str(meta.get("stage_category") or StageCategory.DB_PERSIST.value).upper()
            try:
                category = StageCategory(cat_raw)
            except ValueError:
                category = StageCategory.DB_PERSIST
            span_start = parse_iso_timestamp(meta.get("started_at")) or ev_ts
            span_end = parse_iso_timestamp(meta.get("ended_at")) or ev_ts
            lat_raw = meta.get("latency_ms")
            if isinstance(lat_raw, (int, float)):
                latency_ms = max(0, int(round(lat_raw)))
            else:
                latency_ms = _ms_between(span_start, span_end)
            span_status = "FAIL" if str(meta.get("status", "")).upper() == "FAIL" else "SUCCESS"
            attrs_raw = meta.get("attributes")
            raw_spans.append(
                (
                    str(ev_id),
                    category,
                    str(meta.get("span_name") or f"{category.value.lower()}.span"),
                    span_start,
                    span_end,
                    latency_ms,
                    span_status,
                    sanitize_telemetry_text(meta.get("error_code"), max_length=120)
                    if meta.get("error_code")
                    else None,
                    sanitize_telemetry_dict(attrs_raw) if isinstance(attrs_raw, dict) else {},
                )
            )

    step_logs.sort(key=lambda e: (e.timestamp, e.step_order, e.log_id))
    raw_spans.sort(key=lambda s: (s[3], s[0]))

    baseline = _ensure_utc(job_started_at)
    if raw_spans:
        earliest_span = raw_spans[0][3]
        if baseline is None or earliest_span < baseline:
            baseline = earliest_span

    spans: list[PipelineTelemetrySpan] = []
    for (
        span_id,
        category,
        span_name,
        span_start,
        span_end,
        latency_ms,
        span_status,
        error_code,
        attrs,
    ) in raw_spans:
        offset_ms = _ms_between(baseline, span_start) if baseline is not None else 0
        spans.append(
            PipelineTelemetrySpan(
                span_id=span_id,
                job_id=job_id,
                stage_category=category,
                span_name=span_name,
                started_at=span_start,
                ended_at=span_end,
                latency_ms=latency_ms,
                offset_ms=offset_ms,
                status=span_status,
                error_code=error_code,
                attributes=attrs,
            )
        )

    return step_logs, spans


def _synthesize_legacy_step_logs(job: _RawUnifiedJobRow) -> list[JobStepLogEntry]:
    """Synthesize safe summary step logs for legacy jobs predating telemetry instrumentation."""
    norm = normalize_job_status(job.raw_status)
    ts_start = _ensure_utc(job.started_at or job.created_at) or datetime.now(UTC)
    ts_end = _ensure_utc(job.completed_at or job.updated_at) or ts_start
    entries: list[JobStepLogEntry] = []

    if job.job_type == "DELETION_JOB":
        step_status = "FAIL" if norm is DevJobNormalizedStatus.FAIL else "SUCCESS"
        err_code = job.error_code or (
            str(job.failure_summary.get("error_code"))
            if job.failure_summary.get("error_code")
            else None
        )
        entries.append(
            JobStepLogEntry(
                log_id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"legacy-step:{job.job_id}:deletion")),
                job_id=job.job_id,
                timestamp=ts_end,
                step_name="DELETION_FENCE_EXECUTE",
                step_order=1,
                status=step_status,
                progress_percent=100 if norm is DevJobNormalizedStatus.SUCCESS else 50,
                stage_progress_percent=100 if norm is DevJobNormalizedStatus.SUCCESS else 50,
                error_code=sanitize_telemetry_text(err_code, max_length=120) if err_code else None,
                error_detail=(
                    f"Deletion job status: {job.raw_status}"
                    if norm is DevJobNormalizedStatus.FAIL
                    else None
                ),
                metrics={"synthetic_legacy": True, "raw_status": job.raw_status},
            )
        )
        return entries

    entries.append(
        JobStepLogEntry(
            log_id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"legacy-step:{job.job_id}:queued")),
            job_id=job.job_id,
            timestamp=ts_start,
            step_name="JOB_CLAIMED" if job.attempt > 0 else "JOB_QUEUED",
            step_order=1,
            status="SUCCESS",
            progress_percent=5 if job.attempt > 0 else 0,
            stage_progress_percent=100,
            metrics={"synthetic_legacy": True, "attempt": job.attempt},
        )
    )
    if norm in (DevJobNormalizedStatus.SUCCESS, DevJobNormalizedStatus.FAIL):
        err_code = job.error_code or job.sync_run_failure_reason
        halted_stream = job.checkpoint.get("stream_name")
        terminal_step = (
            f"STREAM_{halted_stream}_PAGE"
            if norm is DevJobNormalizedStatus.FAIL and halted_stream
            else "JOB_TERMINAL"
        )
        entries.append(
            JobStepLogEntry(
                log_id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"legacy-step:{job.job_id}:terminal")),
                job_id=job.job_id,
                timestamp=ts_end,
                step_name=terminal_step,
                step_order=2,
                status="FAIL" if norm is DevJobNormalizedStatus.FAIL else "SUCCESS",
                progress_percent=100 if norm is DevJobNormalizedStatus.SUCCESS else None,
                stage_progress_percent=100 if norm is DevJobNormalizedStatus.SUCCESS else None,
                error_code=sanitize_telemetry_text(err_code, max_length=120) if err_code else None,
                error_detail=(
                    f"Job ended in {job.raw_status}"
                    + (f" ({err_code})" if err_code else "")
                    if norm is DevJobNormalizedStatus.FAIL
                    else None
                ),
                metrics={"synthetic_legacy": True, "raw_status": job.raw_status},
            )
        )
    return entries


def _compute_bottleneck(spans: list[PipelineTelemetrySpan]) -> BottleneckSummary:
    if not spans:
        return BottleneckSummary(
            slowest_span_id=None,
            slowest_span_name=None,
            slowest_stage_category=None,
            slowest_latency_ms=0,
            category_totals_ms={},
        )
    category_totals: dict[str, int] = {}
    slowest: PipelineTelemetrySpan | None = None
    for sp in spans:
        cat_key = sp.stage_category.value
        category_totals[cat_key] = category_totals.get(cat_key, 0) + max(0, sp.latency_ms)
        if slowest is None or sp.latency_ms > slowest.latency_ms:
            slowest = sp

    assert slowest is not None
    return BottleneckSummary(
        slowest_span_id=slowest.span_id,
        slowest_span_name=slowest.span_name,
        slowest_stage_category=slowest.stage_category.value,
        slowest_latency_ms=max(0, slowest.latency_ms),
        category_totals_ms=category_totals,
    )


def _compute_job_summary_fields(
    job: _RawUnifiedJobRow,
    step_logs: list[JobStepLogEntry],
    spans: list[PipelineTelemetrySpan],
    *,
    now: datetime,
) -> tuple[
    DevJobNormalizedStatus,
    datetime | None,
    int,
    str | None,
    str | None,
    str | None,
    BottleneckSummary,
]:
    norm_status = normalize_job_status(job.raw_status)
    effective_steps = step_logs if step_logs else _synthesize_legacy_step_logs(job)

    started_candidates: list[datetime] = []
    if job.started_at is not None:
        started_candidates.append(_ensure_utc(job.started_at) or job.started_at)
    if effective_steps:
        started_candidates.append(effective_steps[0].timestamp)
    if spans:
        started_candidates.append(spans[0].started_at)
    if not started_candidates:
        started_candidates.append(_ensure_utc(job.created_at) or now)
    effective_started_at = min(started_candidates)

    if job.completed_at is not None:
        wall_ms = _ms_between(effective_started_at, job.completed_at)
    elif norm_status is DevJobNormalizedStatus.RUNNING:
        wall_ms = _ms_between(effective_started_at, now)
    else:
        wall_ms = 0

    span_total_ms = sum(max(0, sp.latency_ms) for sp in spans)
    if wall_ms == 0 and span_total_ms > 0:
        total_latency_ms = span_total_ms
    else:
        total_latency_ms = wall_ms

    failed_steps = [s for s in effective_steps if s.status == "FAIL"]
    last_failed = failed_steps[-1] if failed_steps else None

    # Prefer the specific pipeline step that failed over generic JOB_TERMINAL when both exist
    specific_failed = [s for s in failed_steps if s.step_name != "JOB_TERMINAL"]
    halted_step_entry = specific_failed[-1] if specific_failed else last_failed

    halted_step_name = halted_step_entry.step_name if halted_step_entry is not None else None
    if halted_step_name is None and norm_status is DevJobNormalizedStatus.FAIL:
        stream_hint = job.checkpoint.get("stream_name")
        if stream_hint:
            halted_step_name = f"STREAM_{stream_hint}_PAGE"
        elif job.job_type == "DELETION_JOB":
            halted_step_name = "DELETION_FENCE_EXECUTE"

    error_code = (
        (halted_step_entry.error_code if halted_step_entry else None)
        or (last_failed.error_code if last_failed else None)
        or job.error_code
        or job.sync_run_failure_reason
    )
    if error_code is None and job.failure_summary:
        raw_fc = job.failure_summary.get("error_code") or job.failure_summary.get("reason_code")
        if raw_fc:
            error_code = sanitize_telemetry_text(str(raw_fc), max_length=120)

    error_detail = (
        (halted_step_entry.error_detail if halted_step_entry else None)
        or (last_failed.error_detail if last_failed else None)
    )
    if error_detail is None and norm_status is DevJobNormalizedStatus.FAIL:
        if error_code:
            error_detail = sanitize_telemetry_text(
                f"Job halted with {error_code} (status={job.raw_status})."
            )
        else:
            error_detail = sanitize_telemetry_text(f"Job halted in status={job.raw_status}.")

    bottleneck = _compute_bottleneck(spans)
    return (
        norm_status,
        effective_started_at,
        total_latency_ms,
        halted_step_name,
        error_code,
        error_detail,
        bottleneck,
    )


class PostgresDevTelemetryQueryService:
    """Workspace-scoped PostgreSQL 18 query service for dev troubleshooting & granular progress."""

    def __init__(
        self,
        *,
        api_connection_factory: ConnectionFactory,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._api_connection_factory = api_connection_factory
        self._clock = clock or (lambda: datetime.now(UTC))

    @staticmethod
    def _assert_live_workspace_membership(
        cur: psycopg.Cursor, access: WorkspaceAccessContext
    ) -> None:
        cur.execute(
            """
            SELECT 1
            FROM public.workspace_memberships
            WHERE workspace_id = %s::uuid
              AND user_id = %s::uuid
              AND revoked_at IS NULL
            """,
            (access.workspace_id, access.user_id),
        )
        if cur.fetchone() is None:
            raise WorkspaceMembershipDeniedError(
                "Access to the selected workspace has been revoked."
            )

    def _fetch_unified_jobs(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        exact_job_id: str | None = None,
    ) -> list[_RawUnifiedJobRow]:
        jobs: list[_RawUnifiedJobRow] = []

        # 1. public.jobs (+ sync_runs + source_resources)
        if exact_job_id is not None:
            cur.execute(
                """
                SELECT
                    j.id::text,
                    j.workspace_id::text,
                    j.job_type,
                    j.target_sync_run_id::text,
                    res.name,
                    j.status,
                    j.attempt,
                    j.max_attempts,
                    j.created_at,
                    sr.started_at,
                    j.completed_at,
                    j.updated_at,
                    j.error_code,
                    j.checkpoint,
                    sr.failure_reason_code
                FROM public.jobs j
                LEFT JOIN public.sync_runs sr
                  ON sr.workspace_id = j.workspace_id
                 AND sr.id = j.target_sync_run_id
                LEFT JOIN public.source_resources res
                  ON res.workspace_id = sr.workspace_id
                 AND res.id = sr.source_resource_id
                WHERE j.workspace_id = %s::uuid
                  AND j.id = %s::uuid
                """,
                (workspace_id, exact_job_id),
            )
        else:
            cur.execute(
                """
                SELECT
                    j.id::text,
                    j.workspace_id::text,
                    j.job_type,
                    j.target_sync_run_id::text,
                    res.name,
                    j.status,
                    j.attempt,
                    j.max_attempts,
                    j.created_at,
                    sr.started_at,
                    j.completed_at,
                    j.updated_at,
                    j.error_code,
                    j.checkpoint,
                    sr.failure_reason_code
                FROM public.jobs j
                LEFT JOIN public.sync_runs sr
                  ON sr.workspace_id = j.workspace_id
                 AND sr.id = j.target_sync_run_id
                LEFT JOIN public.source_resources res
                  ON res.workspace_id = sr.workspace_id
                 AND res.id = sr.source_resource_id
                WHERE j.workspace_id = %s::uuid
                ORDER BY j.created_at DESC, j.id DESC
                LIMIT 500
                """,
                (workspace_id,),
            )

        for row in cur.fetchall():
            jobs.append(
                _RawUnifiedJobRow(
                    job_id=str(row[0]),
                    workspace_id=str(row[1]),
                    job_type=str(row[2]),
                    target_sync_run_id=str(row[3]) if row[3] is not None else None,
                    repository_name=str(row[4]) if row[4] is not None else None,
                    raw_status=str(row[5]),
                    attempt=int(row[6]),
                    max_attempts=int(row[7]),
                    created_at=_ensure_utc(row[8]) or datetime.now(UTC),
                    started_at=_ensure_utc(row[9]),
                    completed_at=_ensure_utc(row[10]),
                    updated_at=_ensure_utc(row[11]) or datetime.now(UTC),
                    error_code=str(row[12]) if row[12] is not None else None,
                    checkpoint=sanitize_telemetry_dict(row[13]) if isinstance(row[13], dict) else {},
                    sync_run_failure_reason=str(row[14]) if row[14] is not None else None,
                    failure_summary={},
                )
            )

        # 2. public.deletion_jobs (+ source_resources)
        if exact_job_id is not None:
            cur.execute(
                """
                SELECT
                    dj.id::text,
                    dj.workspace_id::text,
                    res.name,
                    dj.status,
                    dj.requested_at,
                    dj.completed_at,
                    dj.checkpoint,
                    dj.failure_summary
                FROM public.deletion_jobs dj
                LEFT JOIN public.source_resources res
                  ON res.workspace_id = dj.workspace_id
                 AND res.id = dj.source_resource_id
                WHERE dj.workspace_id = %s::uuid
                  AND dj.id = %s::uuid
                """,
                (workspace_id, exact_job_id),
            )
        else:
            cur.execute(
                """
                SELECT
                    dj.id::text,
                    dj.workspace_id::text,
                    res.name,
                    dj.status,
                    dj.requested_at,
                    dj.completed_at,
                    dj.checkpoint,
                    dj.failure_summary
                FROM public.deletion_jobs dj
                LEFT JOIN public.source_resources res
                  ON res.workspace_id = dj.workspace_id
                 AND res.id = dj.source_resource_id
                WHERE dj.workspace_id = %s::uuid
                ORDER BY dj.requested_at DESC, dj.id DESC
                LIMIT 200
                """,
                (workspace_id,),
            )

        for row in cur.fetchall():
            requested_at = _ensure_utc(row[4]) or datetime.now(UTC)
            completed_at = _ensure_utc(row[5])
            failure_summary = sanitize_telemetry_dict(row[7]) if isinstance(row[7], dict) else {}
            err_code: str | None = None
            if failure_summary:
                raw_ec = failure_summary.get("error_code") or failure_summary.get("reason_code")
                if raw_ec:
                    err_code = sanitize_telemetry_text(str(raw_ec), max_length=120)
            jobs.append(
                _RawUnifiedJobRow(
                    job_id=str(row[0]),
                    workspace_id=str(row[1]),
                    job_type="DELETION_JOB",
                    target_sync_run_id=None,
                    repository_name=str(row[2]) if row[2] is not None else None,
                    raw_status=str(row[3]),
                    attempt=1,
                    max_attempts=1,
                    created_at=requested_at,
                    started_at=requested_at,
                    completed_at=completed_at,
                    updated_at=completed_at or requested_at,
                    error_code=err_code,
                    checkpoint=sanitize_telemetry_dict(row[6]) if isinstance(row[6], dict) else {},
                    sync_run_failure_reason=None,
                    failure_summary=failure_summary,
                )
            )

        jobs.sort(key=lambda j: (j.created_at, j.job_id), reverse=True)
        return jobs

    def _fetch_audit_events_by_job(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        job_ids: list[str],
    ) -> dict[str, list[tuple[str, str, dict[str, Any], datetime]]]:
        if not job_ids:
            return {}
        cur.execute(
            """
            SELECT
                id::text,
                target_id::text,
                action,
                redacted_metadata,
                created_at
            FROM public.audit_events
            WHERE workspace_id = %s::uuid
              AND target_type = %s
              AND target_id = ANY(%s::uuid[])
              AND action IN (%s, %s)
            ORDER BY created_at ASC, id ASC
            """,
            (
                workspace_id,
                TARGET_TYPE_JOB,
                job_ids,
                ACTION_JOB_STEP_LOG,
                ACTION_PIPELINE_TELEMETRY_SPAN,
            ),
        )
        grouped: dict[str, list[tuple[str, str, dict[str, Any], datetime]]] = {}
        for ev_id, target_id, action, meta, created_at in cur.fetchall():
            grouped.setdefault(str(target_id), []).append(
                (str(ev_id), str(action), dict(meta or {}), created_at)
            )
        return grouped

    def list_dev_jobs(
        self,
        access: WorkspaceAccessContext,
        *,
        job_id: str | None = None,
        status: str = "ALL",
        from_ts: datetime | None = None,
        to_ts: datetime | None = None,
        q: str | None = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        """List workspace jobs (sync + deletion) with structured telemetry summaries."""
        now = self._clock()
        eff_limit = max(1, min(100, int(limit)))
        status_filter = (status or "ALL").strip().upper()
        job_id_filter = (job_id or "").strip().lower()
        q_filter = (q or "").strip().lower()
        from_utc = _ensure_utc(from_ts)
        to_utc = _ensure_utc(to_ts)

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                cur.execute("SELECT set_config('transaction_read_only', 'on', true)")
                self._assert_live_workspace_membership(cur, access)
                raw_jobs = self._fetch_unified_jobs(cur, workspace_id=access.workspace_id)
                pre_filtered: list[_RawUnifiedJob] = []
                for job in raw_jobs:
                    if from_utc is not None and job.created_at < from_utc:
                        continue
                    if to_utc is not None and job.created_at > to_utc:
                        continue
                    if job_id_filter and job_id_filter not in job.job_id.lower():
                        continue
                    pre_filtered.append(job)

                # When no audit-dependent filter (status/q) is active, slice to eff_limit
                # BEFORE loading audit_events (avoids fetching spans for 700 jobs to return 50).
                pre_total_count: int | None = None
                if status_filter == "ALL" and not q_filter:
                    pre_total_count = len(pre_filtered)
                    jobs_for_audit = pre_filtered[:eff_limit]
                else:
                    jobs_for_audit = pre_filtered

                events_by_job = self._fetch_audit_events_by_job(
                    cur,
                    workspace_id=access.workspace_id,
                    job_ids=[j.job_id for j in jobs_for_audit],
                )

        summaries: list[DevJobSummary] = []
        for job in jobs_for_audit:
            step_logs, spans = _parse_audit_events(
                job.job_id,
                events_by_job.get(job.job_id, []),
                job_started_at=job.started_at or job.created_at,
            )
            effective_steps = step_logs if step_logs else _synthesize_legacy_step_logs(job)
            (
                norm_status,
                effective_started_at,
                total_latency_ms,
                halted_step_name,
                error_code,
                error_detail,
                bottleneck,
            ) = _compute_job_summary_fields(job, step_logs, spans, now=now)

            if status_filter != "ALL" and norm_status.value != status_filter:
                continue

            if q_filter:
                haystack = " ".join(
                    part
                    for part in (
                        job.job_id,
                        job.job_type,
                        error_code or "",
                        job.repository_name or "",
                        halted_step_name or "",
                    )
                    if part
                ).lower()
                if q_filter not in haystack:
                    continue

            slowest_stage_name = (
                f"{bottleneck.slowest_stage_category}:{bottleneck.slowest_span_name}"
                if bottleneck.slowest_stage_category and bottleneck.slowest_span_name
                else None
            )
            failed_step_count = sum(1 for s in effective_steps if s.status == "FAIL")

            summaries.append(
                DevJobSummary(
                    job_id=job.job_id,
                    workspace_id=job.workspace_id,
                    job_type=job.job_type,
                    target_sync_run_id=job.target_sync_run_id,
                    repository_name=job.repository_name,
                    status=norm_status,
                    raw_status=job.raw_status,
                    attempt=job.attempt,
                    max_attempts=job.max_attempts,
                    started_at=effective_started_at,
                    completed_at=job.completed_at,
                    updated_at=job.updated_at,
                    total_latency_ms=total_latency_ms,
                    halted_step_name=halted_step_name,
                    error_code=error_code,
                    error_detail=error_detail,
                    step_count=len(effective_steps),
                    failed_step_count=failed_step_count,
                    span_count=len(spans),
                    slowest_stage_name=slowest_stage_name,
                    slowest_stage_latency_ms=bottleneck.slowest_latency_ms,
                )
            )

        total_count = pre_total_count if pre_total_count is not None else len(summaries)
        paged = summaries[:eff_limit]
        return {
            "items": [item.to_dict() for item in paged],
            "total_count": total_count,
            "generated_at": format_utc_iso(now),
        }

    def get_dev_job_detail(
        self,
        access: WorkspaceAccessContext,
        *,
        job_id: str,
    ) -> DevJobDetail:
        """Return full step logs, Waterfall spans, and bottleneck summary for a single job."""
        job_uuid = _parse_uuid_or_none(job_id)
        if job_uuid is None:
            raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND")

        now = self._clock()
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                cur.execute("SET TRANSACTION READ ONLY")
                self._assert_live_workspace_membership(cur, access)
                matched = self._fetch_unified_jobs(
                    cur,
                    workspace_id=access.workspace_id,
                    exact_job_id=job_uuid,
                )
                if not matched:
                    raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND")
                job = matched[0]
                events_by_job = self._fetch_audit_events_by_job(
                    cur,
                    workspace_id=access.workspace_id,
                    job_ids=[job.job_id],
                )

        step_logs, spans = _parse_audit_events(
            job.job_id,
            events_by_job.get(job.job_id, []),
            job_started_at=job.started_at or job.created_at,
        )
        effective_steps = step_logs if step_logs else _synthesize_legacy_step_logs(job)
        (
            norm_status,
            effective_started_at,
            total_latency_ms,
            halted_step_name,
            error_code,
            error_detail,
            bottleneck,
        ) = _compute_job_summary_fields(job, step_logs, spans, now=now)

        return DevJobDetail(
            job_id=job.job_id,
            workspace_id=job.workspace_id,
            job_type=job.job_type,
            target_sync_run_id=job.target_sync_run_id,
            repository_name=job.repository_name,
            status=norm_status,
            raw_status=job.raw_status,
            attempt=job.attempt,
            max_attempts=job.max_attempts,
            started_at=effective_started_at,
            completed_at=job.completed_at,
            updated_at=job.updated_at,
            total_latency_ms=total_latency_ms,
            halted_step_name=halted_step_name,
            error_code=error_code,
            error_detail=error_detail,
            checkpoint=job.checkpoint,
            step_logs=tuple(effective_steps),
            spans=tuple(spans),
            bottleneck_summary=bottleneck,
        )

    def get_sync_run_progress(
        self,
        access: WorkspaceAccessContext,
        *,
        sync_run_id: str,
    ) -> SyncRunGranularProgress:
        """Compute granular real-time progress & per-stage breakdown for a SyncRun."""
        run_uuid = _parse_uuid_or_none(sync_run_id)
        if run_uuid is None:
            raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND")

        now = self._clock()
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                cur.execute("SET TRANSACTION READ ONLY")
                self._assert_live_workspace_membership(cur, access)

                cur.execute(
                    """
                    SELECT
                        sr.id::text,
                        sr.source_resource_id::text,
                        sr.status,
                        sr.processing_status,
                        sr.import_ready,
                        sr.failure_reason_code,
                        sr.plan_spec,
                        sr.started_at,
                        sr.created_at,
                        sr.updated_at,
                        sr.last_terminal_transition_at,
                        res.status
                    FROM public.sync_runs sr
                    JOIN public.source_resources res
                      ON res.workspace_id = sr.workspace_id
                     AND res.id = sr.source_resource_id
                    WHERE sr.workspace_id = %s::uuid
                      AND sr.id = %s::uuid
                    """,
                    (access.workspace_id, run_uuid),
                )
                run_row = cur.fetchone()
                if run_row is None:
                    raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND")

                resource_id = str(run_row[1])
                res_status = str(run_row[11])
                if res_status == "DELETED" or is_deletion_fence_active(
                    cur, access.workspace_id, resource_id
                ):
                    raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND")

                run_status = str(run_row[2])
                processing_status = str(run_row[3])
                import_ready = bool(run_row[4])
                failure_reason_code = str(run_row[5]) if run_row[5] is not None else None
                plan_spec = dict(run_row[6] or {})
                started_at = _ensure_utc(run_row[7])
                created_at = _ensure_utc(run_row[8]) or now
                updated_at = _ensure_utc(run_row[9]) or now
                last_terminal_at = _ensure_utc(run_row[10])

                # Load stream checkpoints
                cur.execute(
                    """
                    SELECT
                        stream_name,
                        stream_status,
                        last_committed_page,
                        unresolved_failures,
                        checkpoint_version,
                        cursor_metadata
                    FROM public.sync_checkpoints
                    WHERE workspace_id = %s::uuid
                      AND sync_run_id = %s::uuid
                    """,
                    (access.workspace_id, run_uuid),
                )
                checkpoints: dict[str, dict[str, Any]] = {}
                for cp_row in cur.fetchall():
                    checkpoints[str(cp_row[0])] = {
                        "stream_status": str(cp_row[1]),
                        "last_committed_page": int(cp_row[2]) if cp_row[2] is not None else 0,
                        "unresolved_failures": int(cp_row[3]) if cp_row[3] is not None else 0,
                        "checkpoint_version": int(cp_row[4]),
                        "cursor_metadata": dict(cp_row[5] or {}),
                    }

                # Load latest job for this sync_run
                cur.execute(
                    """
                    SELECT id::text, status, checkpoint, error_code, completed_at
                    FROM public.jobs
                    WHERE workspace_id = %s::uuid
                      AND target_sync_run_id = %s::uuid
                    ORDER BY created_at DESC
                    LIMIT 1
                    """,
                    (access.workspace_id, run_uuid),
                )
                job_row = cur.fetchone()
                latest_job_id = str(job_row[0]) if job_row is not None else None
                latest_job_status = str(job_row[1]) if job_row is not None else None
                latest_job_checkpoint = (
                    dict(job_row[2] or {}) if job_row is not None and isinstance(job_row[2], dict) else {}
                )
                latest_job_completed_at = _ensure_utc(job_row[4]) if job_row is not None else None

                step_logs: list[JobStepLogEntry] = []
                if latest_job_id is not None:
                    events_by_job = self._fetch_audit_events_by_job(
                        cur,
                        workspace_id=access.workspace_id,
                        job_ids=[latest_job_id],
                    )
                    step_logs, _ = _parse_audit_events(
                        latest_job_id,
                        events_by_job.get(latest_job_id, []),
                        job_started_at=started_at or created_at,
                    )

        return _build_granular_progress(
            sync_run_id=run_uuid,
            run_status=run_status,
            processing_status=processing_status,
            import_ready=import_ready,
            failure_reason_code=failure_reason_code,
            plan_spec=plan_spec,
            checkpoints=checkpoints,
            job_status=latest_job_status,
            job_checkpoint=latest_job_checkpoint,
            step_logs=step_logs,
            started_at=started_at,
            created_at=created_at,
            updated_at=updated_at,
            completed_at=(
                last_terminal_at
                if run_status in ("SUCCESS", "PARTIAL", "PARTIAL_WITH_LIMIT", "FAILED", "CANCELED")
                else latest_job_completed_at
            ),
            now=now,
        )


def _stream_stage_progress(
    *,
    primary_cp: dict[str, Any] | None,
    secondary_cp: dict[str, Any] | None,
    primary_stream_names: tuple[str, ...],
    job_checkpoint: dict[str, Any],
    is_run_failed: bool,
    failed_step_names: set[str],
    run_success: bool,
    preflight_done: bool,
    ready_to_start: bool,
    in_progress_fallback_detail: str,
) -> tuple[str, int, int, int, str]:
    """Compute ``(status, percent, completed_units, estimated_total_units, detail)`` for a stream pair."""
    p_pages = int(primary_cp["last_committed_page"]) if primary_cp else 0
    s_pages = int(secondary_cp["last_committed_page"]) if secondary_cp else 0
    total_pages = p_pages + s_pages

    if run_success:
        units = max(1, total_pages)
        return ("completed", 100, units, units, f"{units}페이지 수집 완료")

    p_done = primary_cp is not None and primary_cp["stream_status"] == "SUCCESS"
    s_done = secondary_cp is not None and secondary_cp["stream_status"] == "SUCCESS"

    if p_done and s_done:
        units = max(1, total_pages)
        return ("completed", 100, units, units, f"{units}페이지 수집 완료")

    # Check if this stage failed
    cp_failed = (
        (primary_cp is not None and primary_cp["stream_status"] in ("PARTIAL", "PARTIAL_WITH_LIMIT", "FAILED", "CANCELED"))
        or (secondary_cp is not None and secondary_cp["stream_status"] in ("PARTIAL", "PARTIAL_WITH_LIMIT", "FAILED", "CANCELED"))
    )
    step_failed_here = any(
        any(sn in step_name for sn in primary_stream_names) for step_name in failed_step_names
    )
    if is_run_failed and (cp_failed or step_failed_here):
        est_total = max(1, total_pages + 1)
        pct = min(95, int(round((total_pages * 100.0) / est_total))) if total_pages > 0 else 0
        return ("failed", pct, total_pages, est_total, f"{total_pages}페이지 이후 중단")

    active_stream = str(job_checkpoint.get("stream_name") or "").upper()
    has_any_cp = primary_cp is not None or secondary_cp is not None
    if has_any_cp or active_stream in primary_stream_names:
        est_hint = job_checkpoint.get("estimated_total_pages")
        if p_done and not s_done:
            sec_meta = (
                secondary_cp.get("cursor_metadata")
                if secondary_cp and isinstance(secondary_cp.get("cursor_metadata"), dict)
                else {}
            )
            pri_meta = (
                primary_cp.get("cursor_metadata")
                if primary_cp and isinstance(primary_cp.get("cursor_metadata"), dict)
                else {}
            )
            pr_next = sec_meta.get("pr_review_next") if isinstance(sec_meta, dict) else None
            cues_list = pri_meta.get("merged_pr_cues") if isinstance(pri_meta, dict) else None
            total_prs = (
                int(pr_next["total_prs"])
                if isinstance(pr_next, dict) and isinstance(pr_next.get("total_prs"), int) and pr_next["total_prs"] > 0
                else (len(cues_list) if isinstance(cues_list, list) and len(cues_list) > 0 else 0)
            )
            if isinstance(pr_next, dict) and isinstance(pr_next.get("pr_idx"), int) and total_prs > 0:
                pr_done_cnt = min(total_prs, max(0, int(pr_next["pr_idx"])))
                pct = min(95, max(50, 50 + int(round((pr_done_cnt * 45.0) / total_prs))))
                return (
                    "in_progress",
                    pct,
                    pr_done_cnt,
                    total_prs,
                    f"PR 리뷰·코멘트 수집 중 ({pr_done_cnt}/{total_prs}건)",
                )
            completed_units = max(1, p_pages + s_pages)
            est_total = max(completed_units + 1, p_pages * 2)
            pct = min(95, max(50, int(round((completed_units * 100.0) / est_total))))
            return ("in_progress", pct, completed_units, est_total, f"{completed_units}페이지 처리 중")
        completed_units = total_pages
        est_total = max(
            completed_units + 1,
            int(est_hint) if isinstance(est_hint, int) and est_hint > 0 else completed_units + 1,
        )
        pct = min(95, max(15, int(round((completed_units * 100.0) / est_total)))) if completed_units > 0 else 15
        detail = f"{completed_units}페이지 처리 중" if completed_units > 0 else in_progress_fallback_detail
        return ("in_progress", pct, completed_units, est_total, detail)

    if preflight_done and ready_to_start and not is_run_failed:
        return ("in_progress", 10, 0, 1, in_progress_fallback_detail)

    return ("pending", 0, 0, 1, "대기 중")


def _build_granular_progress(
    *,
    sync_run_id: str,
    run_status: str,
    processing_status: str,
    import_ready: bool,
    failure_reason_code: str | None,
    plan_spec: dict[str, Any],
    checkpoints: dict[str, dict[str, Any]],
    job_status: str | None,
    job_checkpoint: dict[str, Any],
    step_logs: list[JobStepLogEntry],
    started_at: datetime | None,
    created_at: datetime,
    updated_at: datetime,
    completed_at: datetime | None,
    now: datetime,
) -> SyncRunGranularProgress:
    is_pending = run_status == "PENDING"
    is_success = run_status == "SUCCESS"
    is_failed = run_status in ("FAILED", "PARTIAL", "PARTIAL_WITH_LIMIT", "CANCELED")

    succeeded_steps = {s.step_name for s in step_logs if s.status == "SUCCESS"}
    failed_steps = {s.step_name for s in step_logs if s.status == "FAIL"}

    if is_pending and not checkpoints and "PREFLIGHT_VISIBILITY_CHECK" not in succeeded_steps:
        stages = (
            SyncRunStageProgress("preflight_check", "저장소 접근 및 공개 상태 확인", "pending", 0, 0, 1, "대기 중"),
            SyncRunStageProgress("commits_collect", "커밋 이력 수집 및 정규화", "pending", 0, 0, 1, "대기 중"),
            SyncRunStageProgress("pull_requests_collect", "Pull Request 활동 분석", "pending", 0, 0, 1, "대기 중"),
            SyncRunStageProgress("event_candidates_build", "경력 이벤트 후보 구성", "pending", 0, 0, 1, "대기 중"),
            SyncRunStageProgress("derived_units_index", "근거 연결 및 검색 색인 준비", "pending", 0, 0, 1, "대기 중"),
        )
        return SyncRunGranularProgress(
            sync_run_id=sync_run_id,
            status=run_status,
            processing_status=processing_status,
            overall_percent=0,
            current_stage_key=stages[0].key,
            current_stage_label=stages[0].label,
            current_stage_percent=0,
            started_at=started_at,
            updated_at=updated_at,
            completed_at=None,
            elapsed_ms=_ms_between(started_at or created_at, now) if started_at else 0,
            stages=stages,
        )

    # 1. preflight_check
    preflight_done = (
        is_success
        or "start_head_sha" in plan_spec
        or "PREFLIGHT_VISIBILITY_CHECK" in succeeded_steps
        or bool(checkpoints)
    )
    if preflight_done:
        preflight_stage = SyncRunStageProgress(
            "preflight_check", "저장소 접근 및 공개 상태 확인", "completed", 100, 1, 1, "확인 완료"
        )
    elif is_failed:
        preflight_stage = SyncRunStageProgress(
            "preflight_check",
            "저장소 접근 및 공개 상태 확인",
            "failed",
            0,
            0,
            1,
            failure_reason_code or "사전 검증 실패",
        )
    else:
        preflight_stage = SyncRunStageProgress(
            "preflight_check", "저장소 접근 및 공개 상태 확인", "in_progress", 50, 0, 1, "저장소 상태 확인 중"
        )

    # 2 & 3. pull_requests_collect (PRS + PR_REVIEWS) & commits_collect (DEFAULT_BRANCH_COMMITS + COMMIT_PR_ASSOCIATIONS)
    prs_cp = checkpoints.get("PRS")
    reviews_cp = checkpoints.get("PR_REVIEWS")
    commits_cp = checkpoints.get("DEFAULT_BRANCH_COMMITS")
    assoc_cp = checkpoints.get("COMMIT_PR_ASSOCIATIONS")

    prs_done = is_success or (
        prs_cp is not None
        and prs_cp["stream_status"] == "SUCCESS"
        and reviews_cp is not None
        and reviews_cp["stream_status"] == "SUCCESS"
    )
    commits_done = is_success or (
        commits_cp is not None
        and commits_cp["stream_status"] == "SUCCESS"
        and assoc_cp is not None
        and assoc_cp["stream_status"] == "SUCCESS"
    )

    pr_status, pr_pct, pr_done_u, pr_est_u, pr_detail = _stream_stage_progress(
        primary_cp=prs_cp,
        secondary_cp=reviews_cp,
        primary_stream_names=("PRS", "PR_REVIEWS"),
        job_checkpoint=job_checkpoint,
        is_run_failed=is_failed,
        failed_step_names=failed_steps,
        run_success=is_success,
        preflight_done=preflight_done,
        ready_to_start=preflight_done,
        in_progress_fallback_detail="Pull Request 조회 중",
    )
    prs_stage = SyncRunStageProgress(
        "pull_requests_collect",
        "Pull Request 활동 분석",
        pr_status,
        pr_pct,
        pr_done_u,
        pr_est_u,
        pr_detail,
    )

    c_status, c_pct, c_done_u, c_est_u, c_detail = _stream_stage_progress(
        primary_cp=commits_cp,
        secondary_cp=assoc_cp,
        primary_stream_names=("DEFAULT_BRANCH_COMMITS", "COMMIT_PR_ASSOCIATIONS", "COMMITS"),
        job_checkpoint=job_checkpoint,
        is_run_failed=is_failed,
        failed_step_names=failed_steps,
        run_success=is_success,
        preflight_done=preflight_done,
        ready_to_start=prs_done,
        in_progress_fallback_detail="커밋 이력 수집 중",
    )
    commits_stage = SyncRunStageProgress(
        "commits_collect",
        "커밋 이력 수집 및 정규화",
        c_status,
        c_pct,
        c_done_u,
        c_est_u,
        c_detail,
    )

    # 4. event_candidates_build
    event_build_done = (
        "EVENT_CANDIDATE_BUILD" in succeeded_steps
        or (
            is_success
            and (
                processing_status in ("RUNNING", "COMPLETE", "BLOCKED_SOURCE", "BLOCKED_POLICY")
                or job_status == "SUCCEEDED"
            )
        )
    )
    if event_build_done:
        event_stage = SyncRunStageProgress(
            "event_candidates_build", "경력 이벤트 후보 구성", "completed", 100, 1, 1, "후보 구성 완료"
        )
    elif is_failed and (
        "IMPORT_READY_SEAL" in failed_steps
        or "EVENT_CANDIDATE_BUILD" in failed_steps
        or (prs_done and commits_done)
    ):
        event_stage = SyncRunStageProgress(
            "event_candidates_build",
            "경력 이벤트 후보 구성",
            "failed",
            0,
            0,
            1,
            failure_reason_code or "이벤트 구성 중단",
        )
    elif is_success or (prs_done and commits_done and not is_failed):
        event_stage = SyncRunStageProgress(
            "event_candidates_build", "경력 이벤트 후보 구성", "in_progress", 50, 0, 1, "경력 이벤트 후보 생성 중"
        )
    else:
        event_stage = SyncRunStageProgress(
            "event_candidates_build", "경력 이벤트 후보 구성", "pending", 0, 0, 1, "대기 중"
        )

    # 5. derived_units_index
    derived_step = next(
        (s for s in reversed(step_logs) if s.step_name == "DERIVED_UNIT_INGESTION"), None
    )
    revs_processed = (
        int(derived_step.metrics.get("revisions_processed", 0))
        if derived_step and isinstance(derived_step.metrics.get("revisions_processed"), int)
        else 0
    )
    if is_success and processing_status == "COMPLETE":
        units = max(1, revs_processed)
        derived_stage = SyncRunStageProgress(
            "derived_units_index",
            "근거 연결 및 검색 색인 준비",
            "completed",
            100,
            units,
            units,
            "색인 준비 완료",
        )
    elif is_success and processing_status in ("BLOCKED_SOURCE", "BLOCKED_POLICY", "FAILED"):
        derived_stage = SyncRunStageProgress(
            "derived_units_index",
            "근거 연결 및 검색 색인 준비",
            "failed",
            0,
            revs_processed,
            max(1, revs_processed + 1),
            f"처리 중단 ({processing_status})",
        )
    elif is_success and processing_status == "RUNNING":
        derived_stage = SyncRunStageProgress(
            "derived_units_index",
            "근거 연결 및 검색 색인 준비",
            "in_progress",
            50,
            revs_processed,
            max(1, revs_processed + 1),
            "근거 단위 분석 및 색인 중",
        )
    elif is_success and import_ready and event_build_done:
        derived_stage = SyncRunStageProgress(
            "derived_units_index",
            "근거 연결 및 검색 색인 준비",
            "pending",
            0,
            0,
            1,
            "근거 연결 대기 중",
        )
    else:
        derived_stage = SyncRunStageProgress(
            "derived_units_index", "근거 연결 및 검색 색인 준비", "pending", 0, 0, 1, "대기 중"
        )

    stages = (
        preflight_stage,
        commits_stage,
        prs_stage,
        event_stage,
        derived_stage,
    )

    if is_success and processing_status == "COMPLETE":
        overall_percent = 100
    else:
        weighted = sum(stage.percent * _STAGE_WEIGHTS[stage.key] for stage in stages)
        overall_percent = max(0, min(100, int(round(weighted))))

    current_stage = (
        next((s for s in stages if s.status == "in_progress"), None)
        or next((s for s in stages if s.status == "failed"), None)
        or next((s for s in reversed(stages) if s.status == "completed"), None)
        or stages[0]
    )

    effective_completed_at = (
        completed_at
        if (is_failed or (is_success and processing_status in ("COMPLETE", "BLOCKED_SOURCE", "BLOCKED_POLICY", "FAILED")))
        else None
    )
    elapsed_end = effective_completed_at or now
    elapsed_ms = _ms_between(started_at or created_at, elapsed_end)

    return SyncRunGranularProgress(
        sync_run_id=sync_run_id,
        status=run_status,
        processing_status=processing_status,
        overall_percent=overall_percent,
        current_stage_key=current_stage.key,
        current_stage_label=current_stage.label,
        current_stage_percent=current_stage.percent,
        started_at=started_at,
        updated_at=updated_at,
        completed_at=effective_completed_at,
        elapsed_ms=elapsed_ms,
        stages=stages,
    )


__all__ = [
    "PostgresDevTelemetryQueryService",
]
