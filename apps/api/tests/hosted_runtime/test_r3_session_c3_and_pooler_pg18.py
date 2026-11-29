"""Real PG18 tests for Round 3 Track B1: C3 session repo summary, session query budget, and idle-only pooler check."""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any

import psycopg
import pytest

from career_memory_api.authz import (
    AuthenticatedUser,
    AuthSubject,
    WorkspaceAccessContext,
    WorkspaceMembership,
)
from career_memory_api.conformance.checks import default_repo_root
from career_memory_api.conformance.db_catalog import EphemeralConformancePg18Cluster
from career_memory_api.edge_guard.models import EdgeRuntimeCaps
from career_memory_api.github_provider.transport import (
    InMemoryWireTransport,
    WireHttpRequest,
    WireHttpResponse,
)
from career_memory_api.hosted_runtime.api_service import HostedApiRuntime
from career_memory_api.hosted_runtime.migration_runner import (
    enroll_pilot_user,
    run_staging_migrations,
)
from career_memory_api.hosted_runtime.models import (
    HostedApiServiceConfig,
    HostedDbPoolConfig,
)
from career_memory_api.hosted_runtime.pooler import HostedTransactionPool

pytestmark = pytest.mark.postgres

REPO_ROOT = default_repo_root()
MIGRATIONS_DIR = REPO_ROOT / "db" / "migrations"


@pytest.fixture(scope="module")
def pg18_session_env() -> Iterator[dict[str, str]]:
    with EphemeralConformancePg18Cluster(prefix="cm-r3-b1-sess-") as cluster:
        dbname = "cm_r3_b1_sess"
        cluster.create_database(dbname)
        admin_dsn = cluster.dsn(dbname)
        report = run_staging_migrations(
            admin_dsn,
            migrations_dir=MIGRATIONS_DIR,
            allow_insecure_local_test=True,
        )
        assert report.audit.passed is True
        with psycopg.connect(admin_dsn, autocommit=True) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    CREATE ROLE cm_api_r3_sess LOGIN PASSWORD 'api_pw'
                        NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;
                    GRANT cm_api_app TO cm_api_r3_sess;
                    """
                )
        api_dsn = f"postgresql://cm_api_r3_sess:api_pw@127.0.0.1:{cluster.port}/{dbname}"
        yield {"admin_dsn": admin_dsn, "api_dsn": api_dsn}


def test_c3_session_repo_summary_imported_github_estimate_unknown_cache_and_query_budget_pg18(
    pg18_session_env: dict[str, str],
) -> None:
    admin_dsn = pg18_session_env["admin_dsn"]
    api_dsn = pg18_session_env["api_dsn"]

    enrolled = enroll_pilot_user(
        admin_dsn,
        auth_issuer="https://auth.r3.test/v1",
        auth_subject=f"sub-c3-{uuid.uuid4()}",
        workspace_name="C3 Session WS",
        email="c3@r3.test",
        display_name="C3 User",
        github_login="seoyeon-dev",
        github_external_id="445566",
        public_repositories=[
            ("1001", "seoyeon-dev/imported-repo"),
            ("1002", "seoyeon-dev/estimate-repo"),
            ("1003", "seoyeon-dev/failing-repo"),
        ],
        allow_insecure_local_test=True,
    )
    res_imported, res_estimate, res_failing = enrolled.source_resource_ids
    ws_id = enrolled.workspace_id
    now = datetime.now(UTC)

    # Seed a SUCCESS sync run + 3 COMMIT and 2 PR source_objects for imported-repo
    with psycopg.connect(admin_dsn, autocommit=False) as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.sync_runs (
                        id, workspace_id, source_resource_id, plan_id, mode,
                        run_version, status, processing_status, import_ready,
                        plan_spec, retry_allowed, has_safe_checkpoint, source_drift,
                        created_at, updated_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid, 'INITIAL_BACKFILL',
                        2, 'SUCCESS', 'COMPLETE', true,
                        '{}'::jsonb, false, false, false, %s, %s
                    )
                    """,
                    (str(uuid.uuid4()), ws_id, res_imported, str(uuid.uuid4()), now, now),
                )
                for idx in range(3):
                    cur.execute(
                        """
                        INSERT INTO public.source_objects (
                            id, workspace_id, source_resource_id, object_type,
                            provider_object_id, lifecycle_state
                        )
                        VALUES (%s::uuid, %s::uuid, %s::uuid, 'COMMIT', %s, 'ACTIVE')
                        """,
                        (str(uuid.uuid4()), ws_id, res_imported, f"sha-{idx}"),
                    )
                for idx in range(2):
                    cur.execute(
                        """
                        INSERT INTO public.source_objects (
                            id, workspace_id, source_resource_id, object_type,
                            provider_object_id, lifecycle_state
                        )
                        VALUES (%s::uuid, %s::uuid, %s::uuid, 'PR', %s, 'ACTIVE')
                        """,
                        (str(uuid.uuid4()), ws_id, res_imported, f"pr#{idx + 1}"),
                    )

    seen_auth_headers: list[str | None] = []

    def _github_handler(req: WireHttpRequest) -> WireHttpResponse:
        seen_auth_headers.append(req.headers.get("Authorization"))
        url = req.url
        if "failing-repo" in url:
            raise TimeoutError("simulated GitHub timeout")
        if url.endswith("/repos/seoyeon-dev/imported-repo"):
            return WireHttpResponse(
                status_code=200,
                headers={"Content-Type": "application/json"},
                body=json.dumps(
                    {
                        "description": "Production ledger engine",
                        "language": "Python",
                        "default_branch": "develop",
                        "pushed_at": "2026-11-20T05:30:00Z",
                    }
                ).encode("utf-8"),
            )
        if url.endswith("/repos/seoyeon-dev/estimate-repo"):
            return WireHttpResponse(
                status_code=200,
                headers={"Content-Type": "application/json"},
                body=json.dumps(
                    {
                        "description": "Frontend dashboard workspace",
                        "language": "TypeScript",
                        "default_branch": "main",
                        "pushed_at": "2026-11-28T11:00:00Z",
                    }
                ).encode("utf-8"),
            )
        if "/repos/seoyeon-dev/estimate-repo/commits?" in url:
            return WireHttpResponse(
                status_code=200,
                headers={
                    "Content-Type": "application/json",
                    "Link": (
                        '<https://api.github.com/repos/seoyeon-dev/estimate-repo/commits?per_page=1&page=2>; rel="next", '
                        '<https://api.github.com/repos/seoyeon-dev/estimate-repo/commits?per_page=1&page=147>; rel="last"'
                    ),
                },
                body=b'[{"sha":"abc123"}]',
            )
        if "/repos/seoyeon-dev/estimate-repo/pulls?" in url:
            return WireHttpResponse(
                status_code=200,
                headers={
                    "Content-Type": "application/json",
                    "Link": (
                        '<https://api.github.com/repos/seoyeon-dev/estimate-repo/pulls?state=all&per_page=1&page=29>; rel="last"'
                    ),
                },
                body=b'[{"number":29}]',
            )
        return WireHttpResponse(status_code=404, headers={}, body=b"{}")

    wire = InMemoryWireTransport(_github_handler)
    fake_now = [1000.0]

    cfg = HostedApiServiceConfig(
        db_pool=HostedDbPoolConfig(
            database_url=api_dsn,
            min_size=1,
            max_size=2,
            require_tls=False,
            allow_insecure_local_test=True,
            expected_role_group="cm_api_app",
        ),
        jwt_issuer="https://auth.r3.test/v1",
        jwks_url="http://127.0.0.1:1/jwks",
        allow_http_loopback_for_tests=True,
    )
    runtime = HostedApiRuntime(cfg, github_wire_transport=wire)
    runtime._monotonic_clock = lambda: fake_now[0]

    access = WorkspaceAccessContext(
        user=AuthenticatedUser(
            user_id=enrolled.user_id,
            auth_subject=AuthSubject(issuer="https://auth.r3.test/v1", subject="sub-c3"),
        ),
        membership=WorkspaceMembership(
            workspace_id=ws_id,
            user_id=enrolled.user_id,
            role="OWNER",
        ),
    )

    try:
        # Warm up role verification
        with runtime.pool.connection():
            pass

        executed_queries: list[str] = []

        class _CountingCursor(psycopg.Cursor):
            def execute(self, query: Any, params: Any = None, **kwargs: Any) -> Any:
                executed_queries.append(str(query).strip().splitlines()[0][:80])
                return super().execute(query, params, **kwargs)

        orig_pool_conn = runtime.pool._pool.connection

        @contextmanager
        def _counting_pool_conn() -> Iterator[psycopg.Connection]:
            with orig_pool_conn() as c:
                prev = c.cursor_factory
                c.cursor_factory = _CountingCursor
                try:
                    yield c
                finally:
                    c.cursor_factory = prev

        runtime.pool._pool.connection = _counting_pool_conn  # type: ignore[method-assign]

        # 1. First session build: verify O(1) SQL query count (<= 6 for 3 repos; actual 4)
        payload = runtime.build_session_payload(
            access=access,
            workspace_name="C3 Session WS",
            user_display_name="C3 User",
            user_email="c3@r3.test",
            ephemeral_github_token="ghp_ephemeral_test_token_123",
        )
        assert len(executed_queries) <= 6, (
            f"Session query budget exceeded for 3 repos: {len(executed_queries)} -> {executed_queries}"
        )

        # Verify request-scoped ephemeral token was forwarded and never stored on runtime
        assert any(h == "Bearer ghp_ephemeral_test_token_123" for h in seen_auth_headers)
        assert runtime._ephemeral_public_github_token is None

        by_name = {r.repository_full_name: r for r in payload.resources}

        # IMPORTED repo: counts come from DB, NOT GitHub commits/pulls endpoints
        imp = by_name["seoyeon-dev/imported-repo"]
        assert imp.count_source == "IMPORTED"
        assert imp.estimated_commits == 3
        assert imp.estimated_pull_requests == 2
        assert imp.description == "Production ledger engine"
        assert imp.primary_language == "Python"
        assert imp.default_branch == "develop"
        assert imp.last_pushed_at == "2026-11-20T05:30:00Z"
        assert not any("/imported-repo/commits" in r.url or "/imported-repo/pulls" in r.url for r in wire.requests)

        # GITHUB_ESTIMATE repo: counts come from Link rel="last"
        est = by_name["seoyeon-dev/estimate-repo"]
        assert est.count_source == "GITHUB_ESTIMATE"
        assert est.estimated_commits == 147
        assert est.estimated_pull_requests == 29
        assert est.description == "Frontend dashboard workspace"
        assert est.primary_language == "TypeScript"
        assert est.default_branch == "main"
        assert est.last_pushed_at == "2026-11-28T11:00:00Z"

        # UNKNOWN / failing GitHub repo: session still succeeds with empty strings & None (NO placeholders!)
        fail = by_name["seoyeon-dev/failing-repo"]
        assert fail.count_source == "UNKNOWN"
        assert fail.estimated_commits is None
        assert fail.estimated_pull_requests is None
        assert fail.description == ""
        assert fail.primary_language == ""
        assert fail.default_branch == ""
        assert fail.last_pushed_at is None
        assert "Allowlisted" not in fail.description

        # 2. Second session build within 10-minute TTL cache -> cached repos make 0 GitHub requests!
        wire_count_after_first = len(wire.requests)
        fake_now[0] += 120.0  # +2 minutes (< 10 minutes)
        runtime.build_session_payload(
            access=access,
            workspace_name="C3 Session WS",
            user_display_name="C3 User",
            user_email="c3@r3.test",
        )
        new_urls = [r.url for r in wire.requests[wire_count_after_first:]]
        assert not any("imported-repo" in u or "estimate-repo" in u for u in new_urls)

        # 3. Advance past 10-minute TTL -> cache expires and refreshes
        wire_count_before_expire = len(wire.requests)
        fake_now[0] += 601.0
        runtime.build_session_payload(
            access=access,
            workspace_name="C3 Session WS",
            user_display_name="C3 User",
            user_email="c3@r3.test",
        )
        refreshed_urls = [r.url for r in wire.requests[wire_count_before_expire:]]
        assert any("imported-repo" in u for u in refreshed_urls)
        assert any("estimate-repo" in u for u in refreshed_urls)
    finally:
        runtime.close()


def test_pooler_idle_only_liveness_check_and_edge_timeout_default_pg18(
    pg18_session_env: dict[str, str],
) -> None:
    # EdgeRuntimeCaps default API slice timeout increased to 60s for multi-stage BYOK LLM pipelines
    assert EdgeRuntimeCaps().api_request_slice_timeout_seconds == 60.0

    api_dsn = pg18_session_env["api_dsn"]
    fake_clock = [500.0]
    pool = HostedTransactionPool(
        HostedDbPoolConfig(
            database_url=api_dsn,
            min_size=1,
            max_size=1,
            require_tls=False,
            allow_insecure_local_test=True,
            expected_role_group="cm_api_app",
        ),
        idle_check_threshold_seconds=15.0,
        monotonic_clock=lambda: fake_clock[0],
    )
    try:
        # Checkout #1: new connection (no prior last_used) -> runs liveness check
        with pool.connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
        assert pool._liveness_checks_run == 1
        assert pool._liveness_checks_skipped == 0

        # Checkout #2 (2s later, hot connection < 15s) -> skips liveness check (0 extra RTT!)
        fake_clock[0] += 2.0
        with pool.connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
        assert pool._liveness_checks_run == 1
        assert pool._liveness_checks_skipped == 1

        # Checkout #3 (20s later, idle >= 15s) -> runs liveness check (preserves #88 idle protection!)
        fake_clock[0] += 20.0
        with pool.connection() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
        assert pool._liveness_checks_run == 2
        assert pool._liveness_checks_skipped == 1
    finally:
        pool.close()
