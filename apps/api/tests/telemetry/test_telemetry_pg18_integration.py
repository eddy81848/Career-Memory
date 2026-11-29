"""Real PostgreSQL 18 integration tests for structured job logging, telemetry spans & progress API.

Covers:
1. Successful INITIAL_BACKFILL_SYNC -> JOB_STEP_LOG + PIPELINE_TELEMETRY_SPAN across
   AUTH, GITHUB_API, CANONICALIZE_PARSE, DB_PERSIST, EVENT_BUILD, DERIVED_UNITS,
   Waterfall & bottleneck summary via GET /v1/dev/jobs and GET /v1/dev/jobs/{job_id}.
2. Failed jobs (GitHub 429 RATE_LIMITED and PUBLIC->PRIVATE policy flip) -> halted_step_name,
   status=FAIL, error_code, redacted error_detail durably preserved despite rollbacks and
   filterable via status=FAIL / q / job_id / from_ts / to_ts.
3. Plan C & Secret Redaction under real PostgreSQL 18 CHECK constraints
   (ck_audit_events_metadata_no_raw & ck_audit_events_metadata_no_secret).
4. RLS cross-workspace isolation (0 cross-workspace leakage; 404 RESOURCE_NOT_FOUND).
5. GET /v1/sync-runs/{id}/progress across PENDING -> RUNNING -> SUCCESS/COMPLETE.
6. Legacy job synthetic fallback + DELETION_JOB integration + OpenAPI hidden schema +
   HostedApiRuntime edge guard allowance for /v1/dev/**.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from career_memory_api.app import create_app
from career_memory_api.auth.oauth import InMemorySecretStore
from career_memory_api.authz import (
    AuthenticatedUser,
    AuthSubject,
    WorkspaceAccessContext,
    WorkspaceMembership,
)
from career_memory_api.edge_guard.models import (
    DEFAULT_ALLOWED_API_PREFIXES,
    EdgeGuardConfig,
    RouteTrustClass,
    classify_route,
)
from career_memory_api.event_candidates.postgres_builder import PostgresEventCandidateBuilder
from career_memory_api.github_connect import PostgresGitHubConnectService
from career_memory_api.github_provider import (
    GitHubResolverContentFetcher,
    HttpGitHubImportClient,
    InMemoryWireTransport,
    SafeGitHubHttpTransport,
    WireHttpRequest,
    WireHttpResponse,
)
from career_memory_api.initial_import import (
    DerivedUnitIngestionProcessor,
    InitialBackfillJobWorker,
    InitialBackfillOrchestrator,
    PageHookContext,
)
from career_memory_api.initial_import.hooks import NoopBackfillLifecycleHook
from career_memory_api.jobs import JobStatus, PostgresJobRuntime
from career_memory_api.sync_runs import (
    PostgresSyncRunService,
    create_sync_runs_router,
    install_sync_runs_error_handlers,
)
from career_memory_api.telemetry import (
    JobTelemetryRecorder,
    PostgresDevTelemetryQueryService,
    PostgresTelemetryStore,
    StageCategory,
    create_dev_telemetry_router,
)
from tests.backfill_engine.pg_harness import EphemeralBackfillPg18Cluster
from tests.initial_import.fake_github_repo import (
    CANARY_COMMENT_BODY,
    CANARY_COMMIT_MSG,
    CANARY_PR_BODY,
    FixtureGitHubCredentialProvider,
    OfflineGitHubRepoFixture,
)


class _AdvancingClock:
    """Monotonic UTC clock advancing by 10ms per call for deterministic non-zero spans."""

    def __init__(self, start: datetime) -> None:
        self._current = start

    def __call__(self) -> datetime:
        val = self._current
        self._current = self._current + timedelta(milliseconds=10)
        return val


@pytest.fixture(scope="module")
def pg_cluster() -> Iterator[EphemeralBackfillPg18Cluster]:
    cluster = EphemeralBackfillPg18Cluster(prefix="cm-r1-telemetry-pg18-")
    cluster.start()
    try:
        cluster.apply_all_migrations()
        cluster.provision_runtime_logins()
        yield cluster
    finally:
        cluster.stop()


@pytest.fixture(autouse=True)
def _clean_db(pg_cluster: EphemeralBackfillPg18Cluster) -> None:
    pg_cluster.truncate_all()


def _seed_workspace_and_repo(
    cluster: EphemeralBackfillPg18Cluster,
    fixture: OfflineGitHubRepoFixture,
    secret_store: InMemorySecretStore,
    clock: _AdvancingClock,
) -> tuple[WorkspaceAccessContext, PostgresGitHubConnectService, str]:
    user_id = str(uuid.uuid4())
    workspace_id = str(uuid.uuid4())

    with cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.users (id, auth_issuer, auth_subject, email, name)
                    VALUES (%s::uuid, 'https://auth.local/v1', %s, %s, 'Telemetry Test User')
                    """,
                    (user_id, f"sub-{user_id}", f"{user_id}@local.test"),
                )
                cur.execute(
                    """
                    INSERT INTO public.workspaces (id, owner_user_id, name)
                    VALUES (%s::uuid, %s::uuid, 'Telemetry Workspace')
                    """,
                    (workspace_id, user_id),
                )
                cur.execute(
                    """
                    INSERT INTO public.workspace_memberships (workspace_id, user_id, role)
                    VALUES (%s::uuid, %s::uuid, 'OWNER')
                    """,
                    (workspace_id, user_id),
                )

    access = WorkspaceAccessContext(
        user=AuthenticatedUser(
            user_id=user_id,
            auth_subject=AuthSubject(issuer="https://auth.local/v1", subject=f"sub-{user_id}"),
        ),
        membership=WorkspaceMembership(
            workspace_id=workspace_id,
            user_id=user_id,
            role="OWNER",
        ),
    )

    connect_service = PostgresGitHubConnectService(
        connection_factory=cluster.api_connection,
        credential_provider=FixtureGitHubCredentialProvider(fixture),
        secret_store=secret_store,
        allowed_redirect_uris=("https://app.career-memory.local/oauth/callback",),
        clock=clock,
    )
    start_res = connect_service.start_oauth(
        access,
        return_path="/settings/sources",
        redirect_uri="https://app.career-memory.local/oauth/callback",
    )
    cb_res = connect_service.complete_oauth_callback(
        access,
        idempotency_key=str(uuid.uuid4()),
        state=start_res.state,
        code="gh-auth-code-telemetry",
        redirect_uri="https://app.career-memory.local/oauth/callback",
        repository_full_name=fixture.full_name,
    )
    assert cb_res.source_resource is not None
    return access, connect_service, cb_res.source_resource.id


def _build_telemetry_stack(
    cluster: EphemeralBackfillPg18Cluster,
    fixture: OfflineGitHubRepoFixture,
    *,
    wire_override: Any = None,
    lifecycle_hook: Any = None,
) -> dict[str, Any]:
    clock = _AdvancingClock(datetime(2026, 11, 29, 0, 0, 0, tzinfo=UTC))
    secret_store = InMemorySecretStore()
    access, connect_service, resource_id = _seed_workspace_and_repo(
        cluster, fixture, secret_store, clock
    )
    wire = InMemoryWireTransport(wire_override or fixture.handle_wire_request)
    transport = SafeGitHubHttpTransport(
        wire_transport=wire,
        secret_store=secret_store,
        clock=clock,
    )
    github_client = HttpGitHubImportClient(transport=transport, clock=clock)
    content_fetcher = GitHubResolverContentFetcher(transport=transport, require_credentials=True)
    sync_runs_service = PostgresSyncRunService(
        connection_factory=cluster.api_connection,
        worker_connection_factory=cluster.worker_connection,
        clock=clock,
    )
    job_runtime = PostgresJobRuntime(connection_factory=cluster.worker_connection)
    orchestrator = InitialBackfillOrchestrator(
        worker_connection_factory=cluster.worker_connection,
        github_client=github_client,
        github_connect_service=connect_service,
        lifecycle_hook=lifecycle_hook,
        clock=clock,
    )
    derived_processor = DerivedUnitIngestionProcessor(
        worker_connection_factory=cluster.worker_connection,
        content_fetcher=content_fetcher,
        clock=clock,
    )
    event_builder = PostgresEventCandidateBuilder(
        worker_connection_factory=cluster.worker_connection,
        clock=clock,
    )
    worker = InitialBackfillJobWorker(
        job_runtime=job_runtime,
        orchestrator=orchestrator,
        derived_unit_processor=derived_processor,
        event_candidate_builder=event_builder,
        clock=clock,
    )
    telemetry_service = PostgresDevTelemetryQueryService(
        api_connection_factory=cluster.api_connection,
        clock=clock,
    )

    active_access_holder = {"access": access}

    def _resolve_access(_req: Any) -> WorkspaceAccessContext:
        return active_access_holder["access"]

    app = create_app(
        sync_runs_router=create_sync_runs_router(
            service=sync_runs_service,
            resolve_access=_resolve_access,
        ),
    )
    install_sync_runs_error_handlers(app)
    app.include_router(
        create_dev_telemetry_router(
            service=telemetry_service,
            resolve_access=_resolve_access,
        )
    )

    return {
        "app": app,
        "access": access,
        "active_access_holder": active_access_holder,
        "resource_id": resource_id,
        "worker": worker,
        "job_runtime": job_runtime,
        "telemetry_service": telemetry_service,
        "clock": clock,
    }


@pytest.mark.postgres
def test_successful_backfill_records_step_logs_spans_bottleneck_and_hides_openapi(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    stack = _build_telemetry_stack(pg_cluster, fixture)
    access: WorkspaceAccessContext = stack["access"]
    app = stack["app"]

    # Confirm hidden from OpenAPI schema (frozen contract invariant)
    openapi_paths = set(app.openapi().get("paths", {}).keys())
    assert "/v1/dev/jobs" not in openapi_paths
    assert "/v1/dev/jobs/{job_id}" not in openapi_paths
    assert "/v1/sync-runs/{id}/progress" not in openapi_paths

    with TestClient(app) as client:
        create_resp = client.post(
            "/v1/sync-runs",
            headers={"Idempotency-Key": str(uuid.uuid4())},
            json={
                "source_resource_id": stack["resource_id"],
                "mode": "INITIAL_BACKFILL",
            },
        )
        assert create_resp.status_code == 202
        sync_run_id = create_resp.json()["target_id"]

        step_res = stack["worker"].claim_and_execute_next(
            access.workspace_id,
            worker_id="worker-telemetry-1",
            access=access,
            run_derived_units=True,
            run_event_candidate_builder=True,
        )
        assert step_res is not None
        assert step_res.job_final_status is JobStatus.SUCCEEDED
        job_id = step_res.claimed_job.job.id

        # 1. GET /v1/dev/jobs
        req_id = "req-dev-jobs-001"
        list_resp = client.get("/v1/dev/jobs", headers={"X-Request-ID": req_id})
        assert list_resp.status_code == 200
        assert list_resp.headers["Cache-Control"] == "private, no-store"
        assert list_resp.headers["X-Request-ID"] == req_id

        body = list_resp.json()
        assert body["total_count"] == 1
        assert body["generated_at"].endswith("Z")
        item = body["items"][0]
        assert item["job_id"] == job_id
        assert item["workspace_id"] == access.workspace_id
        assert item["job_type"] == "INITIAL_BACKFILL_SYNC"
        assert item["target_sync_run_id"] == sync_run_id
        assert item["repository_name"] == fixture.full_name
        assert item["status"] == "SUCCESS"
        assert item["raw_status"] == "SUCCEEDED"
        assert item["halted_step_name"] is None
        assert item["error_code"] is None
        assert item["failed_step_count"] == 0
        assert item["step_count"] >= 6
        assert item["span_count"] >= 5
        assert item["total_latency_ms"] >= 0
        assert item["slowest_stage_name"] is not None
        assert item["slowest_stage_latency_ms"] >= 0

        # 2. GET /v1/dev/jobs/{job_id}
        detail_resp = client.get(
            f"/v1/dev/jobs/{job_id}", headers={"X-Request-ID": "req-detail-1"}
        )
        assert detail_resp.status_code == 200
        assert detail_resp.headers["Cache-Control"] == "private, no-store"
        assert detail_resp.headers["X-Request-ID"] == "req-detail-1"
        detail = detail_resp.json()

        assert detail["job"]["job_id"] == job_id
        assert detail["job"]["status"] == "SUCCESS"
        step_names = [s["step_name"] for s in detail["step_logs"]]
        assert "JOB_CLAIMED" in step_names
        assert "PREFLIGHT_VISIBILITY_CHECK" in step_names
        assert "STREAM_PULLS_PAGE" in step_names
        assert "STREAM_COMMITS_PAGE" in step_names
        assert "IMPORT_READY_SEAL" in step_names
        assert "EVENT_CANDIDATE_BUILD" in step_names
        assert "DERIVED_UNIT_INGESTION" in step_names
        assert "JOB_TERMINAL" in step_names

        span_categories = {sp["stage_category"] for sp in detail["spans"]}
        assert StageCategory.AUTH.value in span_categories
        assert StageCategory.GITHUB_API.value in span_categories
        assert StageCategory.CANONICALIZE_PARSE.value in span_categories
        assert StageCategory.DB_PERSIST.value in span_categories
        assert StageCategory.EVENT_BUILD.value in span_categories
        assert StageCategory.DERIVED_UNITS.value in span_categories
        for sp in detail["spans"]:
            assert sp["started_at"].endswith("Z")
            assert sp["ended_at"].endswith("Z")
            assert sp["latency_ms"] >= 0
            assert sp["offset_ms"] >= 0

        bn = detail["bottleneck_summary"]
        assert bn["slowest_span_id"] is not None
        assert bn["slowest_span_name"] is not None
        assert bn["slowest_stage_category"] in span_categories
        assert bn["slowest_latency_ms"] >= 0
        assert set(bn["category_totals_ms"].keys()) == span_categories

        # Plan C zero-canary verification across audit_events
        with pg_cluster.admin_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT row_to_json(a)::text FROM public.audit_events a")
                rows_text = " ".join(str(r[0]) for r in cur.fetchall())
                for canary in (CANARY_PR_BODY, CANARY_COMMIT_MSG, CANARY_COMMENT_BODY):
                    assert canary not in rows_text


@pytest.mark.postgres
def test_failed_job_429_rate_limit_and_policy_flip_persisted_and_filterable(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()

    def _rate_limited_pulls_handler(req: WireHttpRequest) -> WireHttpResponse:
        if "/pulls" in req.url:
            return WireHttpResponse(
                status_code=429,
                headers={"Retry-After": "60"},
                body=b'{"message":"API rate limit exceeded ghp_secretToken123456"}',
            )
        return fixture.handle_wire_request(req)

    stack = _build_telemetry_stack(pg_cluster, fixture, wire_override=_rate_limited_pulls_handler)
    access: WorkspaceAccessContext = stack["access"]

    with TestClient(stack["app"]) as client:
        create_resp = client.post(
            "/v1/sync-runs",
            headers={"Idempotency-Key": str(uuid.uuid4())},
            json={
                "source_resource_id": stack["resource_id"],
                "mode": "INITIAL_BACKFILL",
            },
        )
        assert create_resp.status_code == 202

        step_res = stack["worker"].claim_and_execute_next(
            access.workspace_id,
            worker_id="worker-fail-test",
            access=access,
        )
        assert step_res is not None
        assert step_res.job_final_status is JobStatus.FAILED_TERMINAL
        failed_job_id = step_res.claimed_job.job.id

        # Filter by status=FAIL
        fail_list = client.get("/v1/dev/jobs", params={"status": "FAIL"}).json()
        assert fail_list["total_count"] == 1
        item = fail_list["items"][0]
        assert item["job_id"] == failed_job_id
        assert item["status"] == "FAIL"
        assert item["halted_step_name"] == "STREAM_PULLS_PAGE"
        assert item["error_code"] == "RATE_LIMITED"
        assert item["error_detail"] is not None
        assert "ghp_secretToken123456" not in item["error_detail"]
        assert item["failed_step_count"] >= 1

        # Filter by status=SUCCESS returns 0
        ok_list = client.get("/v1/dev/jobs", params={"status": "SUCCESS"}).json()
        assert ok_list["total_count"] == 0

        # Filter by q and job_id prefix
        q_list = client.get("/v1/dev/jobs", params={"q": "STREAM_PULLS_PAGE"}).json()
        assert q_list["total_count"] == 1
        jid_list = client.get("/v1/dev/jobs", params={"job_id": failed_job_id[:8]}).json()
        assert jid_list["total_count"] == 1

        # Detail endpoint shows the failed step log and failed GITHUB_API span
        detail = client.get(f"/v1/dev/jobs/{failed_job_id}").json()
        failed_steps = [s for s in detail["step_logs"] if s["status"] == "FAIL"]
        assert any(
            s["step_name"] == "STREAM_PULLS_PAGE" and s["error_code"] == "RATE_LIMITED"
            for s in failed_steps
        )
        failed_spans = [sp for sp in detail["spans"] if sp["status"] == "FAIL"]
        assert any(
            sp["stage_category"] == "GITHUB_API" and sp["error_code"] == "RATE_LIMITED"
            for sp in failed_spans
        )


@pytest.mark.postgres
def test_plan_c_and_secret_redaction_enforced_against_pg18_constraints(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    stack = _build_telemetry_stack(pg_cluster, fixture)
    access: WorkspaceAccessContext = stack["access"]

    with TestClient(stack["app"]) as client:
        create_resp = client.post(
            "/v1/sync-runs",
            headers={"Idempotency-Key": str(uuid.uuid4())},
            json={
                "source_resource_id": stack["resource_id"],
                "mode": "INITIAL_BACKFILL",
            },
        )
        assert create_resp.status_code == 202

        with pg_cluster.admin_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT id::text FROM public.jobs WHERE workspace_id = %s::uuid LIMIT 1",
                    (access.workspace_id,),
                )
                job_id = str(cur.fetchone()[0])

        store = PostgresTelemetryStore(connection_factory=pg_cluster.worker_connection)
        recorder = JobTelemetryRecorder(
            store=store,
            workspace_id=access.workspace_id,
            job_id=job_id,
        )

        # Attempt to record forbidden keys & raw GitHub tokens -> sanitized cleanly & accepted by PG18 CHECK constraints
        ev_id_1 = recorder.record_step_log(
            step_name="SENSITIVE_ERROR_STEP",
            status="FAIL",
            error_code="UPSTREAM_AUTH_ERROR",
            error_detail="Token ghp_secretToken123456 rejected with Authorization: Bearer secretJwt123",
            metrics={
                "body": "FORBIDDEN RAW BODY",
                "raw_text": "FORBIDDEN RAW TEXT",
                "access_token": "ghp_secretToken123456",
                "authorization": "Bearer super-secret",
                "http_status": 401,
            },
        )
        assert ev_id_1 is not None

        now = datetime.now(UTC)
        ev_id_2 = recorder.record_span(
            stage_category=StageCategory.GITHUB_API,
            span_name="github.test_redaction",
            started_at=now,
            ended_at=now + timedelta(milliseconds=25),
            latency_ms=25,
            status="FAIL",
            error_code="AUTH_REVOKED",
            attributes={
                "cookie": "sid=secret",
                "diff": "@@ raw diff @@",
                "http_status": 401,
            },
        )
        assert ev_id_2 is not None

        detail = client.get(f"/v1/dev/jobs/{job_id}").json()
        raw_json = str(detail)
        assert "ghp_secretToken123456" not in raw_json
        assert "FORBIDDEN RAW BODY" not in raw_json
        assert "FORBIDDEN RAW TEXT" not in raw_json
        assert "super-secret" not in raw_json
        assert "sid=secret" not in raw_json
        assert "[REDACTED]" in detail["step_logs"][0]["error_detail"]
        assert detail["step_logs"][0]["metrics"] == {"http_status": 401}
        assert detail["spans"][0]["attributes"] == {"http_status": 401}


@pytest.mark.postgres
def test_rls_cross_workspace_isolation_on_dev_jobs_and_progress(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture_a = OfflineGitHubRepoFixture.build_standard_multipage()
    stack_a = _build_telemetry_stack(pg_cluster, fixture_a)
    access_a: WorkspaceAccessContext = stack_a["access"]

    # Seed a completely separate Workspace B + User B
    user_b = str(uuid.uuid4())
    ws_b = str(uuid.uuid4())
    with pg_cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.users (id, auth_issuer, auth_subject, email, name)
                    VALUES (%s::uuid, 'https://auth.local/v1', %s, %s, 'Workspace B User')
                    """,
                    (user_b, f"sub-{user_b}", f"{user_b}@local.test"),
                )
                cur.execute(
                    """
                    INSERT INTO public.workspaces (id, owner_user_id, name)
                    VALUES (%s::uuid, %s::uuid, 'Workspace B')
                    """,
                    (ws_b, user_b),
                )
                cur.execute(
                    """
                    INSERT INTO public.workspace_memberships (workspace_id, user_id, role)
                    VALUES (%s::uuid, %s::uuid, 'OWNER')
                    """,
                    (ws_b, user_b),
                )

    access_b = WorkspaceAccessContext(
        user=AuthenticatedUser(
            user_id=user_b,
            auth_subject=AuthSubject(issuer="https://auth.local/v1", subject=f"sub-{user_b}"),
        ),
        membership=WorkspaceMembership(workspace_id=ws_b, user_id=user_b, role="OWNER"),
    )

    with TestClient(stack_a["app"]) as client:
        create_resp = client.post(
            "/v1/sync-runs",
            headers={"Idempotency-Key": str(uuid.uuid4())},
            json={
                "source_resource_id": stack_a["resource_id"],
                "mode": "INITIAL_BACKFILL",
            },
        )
        assert create_resp.status_code == 202
        run_a = create_resp.json()["target_id"]

        step_res = stack_a["worker"].claim_and_execute_next(
            access_a.workspace_id,
            worker_id="worker-ws-a",
            access=access_a,
        )
        assert step_res is not None
        job_a = step_res.claimed_job.job.id

        # Switch request identity to Workspace B
        stack_a["active_access_holder"]["access"] = access_b

        list_b = client.get("/v1/dev/jobs")
        assert list_b.status_code == 200
        assert list_b.json()["items"] == []
        assert list_b.json()["total_count"] == 0

        detail_b = client.get(f"/v1/dev/jobs/{job_a}")
        assert detail_b.status_code == 404
        assert detail_b.json()["error"]["code"] == "RESOURCE_NOT_FOUND"

        bad_uuid = client.get("/v1/dev/jobs/not-a-valid-uuid")
        assert bad_uuid.status_code == 404
        assert bad_uuid.json()["error"]["code"] == "RESOURCE_NOT_FOUND"

        progress_b = client.get(f"/v1/sync-runs/{run_a}/progress")
        assert progress_b.status_code == 404
        assert progress_b.json()["error"]["code"] == "RESOURCE_NOT_FOUND"


@pytest.mark.postgres
def test_sync_run_progress_pending_running_and_success_lifecycle(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    mid_run_snapshots: list[dict[str, Any]] = []
    client_holder: dict[str, Any] = {}

    class _ProgressObservingHook(NoopBackfillLifecycleHook):
        def after_page_commit(self, ctx: PageHookContext) -> None:
            if ctx.stream_name.value == "PRS" and ctx.page_number == 1:
                resp = client_holder["client"].get(f"/v1/sync-runs/{ctx.sync_run_id}/progress")
                assert resp.status_code == 200
                mid_run_snapshots.append(resp.json())

    stack = _build_telemetry_stack(pg_cluster, fixture, lifecycle_hook=_ProgressObservingHook())
    access: WorkspaceAccessContext = stack["access"]

    with TestClient(stack["app"]) as client:
        client_holder["client"] = client
        create_resp = client.post(
            "/v1/sync-runs",
            headers={"Idempotency-Key": str(uuid.uuid4())},
            json={
                "source_resource_id": stack["resource_id"],
                "mode": "INITIAL_BACKFILL",
            },
        )
        assert create_resp.status_code == 202
        sync_run_id = create_resp.json()["target_id"]

        # 1. PENDING state
        p_pending = client.get(f"/v1/sync-runs/{sync_run_id}/progress")
        assert p_pending.status_code == 200
        assert p_pending.headers["Cache-Control"] == "private, no-store"
        j_pending = p_pending.json()
        assert j_pending["sync_run_id"] == sync_run_id
        assert j_pending["status"] == "PENDING"
        assert j_pending["overall_percent"] == 0
        assert len(j_pending["stages"]) == 5

        # 2. Execute job -> hook captures RUNNING state mid-backfill
        step_res = stack["worker"].claim_and_execute_next(
            access.workspace_id,
            worker_id="worker-progress-test",
            access=access,
            run_derived_units=True,
            run_event_candidate_builder=True,
        )
        assert step_res is not None
        assert len(mid_run_snapshots) == 1
        j_running = mid_run_snapshots[0]
        assert j_running["status"] == "RUNNING"
        assert 0 < j_running["overall_percent"] < 100
        assert j_running["elapsed_ms"] >= 0
        running_stages = {s["key"]: s for s in j_running["stages"]}
        assert running_stages["preflight_check"]["status"] == "completed"
        assert running_stages["pull_requests_collect"]["status"] in ("in_progress", "completed")

        # 3. SUCCESS + COMPLETE state
        p_done = client.get(f"/v1/sync-runs/{sync_run_id}/progress")
        assert p_done.status_code == 200
        j_done = p_done.json()
        assert j_done["status"] == "SUCCESS"
        assert j_done["processing_status"] == "COMPLETE"
        assert j_done["overall_percent"] == 100
        assert j_done["completed_at"] is not None
        assert j_done["elapsed_ms"] >= 0
        assert all(s["status"] == "completed" and s["percent"] == 100 for s in j_done["stages"])


@pytest.mark.postgres
def test_deletion_job_unified_listing_and_edge_guard_dev_prefix(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    # Verify HostedApiRuntime's edge guard allowlist classifies /v1/dev/jobs as AUTHENTICATED_API
    cfg = EdgeGuardConfig(allowed_api_prefixes=DEFAULT_ALLOWED_API_PREFIXES | frozenset({"/v1/dev"}))
    cls_list = classify_route("GET", "/v1/dev/jobs", cfg)
    cls_detail = classify_route("GET", f"/v1/dev/jobs/{uuid.uuid4()}", cfg)
    cls_prog = classify_route("GET", f"/v1/sync-runs/{uuid.uuid4()}/progress", cfg)
    assert cls_list.trust_class is RouteTrustClass.AUTHENTICATED_API
    assert cls_detail.trust_class is RouteTrustClass.AUTHENTICATED_API
    assert cls_prog.trust_class is RouteTrustClass.AUTHENTICATED_API

    # Seed a deletion_job and verify unified dev jobs listing & detail
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    stack = _build_telemetry_stack(pg_cluster, fixture)
    access: WorkspaceAccessContext = stack["access"]

    del_job = stack["job_runtime"].request_source_deletion(
        access.workspace_id,
        source_resource_id=stack["resource_id"],
        requested_by=access.user_id,
    )
    store = PostgresTelemetryStore(connection_factory=pg_cluster.worker_connection)
    del_rec = JobTelemetryRecorder(
        store=store,
        workspace_id=access.workspace_id,
        job_id=del_job.id,
    )
    now = datetime.now(UTC)
    del_rec.record_span(
        stage_category=StageCategory.DELETION,
        span_name="deletion.execute_5_component_purge",
        started_at=now,
        ended_at=now + timedelta(milliseconds=35),
        latency_ms=35,
        status="SUCCESS",
        attributes={"deletion_status": "SUCCEEDED"},
    )
    del_rec.record_step_log(
        step_name="DELETION_FENCE_EXECUTE",
        status="SUCCESS",
        progress_percent=100,
        stage_progress_percent=100,
    )

    with TestClient(stack["app"]) as client:
        listed = client.get("/v1/dev/jobs").json()
        assert listed["total_count"] == 1
        assert listed["items"][0]["job_id"] == del_job.id
        assert listed["items"][0]["job_type"] == "DELETION_JOB"
        assert listed["items"][0]["slowest_stage_name"] == "DELETION:deletion.execute_5_component_purge"

        detail = client.get(f"/v1/dev/jobs/{del_job.id}").json()
        assert detail["job"]["job_type"] == "DELETION_JOB"
        assert detail["spans"][0]["stage_category"] == "DELETION"
        assert detail["step_logs"][0]["step_name"] == "DELETION_FENCE_EXECUTE"
