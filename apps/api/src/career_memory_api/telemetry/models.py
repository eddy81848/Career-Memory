"""Structured job step logging, pipeline telemetry span, and progress models.

Enforces Plan C (방안 C) raw-text non-persistence and credential redaction invariants
mirroring ``public.cm_jsonb_contains_forbidden_raw_key`` and
``public.cm_jsonb_contains_forbidden_secret_key`` in ``0040_sync_runs_jobs_outbox_audit.sql``.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from enum import Enum, StrEnum
from typing import Any

from career_memory_api.auth.redaction import REDACTED_VALUE, SENSITIVE_KEY_NAMES, redact_text
from career_memory_api.schema_contracts.metadata_guard import (
    FORBIDDEN_RAW_TEXT_KEYS,
    FORBIDDEN_SECRET_KEYS,
    assert_no_forbidden_raw_keys,
    assert_no_forbidden_secret_keys,
)

ACTION_JOB_STEP_LOG = "JOB_STEP_LOG"
ACTION_PIPELINE_TELEMETRY_SPAN = "PIPELINE_TELEMETRY_SPAN"
TARGET_TYPE_JOB = "JOB"

_GITHUB_PAT_RE = re.compile(r"\bgithub_pat_[A-Za-z0-9_]{8,}\b")
_MAX_TELEMETRY_TEXT_LEN = 500

# Combined denylist of JSON object key names that must NEVER be persisted in
# audit_events.redacted_metadata (even with redacted values, because DB CHECK
# constraints inspect key names recursively).
_DROP_METADATA_KEYS: frozenset[str] = (
    FORBIDDEN_RAW_TEXT_KEYS
    | FORBIDDEN_SECRET_KEYS
    | SENSITIVE_KEY_NAMES
    | frozenset(
        {
            "commit_message",
            "title_raw",
            "raw_message",
            "secret_key",
            "token_value",
            "private_token",
            "auth_header",
            "x_cm_github_public_token",
        }
    )
)


class StageCategory(StrEnum):
    """Canonical pipeline latency span categories for Waterfall & bottleneck analysis."""

    AUTH = "AUTH"
    GITHUB_API = "GITHUB_API"
    CANONICALIZE_PARSE = "CANONICALIZE_PARSE"
    DB_PERSIST = "DB_PERSIST"
    EVENT_BUILD = "EVENT_BUILD"
    DERIVED_UNITS = "DERIVED_UNITS"
    DELETION = "DELETION"


class DevJobNormalizedStatus(StrEnum):
    """Normalized troubleshooting status exposed by ``GET /v1/dev/jobs``."""

    SUCCESS = "SUCCESS"
    FAIL = "FAIL"
    RUNNING = "RUNNING"
    PENDING = "PENDING"


def normalize_job_status(raw_status: str) -> DevJobNormalizedStatus:
    """Map internal DB job / deletion_job status values to troubleshooting statuses."""
    normalized = (raw_status or "").strip().upper()
    if normalized == "SUCCEEDED":
        return DevJobNormalizedStatus.SUCCESS
    if normalized in ("FAILED_TERMINAL", "CANCELED", "FAILED"):
        return DevJobNormalizedStatus.FAIL
    if normalized == "RUNNING":
        return DevJobNormalizedStatus.RUNNING
    return DevJobNormalizedStatus.PENDING


def format_utc_iso(ts: datetime | None) -> str | None:
    """Format a timezone-aware datetime as canonical ISO-8601 UTC string ending in ``Z``."""
    if ts is None:
        return None
    utc_ts = ts.replace(tzinfo=UTC) if ts.tzinfo is None else ts.astimezone(UTC)
    return utc_ts.isoformat().replace("+00:00", "Z")


def parse_iso_timestamp(value: str | None) -> datetime | None:
    """Parse an ISO-8601 timestamp string into a UTC-aware datetime."""
    if value is None:
        return None
    cleaned = str(value).strip()
    if not cleaned:
        return None
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    parsed = datetime.fromisoformat(cleaned)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def sanitize_telemetry_text(value: str | None, *, max_length: int = _MAX_TELEMETRY_TEXT_LEN) -> str | None:
    """Redact credentials/tokens and bound string length for telemetry diagnostic details."""
    if value is None:
        return None
    cleaned = redact_text(str(value).strip())
    cleaned = _GITHUB_PAT_RE.sub(REDACTED_VALUE, cleaned)
    if not cleaned:
        return None
    if len(cleaned) > max_length:
        return cleaned[: max(0, max_length - 3)] + "..."
    return cleaned


def _sanitize_value(value: Any, *, depth: int = 0) -> Any:
    if depth > 6:
        return "[TRUNCATED]"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, Enum):
        return _sanitize_value(value.value, depth=depth + 1)
    if isinstance(value, datetime):
        return format_utc_iso(value)
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, str):
        return sanitize_telemetry_text(value) or ""
    if isinstance(value, Mapping):
        return sanitize_telemetry_dict(value, _depth=depth + 1)
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_sanitize_value(item, depth=depth + 1) for item in value]
    return sanitize_telemetry_text(str(value)) or ""


def sanitize_telemetry_dict(
    payload: Mapping[str, Any] | None,
    *,
    _depth: int = 0,
) -> dict[str, Any]:
    """Recursively strip forbidden Plan C raw-text & secret keys and redact all string values.

    Guarantees the returned JSON object satisfies both
    ``NOT cm_jsonb_contains_forbidden_raw_key(payload)`` and
    ``NOT cm_jsonb_contains_forbidden_secret_key(payload)``.
    """
    if not payload:
        return {}
    cleaned: dict[str, Any] = {}
    for raw_key, raw_val in payload.items():
        key = str(raw_key).strip()
        if not key:
            continue
        if key.lower() in _DROP_METADATA_KEYS:
            continue
        cleaned[key] = _sanitize_value(raw_val, depth=_depth)

    if _depth == 0:
        assert_no_forbidden_raw_keys(cleaned, field_name="telemetry_metadata")
        assert_no_forbidden_secret_keys(cleaned, field_name="telemetry_metadata")
    return cleaned


@dataclass(frozen=True, slots=True)
class JobStepLogEntry:
    """Structured JSON step log entry persisted in ``public.audit_events``."""

    log_id: str
    job_id: str
    timestamp: datetime
    step_name: str
    step_order: int
    status: str
    progress_percent: int | None = None
    stage_progress_percent: int | None = None
    error_code: str | None = None
    error_detail: str | None = None
    metrics: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "log_id": self.log_id,
            "job_id": self.job_id,
            "timestamp": format_utc_iso(self.timestamp),
            "step_name": self.step_name,
            "step_order": int(self.step_order),
            "status": self.status,
            "progress_percent": self.progress_percent,
            "stage_progress_percent": self.stage_progress_percent,
            "error_code": self.error_code,
            "error_detail": self.error_detail,
            "metrics": dict(self.metrics),
        }


@dataclass(frozen=True, slots=True)
class PipelineTelemetrySpan:
    """Pipeline stage latency span persisted in ``public.audit_events``."""

    span_id: str
    job_id: str
    stage_category: StageCategory
    span_name: str
    started_at: datetime
    ended_at: datetime
    latency_ms: int
    offset_ms: int = 0
    status: str = "SUCCESS"
    error_code: str | None = None
    attributes: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "span_id": self.span_id,
            "job_id": self.job_id,
            "stage_category": self.stage_category.value,
            "span_name": self.span_name,
            "started_at": format_utc_iso(self.started_at),
            "ended_at": format_utc_iso(self.ended_at),
            "latency_ms": max(0, int(self.latency_ms)),
            "offset_ms": max(0, int(self.offset_ms)),
            "status": self.status,
            "error_code": self.error_code,
            "attributes": dict(self.attributes),
        }


@dataclass(frozen=True, slots=True)
class BottleneckSummary:
    """Aggregated bottleneck summary for Waterfall troubleshooting UI."""

    slowest_span_id: str | None
    slowest_span_name: str | None
    slowest_stage_category: str | None
    slowest_latency_ms: int
    category_totals_ms: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "slowest_span_id": self.slowest_span_id,
            "slowest_span_name": self.slowest_span_name,
            "slowest_stage_category": self.slowest_stage_category,
            "slowest_latency_ms": max(0, int(self.slowest_latency_ms)),
            "category_totals_ms": {
                k: max(0, int(v)) for k, v in self.category_totals_ms.items()
            },
        }


@dataclass(frozen=True, slots=True)
class DevJobSummary:
    """Summary row returned in ``GET /v1/dev/jobs``."""

    job_id: str
    workspace_id: str
    job_type: str
    target_sync_run_id: str | None
    repository_name: str | None
    status: DevJobNormalizedStatus
    raw_status: str
    attempt: int
    max_attempts: int
    started_at: datetime | None
    completed_at: datetime | None
    updated_at: datetime
    total_latency_ms: int
    halted_step_name: str | None
    error_code: str | None
    error_detail: str | None
    step_count: int
    failed_step_count: int
    span_count: int
    slowest_stage_name: str | None
    slowest_stage_latency_ms: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "workspace_id": self.workspace_id,
            "job_type": self.job_type,
            "target_sync_run_id": self.target_sync_run_id,
            "repository_name": self.repository_name,
            "status": self.status.value,
            "raw_status": self.raw_status,
            "attempt": int(self.attempt),
            "max_attempts": int(self.max_attempts),
            "started_at": format_utc_iso(self.started_at),
            "completed_at": format_utc_iso(self.completed_at),
            "updated_at": format_utc_iso(self.updated_at),
            "total_latency_ms": max(0, int(self.total_latency_ms)),
            "halted_step_name": self.halted_step_name,
            "error_code": self.error_code,
            "error_detail": self.error_detail,
            "step_count": max(0, int(self.step_count)),
            "failed_step_count": max(0, int(self.failed_step_count)),
            "span_count": max(0, int(self.span_count)),
            "slowest_stage_name": self.slowest_stage_name,
            "slowest_stage_latency_ms": max(0, int(self.slowest_stage_latency_ms)),
        }


@dataclass(frozen=True, slots=True)
class DevJobDetail:
    """Full job detail payload returned by ``GET /v1/dev/jobs/{job_id}``."""

    job_id: str
    workspace_id: str
    job_type: str
    target_sync_run_id: str | None
    repository_name: str | None
    status: DevJobNormalizedStatus
    raw_status: str
    attempt: int
    max_attempts: int
    started_at: datetime | None
    completed_at: datetime | None
    updated_at: datetime
    total_latency_ms: int
    halted_step_name: str | None
    error_code: str | None
    error_detail: str | None
    checkpoint: dict[str, Any]
    step_logs: tuple[JobStepLogEntry, ...]
    spans: tuple[PipelineTelemetrySpan, ...]
    bottleneck_summary: BottleneckSummary

    def to_dict(self) -> dict[str, Any]:
        return {
            "job": {
                "job_id": self.job_id,
                "workspace_id": self.workspace_id,
                "job_type": self.job_type,
                "target_sync_run_id": self.target_sync_run_id,
                "repository_name": self.repository_name,
                "status": self.status.value,
                "raw_status": self.raw_status,
                "attempt": int(self.attempt),
                "max_attempts": int(self.max_attempts),
                "started_at": format_utc_iso(self.started_at),
                "completed_at": format_utc_iso(self.completed_at),
                "updated_at": format_utc_iso(self.updated_at),
                "total_latency_ms": max(0, int(self.total_latency_ms)),
                "halted_step_name": self.halted_step_name,
                "error_code": self.error_code,
                "error_detail": self.error_detail,
                "checkpoint": dict(self.checkpoint),
            },
            "step_logs": [entry.to_dict() for entry in self.step_logs],
            "spans": [span.to_dict() for span in self.spans],
            "bottleneck_summary": self.bottleneck_summary.to_dict(),
        }


@dataclass(frozen=True, slots=True)
class SyncRunStageProgress:
    """Single stage progress item in ``GET /v1/sync-runs/{id}/progress``."""

    key: str
    label: str
    status: str  # completed | in_progress | pending | failed
    percent: int
    completed_units: int
    estimated_total_units: int
    detail: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "label": self.label,
            "status": self.status,
            "percent": max(0, min(100, int(self.percent))),
            "completed_units": max(0, int(self.completed_units)),
            "estimated_total_units": max(1, int(self.estimated_total_units)),
            "detail": self.detail,
        }


@dataclass(frozen=True, slots=True)
class SyncRunGranularProgress:
    """Granular real-time progress payload for ``GET /v1/sync-runs/{id}/progress``."""

    sync_run_id: str
    status: str
    processing_status: str
    overall_percent: int
    current_stage_key: str
    current_stage_label: str
    current_stage_percent: int
    started_at: datetime | None
    updated_at: datetime
    completed_at: datetime | None
    elapsed_ms: int
    stages: tuple[SyncRunStageProgress, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "sync_run_id": self.sync_run_id,
            "status": self.status,
            "processing_status": self.processing_status,
            "overall_percent": max(0, min(100, int(self.overall_percent))),
            "current_stage_key": self.current_stage_key,
            "current_stage_label": self.current_stage_label,
            "current_stage_percent": max(0, min(100, int(self.current_stage_percent))),
            "started_at": format_utc_iso(self.started_at),
            "updated_at": format_utc_iso(self.updated_at),
            "completed_at": format_utc_iso(self.completed_at),
            "elapsed_ms": max(0, int(self.elapsed_ms)),
            "stages": [stage.to_dict() for stage in self.stages],
        }


__all__ = [
    "ACTION_JOB_STEP_LOG",
    "ACTION_PIPELINE_TELEMETRY_SPAN",
    "BottleneckSummary",
    "DevJobDetail",
    "DevJobNormalizedStatus",
    "DevJobSummary",
    "JobStepLogEntry",
    "PipelineTelemetrySpan",
    "StageCategory",
    "SyncRunGranularProgress",
    "SyncRunStageProgress",
    "TARGET_TYPE_JOB",
    "format_utc_iso",
    "normalize_job_status",
    "parse_iso_timestamp",
    "sanitize_telemetry_dict",
    "sanitize_telemetry_text",
]
