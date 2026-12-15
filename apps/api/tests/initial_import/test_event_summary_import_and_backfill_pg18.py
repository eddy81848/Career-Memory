"""PG18 integration tests for ROUND3-TRACK-B2 event summary data generation & backfill enrichment.

Verifies:
1. Real PR titles and commit subjects (first line only) reflected in work_events.title &
   complete C1 summary_metadata (summary_version=1, summary_line, stats, top_paths, file_extensions).
2. Commit message body (line 2+) and PR body/patch canaries NEVER stored anywhere in PostgreSQL.
3. PR detail single-fetch 429/500 failure & per-run budget cap degrade cleanly to partial enrichment
   without failing initial import.
4. User-edited titles (version=1 non-placeholder and version>1) and user decisions
   (CONFIRMED, REJECTED) are strictly preserved by both candidate builder and backfill enricher.
5. EventSummaryBackfillEnricher is 100% idempotent (pass 2 makes 0 GitHub calls & 0 DB writes)
   and handles mid-pass 429 rate-limits cleanly with subsequent recovery.
6. Every persisted summary_metadata passes Plan C forbidden-raw-key and secret-key guards.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

import pytest

from career_memory_api.auth.oauth import InMemorySecretStore
from career_memory_api.authz import (
    AuthenticatedUser,
    AuthSubject,
    WorkspaceAccessContext,
    WorkspaceMembership,
)
from career_memory_api.event_candidates import (
    SUMMARY_METADATA_VERSION,
    EventSummaryBackfillEnricher,
    PostgresEventCandidateBuilder,
)
from career_memory_api.github_connect import PostgresGitHubConnectService
from career_memory_api.github_provider import (
    HttpGitHubImportClient,
    InMemoryWireTransport,
    SafeGitHubHttpTransport,
)
from career_memory_api.initial_import import (
    InitialBackfillJobWorker,
    InitialBackfillOrchestrator,
)
from career_memory_api.jobs import PostgresJobRuntime
from career_memory_api.schema_contracts.metadata_guard import (
    assert_no_forbidden_raw_keys,
    assert_no_forbidden_secret_keys,
)
from career_memory_api.sync_runs import (
    PostgresSyncRunService,
    SyncRunStatus,
)
from tests.backfill_engine.pg_harness import EphemeralBackfillPg18Cluster
from tests.initial_import.fake_github_repo import (
    CANARY_COMMENT_BODY,
    CANARY_COMMIT_MSG,
    CANARY_PR_BODY,
    FixtureGitHubCredentialProvider,
    OfflineGitHubRepoFixture,
)

_FIXED_NOW = datetime(2026, 11, 27, 12, 0, 0, tzinfo=UTC)
_CANARY_PATCH = "CANARY_R3_B2_RAW_DIFF_PATCH_NEVER_PERSIST_7A9E11"


@pytest.fixture(scope="module")
def pg_cluster() -> Iterator[EphemeralBackfillPg18Cluster]:
    cluster = EphemeralBackfillPg18Cluster(prefix="cm-r3-b2-pg18-")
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


def _seed_connected_repo(
    cluster: EphemeralBackfillPg18Cluster,
    fixture: OfflineGitHubRepoFixture,
    secret_store: InMemorySecretStore,
) -> tuple[WorkspaceAccessContext, str, str]:
    user_id = str(uuid.uuid4())
    workspace_id = str(uuid.uuid4())
    with cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.users (id, auth_issuer, auth_subject, email, name)
                    VALUES (%s::uuid, 'https://auth.local/v1', %s, %s, 'R3 B2 User')
                    """,
                    (user_id, f"sub-{user_id}", f"{user_id}@local.test"),
                )
                cur.execute(
                    """
                    INSERT INTO public.workspaces (id, owner_user_id, name)
                    VALUES (%s::uuid, %s::uuid, 'R3 B2 Workspace')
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
    cred_provider = FixtureGitHubCredentialProvider(fixture)
    connect_svc = PostgresGitHubConnectService(
        connection_factory=cluster.api_connection,
        credential_provider=cred_provider,
        secret_store=secret_store,
        allowed_redirect_uris=("https://app.local/cb",),
        clock=lambda: _FIXED_NOW,
    )
    started = connect_svc.start_oauth(
        access, return_path="/settings/sources", redirect_uri="https://app.local/cb"
    )
    cb_res = connect_svc.complete_oauth_callback(
        access,
        idempotency_key=str(uuid.uuid4()),
        state=started.state,
        code="oauth-code-r3",
        redirect_uri="https://app.local/cb",
        repository_full_name=fixture.full_name,
    )
    assert cb_res.source_resource is not None
    return access, workspace_id, cb_res.source_resource.id


def _load_all_work_events(
    cluster: EphemeralBackfillPg18Cluster, workspace_id: str
) -> list[dict[str, Any]]:
    with cluster.admin_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT
                    id::text, anchor_mode, version, status, created_by,
                    title, summary_metadata, problem, action, outcome
                FROM public.work_events
                WHERE workspace_id = %s::uuid
                ORDER BY anchor_mode ASC, title ASC, id ASC
                """,
                (workspace_id,),
            )
            return [
                {
                    "id": str(r[0]),
                    "anchor_mode": str(r[1]),
                    "version": int(r[2]),
                    "status": str(r[3]),
                    "created_by": str(r[4]),
                    "title": str(r[5]),
                    "summary_metadata": dict(r[6] or {}),
                    "problem": r[7],
                    "action": r[8],
                    "outcome": r[9],
                }
                for r in cur.fetchall()
            ]


def _assert_zero_canaries_across_db(
    cluster: EphemeralBackfillPg18Cluster, canaries: tuple[str, ...]
) -> None:
    tables = (
        "work_events",
        "source_object_revisions",
        "content_units",
        "sync_checkpoints",
        "sync_item_outcomes",
        "sync_commit_pr_associations",
        "outbox_events",
        "audit_events",
    )
    with cluster.admin_connection() as conn:
        with conn.cursor() as cur:
            for tbl in tables:
                cur.execute(f"SELECT row_to_json(t)::text FROM public.{tbl} t")
                for (row_text,) in cur.fetchall():
                    for canary in canaries:
                        assert canary not in row_text, f"Canary {canary} leaked in table {tbl}"


def test_initial_import_persists_real_titles_c1_summary_metadata_and_zero_raw_bodies(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    fixture.pr_detail_stats = {
        10: {"changed_files": 8, "additions": 120, "deletions": 30, "commits": 3},
        11: {"changed_files": 4, "additions": 65, "deletions": 12, "commits": 2},
        12: {"changed_files": 5, "additions": 90, "deletions": 10, "commits": 1},
    }
    fixture.pr_files = {
        10: [
            {"filename": "apps/web/src/ReviewPage.tsx", "patch": _CANARY_PATCH},
            {"filename": "apps/web/src/SummaryCard.tsx", "patch": _CANARY_PATCH},
            {"filename": "apps/api/src/event_candidates/postgres_builder.py", "patch": _CANARY_PATCH},
        ],
        11: [{"filename": "apps/api/src/backfill_engine/committer.py", "patch": _CANARY_PATCH}],
        12: [{"filename": "apps/api/src/resolver/service.py", "patch": _CANARY_PATCH}],
    }

    secret_store = InMemorySecretStore()
    access, workspace_id, resource_id = _seed_connected_repo(pg_cluster, fixture, secret_store)

    transport = SafeGitHubHttpTransport(
        wire_transport=InMemoryWireTransport(fixture.handle_wire_request),
        secret_store=secret_store,
        clock=lambda: _FIXED_NOW,
    )
    gh_client = HttpGitHubImportClient(transport=transport, clock=lambda: _FIXED_NOW)
    job_runtime = PostgresJobRuntime(connection_factory=pg_cluster.worker_connection)
    sync_svc = PostgresSyncRunService(
        connection_factory=pg_cluster.api_connection,
        worker_connection_factory=pg_cluster.worker_connection,
        clock=lambda: _FIXED_NOW,
    )
    orchestrator = InitialBackfillOrchestrator(
        worker_connection_factory=pg_cluster.worker_connection,
        github_client=gh_client,
        clock=lambda: _FIXED_NOW,
    )
    candidate_builder = PostgresEventCandidateBuilder(
        worker_connection_factory=pg_cluster.worker_connection, clock=lambda: _FIXED_NOW
    )
    worker = InitialBackfillJobWorker(
        job_runtime=job_runtime,
        orchestrator=orchestrator,
        event_candidate_builder=candidate_builder,
        clock=lambda: _FIXED_NOW,
    )

    created_run = sync_svc.create_initial_import(
        access,
        idempotency_key=str(uuid.uuid4()),
        request_payload={
            "source_resource_id": resource_id,
            "mode": "INITIAL_BACKFILL",
            "backfill_from": "2026-01-01",
            "limits": {"max_objects": 500},
        },
    )
    step = worker.claim_and_execute_next(
        workspace_id,
        worker_id="w-r3-b2",
        access=access,
        run_derived_units=False,
        run_event_candidate_builder=True,
        now=_FIXED_NOW,
    )
    assert step is not None
    assert step.execution.status is SyncRunStatus.SUCCESS
    assert step.execution.import_ready is True
    assert created_run.target_id == step.execution.sync_run_id

    events = _load_all_work_events(pg_cluster, workspace_id)
    assert len(events) == 4  # 3 merged PRs + 1 direct commit

    by_pr = {
        e["summary_metadata"]["pr_number"]: e
        for e in events
        if e["anchor_mode"] == "PR"
    }
    assert by_pr[10]["title"] == "Add streaming parser"
    assert by_pr[11]["title"] == "Harden checkpoint fencing"
    assert by_pr[12]["title"] == "Add Plan C resolver bridge"

    pr10_meta = by_pr[10]["summary_metadata"]
    assert pr10_meta["activity_kind"] == "PULL_REQUEST"
    assert pr10_meta["pr_number"] == 10
    assert pr10_meta["pr_state"] == "MERGED"
    assert pr10_meta["opened_at"] == "2026-08-01T10:00:00Z"
    assert pr10_meta["merged_at"] == "2026-08-02T12:00:00Z"
    assert pr10_meta["commit_count"] == 4
    assert pr10_meta["work_commit_count"] == 3
    assert pr10_meta["merge_commit_count"] == 1
    assert pr10_meta["changed_files"] == 8
    assert pr10_meta["additions"] == 120
    assert pr10_meta["deletions"] == 30
    assert pr10_meta["top_paths"] == ["apps/web", "apps/api"]
    assert pr10_meta["file_extensions"] == [".tsx", ".py"]
    assert pr10_meta["labels"] == ["backend"]
    assert pr10_meta["linked_issue_count"] >= 1
    assert pr10_meta["author_login"] == "alice"
    assert pr10_meta["html_url"] == "https://github.com/acme/career-memory-core/pull/10"
    assert pr10_meta["summary_version"] == SUMMARY_METADATA_VERSION
    assert (
        pr10_meta["summary_line"]
        == "PR #10 · 커밋 4개 (작업 3 + 머지 1) · 파일 8개 변경(+120/−30) · 주요 경로 apps/web, apps/api"
    )
    pr11_meta = by_pr[11]["summary_metadata"]
    assert pr11_meta["commit_count"] == 2
    assert "merge_commit_count" not in pr11_meta
    assert pr11_meta["summary_line"].startswith("PR #11 · 커밋 2개 · ")

    direct_events = [e for e in events if e["anchor_mode"] == "DIRECT_COMMIT"]
    assert len(direct_events) == 1
    dc = direct_events[0]
    assert dc["title"] == "chore: direct hotfix on trunk"
    assert CANARY_COMMIT_MSG not in dc["title"]
    dc_meta = dc["summary_metadata"]
    assert dc_meta["activity_kind"] == "DIRECT_COMMIT"
    assert dc_meta["commit_count"] == 1
    assert dc_meta["author_login"] == "alice"
    assert dc_meta["summary_version"] == SUMMARY_METADATA_VERSION
    assert "직접 커밋" in dc_meta["summary_line"]

    for ev in events:
        assert_no_forbidden_raw_keys(ev["summary_metadata"], field_name="summary_metadata")
        assert_no_forbidden_secret_keys(ev["summary_metadata"], field_name="summary_metadata")

    _assert_zero_canaries_across_db(
        pg_cluster, (CANARY_PR_BODY, CANARY_COMMIT_MSG, CANARY_COMMENT_BODY, _CANARY_PATCH)
    )


def test_initial_import_pr_detail_429_and_budget_degrade_to_partial_enrichment_without_failing(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    fixture.pr_detail_stats = {
        12: {"changed_files": 5, "additions": 90, "deletions": 10, "commits": 1},
        11: {"changed_files": 4, "additions": 65, "deletions": 12, "commits": 2},
        10: {"changed_files": 8, "additions": 120, "deletions": 30, "commits": 3},
    }
    # PR #11 detail fetch hits 429 rate-limit -> circuit-breaks remaining detail calls (PR #10 skipped too)
    fixture.pr_detail_status_override = {11: 429}

    secret_store = InMemorySecretStore()
    access, workspace_id, resource_id = _seed_connected_repo(pg_cluster, fixture, secret_store)

    transport = SafeGitHubHttpTransport(
        wire_transport=InMemoryWireTransport(fixture.handle_wire_request),
        secret_store=secret_store,
        clock=lambda: _FIXED_NOW,
    )
    gh_client = HttpGitHubImportClient(transport=transport, clock=lambda: _FIXED_NOW)
    job_runtime = PostgresJobRuntime(connection_factory=pg_cluster.worker_connection)
    sync_svc = PostgresSyncRunService(
        connection_factory=pg_cluster.api_connection,
        worker_connection_factory=pg_cluster.worker_connection,
        clock=lambda: _FIXED_NOW,
    )
    orchestrator = InitialBackfillOrchestrator(
        worker_connection_factory=pg_cluster.worker_connection,
        github_client=gh_client,
        clock=lambda: _FIXED_NOW,
        max_pr_detail_enrichments=200,
    )
    candidate_builder = PostgresEventCandidateBuilder(
        worker_connection_factory=pg_cluster.worker_connection, clock=lambda: _FIXED_NOW
    )
    worker = InitialBackfillJobWorker(
        job_runtime=job_runtime,
        orchestrator=orchestrator,
        event_candidate_builder=candidate_builder,
        clock=lambda: _FIXED_NOW,
    )

    sync_svc.create_initial_import(
        access,
        idempotency_key=str(uuid.uuid4()),
        request_payload={
            "source_resource_id": resource_id,
            "mode": "INITIAL_BACKFILL",
            "backfill_from": "2026-01-01",
            "limits": {"max_objects": 500},
        },
    )
    step = worker.claim_and_execute_next(
        workspace_id,
        worker_id="w-r3-b2-429",
        access=access,
        run_derived_units=False,
        run_event_candidate_builder=True,
        now=_FIXED_NOW,
    )
    assert step is not None
    # Import MUST NOT fail due to detail-fetch 429!
    assert step.execution.status is SyncRunStatus.SUCCESS
    assert step.execution.import_ready is True

    events = _load_all_work_events(pg_cluster, workspace_id)
    by_pr = {e["summary_metadata"]["pr_number"]: e for e in events if e["anchor_mode"] == "PR"}

    # All 3 PRs still got real titles from PR list response!
    assert by_pr[12]["title"] == "Add Plan C resolver bridge"
    assert by_pr[11]["title"] == "Harden checkpoint fencing"
    assert by_pr[10]["title"] == "Add streaming parser"

    # PR #12 got full detail stats before 429; PR #11 & #10 gracefully omitted detail stats
    assert by_pr[12]["summary_metadata"]["changed_files"] == 5
    assert by_pr[12]["summary_metadata"]["additions"] == 90
    assert "changed_files" not in by_pr[11]["summary_metadata"]
    assert "additions" not in by_pr[11]["summary_metadata"]
    assert "changed_files" not in by_pr[10]["summary_metadata"]
    assert by_pr[11]["summary_metadata"]["summary_line"].startswith("PR #11")
    assert by_pr[10]["summary_metadata"]["summary_version"] == SUMMARY_METADATA_VERSION


def test_backfill_enricher_is_idempotent_preserves_user_edits_and_decisions_and_recovers_from_429(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    sha_direct = "e" * 40
    fixture.pr_detail_stats = {
        10: {"changed_files": 8, "additions": 120, "deletions": 30, "commits": 3},
        11: {"changed_files": 4, "additions": 65, "deletions": 12, "commits": 2},
        12: {"changed_files": 5, "additions": 90, "deletions": 10, "commits": 1},
    }
    fixture.pr_files = {
        10: [
            {"filename": "apps/web/src/App.tsx", "patch": _CANARY_PATCH},
            {"filename": "apps/api/src/main.py", "patch": _CANARY_PATCH},
        ],
        11: [{"filename": "apps/api/src/fence.py", "patch": _CANARY_PATCH}],
        12: [{"filename": "apps/api/src/resolver.py", "patch": _CANARY_PATCH}],
    }
    fixture.commit_detail_extras = {
        sha_direct: {
            "stats": {"additions": 18, "deletions": 4, "total": 22},
            "files": [
                {"filename": "apps/api/src/hotfix.py", "patch": _CANARY_PATCH},
                {"filename": "apps/api/tests/test_hotfix.py", "patch": _CANARY_PATCH},
            ],
        }
    }

    secret_store = InMemorySecretStore()
    access, workspace_id, resource_id = _seed_connected_repo(pg_cluster, fixture, secret_store)

    transport = SafeGitHubHttpTransport(
        wire_transport=InMemoryWireTransport(fixture.handle_wire_request),
        secret_store=secret_store,
        clock=lambda: _FIXED_NOW,
    )
    gh_client = HttpGitHubImportClient(transport=transport, clock=lambda: _FIXED_NOW)
    job_runtime = PostgresJobRuntime(connection_factory=pg_cluster.worker_connection)
    sync_svc = PostgresSyncRunService(
        connection_factory=pg_cluster.api_connection,
        worker_connection_factory=pg_cluster.worker_connection,
        clock=lambda: _FIXED_NOW,
    )
    orchestrator = InitialBackfillOrchestrator(
        worker_connection_factory=pg_cluster.worker_connection,
        github_client=gh_client,
        clock=lambda: _FIXED_NOW,
        max_pr_detail_enrichments=0,  # Simulate legacy import without PR detail enrichment
    )
    candidate_builder = PostgresEventCandidateBuilder(
        worker_connection_factory=pg_cluster.worker_connection, clock=lambda: _FIXED_NOW
    )
    worker = InitialBackfillJobWorker(
        job_runtime=job_runtime,
        orchestrator=orchestrator,
        event_candidate_builder=candidate_builder,
        clock=lambda: _FIXED_NOW,
    )

    sync_svc.create_initial_import(
        access,
        idempotency_key=str(uuid.uuid4()),
        request_payload={
            "source_resource_id": resource_id,
            "mode": "INITIAL_BACKFILL",
            "backfill_from": "2026-01-01",
            "limits": {"max_objects": 500},
        },
    )
    step = worker.claim_and_execute_next(
        workspace_id,
        worker_id="w-r3-b2-legacy",
        access=access,
        run_derived_units=False,
        run_event_candidate_builder=True,
        now=_FIXED_NOW,
    )
    assert step is not None and step.execution.status is SyncRunStatus.SUCCESS

    # Degrade persisted work_events into pre-Round3 legacy state + user decisions:
    # - PR #10: legacy placeholder CANDIDATE ("PR #10", no summary_version)
    # - PR #11: user-edited title at version=1 CANDIDATE ("내가 직접 정리한 체크포인트 작업", no summary_version)
    # - PR #12: user-CONFIRMED decision (version=2, status='CONFIRMED', title="확정된 리졸버 작업")
    # - Direct commit: legacy placeholder CANDIDATE ("Direct commit eeeeeeeeeeee on trunk", no summary_version)
    # Also add a user-REJECTED event to verify REJECTED decisions are never overwritten.
    events_before = _load_all_work_events(pg_cluster, workspace_id)
    ev_pr10 = next(e for e in events_before if e["summary_metadata"].get("pr_number") == 10)
    ev_pr11 = next(e for e in events_before if e["summary_metadata"].get("pr_number") == 11)
    ev_pr12 = next(e for e in events_before if e["summary_metadata"].get("pr_number") == 12)
    ev_dc = next(e for e in events_before if e["anchor_mode"] == "DIRECT_COMMIT")

    with pg_cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                # Strip title/stats from source_object_revisions? No, revisions are immutable (DATA-01).
                # Instead, simulate legacy work_events where summary_version is absent and titles are placeholders.
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = 'PR #10',
                        version = 3,
                        summary_metadata = '{"pr_number": 10, "default_branch": "trunk"}'::jsonb
                    WHERE id = %s::uuid
                    """,
                    (ev_pr10["id"],),
                )
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = '내가 직접 정리한 체크포인트 작업',
                        summary_metadata = '{"pr_number": 11, "default_branch": "trunk"}'::jsonb
                    WHERE id = %s::uuid
                    """,
                    (ev_pr11["id"],),
                )
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = '확정된 리졸버 작업',
                        status = 'CONFIRMED',
                        version = 2,
                        problem = '사용자 작성 배경',
                        summary_metadata = '{"pr_number": 12, "default_branch": "trunk"}'::jsonb
                    WHERE id = %s::uuid
                    """,
                    (ev_pr12["id"],),
                )
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = 'Direct commit eeeeeeeeeeee on trunk',
                        summary_metadata = %s::jsonb
                    WHERE id = %s::uuid
                    """,
                    (
                        json.dumps({"commit_sha": sha_direct, "default_branch": "trunk"}),
                        ev_dc["id"],
                    ),
                )
                # Insert an extra REJECTED event linked to PR #10 anchor to verify REJECTED preservation
                rejected_id = str(uuid.uuid4())
                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        version, title, summary_metadata, status, created_by
                    )
                    SELECT
                        %s::uuid, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        2, 'PR #10', '{"pr_number": 10}'::jsonb, 'REJECTED', 'RULE'
                    FROM public.work_events
                    WHERE id = %s::uuid
                    """,
                    (rejected_id, ev_pr10["id"]),
                )

    enricher = EventSummaryBackfillEnricher(
        worker_connection_factory=pg_cluster.worker_connection,
        github_client=gh_client,
        clock=lambda: _FIXED_NOW,
    )

    # Pass 1 with injected 429 on direct commit -> PRs enriched, direct commit gracefully deferred
    fixture.commit_detail_status_override = {sha_direct: 429}
    res1 = enricher.enrich_workspace_events(workspace_id=workspace_id)
    assert res1.events_updated >= 2
    assert res1.rate_limited is True

    # Pass 2 after 429 clears -> direct commit gets enriched too!
    fixture.commit_detail_status_override = {}
    res2 = enricher.enrich_workspace_events(workspace_id=workspace_id)
    assert res2.rate_limited is False

    events_after_pass2 = _load_all_work_events(pg_cluster, workspace_id)
    by_id = {e["id"]: e for e in events_after_pass2}

    # 1. Legacy placeholder PR #10 -> real title + full C1 summary_metadata + summary_version=1
    assert by_id[ev_pr10["id"]]["title"] == "Add streaming parser"
    assert by_id[ev_pr10["id"]]["summary_metadata"]["summary_version"] == SUMMARY_METADATA_VERSION
    assert by_id[ev_pr10["id"]]["summary_metadata"]["changed_files"] == 8
    assert by_id[ev_pr10["id"]]["summary_metadata"]["additions"] == 120
    assert by_id[ev_pr10["id"]]["summary_metadata"]["deletions"] == 30
    assert by_id[ev_pr10["id"]]["summary_metadata"]["top_paths"] == ["apps/api", "apps/web"]
    assert by_id[ev_pr10["id"]]["summary_metadata"]["file_extensions"] == [".py", ".tsx"]

    # 2. User-edited CANDIDATE PR #11 -> user title PRESERVED, missing summary_metadata enriched!
    assert by_id[ev_pr11["id"]]["title"] == "내가 직접 정리한 체크포인트 작업"
    assert by_id[ev_pr11["id"]]["summary_metadata"]["summary_version"] == SUMMARY_METADATA_VERSION
    assert by_id[ev_pr11["id"]]["summary_metadata"]["changed_files"] == 4

    # 3. User-CONFIRMED PR #12 -> completely untouched!
    assert by_id[ev_pr12["id"]]["status"] == "CONFIRMED"
    assert by_id[ev_pr12["id"]]["version"] == 2
    assert by_id[ev_pr12["id"]]["title"] == "확정된 리졸버 작업"
    assert by_id[ev_pr12["id"]]["problem"] == "사용자 작성 배경"
    assert "summary_version" not in by_id[ev_pr12["id"]]["summary_metadata"]

    # 4. User-REJECTED event -> completely untouched!
    assert by_id[rejected_id]["status"] == "REJECTED"
    assert by_id[rejected_id]["version"] == 2
    assert by_id[rejected_id]["title"] == "PR #10"
    assert "summary_version" not in by_id[rejected_id]["summary_metadata"]

    # 5. Legacy placeholder DIRECT_COMMIT -> real first-line subject + stats + top_paths + summary_version=1
    assert by_id[ev_dc["id"]]["title"] == "chore: direct hotfix on trunk"
    dc_meta = by_id[ev_dc["id"]]["summary_metadata"]
    assert dc_meta["summary_version"] == SUMMARY_METADATA_VERSION
    assert dc_meta["changed_files"] == 2
    assert dc_meta["additions"] == 18
    assert dc_meta["deletions"] == 4
    assert dc_meta["top_paths"] == ["apps/api"]
    assert dc_meta["file_extensions"] == [".py"]

    # 6. Pass 3 (Idempotency check): 0 scanned, 0 updated, 0 GitHub requests, exact identical state!
    req_count_before = len(fixture.request_log)
    res3 = enricher.enrich_workspace_events(workspace_id=workspace_id)
    assert res3.events_scanned == 0
    assert res3.events_updated == 0
    assert res3.github_requests_used == 0
    assert len(fixture.request_log) == req_count_before
    assert _load_all_work_events(pg_cluster, workspace_id) == events_after_pass2

    # 7. Zero raw text / commit body / patch canaries anywhere in DB
    _assert_zero_canaries_across_db(
        pg_cluster, (CANARY_PR_BODY, CANARY_COMMIT_MSG, CANARY_COMMENT_BODY, _CANARY_PATCH)
    )


def test_backfill_enricher_defers_summary_version_on_mid_pr_budget_cutoff_and_tops_up_v1_partial_prs(
    pg_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    """Regression for partial mid-PR budget cutoffs and legacy v1 PRs missing files/commits."""
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    fixture.pr_detail_stats = {
        10: {"changed_files": 8, "additions": 120, "deletions": 30, "commits": 3},
        11: {"changed_files": 4, "additions": 65, "deletions": 12, "commits": 2},
        12: {"changed_files": 5, "additions": 90, "deletions": 10, "commits": 1},
    }
    fixture.pr_files = {
        10: [
            {"filename": "apps/web/src/App.tsx", "patch": _CANARY_PATCH},
            {"filename": "apps/api/src/main.py", "patch": _CANARY_PATCH},
        ],
        11: [
            {"filename": ".github/workflows/staging-deploy.yml", "patch": _CANARY_PATCH},
            {"filename": ".gitignore", "patch": _CANARY_PATCH},
        ],
        12: [{"filename": "apps/api/src/resolver.py", "patch": _CANARY_PATCH}],
    }
    fixture.pr_commits = {
        10: [
            {
                "sha": "1" * 40,
                "commit": {"message": f"feat(parser): stream chunks safely\n\n{CANARY_COMMIT_MSG}"},
            }
        ],
        11: [
            {
                "sha": "2" * 40,
                "commit": {
                    "message": (
                        "fix(staging-deploy): extract candidate tag URL via JSON & verify rollback health\n\n"
                        f"{CANARY_COMMIT_MSG}"
                    )
                },
            }
        ],
        12: [
            {
                "sha": "3" * 40,
                "commit": {"message": f"feat(resolver): add Plan C bridge\n\n{CANARY_COMMIT_MSG}"},
            }
        ],
    }

    secret_store = InMemorySecretStore()
    access, workspace_id, resource_id = _seed_connected_repo(pg_cluster, fixture, secret_store)

    transport = SafeGitHubHttpTransport(
        wire_transport=InMemoryWireTransport(fixture.handle_wire_request),
        secret_store=secret_store,
        clock=lambda: _FIXED_NOW,
    )
    gh_client = HttpGitHubImportClient(transport=transport, clock=lambda: _FIXED_NOW)
    job_runtime = PostgresJobRuntime(connection_factory=pg_cluster.worker_connection)
    sync_svc = PostgresSyncRunService(
        connection_factory=pg_cluster.api_connection,
        worker_connection_factory=pg_cluster.worker_connection,
        clock=lambda: _FIXED_NOW,
    )
    orchestrator = InitialBackfillOrchestrator(
        worker_connection_factory=pg_cluster.worker_connection,
        github_client=gh_client,
        clock=lambda: _FIXED_NOW,
        max_pr_detail_enrichments=0,
    )
    candidate_builder = PostgresEventCandidateBuilder(
        worker_connection_factory=pg_cluster.worker_connection, clock=lambda: _FIXED_NOW
    )
    worker = InitialBackfillJobWorker(
        job_runtime=job_runtime,
        orchestrator=orchestrator,
        event_candidate_builder=candidate_builder,
        clock=lambda: _FIXED_NOW,
    )

    sync_svc.create_initial_import(
        access,
        idempotency_key=str(uuid.uuid4()),
        request_payload={
            "source_resource_id": resource_id,
            "mode": "INITIAL_BACKFILL",
            "backfill_from": "2026-01-01",
            "limits": {"max_objects": 500},
        },
    )
    step = worker.claim_and_execute_next(
        workspace_id,
        worker_id="w-r3-b2-partial",
        access=access,
        run_derived_units=False,
        run_event_candidate_builder=True,
        now=_FIXED_NOW,
    )
    assert step is not None and step.execution.status is SyncRunStatus.SUCCESS

    events_initial = _load_all_work_events(pg_cluster, workspace_id)
    ev_pr10 = next(e for e in events_initial if e["summary_metadata"].get("pr_number") == 10)
    ev_pr11 = next(e for e in events_initial if e["summary_metadata"].get("pr_number") == 11)
    ev_pr12 = next(e for e in events_initial if e["summary_metadata"].get("pr_number") == 12)
    ev_dc = next(e for e in events_initial if e["anchor_mode"] == "DIRECT_COMMIT")

    # Strip PR_COMMIT memberships & content_unit file paths for these PRs so enricher must fetch /files & /commits,
    # and seed 3 distinct realistic states:
    # - PR #12 (newest): complete v1 PR (should upgrade v1 -> v2 with ZERO GitHub requests)
    # - PR #11 (middle): partial v1 PR (like PR #50: stats+title+url present, missing top_paths & commit_subjects)
    # - PR #10 (oldest): unenriched legacy placeholder PR (no summary_version, no stats, no files, no commits)
    # - Direct commit: already stamped with current SUMMARY_METADATA_VERSION so we isolate PR behavior cleanly.
    with pg_cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    DELETE FROM public.event_memberships
                    WHERE workspace_id = %s::uuid
                      AND relation_type = 'PR_COMMIT'
                    """,
                    (workspace_id,),
                )
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET summary_metadata = %s::jsonb
                    WHERE id = %s::uuid
                    """,
                    (
                        json.dumps(
                            {
                                "activity_kind": "PULL_REQUEST",
                                "anchor_mode": "PR",
                                "default_branch": "trunk",
                                "pr_number": 12,
                                "pr_state": "MERGED",
                                "html_url": "https://github.com/acme/career-memory-core/pull/12",
                                "commit_count": 1,
                                "changed_files": 5,
                                "changed_files_count": 5,
                                "additions": 90,
                                "deletions": 10,
                                "top_paths": ["apps/api"],
                                "file_extensions": [".py"],
                                "commit_subjects": ["feat(resolver): add Plan C bridge"],
                                "summary_version": 1,
                            }
                        ),
                        ev_pr12["id"],
                    ),
                )
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = 'fix(staging-deploy): extract candidate tag URL via JSON & verify rollback health',
                        summary_metadata = %s::jsonb
                    WHERE id = %s::uuid
                    """,
                    (
                        json.dumps(
                            {
                                "activity_kind": "PULL_REQUEST",
                                "anchor_mode": "PR",
                                "default_branch": "trunk",
                                "pr_number": 11,
                                "pr_state": "MERGED",
                                "html_url": "https://github.com/acme/career-memory-core/pull/11",
                                "commit_count": 2,
                                "changed_files": 4,
                                "changed_files_count": 4,
                                "additions": 65,
                                "deletions": 12,
                                "summary_version": 1,
                            }
                        ),
                        ev_pr11["id"],
                    ),
                )
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = 'PR #10',
                        summary_metadata = '{"pr_number": 10, "default_branch": "trunk"}'::jsonb
                    WHERE id = %s::uuid
                    """,
                    (ev_pr10["id"],),
                )
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET summary_metadata = jsonb_set(
                        summary_metadata,
                        '{summary_version}',
                        to_jsonb(%s::int),
                        true
                    )
                    WHERE id = %s::uuid
                    """,
                    (SUMMARY_METADATA_VERSION, ev_dc["id"]),
                )

    enricher = EventSummaryBackfillEnricher(
        worker_connection_factory=pg_cluster.worker_connection,
        github_client=gh_client,
        clock=lambda: _FIXED_NOW,
    )

    # --- Pass 1: Tight budget (max_github_requests=3) ---
    # Expected order (occurred_end_at DESC):
    # - Phase 2A batch /pulls runs (1 req) because PR #10 has placeholder title
    # - PR #12 (complete v1): 0 GitHub requests -> bumped to summary_version=2!
    # - PR #11 (partial v1): skips /pulls/11 (reuses stats!), fetches /pulls/11/files (req 2) & /pulls/11/commits (req 3) -> summary_version=2!
    # - PR #10 (legacy): budget exhausted (3/3) -> gets real title from batch, skips /pulls/10, /files, /commits -> MUST NOT stamp summary_version=2!
    fixture.request_log.clear()
    res1 = enricher.enrich_workspace_events(workspace_id=workspace_id, max_github_requests=3)
    assert res1.github_requests_used == 3

    pass1_reqs = list(fixture.request_log)
    assert not any(r.endswith("/pulls/12") or "/pulls/12/" in r for r in pass1_reqs)
    assert not any(r.endswith("/pulls/11") for r in pass1_reqs)
    assert any(r.startswith(f"/repositories/{fixture.repo_id}/pulls/11/files") for r in pass1_reqs)
    assert any(r.startswith(f"/repositories/{fixture.repo_id}/pulls/11/commits") for r in pass1_reqs)

    by_id_1 = {e["id"]: e for e in _load_all_work_events(pg_cluster, workspace_id)}
    # PR #12 upgraded v1 -> v2 with zero calls and preserved all fields
    assert by_id_1[ev_pr12["id"]]["summary_metadata"]["summary_version"] == SUMMARY_METADATA_VERSION
    assert by_id_1[ev_pr12["id"]]["summary_metadata"]["commit_subjects"] == [
        "feat(resolver): add Plan C bridge"
    ]
    # PR #11 topped up files + commits + summary_line and stamped v2
    pr11_meta = by_id_1[ev_pr11["id"]]["summary_metadata"]
    assert pr11_meta["summary_version"] == SUMMARY_METADATA_VERSION
    assert pr11_meta["top_paths"] == [".github/workflows", ".gitignore"]
    assert pr11_meta["file_extensions"] == [".yml"]
    assert pr11_meta["commit_subjects"] == [
        "fix(staging-deploy): extract candidate tag URL via JSON & verify rollback health"
    ]
    assert "주요 경로 .github/workflows, .gitignore" in pr11_meta["summary_line"]
    # PR #10 got batch title, MUST NOT be marked complete because stats/files/commits were budget-deferred
    assert by_id_1[ev_pr10["id"]]["title"] == "Add streaming parser"
    assert by_id_1[ev_pr10["id"]]["summary_metadata"].get("summary_version") != SUMMARY_METADATA_VERSION

    # --- Pass 2: Mid-PR cutoff right after /pulls/10 + /pulls/10/files (max_github_requests=2) ---
    # PR #10 already has real title + html_url + pr_state from batch, so Phase 2A batch is SKIPPED!
    # Req 1: /pulls/10 (stats), Req 2: /pulls/10/files (top_paths), /pulls/10/commits deferred!
    fixture.request_log.clear()
    res2 = enricher.enrich_workspace_events(workspace_id=workspace_id, max_github_requests=2)
    assert res2.events_scanned == 1
    assert res2.github_requests_used == 2
    pass2_reqs = list(fixture.request_log)
    assert not any(r.startswith(f"/repositories/{fixture.repo_id}/pulls?") for r in pass2_reqs)
    assert any(r == f"/repositories/{fixture.repo_id}/pulls/10" for r in pass2_reqs)
    assert any(r.startswith(f"/repositories/{fixture.repo_id}/pulls/10/files") for r in pass2_reqs)
    assert not any("/pulls/10/commits" in r for r in pass2_reqs)

    by_id_2 = {e["id"]: e for e in _load_all_work_events(pg_cluster, workspace_id)}
    pr10_mid = by_id_2[ev_pr10["id"]]["summary_metadata"]
    assert pr10_mid["changed_files"] == 8
    assert pr10_mid["top_paths"] == ["apps/api", "apps/web"]
    assert pr10_mid["file_extensions"] == [".py", ".tsx"]
    # Commits were budget-deferred, so summary_version MUST STILL NOT be stamped!
    assert pr10_mid.get("summary_version") != SUMMARY_METADATA_VERSION

    # --- Pass 3: Selective commits-only top-up (1 single request!) ---
    fixture.request_log.clear()
    res3 = enricher.enrich_workspace_events(workspace_id=workspace_id, max_github_requests=10)
    assert res3.events_scanned == 1
    assert res3.events_updated == 1
    assert res3.github_requests_used == 1
    pass3_reqs = list(fixture.request_log)
    assert len(pass3_reqs) == 1
    assert pass3_reqs[0].startswith(f"/repositories/{fixture.repo_id}/pulls/10/commits")

    by_id_3 = {e["id"]: e for e in _load_all_work_events(pg_cluster, workspace_id)}
    pr10_done = by_id_3[ev_pr10["id"]]["summary_metadata"]
    assert pr10_done["summary_version"] == SUMMARY_METADATA_VERSION
    assert pr10_done["changed_files"] == 8
    assert pr10_done["top_paths"] == ["apps/api", "apps/web"]
    assert pr10_done["commit_subjects"] == ["feat(parser): stream chunks safely"]

    # --- Pass 4: 100% idempotent (0 scanned, 0 requests) ---
    fixture.request_log.clear()
    res4 = enricher.enrich_workspace_events(workspace_id=workspace_id)
    assert res4.events_scanned == 0
    assert res4.events_updated == 0
    assert res4.github_requests_used == 0
    assert fixture.request_log == []

    # Plan C Zero-Raw guard: commit bodies & patches never persisted anywhere
    _assert_zero_canaries_across_db(
        pg_cluster, (CANARY_PR_BODY, CANARY_COMMIT_MSG, CANARY_COMMENT_BODY, _CANARY_PATCH)
    )
