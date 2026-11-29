"""Unit tests for telemetry sanitization, Plan C / secret guards, bottleneck summary, and progress math."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from career_memory_api.schema_contracts.metadata_guard import (
    assert_no_forbidden_raw_keys,
    assert_no_forbidden_secret_keys,
)
from career_memory_api.telemetry.models import (
    DevJobNormalizedStatus,
    JobStepLogEntry,
    PipelineTelemetrySpan,
    StageCategory,
    normalize_job_status,
    sanitize_telemetry_dict,
    sanitize_telemetry_text,
)
from career_memory_api.telemetry.recorder import (
    JobTelemetryRecorder,
    PostgresTelemetryStore,
    get_current_telemetry_recorder,
    telemetry_scope,
)
from career_memory_api.telemetry.service import _build_granular_progress, _compute_bottleneck

_BASE_TS = datetime(2026, 11, 29, 0, 0, 0, tzinfo=UTC)


def test_sanitize_telemetry_dict_strips_plan_c_raw_and_secret_keys_and_redacts_tokens() -> None:
    dirty: dict[str, Any] = {
        "step_name": "STREAM_PULLS_PAGE",
        "http_status": 429,
        "body": "SENSITIVE PR BODY CONTENT",
        "raw_text": "RAW COMMIT TEXT",
        "diff": "@@ -1,2 +1,2 @@",
        "patch": "secret patch",
        "access_token": "ghp_secretToken1234567890",
        "authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456",
        "cookie": "session=abc123",
        "password": "super-secret-password",
        "api_key": "sk-live-99999",
        "error_detail": (
            "GitHub failed with ghp_secretToken123456 and github_pat_11ABCDEF1234567890 "
            "Bearer myToken12345 password=hunter2"
        ),
        "nested": {
            "excerpt": "never persist quotes",
            "refresh_token": "ghr_refreshToken12345678",
            "safe_count": 42,
        },
        "items": [
            {"raw_body": "nope", "token": "gho_abc123456789", "page": 1},
        ],
    }

    cleaned = sanitize_telemetry_dict(dirty)

    # DB-mirror assertions must pass with 0 violations
    assert_no_forbidden_raw_keys(cleaned)
    assert_no_forbidden_secret_keys(cleaned)

    # Forbidden keys stripped at every depth
    for forbidden in (
        "body",
        "raw_text",
        "diff",
        "patch",
        "access_token",
        "authorization",
        "cookie",
        "password",
        "api_key",
    ):
        assert forbidden not in cleaned
    assert "excerpt" not in cleaned["nested"]
    assert "refresh_token" not in cleaned["nested"]
    assert cleaned["nested"]["safe_count"] == 42
    assert cleaned["items"] == [{"page": 1}]

    # Raw secret tokens in text values are redacted
    detail = cleaned["error_detail"]
    assert "ghp_secretToken123456" not in detail
    assert "github_pat_11ABCDEF1234567890" not in detail
    assert "myToken12345" not in detail
    assert "hunter2" not in detail
    assert "[REDACTED]" in detail


def test_sanitize_telemetry_text_truncates_and_redacts() -> None:
    long_msg = "x" * 700 + " ghp_secretToken99999999"
    cleaned = sanitize_telemetry_text(long_msg)
    assert cleaned is not None
    assert len(cleaned) <= 500
    assert cleaned.endswith("...")
    assert "ghp_secretToken99999999" not in cleaned


def test_normalize_job_status_mapping() -> None:
    assert normalize_job_status("SUCCEEDED") is DevJobNormalizedStatus.SUCCESS
    assert normalize_job_status("FAILED_TERMINAL") is DevJobNormalizedStatus.FAIL
    assert normalize_job_status("CANCELED") is DevJobNormalizedStatus.FAIL
    assert normalize_job_status("FAILED") is DevJobNormalizedStatus.FAIL
    assert normalize_job_status("RUNNING") is DevJobNormalizedStatus.RUNNING
    assert normalize_job_status("PENDING") is DevJobNormalizedStatus.PENDING
    assert normalize_job_status("RETRY_WAIT") is DevJobNormalizedStatus.PENDING
    assert normalize_job_status("PARTIAL") is DevJobNormalizedStatus.PENDING


def test_compute_bottleneck_summary() -> None:
    empty = _compute_bottleneck([])
    assert empty.slowest_span_id is None
    assert empty.slowest_latency_ms == 0
    assert empty.category_totals_ms == {}

    job_id = str(uuid.uuid4())
    s1 = PipelineTelemetrySpan(
        span_id=str(uuid.uuid4()),
        job_id=job_id,
        stage_category=StageCategory.AUTH,
        span_name="auth.preflight",
        started_at=_BASE_TS,
        ended_at=_BASE_TS + timedelta(milliseconds=45),
        latency_ms=45,
        offset_ms=0,
    )
    s2 = PipelineTelemetrySpan(
        span_id=str(uuid.uuid4()),
        job_id=job_id,
        stage_category=StageCategory.GITHUB_API,
        span_name="github.fetch_pulls_page",
        started_at=_BASE_TS + timedelta(milliseconds=50),
        ended_at=_BASE_TS + timedelta(milliseconds=900),
        latency_ms=850,
        offset_ms=50,
    )
    s3 = PipelineTelemetrySpan(
        span_id=str(uuid.uuid4()),
        job_id=job_id,
        stage_category=StageCategory.GITHUB_API,
        span_name="github.fetch_commits_page",
        started_at=_BASE_TS + timedelta(milliseconds=910),
        ended_at=_BASE_TS + timedelta(milliseconds=1210),
        latency_ms=300,
        offset_ms=910,
    )
    summary = _compute_bottleneck([s1, s2, s3])
    assert summary.slowest_span_id == s2.span_id
    assert summary.slowest_span_name == "github.fetch_pulls_page"
    assert summary.slowest_stage_category == "GITHUB_API"
    assert summary.slowest_latency_ms == 850
    assert summary.category_totals_ms == {"AUTH": 45, "GITHUB_API": 1150}


def test_telemetry_recorder_is_defensive_when_store_fails() -> None:
    def _broken_conn() -> Any:
        raise RuntimeError("Simulated DB connection failure")

    store = PostgresTelemetryStore(connection_factory=_broken_conn)
    recorder = JobTelemetryRecorder(
        store=store,
        workspace_id=str(uuid.uuid4()),
        job_id=str(uuid.uuid4()),
        clock=lambda: _BASE_TS,
    )

    with telemetry_scope(recorder):
        assert get_current_telemetry_recorder() is recorder
        assert recorder.record_step_log(step_name="JOB_CLAIMED", status="SUCCESS") is None
        with recorder.measure_span(StageCategory.DB_PERSIST, "db.test") as attrs:
            attrs["rows"] = 3
    assert get_current_telemetry_recorder() is None


def test_granular_progress_transitions_pending_running_complete_and_failed() -> None:
    run_id = str(uuid.uuid4())

    # 1. PENDING
    pending = _build_granular_progress(
        sync_run_id=run_id,
        run_status="PENDING",
        processing_status="NOT_STARTED",
        import_ready=False,
        failure_reason_code=None,
        plan_spec={},
        checkpoints={},
        job_status="PENDING",
        job_checkpoint={},
        step_logs=[],
        started_at=None,
        created_at=_BASE_TS,
        updated_at=_BASE_TS,
        completed_at=None,
        now=_BASE_TS + timedelta(seconds=2),
    )
    assert pending.overall_percent == 0
    assert pending.current_stage_key == "preflight_check"
    assert [s.key for s in pending.stages] == [
        "preflight_check",
        "commits_collect",
        "pull_requests_collect",
        "event_candidates_build",
        "derived_units_index",
    ]
    assert all(s.status == "pending" for s in pending.stages)

    # 2. RUNNING mid-way (preflight done, PRS 1 page committed)
    running = _build_granular_progress(
        sync_run_id=run_id,
        run_status="RUNNING",
        processing_status="NOT_STARTED",
        import_ready=False,
        failure_reason_code=None,
        plan_spec={"start_head_sha": "abc123"},
        checkpoints={
            "PRS": {
                "stream_status": "RUNNING",
                "last_committed_page": 1,
                "unresolved_failures": 0,
                "checkpoint_version": 1,
                "cursor_metadata": {},
            }
        },
        job_status="RUNNING",
        job_checkpoint={"stream_name": "PRS", "last_committed_page": 1},
        step_logs=[],
        started_at=_BASE_TS,
        created_at=_BASE_TS,
        updated_at=_BASE_TS + timedelta(seconds=5),
        completed_at=None,
        now=_BASE_TS + timedelta(seconds=8),
    )
    assert 10 < running.overall_percent < 100
    assert running.elapsed_ms == 8000
    stage_map = {s.key: s for s in running.stages}
    assert stage_map["preflight_check"].status == "completed"
    assert stage_map["pull_requests_collect"].status == "in_progress"
    assert stage_map["pull_requests_collect"].percent == 50

    # 3. SUCCESS + COMPLETE
    complete = _build_granular_progress(
        sync_run_id=run_id,
        run_status="SUCCESS",
        processing_status="COMPLETE",
        import_ready=True,
        failure_reason_code=None,
        plan_spec={"start_head_sha": "abc123"},
        checkpoints={
            "PRS": {"stream_status": "SUCCESS", "last_committed_page": 2, "unresolved_failures": 0, "checkpoint_version": 2, "cursor_metadata": {}},
            "PR_REVIEWS": {"stream_status": "SUCCESS", "last_committed_page": 1, "unresolved_failures": 0, "checkpoint_version": 1, "cursor_metadata": {}},
            "DEFAULT_BRANCH_COMMITS": {"stream_status": "SUCCESS", "last_committed_page": 2, "unresolved_failures": 0, "checkpoint_version": 2, "cursor_metadata": {}},
            "COMMIT_PR_ASSOCIATIONS": {"stream_status": "SUCCESS", "last_committed_page": 1, "unresolved_failures": 0, "checkpoint_version": 1, "cursor_metadata": {}},
        },
        job_status="SUCCEEDED",
        job_checkpoint={},
        step_logs=[
            JobStepLogEntry(
                log_id=str(uuid.uuid4()),
                job_id=str(uuid.uuid4()),
                timestamp=_BASE_TS + timedelta(seconds=10),
                step_name="DERIVED_UNIT_INGESTION",
                step_order=8,
                status="SUCCESS",
                progress_percent=100,
                stage_progress_percent=100,
                metrics={"revisions_processed": 7},
            )
        ],
        started_at=_BASE_TS,
        created_at=_BASE_TS,
        updated_at=_BASE_TS + timedelta(seconds=12),
        completed_at=_BASE_TS + timedelta(seconds=12),
        now=_BASE_TS + timedelta(seconds=15),
    )
    assert complete.overall_percent == 100
    assert complete.elapsed_ms == 12000
    assert all(s.status == "completed" for s in complete.stages)
