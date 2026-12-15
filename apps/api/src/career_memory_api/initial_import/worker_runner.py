"""Durable Job worker runner connecting `PostgresJobRuntime` with `InitialBackfillOrchestrator`."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from career_memory_api.authz import WorkspaceAccessContext
from career_memory_api.event_candidates.models import CandidateBuildResult
from career_memory_api.event_candidates.postgres_builder import PostgresEventCandidateBuilder
from career_memory_api.initial_import.derived_units import (
    DerivedUnitIngestionProcessor,
    DerivedUnitIngestionResult,
)
from career_memory_api.initial_import.hooks import PageHookContext
from career_memory_api.initial_import.orchestrator import (
    InitialBackfillExecutionResult,
    InitialBackfillOrchestrator,
)
from career_memory_api.jobs.models import (
    ClaimedJob,
    DeletionFenceActiveError,
    JobStatus,
    StaleJobLeaseError,
)
from career_memory_api.jobs.postgres_runtime import PostgresJobRuntime
from career_memory_api.sync_runs.models import SyncRunStatus
from career_memory_api.telemetry.models import StageCategory
from career_memory_api.telemetry.recorder import (
    JobTelemetryRecorder,
    PostgresTelemetryStore,
    telemetry_scope,
)


@dataclass(frozen=True, slots=True)
class WorkerStepResult:
    """Outcome of claiming and executing one `INITIAL_BACKFILL_SYNC` job."""

    claimed_job: ClaimedJob
    job_final_status: JobStatus
    execution: InitialBackfillExecutionResult
    derived_units: DerivedUnitIngestionResult | None = None
    event_candidates: CandidateBuildResult | None = None
    effect_applied: bool = False


class InitialBackfillJobWorker:
    """Claims durable `INITIAL_BACKFILL_SYNC` jobs from `PostgresJobRuntime` and executes them.

    - Heartbeats job lease on every committed page (raising immediately if lease was stolen
      or deletion fence activated).
    - Completes job with 1-time side-effect ledger on `SUCCESS` and optionally triggers
      `DerivedUnitIngestionProcessor` strictly after `IMPORT_READY` is committed.
    - Leaves `PARTIAL` (`retry_allowed=True`) runs cleanly awaiting explicit
      `POST /v1/sync-runs/{id}/retry` (marking the exhausted attempt job `FAILED_TERMINAL`).
    - Propagates unhandled exceptions (such as fault-harness crash injections from
      `BackfillLifecycleHookPort`) without mutating the already-committed checkpoints.
    """

    def __init__(
        self,
        *,
        job_runtime: PostgresJobRuntime,
        orchestrator: InitialBackfillOrchestrator,
        derived_unit_processor: DerivedUnitIngestionProcessor | None = None,
        event_candidate_builder: PostgresEventCandidateBuilder | None = None,
        telemetry_store: PostgresTelemetryStore | None = None,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._job_runtime = job_runtime
        self._orchestrator = orchestrator
        self._derived_unit_processor = derived_unit_processor
        self._event_candidate_builder = event_candidate_builder
        self._telemetry_store = telemetry_store or PostgresTelemetryStore(
            connection_factory=job_runtime.connection_factory
        )
        self._clock = clock or (lambda: datetime.now(UTC))

    def claim_and_execute_next(
        self,
        workspace_id: str,
        *,
        worker_id: str,
        access: WorkspaceAccessContext | None = None,
        lease_duration: timedelta = timedelta(seconds=60),
        run_derived_units: bool = True,
        run_event_candidate_builder: bool = True,
        now: datetime | None = None,
        slice_deadline_monotonic: float | None = None,
    ) -> WorkerStepResult | None:
        """Claim and execute the next ready `INITIAL_BACKFILL_SYNC` job, or return None."""
        ts = now or self._clock()
        claimed = self._job_runtime.claim_next_job(
            workspace_id,
            worker_id=worker_id,
            lease_duration=lease_duration,
            now=ts,
        )
        if claimed is None:
            return None

        return self.execute_claimed_job(
            claimed,
            access=access,
            lease_extension=lease_duration,
            run_derived_units=run_derived_units,
            run_event_candidate_builder=run_event_candidate_builder,
            now=ts,
            slice_deadline_monotonic=slice_deadline_monotonic,
        )

    def execute_claimed_job(
        self,
        claimed: ClaimedJob,
        *,
        access: WorkspaceAccessContext | None = None,
        lease_extension: timedelta = timedelta(seconds=60),
        run_derived_units: bool = True,
        run_event_candidate_builder: bool = True,
        now: datetime | None = None,
        slice_deadline_monotonic: float | None = None,
    ) -> WorkerStepResult:
        """Execute an already-claimed `ClaimedJob` with lease heartbeat and terminal settlement."""
        ts = now or self._clock()
        job = claimed.job
        if job.job_type != "INITIAL_BACKFILL_SYNC" or job.target_sync_run_id is None:
            raise ValueError(
                f"Unsupported job_type={job.job_type!r} or missing target_sync_run_id."
            )

        recorder = JobTelemetryRecorder(
            store=self._telemetry_store,
            workspace_id=job.workspace_id,
            job_id=job.id,
            clock=self._clock,
        )
        stream_pages_committed: dict[str, int] = {}

        def _on_page_committed(ctx: PageHookContext) -> None:
            stream_key = ctx.stream_name.value
            stream_pages_committed[stream_key] = max(
                stream_pages_committed.get(stream_key, 0),
                int(ctx.page_number),
            )
            self._job_runtime.heartbeat_and_checkpoint(
                job.workspace_id,
                job_id=job.id,
                lease_token=claimed.lease_token,
                checkpoint={
                    "stream_name": stream_key,
                    "last_committed_page": ctx.page_number,
                    "checkpoint_version": ctx.checkpoint_version,
                    "item_count": ctx.item_count,
                    "has_next": ctx.next_cursor is not None,
                    "stream_pages_committed": dict(stream_pages_committed),
                },
                lease_extension=lease_extension,
                now=self._clock(),
            )

        with telemetry_scope(recorder):
            recorder.record_step_log(
                step_name="JOB_CLAIMED",
                status="SUCCESS",
                progress_percent=2,
                stage_progress_percent=100,
                metrics={
                    "job_type": job.job_type,
                    "attempt": job.attempt,
                    "max_attempts": job.max_attempts,
                    "target_sync_run_id": job.target_sync_run_id,
                },
                timestamp=ts,
            )

            try:
                execution = self._orchestrator.execute_sync_run(
                    workspace_id=job.workspace_id,
                    sync_run_id=job.target_sync_run_id,
                    access=access,
                    attempt=job.attempt,
                    on_page_committed=_on_page_committed,
                    now=ts,
                    slice_deadline_monotonic=slice_deadline_monotonic,
                )
            except Exception as exc:
                recorder.record_step_log(
                    step_name="JOB_TERMINAL",
                    status="FAIL",
                    error_code=type(exc).__name__,
                    error_detail=str(exc),
                    metrics={"attempt": job.attempt},
                )
                raise

            derived_res: DerivedUnitIngestionResult | None = None
            candidate_res: CandidateBuildResult | None = None
            effect_applied = False
            final_job_status: JobStatus

            if execution.slice_yielded:
                try:
                    yielded_job = self._job_runtime.yield_job_slice(
                        job.workspace_id,
                        job_id=job.id,
                        lease_token=claimed.lease_token,
                        now=self._clock(),
                    )
                    final_job_status = yielded_job.status
                except (StaleJobLeaseError, DeletionFenceActiveError):
                    final_job_status = JobStatus.CANCELED
                recorder.record_step_log(
                    step_name="SLICE_YIELDED",
                    status="SUCCESS",
                    metrics={
                        "job_final_status": final_job_status.value,
                        "sync_run_status": execution.status.value,
                        "pages_committed": execution.pages_committed_this_attempt,
                    },
                )
            elif execution.status is SyncRunStatus.SUCCESS:
                try:
                    completed_job, effect_applied = self._job_runtime.complete_job_with_effect(
                        job.workspace_id,
                        job_id=job.id,
                        lease_token=claimed.lease_token,
                        effect_metadata={
                            "sync_run_id": execution.sync_run_id,
                            "status": SyncRunStatus.SUCCESS.value,
                            "import_ready_outbox_id": execution.import_ready_outbox_id,
                        },
                        now=self._clock(),
                        sync_run_success=False,
                    )
                    final_job_status = completed_job.status
                except DeletionFenceActiveError:
                    final_job_status = JobStatus.CANCELED
                except StaleJobLeaseError:
                    final_job_status = JobStatus.CANCELED

                if (
                    run_event_candidate_builder
                    and self._event_candidate_builder is not None
                    and execution.import_ready
                ):
                    try:
                        with recorder.measure_span(
                            StageCategory.EVENT_BUILD,
                            "event_candidates.build_for_sync_run",
                            attributes={"sync_run_id": execution.sync_run_id},
                        ) as span_attrs:
                            candidate_res = self._event_candidate_builder.build_candidates_for_sync_run(
                                workspace_id=job.workspace_id,
                                sync_run_id=execution.sync_run_id,
                                now=self._clock(),
                            )
                            span_attrs["events_created"] = getattr(
                                candidate_res, "events_created", 0
                            )
                            span_attrs["events_updated"] = getattr(
                                candidate_res, "events_updated", 0
                            )
                        recorder.record_step_log(
                            step_name="EVENT_CANDIDATE_BUILD",
                            status="SUCCESS",
                            progress_percent=85,
                            stage_progress_percent=100,
                            metrics={
                                "sync_run_id": execution.sync_run_id,
                                "events_created": getattr(candidate_res, "events_created", 0),
                                "events_updated": getattr(candidate_res, "events_updated", 0),
                            },
                        )
                    except Exception as exc:
                        recorder.record_step_log(
                            step_name="EVENT_CANDIDATE_BUILD",
                            status="FAIL",
                            progress_percent=80,
                            stage_progress_percent=0,
                            error_code=type(exc).__name__,
                            error_detail=str(exc),
                        )
                        raise

                if (
                    run_derived_units
                    and self._derived_unit_processor is not None
                    and execution.import_ready
                ):
                    try:
                        with recorder.measure_span(
                            StageCategory.DERIVED_UNITS,
                            "derived_units.process_import_ready_run",
                            attributes={"sync_run_id": execution.sync_run_id},
                        ) as span_attrs:
                            derived_res = self._derived_unit_processor.process_import_ready_run(
                                workspace_id=job.workspace_id,
                                sync_run_id=execution.sync_run_id,
                                now=self._clock(),
                            )
                            span_attrs["processing_status"] = derived_res.processing_status.value
                            span_attrs["revisions_processed"] = derived_res.revisions_processed
                            span_attrs["content_units_inserted"] = derived_res.content_units_inserted
                        derived_ok = derived_res.processing_status.value in ("COMPLETE", "RUNNING")
                        recorder.record_step_log(
                            step_name="DERIVED_UNIT_INGESTION",
                            status="SUCCESS" if derived_ok else "FAIL",
                            progress_percent=100 if derived_res.processing_status.value == "COMPLETE" else 85,
                            stage_progress_percent=100 if derived_res.processing_status.value == "COMPLETE" else 50,
                            error_code=None if derived_ok else (derived_res.reason_code or derived_res.processing_status.value),
                            error_detail=(
                                None
                                if derived_ok
                                else f"Derived unit ingestion stopped with {derived_res.processing_status.value}"
                            ),
                            metrics={
                                "processing_status": derived_res.processing_status.value,
                                "revisions_processed": derived_res.revisions_processed,
                                "content_units_inserted": derived_res.content_units_inserted,
                            },
                        )
                    except Exception as exc:
                        recorder.record_step_log(
                            step_name="DERIVED_UNIT_INGESTION",
                            status="FAIL",
                            progress_percent=85,
                            stage_progress_percent=0,
                            error_code=type(exc).__name__,
                            error_detail=str(exc),
                        )
                        raise

                recorder.record_step_log(
                    step_name="JOB_TERMINAL",
                    status="SUCCESS" if final_job_status is JobStatus.SUCCEEDED else "FAIL",
                    progress_percent=100 if final_job_status is JobStatus.SUCCEEDED else 90,
                    stage_progress_percent=100 if final_job_status is JobStatus.SUCCEEDED else 0,
                    error_code=None if final_job_status is JobStatus.SUCCEEDED else final_job_status.value,
                    metrics={
                        "job_final_status": final_job_status.value,
                        "sync_run_status": execution.status.value,
                        "pages_committed": execution.pages_committed_this_attempt,
                        "effect_applied": effect_applied,
                    },
                )
            elif execution.status is SyncRunStatus.CANCELED:
                try:
                    failed_job = self._job_runtime.fail_job(
                        job.workspace_id,
                        job_id=job.id,
                        lease_token=claimed.lease_token,
                        error_code=execution.failure_reason_code or "SYNC_RUN_CANCELED",
                        retryable=False,
                        now=self._clock(),
                    )
                    final_job_status = failed_job.status
                except (StaleJobLeaseError, DeletionFenceActiveError):
                    final_job_status = JobStatus.CANCELED
                recorder.record_step_log(
                    step_name="JOB_TERMINAL",
                    status="FAIL",
                    error_code=execution.failure_reason_code or "SYNC_RUN_CANCELED",
                    error_detail=execution.diagnostic_message or "SyncRun canceled.",
                    metrics={
                        "job_final_status": final_job_status.value,
                        "sync_run_status": execution.status.value,
                        "pages_committed": execution.pages_committed_this_attempt,
                    },
                )
            else:
                # PARTIAL (including retry_allowed=True awaiting explicit /retry),
                # PARTIAL_WITH_LIMIT, or FAILED -> finalize current job cleanly as FAILED_TERMINAL.
                err_code = execution.failure_reason_code or execution.status.value
                try:
                    failed_job = self._job_runtime.fail_job(
                        job.workspace_id,
                        job_id=job.id,
                        lease_token=claimed.lease_token,
                        error_code=err_code,
                        retryable=False,
                        now=self._clock(),
                    )
                    final_job_status = failed_job.status
                except (StaleJobLeaseError, DeletionFenceActiveError):
                    final_job_status = JobStatus.CANCELED
                recorder.record_step_log(
                    step_name="JOB_TERMINAL",
                    status="FAIL",
                    error_code=err_code,
                    error_detail=execution.diagnostic_message or f"SyncRun ended in {execution.status.value}.",
                    metrics={
                        "job_final_status": final_job_status.value,
                        "sync_run_status": execution.status.value,
                        "retry_allowed": execution.retry_allowed,
                        "pages_committed": execution.pages_committed_this_attempt,
                    },
                )

            return WorkerStepResult(
                claimed_job=claimed,
                job_final_status=final_job_status,
                execution=execution,
                derived_units=derived_res,
                event_candidates=candidate_res,
                effect_applied=effect_applied,
            )


__all__ = [
    "InitialBackfillJobWorker",
    "WorkerStepResult",
]
