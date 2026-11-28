"""Context-scoped structured step logger & latency span recorder persisting to ``public.audit_events``.

Design guarantees:
- Writes each ``JOB_STEP_LOG`` and ``PIPELINE_TELEMETRY_SPAN`` in its own short,
  isolated transaction bound via ``bind_worker_workspace_context`` (or ``workspace_scoped_transaction``
  for API-role writes), so failure diagnostics survive pipeline transaction rollbacks.
- Strictly defensive: telemetry persistence failures are logged (redacted) and NEVER
  mask or override pipeline exceptions (e.g. ``StaleJobLeaseError``, ``DeletionFenceActiveError``,
  fault-harness injections).
- Never holds a connection concurrently with another connection from the same pool:
  always called outside the primary DB transaction.
"""

from __future__ import annotations

import contextvars
import json
import logging
import threading
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from contextlib import AbstractContextManager, contextmanager
from datetime import UTC, datetime
from typing import Any

import psycopg

from career_memory_api.auth.postgres_guard import workspace_scoped_transaction
from career_memory_api.auth.redaction import redact_text
from career_memory_api.authz import WorkspaceAccessContext
from career_memory_api.jobs.models import AuditActorType
from career_memory_api.jobs.postgres_runtime import bind_worker_workspace_context
from career_memory_api.telemetry.models import (
    ACTION_JOB_STEP_LOG,
    ACTION_PIPELINE_TELEMETRY_SPAN,
    TARGET_TYPE_JOB,
    StageCategory,
    format_utc_iso,
    sanitize_telemetry_dict,
    sanitize_telemetry_text,
)

logger = logging.getLogger(__name__)

ConnectionFactory = Callable[[], AbstractContextManager[psycopg.Connection]]

_CURRENT_TELEMETRY_RECORDER: contextvars.ContextVar[JobTelemetryRecorder | None] = (
    contextvars.ContextVar("career_memory_telemetry_recorder", default=None)
)


def _normalize_uuid(value: str, field_name: str) -> str:
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError, AttributeError) as exc:
        raise ValueError(f"{field_name} must be a valid UUID.") from exc


class PostgresTelemetryStore:
    """Append-only writer persisting structured step logs & latency spans to ``public.audit_events``."""

    def __init__(self, *, connection_factory: ConnectionFactory) -> None:
        self._connection_factory = connection_factory

    def write_job_event(
        self,
        *,
        workspace_id: str,
        job_id: str,
        action: str,
        redacted_metadata: Mapping[str, Any],
        created_at: datetime,
        actor_type: AuditActorType = AuditActorType.WORKER,
        actor_id: str | None = None,
        access: WorkspaceAccessContext | None = None,
    ) -> str | None:
        """Persist a single sanitized telemetry row into ``public.audit_events`` defensively."""
        try:
            ws_uuid = _normalize_uuid(workspace_id, "workspace_id")
            job_uuid = _normalize_uuid(job_id, "job_id")
            actor_uuid = _normalize_uuid(actor_id, "actor_id") if actor_id else None
            sanitized = sanitize_telemetry_dict(redacted_metadata)
            event_id = str(uuid.uuid4())
            ts = created_at.replace(tzinfo=UTC) if created_at.tzinfo is None else created_at.astimezone(UTC)

            with self._connection_factory() as conn:
                if access is not None:
                    with workspace_scoped_transaction(conn, access) as cur:
                        cur.execute(
                            """
                            INSERT INTO public.audit_events (
                                id, workspace_id, actor_type, actor_id,
                                action, target_type, target_id, redacted_metadata, created_at
                            )
                            VALUES (
                                %s::uuid, %s::uuid, %s, %s::uuid,
                                %s, %s, %s::uuid, %s::jsonb, %s
                            )
                            """,
                            (
                                event_id,
                                ws_uuid,
                                actor_type.value,
                                actor_uuid,
                                action,
                                TARGET_TYPE_JOB,
                                job_uuid,
                                json.dumps(sanitized, sort_keys=True),
                                ts,
                            ),
                        )
                else:
                    with conn.transaction():
                        with conn.cursor() as cur:
                            bind_worker_workspace_context(cur, ws_uuid)
                            cur.execute(
                                """
                                INSERT INTO public.audit_events (
                                    id, workspace_id, actor_type, actor_id,
                                    action, target_type, target_id, redacted_metadata, created_at
                                )
                                VALUES (
                                    %s::uuid, %s::uuid, %s, %s::uuid,
                                    %s, %s, %s::uuid, %s::jsonb, %s
                                )
                                """,
                                (
                                    event_id,
                                    ws_uuid,
                                    actor_type.value,
                                    actor_uuid,
                                    action,
                                    TARGET_TYPE_JOB,
                                    job_uuid,
                                    json.dumps(sanitized, sort_keys=True),
                                    ts,
                                ),
                            )
            return event_id
        except Exception as exc:  # noqa: BLE001
            logger.debug(
                "Telemetry audit_events write skipped for job=%s action=%s: %s",
                job_id,
                action,
                redact_text(str(exc)),
            )
            return None


class JobTelemetryRecorder:
    """Per-job telemetry recorder tracking step order, span hints, and defensive persistence."""

    def __init__(
        self,
        *,
        store: PostgresTelemetryStore | None,
        workspace_id: str,
        job_id: str,
        actor_type: AuditActorType = AuditActorType.WORKER,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._store = store
        self.workspace_id = workspace_id
        self.job_id = job_id
        self._actor_type = actor_type
        self._clock = clock or (lambda: datetime.now(UTC))
        self._lock = threading.Lock()
        self._step_order = 0
        self._span_counts: dict[StageCategory, int] = {}
        self._span_hint_stack: list[dict[str, Any]] = []
        self._suppress_wire_spans = 0

    @property
    def suppress_wire_spans(self) -> bool:
        with self._lock:
            return self._suppress_wire_spans > 0

    def span_count_for(self, category: StageCategory) -> int:
        with self._lock:
            return self._span_counts.get(category, 0)

    def current_span_hints(self) -> dict[str, Any]:
        merged: dict[str, Any] = {}
        with self._lock:
            for layer in self._span_hint_stack:
                merged.update(layer)
        return merged

    @contextmanager
    def span_context(
        self,
        *,
        span_name: str | None = None,
        stream_name: str | None = None,
        page_number: int | None = None,
        extra: Mapping[str, Any] | None = None,
    ) -> Iterator[None]:
        """Attach metadata hints to inner spans (e.g., ``SafeGitHubHttpTransport`` wire spans)."""
        hints: dict[str, Any] = {}
        if span_name is not None:
            hints["span_name"] = span_name
        if stream_name is not None:
            hints["stream_name"] = stream_name
        if page_number is not None:
            hints["page_number"] = page_number
        if extra:
            hints.update(extra)
        with self._lock:
            self._span_hint_stack.append(hints)
        try:
            yield
        finally:
            with self._lock:
                if self._span_hint_stack:
                    self._span_hint_stack.pop()

    @contextmanager
    def wire_spans_suppressed(self) -> Iterator[None]:
        """Temporarily suppress per-request wire spans (e.g., for bulk derived-unit aggregation)."""
        with self._lock:
            self._suppress_wire_spans += 1
        try:
            yield
        finally:
            with self._lock:
                self._suppress_wire_spans = max(0, self._suppress_wire_spans - 1)

    def record_step_log(
        self,
        *,
        step_name: str,
        status: str,
        progress_percent: int | None = None,
        stage_progress_percent: int | None = None,
        error_code: str | None = None,
        error_detail: str | None = None,
        metrics: Mapping[str, Any] | None = None,
        timestamp: datetime | None = None,
    ) -> str | None:
        """Persist one ``JOB_STEP_LOG`` JSON record into ``public.audit_events``."""
        with self._lock:
            self._step_order += 1
            order = self._step_order

        ts = timestamp or self._clock()
        norm_status = "FAIL" if str(status).strip().upper() == "FAIL" else "SUCCESS"
        clean_error_code = sanitize_telemetry_text(error_code, max_length=120) if error_code else None
        clean_error_detail = sanitize_telemetry_text(error_detail) if error_detail else None
        clean_metrics = sanitize_telemetry_dict(metrics) if metrics else {}

        metadata: dict[str, Any] = {
            "job_id": self.job_id,
            "timestamp": format_utc_iso(ts),
            "step_name": str(step_name).strip() or "UNKNOWN_STEP",
            "step_order": order,
            "status": norm_status,
            "progress_percent": (
                max(0, min(100, int(progress_percent))) if progress_percent is not None else None
            ),
            "stage_progress_percent": (
                max(0, min(100, int(stage_progress_percent)))
                if stage_progress_percent is not None
                else None
            ),
            "error_code": clean_error_code,
            "error_detail": clean_error_detail,
            "metrics": clean_metrics,
        }

        if self._store is None:
            return None
        return self._store.write_job_event(
            workspace_id=self.workspace_id,
            job_id=self.job_id,
            action=ACTION_JOB_STEP_LOG,
            redacted_metadata=metadata,
            created_at=ts,
            actor_type=self._actor_type,
        )

    def record_span(
        self,
        *,
        stage_category: StageCategory,
        span_name: str,
        started_at: datetime,
        ended_at: datetime,
        latency_ms: int | None = None,
        status: str = "SUCCESS",
        error_code: str | None = None,
        attributes: Mapping[str, Any] | None = None,
    ) -> str | None:
        """Persist one ``PIPELINE_TELEMETRY_SPAN`` JSON record into ``public.audit_events``."""
        with self._lock:
            self._span_counts[stage_category] = self._span_counts.get(stage_category, 0) + 1

        if latency_ms is None:
            diff_ms = int(round((ended_at - started_at).total_seconds() * 1000.0))
            eff_latency_ms = max(0, diff_ms)
        else:
            eff_latency_ms = max(0, int(latency_ms))

        norm_status = "FAIL" if str(status).strip().upper() == "FAIL" else "SUCCESS"
        clean_error_code = sanitize_telemetry_text(error_code, max_length=120) if error_code else None
        clean_attrs = sanitize_telemetry_dict(attributes) if attributes else {}

        metadata: dict[str, Any] = {
            "job_id": self.job_id,
            "stage_category": stage_category.value,
            "span_name": str(span_name).strip() or f"{stage_category.value.lower()}.span",
            "started_at": format_utc_iso(started_at),
            "ended_at": format_utc_iso(ended_at),
            "latency_ms": eff_latency_ms,
            "status": norm_status,
            "error_code": clean_error_code,
            "attributes": clean_attrs,
        }

        if self._store is None:
            return None
        return self._store.write_job_event(
            workspace_id=self.workspace_id,
            job_id=self.job_id,
            action=ACTION_PIPELINE_TELEMETRY_SPAN,
            redacted_metadata=metadata,
            created_at=ended_at,
            actor_type=self._actor_type,
        )

    @contextmanager
    def measure_span(
        self,
        stage_category: StageCategory,
        span_name: str,
        *,
        attributes: Mapping[str, Any] | None = None,
    ) -> Iterator[dict[str, Any]]:
        """Context manager measuring wall + monotonic duration and recording a telemetry span."""
        started_at = self._clock()
        t0 = time.perf_counter()
        mutable_attrs: dict[str, Any] = dict(attributes or {})
        status = "SUCCESS"
        error_code: str | None = None
        try:
            yield mutable_attrs
        except Exception as exc:
            status = "FAIL"
            raw_code = getattr(exc, "code", None)
            if raw_code is not None and hasattr(raw_code, "value"):
                error_code = str(raw_code.value)
            elif raw_code is not None:
                error_code = str(raw_code)
            else:
                error_code = type(exc).__name__
            raise
        finally:
            elapsed_ms = max(0, int(round((time.perf_counter() - t0) * 1000.0)))
            ended_at = self._clock()
            wall_ms = int(round((ended_at - started_at).total_seconds() * 1000.0))
            eff_latency_ms = max(elapsed_ms, wall_ms, 0)
            self.record_span(
                stage_category=stage_category,
                span_name=span_name,
                started_at=started_at,
                ended_at=ended_at,
                latency_ms=eff_latency_ms,
                status=status,
                error_code=error_code,
                attributes=mutable_attrs,
            )


def get_current_telemetry_recorder() -> JobTelemetryRecorder | None:
    """Return the active context-local ``JobTelemetryRecorder`` or ``None``."""
    return _CURRENT_TELEMETRY_RECORDER.get()


@contextmanager
def telemetry_scope(recorder: JobTelemetryRecorder | None) -> Iterator[JobTelemetryRecorder | None]:
    """Bind ``recorder`` into ``contextvars`` for the duration of a job execution."""
    token = _CURRENT_TELEMETRY_RECORDER.set(recorder)
    try:
        yield recorder
    finally:
        _CURRENT_TELEMETRY_RECORDER.reset(token)


__all__ = [
    "JobTelemetryRecorder",
    "PostgresTelemetryStore",
    "get_current_telemetry_recorder",
    "telemetry_scope",
]
