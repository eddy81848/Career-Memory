"""Live 127.0.0.1 loopback server mounting the REAL FullstackPostgresRuntime + PG18 for /dev/logs E2E.

Runs strictly against an ephemeral local PostgreSQL 18 cluster (migrations 0010..0080,
cm_api_app & cm_worker_app NOBYPASSRLS + FORCE RLS) via ``FullstackPostgresRuntime``:
- Seeded SUCCESS job: ``InitialBackfillJobWorker`` runs full INITIAL_BACKFILL_SYNC on
  ``seoyeon-dev/ledger-engine``, persisting real ``JOB_STEP_LOG`` & ``PIPELINE_TELEMETRY_SPAN``
  records across AUTH, GITHUB_API, CANONICALIZE_PARSE, DB_PERSIST, EVENT_BUILD, DERIVED_UNITS.
- Seeded FAIL job: a second INITIAL_BACKFILL_SYNC on ``seoyeon-dev/search-gateway`` runs
  through ``InitialBackfillJobWorker`` with a 429 RATE_LIMITED wire response containing a
  canary GitHub PAT so PostgreSQL 18 records real ``FAILED_TERMINAL`` status,
  ``halted_step_name = STREAM_PULLS_PAGE``, ``error_code = RATE_LIMITED``, failed
  ``GITHUB_API`` span, and redacted ``error_detail`` (zero canary leak).
- Exposes real ``GET /local-dev/bootstrap``, ``GET /v1/dev/jobs``, ``GET /v1/dev/jobs/{job_id}``,
  and ``GET /v1/sync-runs/{id}/progress`` behind real ES256 JWT + PG18 FORCE RLS.

Zero external network calls; 0 KRW spend. Guarantees full PG18 cluster teardown on exit.
"""

from __future__ import annotations

import asyncio
import json
import signal
import socket
import sys
import uuid
from pathlib import Path
from typing import Any

import uvicorn

REPO_ROOT = Path(__file__).resolve().parents[4]
API_ROOT = REPO_ROOT / "apps" / "api"
sys.path.insert(0, str(API_ROOT / "src"))
sys.path.insert(0, str(API_ROOT))

from career_memory_api.fullstack_runtime.models import (  # noqa: E402
    FullstackRuntimeConfig,
    GitHubProviderMode,
)
from career_memory_api.fullstack_runtime.runtime_stack import (  # noqa: E402
    FullstackPostgresRuntime,
    create_local_dev_fullstack_app,
)
from career_memory_api.fullstack_runtime.sample_github_provider import (  # noqa: E402
    SampleGitHubWireTransport,
)
from career_memory_api.github_provider import (  # noqa: E402
    HttpGitHubImportClient,
    InMemoryWireTransport,
    SafeGitHubHttpTransport,
    WireHttpRequest,
    WireHttpResponse,
)
from career_memory_api.initial_import import (  # noqa: E402
    InitialBackfillJobWorker,
    InitialBackfillOrchestrator,
)
from career_memory_api.jobs import JobStatus  # noqa: E402

SECRET_CANARY_TOKEN = "ghp_liveDevLogsCanaryToken99887766"


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _seed_failed_rate_limited_backfill(
    runtime: FullstackPostgresRuntime,
) -> tuple[str, str]:
    """Execute a real INITIAL_BACKFILL_SYNC job that halts on STREAM_PULLS_PAGE with HTTP 429."""
    assert runtime.access is not None
    assert runtime.github_connect_service is not None
    assert runtime.sync_run_service is not None
    assert runtime.job_runtime is not None
    assert runtime.github_transport is not None
    assert runtime.derived_unit_processor is not None
    assert runtime.event_candidate_builder is not None
    assert runtime.worker_telemetry_store is not None

    resources = runtime.github_connect_service.list_source_resources(runtime.access)
    search_gateway = next(
        (r for r in resources if r.name.lower() == "seoyeon-dev/search-gateway"),
        None,
    )
    if search_gateway is None:
        raise RuntimeError("Expected seoyeon-dev/search-gateway resource in FullstackPostgresRuntime")

    receipt = runtime.sync_run_service.create_initial_import(
        runtime.access,
        idempotency_key=str(uuid.uuid4()),
        request_payload={
            "source_resource_id": search_gateway.id,
            "mode": "INITIAL_BACKFILL",
        },
    )
    failed_sync_run_id = receipt.target_id

    base_wire = SampleGitHubWireTransport(runtime.catalog)

    def _rate_limited_pulls(req: WireHttpRequest) -> WireHttpResponse:
        if "/pulls" in req.url:
            return WireHttpResponse(
                status_code=429,
                headers={"Retry-After": "60"},
                body=(
                    f'{{"message":"API rate limit exceeded for token {SECRET_CANARY_TOKEN}"}}'
                ).encode("utf-8"),
            )
        return base_wire.send(req)

    failing_transport = SafeGitHubHttpTransport(
        wire_transport=InMemoryWireTransport(_rate_limited_pulls),
        secret_store=runtime.secret_store,
    )
    failing_client = HttpGitHubImportClient(transport=failing_transport)
    failing_orchestrator = InitialBackfillOrchestrator(
        worker_connection_factory=runtime.db.worker_connection_factory(),
        github_client=failing_client,
        github_connect_service=runtime.github_connect_service,
    )
    failing_worker = InitialBackfillJobWorker(
        job_runtime=runtime.job_runtime,
        orchestrator=failing_orchestrator,
        derived_unit_processor=runtime.derived_unit_processor,
        event_candidate_builder=runtime.event_candidate_builder,
        telemetry_store=runtime.worker_telemetry_store,
    )

    step_res = failing_worker.claim_and_execute_next(
        runtime.workspace_id,
        worker_id="cm-live-dev-logs-fail-seed",
        access=runtime.access,
    )
    if step_res is None or step_res.job_final_status is not JobStatus.FAILED_TERMINAL:
        raise RuntimeError(f"Expected FAILED_TERMINAL job, got: {step_res!r}")

    return step_res.claimed_job.job.id, failed_sync_run_id


async def _run_server() -> None:
    config = FullstackRuntimeConfig(
        repo_root=REPO_ROOT,
        github_mode=GitHubProviderMode.LOCAL_SAMPLE,
        seed_initial_workspace=True,
        start_background_worker=False,
    )
    runtime = FullstackPostgresRuntime(config=config)
    runtime.start()
    try:
        assert runtime.access is not None
        assert runtime.dev_telemetry_service is not None

        # Verify the seeded SUCCESS job already exists with telemetry
        initial_jobs = runtime.dev_telemetry_service.list_dev_jobs(
            runtime.access, status="SUCCESS", limit=20
        )
        if not initial_jobs["items"]:
            raise RuntimeError("Expected seeded SUCCESS INITIAL_BACKFILL_SYNC job")
        success_job = initial_jobs["items"][0]
        success_job_id = str(success_job["job_id"])
        success_sync_run_id = str(success_job["target_sync_run_id"])

        # Seed a real FAIL job via InitialBackfillJobWorker (429 RATE_LIMITED on pulls)
        failed_job_id, failed_sync_run_id = _seed_failed_rate_limited_backfill(runtime)

        app = create_local_dev_fullstack_app(runtime)
        port = _find_free_port()
        uv_config = uvicorn.Config(
            app=app,
            host="127.0.0.1",
            port=port,
            log_level="error",
            access_log=False,
        )
        server = uvicorn.Server(uv_config)

        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, lambda: setattr(server, "should_exit", True))
            except NotImplementedError:
                pass

        async def _announce_ready() -> None:
            while not server.started:
                await asyncio.sleep(0.05)
            payload: dict[str, Any] = {
                "baseUrl": f"http://127.0.0.1:{port}",
                "workspace_id": runtime.workspace_id,
                "access_token": runtime.access_token,
                "success_job_id": success_job_id,
                "success_sync_run_id": success_sync_run_id,
                "failed_job_id": failed_job_id,
                "failed_sync_run_id": failed_sync_run_id,
                "secret_canary": SECRET_CANARY_TOKEN,
            }
            print(json.dumps(payload), flush=True)

        announcer = asyncio.create_task(_announce_ready())
        try:
            await server.serve()
        finally:
            announcer.cancel()
    finally:
        runtime.stop()


if __name__ == "__main__":
    asyncio.run(_run_server())
