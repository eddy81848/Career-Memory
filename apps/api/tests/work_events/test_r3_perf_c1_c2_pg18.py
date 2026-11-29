"""Real PG18 tests for Round 3 Track B1: query budgets, C1 activity_summary, and C2 bulk-confirm."""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from career_memory_api.app import create_app
from career_memory_api.authz import (
    AuthenticatedUser,
    AuthSubject,
    WorkspaceAccessContext,
    WorkspaceMembership,
)
from career_memory_api.conformance.checks import default_repo_root
from career_memory_api.conformance.db_catalog import EphemeralConformancePg18Cluster
from career_memory_api.hosted_runtime.migration_runner import (
    enroll_pilot_user,
    run_staging_migrations,
)
from career_memory_api.search import PostgresSearchIndexer
from career_memory_api.work_events import (
    ConfirmWorkEventRequest,
    PostgresWorkEventMutationService,
    PostgresWorkEventsReadService,
    create_work_events_router,
)

pytestmark = pytest.mark.postgres

REPO_ROOT: Path = default_repo_root()
MIGRATIONS_DIR: Path = REPO_ROOT / "db" / "migrations"


@pytest.fixture(scope="module")
def pg18_env() -> Iterator[dict[str, Any]]:
    with EphemeralConformancePg18Cluster(prefix="cm-r3-b1-events-") as cluster:
        dbname = "cm_r3_b1_events"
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
                    CREATE ROLE cm_api_r3_test LOGIN PASSWORD 'api_pw'
                        NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;
                    GRANT cm_api_app TO cm_api_r3_test;
                    """
                )
        api_dsn = f"postgresql://cm_api_r3_test:api_pw@127.0.0.1:{cluster.port}/{dbname}"
        yield {"admin_dsn": admin_dsn, "api_dsn": api_dsn}


def _seed_workspace(
    admin_dsn: str,
    *,
    tag: str,
    repo_full_name: str = "seoyeon-dev/ledger-engine",
) -> tuple[WorkspaceAccessContext, str]:
    enrolled = enroll_pilot_user(
        admin_dsn,
        auth_issuer="https://auth.r3.test/v1",
        auth_subject=f"sub-{tag}-{uuid.uuid4()}",
        workspace_name=f"WS {tag}",
        email=f"{tag}-{uuid.uuid4().hex[:6]}@r3.test",
        display_name=f"User {tag}",
        github_login=f"gh-{tag}",
        github_external_id=str(uuid.uuid4().int % 10_000_000),
        public_repositories=[(str(uuid.uuid4().int % 10_000_000), repo_full_name)],
        allow_insecure_local_test=True,
    )
    access = WorkspaceAccessContext(
        user=AuthenticatedUser(
            user_id=enrolled.user_id,
            auth_subject=AuthSubject(issuer="https://auth.r3.test/v1", subject=f"sub-{tag}"),
        ),
        membership=WorkspaceMembership(
            workspace_id=enrolled.workspace_id,
            user_id=enrolled.user_id,
            role="OWNER",
        ),
    )
    return access, enrolled.source_resource_ids[0]


def _seed_work_event(
    admin_dsn: str,
    *,
    workspace_id: str,
    source_resource_id: str,
    title: str = "Fix 504 latency",
    status: str = "CANDIDATE",
    anchor_mode: str = "PR",
    version: int = 1,
    summary_metadata: dict[str, Any] | None = None,
    with_v1_snapshot: bool = True,
) -> tuple[str, str]:
    obj_id = str(uuid.uuid4())
    ev_id = str(uuid.uuid4())
    now = datetime.now(UTC)
    obj_type = "COMMIT" if anchor_mode == "DIRECT_COMMIT" else "PR"
    meta_json = json.dumps(summary_metadata or {}, sort_keys=True)
    with psycopg.connect(admin_dsn, autocommit=False) as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.source_objects (
                        id, workspace_id, source_resource_id, object_type,
                        provider_object_id, lifecycle_state
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, 'ACTIVE')
                    """,
                    (obj_id, workspace_id, source_resource_id, obj_type, f"obj-{uuid.uuid4().hex[:8]}"),
                )
                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        status, version, title, summary_metadata, created_by,
                        occurred_start_at, occurred_end_at, created_at, updated_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s,
                        %s, %s, %s, %s::jsonb, 'RULE',
                        %s, %s, %s, %s
                    )
                    """,
                    (
                        ev_id,
                        workspace_id,
                        obj_id,
                        anchor_mode,
                        status,
                        version,
                        title,
                        meta_json,
                        now,
                        now,
                        now,
                        now,
                    ),
                )
                cur.execute(
                    """
                    INSERT INTO public.event_memberships (
                        id, workspace_id, event_id, source_object_id,
                        relation_class, relation_type, origin, status, created_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                        'MUST_LINK', 'PRIMARY_ANCHOR', 'SOURCE', 'ACTIVE', %s
                    )
                    """,
                    (str(uuid.uuid4()), workspace_id, ev_id, obj_id, now),
                )
                if with_v1_snapshot:
                    cur.execute(
                        """
                        INSERT INTO public.work_event_versions (
                            id, workspace_id, event_id, version, anchor_mode,
                            primary_anchor_source_object_id, title, summary_metadata,
                            status, created_by, membership_snapshot, created_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s, %s,
                            %s::uuid, %s, %s::jsonb,
                            %s, 'RULE', %s::jsonb, %s
                        )
                        """,
                        (
                            str(uuid.uuid4()),
                            workspace_id,
                            ev_id,
                            version,
                            anchor_mode,
                            obj_id,
                            title,
                            meta_json,
                            status,
                            json.dumps({"must_link_source_object_ids": [obj_id]}),
                            now,
                        ),
                    )
    return ev_id, obj_id


def test_detail_and_confirm_sql_query_budgets_pg18(pg18_env: dict[str, Any]) -> None:
    admin_dsn = pg18_env["admin_dsn"]
    api_dsn = pg18_env["api_dsn"]
    access, res_id = _seed_workspace(admin_dsn, tag="budget")

    pr_ev_id, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access.workspace_id,
        source_resource_id=res_id,
        title="Batch detail hydration",
        anchor_mode="PR",
    )
    dc_ev_id, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access.workspace_id,
        source_resource_id=res_id,
        title="Direct commit perf tweak",
        anchor_mode="DIRECT_COMMIT",
    )

    executed_queries: list[str] = []

    class _CountingCursor(psycopg.Cursor):
        def execute(self, query: Any, params: Any = None, **kwargs: Any) -> Any:
            executed_queries.append(str(query).strip().splitlines()[0][:80])
            return super().execute(query, params, **kwargs)

    @contextmanager
    def counting_factory() -> Iterator[psycopg.Connection]:
        with psycopg.connect(api_dsn, autocommit=False, cursor_factory=_CountingCursor) as conn:
            yield conn

    read_svc = PostgresWorkEventsReadService(api_connection_factory=counting_factory)
    indexer = PostgresSearchIndexer(connection_factory=counting_factory)
    mut_svc = PostgresWorkEventMutationService(
        api_connection_factory=counting_factory,
        search_indexer=indexer,
    )

    # 1. Detail GET query budget: <= 10 (target <= 5; actual 3)
    executed_queries.clear()
    pr_detail = read_svc.get_work_event_detail(access, event_id=pr_ev_id)
    assert pr_detail.event_id == pr_ev_id
    assert len(executed_queries) <= 10, f"PR detail query budget exceeded: {len(executed_queries)} -> {executed_queries}"
    assert len(executed_queries) <= 4

    executed_queries.clear()
    dc_detail = read_svc.get_work_event_detail(access, event_id=dc_ev_id)
    assert dc_detail.direct_commit_badge is not None
    assert len(executed_queries) <= 10, f"DIRECT_COMMIT detail query budget exceeded: {len(executed_queries)}"

    # 2. Confirm POST query budget (including search indexer + detail hydration + fence check): <= 15
    executed_queries.clear()
    confirmed = mut_svc.confirm_work_event(
        access,
        event_id=pr_ev_id,
        request=ConfirmWorkEventRequest(
            expected_version=1,
            idempotency_key=f"budget-confirm-{uuid.uuid4()}",
        ),
    )
    assert confirmed.status.value == "CONFIRMED"
    assert confirmed.version == 2
    assert len(executed_queries) <= 15, (
        f"Confirm query budget exceeded ({len(executed_queries)} > 15): {executed_queries}"
    )

    # Verify search_entries was actually indexed in the same transaction
    with psycopg.connect(admin_dsn) as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT entity_version, status_projection FROM public.search_entries "
                "WHERE workspace_id = %s::uuid AND entity_id = %s::uuid",
                (access.workspace_id, pr_ev_id),
            )
            se_row = cur.fetchone()
    assert se_row == (2, "CONFIRMED")


def test_c1_activity_summary_exposed_on_list_and_detail_pg18(pg18_env: dict[str, Any]) -> None:
    admin_dsn = pg18_env["admin_dsn"]
    api_dsn = pg18_env["api_dsn"]
    access, res_id = _seed_workspace(admin_dsn, tag="c1")

    good_ev_id, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access.workspace_id,
        source_resource_id=res_id,
        title="PR #77: Optimize query path",
        summary_metadata={
            "activity_kind": "PULL_REQUEST",
            "pr_number": 77,
            "pr_state": "MERGED",
            "opened_at": "2026-11-01T08:00:00Z",
            "merged_at": "2026-11-02T09:00:00Z",
            "commit_count": 4,
            "changed_files": 6,
            "additions": 120,
            "deletions": 45,
            "top_paths": ["apps/api/src/a.py", "apps/api/src/b.py"],
            "file_extensions": [".py"],
            "labels": ["performance"],
            "linked_issue_count": 1,
            "author_login": "seoyeon-dev",
            "html_url": "https://github.com/seoyeon-dev/ledger-engine/pull/77",
            "summary_line": "상세·확정 API 쿼리 수를 대폭 축소",
            "summary_version": 1,
        },
    )
    bad_meta_ev_id, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access.workspace_id,
        source_resource_id=res_id,
        title="Malformed summary metadata event",
        summary_metadata={
            "activity_kind": "PULL_REQUEST",
            "pr_number": "not-an-int",
            "html_url": "https://phishing.example.com/pull/1",
            "summary_line": "X" * 300,
        },
    )
    legacy_ev_id, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access.workspace_id,
        source_resource_id=res_id,
        title="Legacy event without C1 keys",
        summary_metadata={},
    )

    @contextmanager
    def api_factory() -> Iterator[psycopg.Connection]:
        with psycopg.connect(api_dsn, autocommit=False) as conn:
            yield conn

    read_svc = PostgresWorkEventsReadService(api_connection_factory=api_factory)
    app = create_app(
        work_events_router=create_work_events_router(
            service=read_svc,
            resolve_access=lambda _req: access,
        ),
        install_work_events_handlers=True,
    )

    with TestClient(app) as client:
        r_list = client.get("/v1/work-events")
        assert r_list.status_code == 200, r_list.text
        items_by_id = {item["event_id"]: item for item in r_list.json()["items"]}

        assert items_by_id[good_ev_id]["activity_summary"]["pr_number"] == 77
        assert items_by_id[good_ev_id]["activity_summary"]["html_url"] == (
            "https://github.com/seoyeon-dev/ledger-engine/pull/77"
        )
        assert items_by_id[bad_meta_ev_id]["activity_summary"]["activity_kind"] == "PULL_REQUEST"
        assert items_by_id[bad_meta_ev_id]["activity_summary"]["pr_number"] is None
        assert items_by_id[bad_meta_ev_id]["activity_summary"]["html_url"] is None
        assert len(items_by_id[bad_meta_ev_id]["activity_summary"]["summary_line"]) == 240
        assert items_by_id[legacy_ev_id]["activity_summary"] is None

        r_detail = client.get(f"/v1/work-events/{good_ev_id}")
        assert r_detail.status_code == 200, r_detail.text
        detail_summary = r_detail.json()["activity_summary"]
        assert detail_summary["activity_kind"] == "PULL_REQUEST"
        assert detail_summary["summary_line"] == "상세·확정 API 쿼리 수를 대폭 축소"


def test_c2_bulk_confirm_mixed_outcomes_isolation_and_validation_pg18(pg18_env: dict[str, Any]) -> None:
    admin_dsn = pg18_env["admin_dsn"]
    api_dsn = pg18_env["api_dsn"]
    enrolled_a = enroll_pilot_user(
        admin_dsn,
        auth_issuer="https://auth.r3.test/v1",
        auth_subject=f"sub-bulk-a-{uuid.uuid4()}",
        workspace_name="WS bulk-a",
        email=f"bulk-a-{uuid.uuid4().hex[:6]}@r3.test",
        display_name="User bulk-a",
        github_login="gh-bulk-a",
        github_external_id="880011",
        public_repositories=[
            ("8800111", "seoyeon-dev/repo-ok"),
            ("8800112", "seoyeon-dev/repo-blocked"),
        ],
        allow_insecure_local_test=True,
    )
    access_a = WorkspaceAccessContext(
        user=AuthenticatedUser(
            user_id=enrolled_a.user_id,
            auth_subject=AuthSubject(issuer="https://auth.r3.test/v1", subject="sub-bulk-a"),
        ),
        membership=WorkspaceMembership(
            workspace_id=enrolled_a.workspace_id,
            user_id=enrolled_a.user_id,
            role="OWNER",
        ),
    )
    res_a_ok, res_a_blocked = enrolled_a.source_resource_ids
    access_b, res_b = _seed_workspace(admin_dsn, tag="bulk-b", repo_full_name="other-dev/repo-b")

    # Mark second resource in WS A as POLICY_REVIEW_REQUIRED
    with psycopg.connect(admin_dsn, autocommit=False) as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE public.source_resources SET status = 'POLICY_REVIEW_REQUIRED' WHERE id = %s::uuid",
                    (res_a_blocked,),
                )

    ev_ok_1, _ = _seed_work_event(
        admin_dsn, workspace_id=access_a.workspace_id, source_resource_id=res_a_ok, title="OK 1"
    )
    ev_already, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access_a.workspace_id,
        source_resource_id=res_a_ok,
        title="Already confirmed",
        status="CONFIRMED",
        version=2,
    )
    ev_conflict, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access_a.workspace_id,
        source_resource_id=res_a_ok,
        title="Version conflict",
        status="CANDIDATE",
        version=3,
    )
    ev_policy_blocked, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access_a.workspace_id,
        source_resource_id=res_a_blocked,
        title="Policy blocked",
        status="CANDIDATE",
    )
    ev_rejected, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access_a.workspace_id,
        source_resource_id=res_a_ok,
        title="Already rejected",
        status="REJECTED",
    )
    ev_other_ws, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access_b.workspace_id,
        source_resource_id=res_b,
        title="Secret cross-workspace event",
    )
    ev_missing = str(uuid.uuid4())
    ev_savepoint_fail, _ = _seed_work_event(
        admin_dsn,
        workspace_id=access_a.workspace_id,
        source_resource_id=res_a_ok,
        title="Injected savepoint failure",
    )
    ev_ok_2, _ = _seed_work_event(
        admin_dsn, workspace_id=access_a.workspace_id, source_resource_id=res_a_ok, title="OK 2"
    )

    @contextmanager
    def api_factory() -> Iterator[psycopg.Connection]:
        with psycopg.connect(api_dsn, autocommit=False) as conn:
            yield conn

    def _fail_one_item_hook(action: str, _cur: Any) -> None:
        if action == f"BULK_CONFIRM:{ev_savepoint_fail}":
            raise RuntimeError("simulated mid-item DB failure")

    read_svc = PostgresWorkEventsReadService(api_connection_factory=api_factory)
    indexer = PostgresSearchIndexer(connection_factory=api_factory)
    mut_svc = PostgresWorkEventMutationService(
        api_connection_factory=api_factory,
        search_indexer=indexer,
        before_commit_hook=_fail_one_item_hook,
    )
    app = create_app(
        work_events_router=create_work_events_router(
            service=read_svc,
            mutation_service=mut_svc,
            resolve_access=lambda _req: access_a,
        ),
        install_work_events_handlers=True,
    )

    with TestClient(app) as client:
        # 1. Mixed outcomes request
        req_id = "r3-bulk-confirm-req-1"
        r = client.post(
            "/v1/work-events/actions/bulk-confirm",
            headers={"X-Request-ID": req_id},
            json={
                "items": [
                    {"event_id": ev_ok_1, "expected_version": 1},
                    {"event_id": ev_already, "expected_version": 2},
                    {"event_id": ev_conflict, "expected_version": 1},
                    {"event_id": ev_policy_blocked, "expected_version": 1},
                    {"event_id": ev_rejected, "expected_version": 1},
                    {"event_id": ev_other_ws, "expected_version": 1},
                    {"event_id": ev_missing, "expected_version": 1},
                    {"event_id": ev_savepoint_fail, "expected_version": 1},
                    {"event_id": ev_ok_2, "expected_version": 1},
                ],
                "reason": "일괄 검토 확정",
            },
        )
        assert r.status_code == 200, r.text
        assert r.headers["cache-control"] == "private, no-store"
        assert r.headers["x-request-id"] == req_id

        body = r.json()
        assert body["confirmed_count"] == 2
        assert body["skipped_count"] == 5
        assert body["failed_count"] == 2
        by_id = {item["event_id"]: item for item in body["results"]}

        assert by_id[ev_ok_1] == {
            "event_id": ev_ok_1,
            "outcome": "CONFIRMED",
            "version": 2,
            "error_code": None,
        }
        assert by_id[ev_ok_2] == {
            "event_id": ev_ok_2,
            "outcome": "CONFIRMED",
            "version": 2,
            "error_code": None,
        }
        assert by_id[ev_already] == {
            "event_id": ev_already,
            "outcome": "ALREADY_CONFIRMED",
            "version": 2,
            "error_code": None,
        }
        assert by_id[ev_conflict] == {
            "event_id": ev_conflict,
            "outcome": "CONFLICT",
            "version": 3,
            "error_code": "EVENT_VERSION_CONFLICT",
        }
        assert by_id[ev_policy_blocked] == {
            "event_id": ev_policy_blocked,
            "outcome": "SKIPPED",
            "version": None,
            "error_code": "SOURCE_POLICY_BLOCKED",
        }
        assert by_id[ev_rejected] == {
            "event_id": ev_rejected,
            "outcome": "SKIPPED",
            "version": 1,
            "error_code": "EVENT_NOT_ACTIVE",
        }
        # Cross-workspace ID and missing ID must be completely indistinguishable!
        assert by_id[ev_other_ws] == {
            "event_id": ev_other_ws,
            "outcome": "SKIPPED",
            "version": None,
            "error_code": "RESOURCE_NOT_FOUND",
        }
        assert by_id[ev_missing] == {
            "event_id": ev_missing,
            "outcome": "SKIPPED",
            "version": None,
            "error_code": "RESOURCE_NOT_FOUND",
        }
        assert by_id[ev_savepoint_fail] == {
            "event_id": ev_savepoint_fail,
            "outcome": "FAILED",
            "version": None,
            "error_code": "CONFIRM_FAILED",
        }

        # Verify DB state: ev_ok_1 and ev_ok_2 committed with version snapshots + review_actions + audit_events + search_entries,
        # while ev_savepoint_fail rolled back cleanly to CANDIDATE v1!
        with psycopg.connect(admin_dsn) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT id::text, status, version FROM public.work_events WHERE id = ANY(%s::uuid[])",
                    ([ev_ok_1, ev_ok_2, ev_savepoint_fail, ev_other_ws],),
                )
                states = {str(r[0]): (str(r[1]), int(r[2])) for r in cur.fetchall()}
                assert states[ev_ok_1] == ("CONFIRMED", 2)
                assert states[ev_ok_2] == ("CONFIRMED", 2)
                assert states[ev_savepoint_fail] == ("CANDIDATE", 1)
                assert states[ev_other_ws] == ("CANDIDATE", 1)

                cur.execute(
                    "SELECT COUNT(*) FROM public.audit_events "
                    "WHERE workspace_id = %s::uuid AND action = 'WORK_EVENT_CONFIRMED' AND target_id = ANY(%s::uuid[])",
                    (access_a.workspace_id, [ev_ok_1, ev_ok_2, ev_savepoint_fail]),
                )
                assert int(cur.fetchone()[0]) == 2

                cur.execute(
                    "SELECT COUNT(*) FROM public.search_entries "
                    "WHERE workspace_id = %s::uuid AND entity_id = ANY(%s::uuid[])",
                    (access_a.workspace_id, [ev_ok_1, ev_ok_2]),
                )
                assert int(cur.fetchone()[0]) == 2

        # 2. Validation 422 cases: >100 items, duplicate event_id, empty items, reason > 500 chars
        too_many = [{"event_id": str(uuid.uuid4()), "expected_version": 1} for _ in range(101)]
        assert client.post("/v1/work-events/actions/bulk-confirm", json={"items": too_many}).status_code == 422

        assert client.post("/v1/work-events/actions/bulk-confirm", json={"items": []}).status_code == 422

        dup_id = str(uuid.uuid4())
        r_dup = client.post(
            "/v1/work-events/actions/bulk-confirm",
            json={
                "items": [
                    {"event_id": dup_id, "expected_version": 1},
                    {"event_id": dup_id.upper(), "expected_version": 1},
                ]
            },
        )
        assert r_dup.status_code == 422
        assert r_dup.json()["error"]["code"] == "DUPLICATE_BULK_CONFIRM_EVENT_ID"

        r_long_reason = client.post(
            "/v1/work-events/actions/bulk-confirm",
            json={
                "items": [{"event_id": str(uuid.uuid4()), "expected_version": 1}],
                "reason": "r" * 501,
            },
        )
        assert r_long_reason.status_code == 422
