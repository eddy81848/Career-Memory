"""Real PostgreSQL 18 integration tests for ER-012 non-destructive Pipeline Rewind (Step 1/2/3)."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from career_memory_api.app import create_app
from career_memory_api.authz import (
    AuthenticatedUser,
    AuthSubject,
    WorkspaceAccessContext,
    WorkspaceMembership,
)
from career_memory_api.schema_contracts.enums import (
    SourceObjectType,
    WorkEventAnchorMode,
    WorkEventStatus,
)
from career_memory_api.search import PostgresSearchIndexer
from career_memory_api.sync_runs import PostgresSyncRunService, SyncRunApiError
from career_memory_api.work_events import (
    ConfirmWorkEventRequest,
    EditWorkEventRequest,
    MergeMemberInput,
    MergeWorkEventsRequest,
    PostgresWorkEventMutationService,
    PostgresWorkEventsReadService,
    RewindPipelineRequest,
    SplitAnchorScopeInput,
    SplitPartitionInput,
    SplitWorkEventRequest,
    WorkEventError,
    append_event_version_snapshot,
    create_work_events_router,
)
from tests.backfill_engine.pg_harness import (
    EphemeralBackfillPg18Cluster,
    seed_workspace_repo_and_sync_run,
)

pytestmark = pytest.mark.postgres

REPO_ROOT = Path(__file__).resolve().parents[4]
ALL_MIGRATIONS = sorted((REPO_ROOT / "db" / "migrations").glob("*.sql"))


@pytest.fixture(scope="module")
def pg18_cluster() -> Iterator[EphemeralBackfillPg18Cluster]:
    cluster = EphemeralBackfillPg18Cluster(prefix="cm-rewind-pg18-")
    cluster.start()
    try:
        for mig in ALL_MIGRATIONS:
            cluster.apply_sql_file(mig)
        cluster.provision_runtime_logins()
        yield cluster
    finally:
        cluster.stop()


@pytest.fixture(autouse=True)
def clean_tables(pg18_cluster: EphemeralBackfillPg18Cluster) -> None:
    pg18_cluster.truncate_all()


def _access_for(seed: dict[str, str]) -> WorkspaceAccessContext:
    return WorkspaceAccessContext(
        user=AuthenticatedUser(
            user_id=seed["user_id"],
            auth_subject=AuthSubject(
                issuer="https://auth.local/v1",
                subject=f"sub-{seed['user_id']}",
            ),
        ),
        membership=WorkspaceMembership(
            workspace_id=seed["workspace_id"],
            user_id=seed["user_id"],
            role="OWNER",
        ),
    )


def _insert_source_object(
    cluster: EphemeralBackfillPg18Cluster,
    *,
    workspace_id: str,
    source_resource_id: str,
    provider_object_id: str,
) -> str:
    obj_id = str(uuid.uuid4())
    rev_id = str(uuid.uuid4())
    now = datetime.now(UTC)
    content_hash = "sha256:" + hashlib.sha256(provider_object_id.encode("utf-8")).hexdigest()
    with cluster.admin_connection() as conn:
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
                    (
                        obj_id,
                        workspace_id,
                        source_resource_id,
                        SourceObjectType.PR.value,
                        provider_object_id,
                    ),
                )
                cur.execute(
                    """
                    INSERT INTO public.source_object_revisions (
                        id, workspace_id, source_object_id, content_hash,
                        hash_policy_version, observed_at, provider_updated_at,
                        normalized_metadata, connector_version, schema_version
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s,
                        'v1', %s, %s, '{}'::jsonb, 'gh-v1', 'v1'
                    )
                    """,
                    (rev_id, workspace_id, obj_id, content_hash, now, now),
                )
    return obj_id


def _insert_pr_work_event(
    cluster: EphemeralBackfillPg18Cluster,
    *,
    workspace_id: str,
    sync_run_id: str,
    source_object_id: str,
    title: str,
) -> str:
    ev_id = str(uuid.uuid4())
    now = datetime.now(UTC)
    with cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        version, title, summary_metadata, status, created_by,
                        occurred_start_at, occurred_end_at, created_at, updated_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, 'PR',
                        1, %s, '{}'::jsonb, 'CANDIDATE', 'RULE',
                        %s, %s, %s, %s
                    )
                    """,
                    (ev_id, workspace_id, source_object_id, title, now, now, now, now),
                )
                cur.execute(
                    """
                    INSERT INTO public.event_memberships (
                        id, workspace_id, event_id, source_object_id,
                        relation_class, relation_type, origin, rationale_code,
                        status, created_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                        'MUST_LINK', 'PRIMARY_ANCHOR', 'RULE', 'PR_ANCHOR',
                        'ACTIVE', %s
                    )
                    """,
                    (str(uuid.uuid4()), workspace_id, ev_id, source_object_id, now),
                )
                cur.execute(
                    """
                    INSERT INTO public.sync_run_event_promotions (
                        id, workspace_id, sync_run_id, source_object_id,
                        anchor_mode, work_event_id, promoted_at
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'PR', %s::uuid, %s)
                    """,
                    (str(uuid.uuid4()), workspace_id, sync_run_id, source_object_id, ev_id, now),
                )
                append_event_version_snapshot(
                    cur,
                    workspace_id=workspace_id,
                    event_id=ev_id,
                    version=1,
                    created_at=now,
                )
    return ev_id


def _insert_fact_claim_and_export(
    cluster: EphemeralBackfillPg18Cluster,
    *,
    workspace_id: str,
    source_resource_id: str,
    event_id: str,
) -> tuple[str, str, str]:
    fact_id = str(uuid.uuid4())
    claim_id = str(uuid.uuid4())
    export_id = str(uuid.uuid4())
    now = datetime.now(UTC)
    with cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.facts (
                        id, workspace_id, event_id, fact_type, predicate,
                        object_text, status, extractor_version, created_at, updated_at
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, 'ACTION', 'added', 'query index', 'SUPPORTED', 'v1', %s, %s)
                    """,
                    (fact_id, workspace_id, event_id, now, now),
                )
                cur.execute(
                    """
                    INSERT INTO public.claims (
                        id, workspace_id, event_id, version, claim_text,
                        status, approved_at, created_at, updated_at
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, 1, '쿼리 인덱스를 추가했습니다.', 'APPROVED', %s, %s, %s)
                    """,
                    (claim_id, workspace_id, event_id, now, now, now),
                )
                cur.execute(
                    """
                    INSERT INTO public.exports (
                        id, workspace_id, source_resource_id, format, export_policy,
                        status, idempotency_key, input_hash, policy_version, manifest,
                        artifact_payload, created_at, updated_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, 'MARKDOWN', 'SOURCE_VERIFIED_ONLY',
                        'READY', %s, %s, 'v1', '{}'::jsonb, '{"rendered":"ok"}'::jsonb, %s, %s
                    )
                    """,
                    (
                        export_id,
                        workspace_id,
                        source_resource_id,
                        f"rewind-exp-{export_id}",
                        "sha256:" + "b" * 64,
                        now,
                        now,
                    ),
                )
                cur.execute(
                    """
                    INSERT INTO public.export_claims (
                        id, workspace_id, export_id, claim_id, claim_version,
                        computed_verification_at_export, support_manifest_snapshot, ordinal
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 1, 'SOURCE_VERIFIED', '{}'::jsonb, 0)
                    """,
                    (str(uuid.uuid4()), workspace_id, export_id, claim_id),
                )
    return fact_id, claim_id, export_id


def test_rewind_pipeline_step3_step2_step1_and_http_route_er012(
    pg18_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    seed = seed_workspace_repo_and_sync_run(pg18_cluster, repo_name="acme-syn-lab/rewind-full")
    access = _access_for(seed)
    ws_id, res_id, run_id = seed["workspace_id"], seed["source_resource_id"], seed["sync_run_id"]

    pr_1 = _insert_source_object(pg18_cluster, workspace_id=ws_id, source_resource_id=res_id, provider_object_id="PR#901")
    pr_2 = _insert_source_object(pg18_cluster, workspace_id=ws_id, source_resource_id=res_id, provider_object_id="PR#902")
    pr_3 = _insert_source_object(pg18_cluster, workspace_id=ws_id, source_resource_id=res_id, provider_object_id="PR#903")
    pr_4 = _insert_source_object(pg18_cluster, workspace_id=ws_id, source_resource_id=res_id, provider_object_id="PR#904")

    ev_edit = _insert_pr_work_event(pg18_cluster, workspace_id=ws_id, sync_run_id=run_id, source_object_id=pr_1, title="Original PR 901")
    ev_m1 = _insert_pr_work_event(pg18_cluster, workspace_id=ws_id, sync_run_id=run_id, source_object_id=pr_2, title="Original PR 902")
    ev_m2 = _insert_pr_work_event(pg18_cluster, workspace_id=ws_id, sync_run_id=run_id, source_object_id=pr_3, title="Original PR 903")
    ev_split = _insert_pr_work_event(pg18_cluster, workspace_id=ws_id, sync_run_id=run_id, source_object_id=pr_4, title="Original PR 904")

    indexer = PostgresSearchIndexer(connection_factory=pg18_cluster.api_connection)
    svc = PostgresWorkEventMutationService(
        api_connection_factory=pg18_cluster.api_connection,
        search_indexer=indexer,
    )
    read_svc = PostgresWorkEventsReadService(api_connection_factory=pg18_cluster.api_connection)

    # Step 2 curations: edit+confirm ev_edit, merge ev_m1+ev_m2, split ev_split
    edited = svc.edit_work_event(
        access,
        event_id=ev_edit,
        request=EditWorkEventRequest(
            expected_version=1,
            title="User Edited PR 901",
            problem="Slow query",
            action="Added index",
            outcome="2x faster",
            idempotency_key="rewind-edit-1",
        ),
    )
    svc.confirm_work_event(
        access,
        event_id=ev_edit,
        request=ConfirmWorkEventRequest(expected_version=edited.version, idempotency_key="rewind-conf-1"),
    )
    merged = svc.merge_work_events(
        access,
        request=MergeWorkEventsRequest(
            members=[
                MergeMemberInput(event_id=ev_m1, expected_version=1),
                MergeMemberInput(event_id=ev_m2, expected_version=1),
            ],
            title="Merged 902+903",
            idempotency_key="rewind-merge-1",
        ),
    )
    split_res = svc.split_work_event(
        access,
        event_id=ev_split,
        request=SplitWorkEventRequest(
            expected_version=1,
            partitions=[
                SplitPartitionInput(
                    title="Split Part A",
                    source_object_ids=[pr_4],
                    anchor_scope=SplitAnchorScopeInput(file_paths=["apps/web/a.ts"]),
                ),
                SplitPartitionInput(
                    title="Split Part B",
                    source_object_ids=[pr_4],
                    anchor_scope=SplitAnchorScopeInput(file_paths=["apps/api/b.py"]),
                ),
            ],
            idempotency_key="rewind-split-1",
        ),
    )
    assert len(split_res.pairwise_constraints_created) == 1

    fact_id, claim_id, export_id = _insert_fact_claim_and_export(
        pg18_cluster,
        workspace_id=ws_id,
        source_resource_id=res_id,
        event_id=ev_edit,
    )

    # Mount HTTP router to also verify FastAPI route + schema exclusion
    app = create_app(
        work_events_router=create_work_events_router(
            service=read_svc,
            mutation_service=svc,
            resolve_access=lambda _req: access,
        ),
        install_work_events_handlers=True,
    )
    assert "/v1/work-events/actions/rewind-pipeline" not in app.openapi()["paths"]
    client = TestClient(app)

    # 1. Rewind to Step 3 via HTTP: invalidates Step 4 export ONLY
    resp3 = client.post(
        "/v1/work-events/actions/rewind-pipeline",
        json={"source_resource_id": res_id, "target_step": 3},
        headers={"Idempotency-Key": "http-rewind-3"},
    )
    assert resp3.status_code == 200, resp3.text
    body3 = resp3.json()
    assert body3["invalidated_exports_count"] == 1
    assert body3["superseded_facts_count"] == 0
    assert body3["superseded_claims_count"] == 0
    assert body3["reset_work_events_count"] == 0

    with pg18_cluster.admin_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT status, invalidation_reason, artifact_payload FROM public.exports WHERE id = %s::uuid", (export_id,))
            assert cur.fetchone() == ("INVALIDATED", "PIPELINE_REWIND", None)
            cur.execute("SELECT status FROM public.facts WHERE id = %s::uuid", (fact_id,))
            assert cur.fetchone()[0] == "SUPPORTED"
            cur.execute("SELECT status FROM public.claims WHERE id = %s::uuid", (claim_id,))
            assert cur.fetchone()[0] == "APPROVED"

    # 2. Rewind to Step 2: supersedes Step 3 facts & claims while preserving Step 2 curations
    resp2 = client.post(
        "/v1/work-events/actions/rewind-pipeline",
        json={"source_resource_id": res_id, "target_step": 2},
        headers={"Idempotency-Key": "http-rewind-2"},
    )
    assert resp2.status_code == 200, resp2.text
    body2 = resp2.json()
    assert body2["superseded_facts_count"] == 1
    assert body2["superseded_claims_count"] == 1
    assert body2["reset_work_events_count"] == 0

    with pg18_cluster.admin_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT status FROM public.facts WHERE id = %s::uuid", (fact_id,))
            assert cur.fetchone()[0] == "SUPERSEDED"
            cur.execute("SELECT status FROM public.claims WHERE id = %s::uuid", (claim_id,))
            assert cur.fetchone()[0] == "SUPERSEDED"
            cur.execute("SELECT status FROM public.work_events WHERE id = %s::uuid", (ev_edit,))
            assert cur.fetchone()[0] == "CONFIRMED"

    # 3. Rewind to Step 1: dissolves USER_COMPOSITE, supersedes PR_SEGMENT, revokes SPLIT CANNOT_LINK,
    #    restores all 4 base events to clean v1 CANDIDATE baseline while keeping ER-012 history intact
    resp1 = client.post(
        "/v1/work-events/actions/rewind-pipeline",
        json={"source_resource_id": res_id, "target_step": 1},
        headers={"Idempotency-Key": "http-rewind-1"},
    )
    assert resp1.status_code == 200, resp1.text
    body1 = resp1.json()
    assert body1["superseded_composite_count"] == 1
    assert body1["superseded_segment_count"] == 2
    assert body1["revoked_constraints_count"] == 1
    assert body1["reset_work_events_count"] == 4

    listed = read_svc.list_work_events(access, source_resource_id=res_id, limit=50)
    by_id = {item.event_id: item for item in listed.items}
    assert set(by_id.keys()) == {ev_edit, ev_m1, ev_m2, ev_split}
    assert by_id[ev_edit].status is WorkEventStatus.CANDIDATE
    assert by_id[ev_edit].title == "Original PR 901"
    assert by_id[ev_edit].problem is None
    assert by_id[ev_m1].status is WorkEventStatus.CANDIDATE
    assert by_id[ev_m2].status is WorkEventStatus.CANDIDATE
    assert by_id[ev_split].status is WorkEventStatus.CANDIDATE

    with pg18_cluster.admin_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT status FROM public.work_events WHERE id = %s::uuid", (merged.composite_event.event_id,))
            assert cur.fetchone()[0] == "SUPERSEDED"
            cur.execute("SELECT COUNT(*) FROM public.work_event_versions WHERE event_id = %s::uuid", (ev_edit,))
            assert int(cur.fetchone()[0]) >= 3
            cur.execute("SELECT COUNT(*) FROM public.audit_events WHERE workspace_id = %s::uuid AND action = 'PIPELINE_REWIND'", (ws_id,))
            assert int(cur.fetchone()[0]) == 3

    # 4. Unknown / cross-workspace resource returns 404
    resp_404 = client.post(
        "/v1/work-events/actions/rewind-pipeline",
        json={"source_resource_id": str(uuid.uuid4()), "target_step": 2},
        headers={"Idempotency-Key": "http-rewind-404"},
    )
    assert resp_404.status_code == 404


def test_step1_rewind_preserves_enriched_title_summary_and_surfaces_commit_subjects_pg18(
    pg18_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    """Verify legacy placeholder v1 snapshots never overwrite enriched titles/summaries on rewind,
    and list/detail APIs surface Plan-C commit subjects, relation stats, and content_unit_id."""
    seed = seed_workspace_repo_and_sync_run(pg18_cluster, default_branch="main")
    ws_id = seed["workspace_id"]
    res_id = seed["source_resource_id"]
    run_id = seed["sync_run_id"]
    access = _access_for(seed)
    now = datetime(2026, 12, 15, 2, 0, 0, tzinfo=UTC)

    pr_so = str(uuid.uuid4())
    commit_so = str(uuid.uuid4())
    pr_rev_id = str(uuid.uuid4())
    commit_rev_id = str(uuid.uuid4())
    pr_cu_id = str(uuid.uuid4())
    pr_cu_id_2 = str(uuid.uuid4())
    commit_cu_id = str(uuid.uuid4())
    pr_ev_id = str(uuid.uuid4())

    enriched_title = "fix(od015): align Artifact Registry cap to 450 MB and prune rolled-back candidates (#85)"
    enriched_summary_line = "PR #86 · 커밋 1개 · 파일 4개 변경(+18/−8) · 주요 경로 apps/api, scripts"
    commit_subject = "fix(od015): align Artifact Registry cap to 450 MB"

    with pg18_cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                # 0. Insert PR & COMMIT source_objects
                cur.execute(
                    """
                    INSERT INTO public.source_objects (
                        id, workspace_id, source_resource_id, object_type,
                        provider_object_id, lifecycle_state
                    )
                    VALUES
                        (%s::uuid, %s::uuid, %s::uuid, 'PR', '86', 'ACTIVE'),
                        (%s::uuid, %s::uuid, %s::uuid, 'COMMIT', '5f71d51261ba21895e6ea5b780a9c5c72f26289b', 'ACTIVE')
                    """,
                    (pr_so, ws_id, res_id, commit_so, ws_id, res_id),
                )
                # 1. Insert Plan C non-raw revisions for PR (legacy empty meta) & Commit (with subject/stats)
                cur.execute(
                    """
                    INSERT INTO public.source_object_revisions (
                        id, workspace_id, source_object_id, content_hash,
                        hash_policy_version, observed_at, provider_updated_at,
                        normalized_metadata, connector_version, schema_version, is_tombstone
                    )
                    VALUES
                        (%s::uuid, %s::uuid, %s::uuid, %s, 'cm-canon-v1', %s, %s, %s::jsonb, 'gh-1', '1', false),
                        (%s::uuid, %s::uuid, %s::uuid, %s, 'cm-canon-v1', %s, %s, %s::jsonb, 'gh-1', '1', false)
                    """,
                    (
                        pr_rev_id,
                        ws_id,
                        pr_so,
                        "sha256:" + hashlib.sha256(b"pr-86").hexdigest(),
                        now,
                        now,
                        json.dumps({"provider_number": 86, "merged": True, "base_ref": "main"}),
                        commit_rev_id,
                        ws_id,
                        commit_so,
                        "sha256:" + hashlib.sha256(b"commit-5f71").hexdigest(),
                        now,
                        now,
                        json.dumps(
                            {
                                "head_sha": "5f71d51261ba21895e6ea5b780a9c5c72f26289b",
                                "subject": commit_subject,
                                "changed_files_count": 4,
                                "additions": 18,
                                "deletions": 8,
                                "top_paths": ["apps/api", "scripts"],
                                "author_login": "eddy81848",
                                "html_url": "https://github.com/eddy81848/Career-Memory/commit/5f71d51261ba21895e6ea5b780a9c5c72f26289b",
                            }
                        ),
                    ),
                )
                # 2. Insert active multi-section PR_BODY_SECTION (ordinal 0 & 1) & COMMIT_MESSAGE content_units
                cur.execute(
                    """
                    INSERT INTO public.content_units (
                        id, workspace_id, source_object_revision_id, unit_type,
                        anchor, text_content, content_ref, content_hash,
                        canonicalization_version, retention_class, expires_at,
                        ordinal, policy_state, created_at
                    )
                    VALUES
                        (%s::uuid, %s::uuid, %s::uuid, 'PR_BODY_SECTION', '{"parser_version":"cm-parser-v1","locator_version":"cm-locator-v1"}'::jsonb, NULL, NULL, %s, 'cm-canon-v1', 'NONE', NULL, 0, 'ACTIVE', %s),
                        (%s::uuid, %s::uuid, %s::uuid, 'PR_BODY_SECTION', '{"parser_version":"cm-parser-v1","locator_version":"cm-locator-v1"}'::jsonb, NULL, NULL, %s, 'cm-canon-v1', 'NONE', NULL, 1, 'ACTIVE', %s),
                        (%s::uuid, %s::uuid, %s::uuid, 'COMMIT_MESSAGE', '{"parser_version":"cm-parser-v1","locator_version":"cm-locator-v1"}'::jsonb, NULL, NULL, %s, 'cm-canon-v1', 'NONE', NULL, 0, 'ACTIVE', %s)
                    """,
                    (
                        pr_cu_id,
                        ws_id,
                        pr_rev_id,
                        "sha256:" + hashlib.sha256(b"pr-cu-0").hexdigest(),
                        now,
                        pr_cu_id_2,
                        ws_id,
                        pr_rev_id,
                        "sha256:" + hashlib.sha256(b"pr-cu-1").hexdigest(),
                        now,
                        commit_cu_id,
                        ws_id,
                        commit_rev_id,
                        "sha256:" + hashlib.sha256(b"commit-cu").hexdigest(),
                        now,
                    ),
                )
                # 3. Simulate legacy work_event: v1 snapshot had placeholder "PR #86" & minimal metadata,
                #    then enricher updated work_events in-place and user confirmed (v2).
                legacy_v1_meta = {"pr_number": 86, "default_branch": "main"}
                enriched_meta = {
                    "activity_kind": "PULL_REQUEST",
                    "pr_number": 86,
                    "pr_state": "MERGED",
                    "default_branch": "main",
                    "commit_count": 1,
                    "changed_files": 4,
                    "additions": 18,
                    "deletions": 8,
                    "top_paths": ["apps/api", "scripts"],
                    "html_url": "https://github.com/eddy81848/Career-Memory/pull/86",
                    "summary_line": enriched_summary_line,
                    "summary_version": 1,
                }
                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        version, title, summary_metadata, status, created_by,
                        occurred_start_at, occurred_end_at, created_at, updated_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, 'PR',
                        2, %s, %s::jsonb, 'CONFIRMED', 'RULE',
                        %s, %s, %s, %s
                    )
                    """,
                    (
                        pr_ev_id,
                        ws_id,
                        pr_so,
                        enriched_title,
                        json.dumps(enriched_meta, sort_keys=True),
                        now,
                        now,
                        now,
                        now,
                    ),
                )
                cur.execute(
                    """
                    INSERT INTO public.sync_run_event_promotions (
                        id, workspace_id, sync_run_id, source_object_id,
                        anchor_mode, work_event_id, promoted_at
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'PR', %s::uuid, %s)
                    """,
                    (str(uuid.uuid4()), ws_id, run_id, pr_so, pr_ev_id, now),
                )
                cur.execute(
                    """
                    INSERT INTO public.event_memberships (
                        id, workspace_id, event_id, source_object_id,
                        relation_class, relation_type, origin, rationale_code, status, created_at
                    )
                    VALUES
                        (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'MUST_LINK', 'PRIMARY_ANCHOR', 'SOURCE', 'PR_ANCHOR', 'ACTIVE', %s),
                        (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'MUST_LINK', 'PR_COMMIT', 'SOURCE', 'MATCHED_PR_COMMIT', 'ACTIVE', %s)
                    """,
                    (
                        str(uuid.uuid4()),
                        ws_id,
                        pr_ev_id,
                        pr_so,
                        now,
                        str(uuid.uuid4()),
                        ws_id,
                        pr_ev_id,
                        commit_so,
                        now,
                    ),
                )
                # Immutable v1 snapshot with legacy placeholder "PR #86" & minimal metadata
                cur.execute(
                    """
                    INSERT INTO public.work_event_versions (
                        id, workspace_id, event_id, version, anchor_mode,
                        primary_anchor_source_object_id, title, summary_metadata,
                        status, created_by, membership_snapshot, created_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s::uuid, 1, 'PR',
                        %s::uuid, 'PR #86', %s::jsonb,
                        'CANDIDATE', 'RULE', '{}'::jsonb, %s
                    )
                    """,
                    (
                        str(uuid.uuid4()),
                        ws_id,
                        pr_ev_id,
                        pr_so,
                        json.dumps(legacy_v1_meta, sort_keys=True),
                        now,
                    ),
                )

    read_svc = PostgresWorkEventsReadService(api_connection_factory=pg18_cluster.api_connection)
    mut_svc = PostgresWorkEventMutationService(
        api_connection_factory=pg18_cluster.api_connection,
        search_indexer=PostgresSearchIndexer(connection_factory=pg18_cluster.api_connection),
    )

    # Rewind to Step 1: MUST preserve enriched title & C1 summary_metadata (never revert to "PR #86"!)
    rewind_res = mut_svc.rewind_pipeline(
        access,
        request=RewindPipelineRequest(source_resource_id=res_id, target_step=1),
        idempotency_key_header="rewind-preserve-pr86",
    )
    assert rewind_res.reset_work_events_count == 1

    # List API returns real title, full summary_line, and commit_subjects
    listed = read_svc.list_work_events(access, source_resource_id=res_id, limit=20)
    assert len(listed.items) == 1
    item = listed.items[0]
    assert item.status is WorkEventStatus.CANDIDATE
    assert item.title == enriched_title
    assert item.activity_summary is not None
    assert item.activity_summary.summary_line == enriched_summary_line
    assert item.activity_summary.commit_subjects == [commit_subject]

    # Detail API surfaces PR title/html_url fallback + ordered multi-section content_unit_ids
    # AND commit message subject, stats, html_url, and Plan C content_unit_id
    detail = read_svc.get_work_event_detail(access, event_id=pr_ev_id)
    assert detail.title == enriched_title
    assert detail.activity_summary is not None
    assert detail.activity_summary.commit_subjects == [commit_subject]
    pr_rel = next(
        m for m in detail.evidence_memberships if m.object_type is SourceObjectType.PR
    )
    assert pr_rel.title == enriched_title
    assert pr_rel.html_url == "https://github.com/eddy81848/Career-Memory/pull/86"
    assert pr_rel.content_unit_id == pr_cu_id
    assert pr_rel.content_unit_ids == [pr_cu_id, pr_cu_id_2]
    commit_rel = next(
        m for m in detail.evidence_memberships if m.object_type is SourceObjectType.COMMIT
    )
    assert commit_rel.content_unit_ids == [commit_cu_id]
    assert commit_rel.title == commit_subject
    assert commit_rel.changed_files == 4
    assert commit_rel.additions == 18
    assert commit_rel.deletions == 8
    assert commit_rel.top_paths == ["apps/api", "scripts"]
    assert commit_rel.subtitle == "파일 4개 변경(+18/−8) · apps/api, scripts"
    assert commit_rel.html_url == "https://github.com/eddy81848/Career-Memory/commit/5f71d51261ba21895e6ea5b780a9c5c72f26289b"
    assert commit_rel.content_unit_id == commit_cu_id

    # Simulate already-corrupted live row (title='PR #86', empty summary_line) while v2 history
    # still holds enriched metadata -> read-time self-healing restores real title & summary_line!
    with pg18_cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = 'PR #86',
                        summary_metadata = '{"pr_number": 86, "default_branch": "main"}'::jsonb
                    WHERE id = %s::uuid
                    """,
                    (pr_ev_id,),
                )

    healed_list = read_svc.list_work_events(access, source_resource_id=res_id, limit=20)
    assert healed_list.items[0].title == enriched_title
    assert healed_list.items[0].activity_summary is not None
    assert healed_list.items[0].activity_summary.summary_line == enriched_summary_line
    healed_detail = read_svc.get_work_event_detail(access, event_id=pr_ev_id)
    assert healed_detail.title == enriched_title
    assert healed_detail.activity_summary is not None
    assert healed_detail.activity_summary.summary_line == enriched_summary_line


def test_merge_commit_pr_and_squash_pr_commit_counts_and_is_merge_commit_pg18(
    pg18_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    """PR with GitHub merge commit marks wrapper is_merge_commit=True without dropping provenance,
    backfills sole legacy commit subject, preserves squash commit as real work, and heals stale counts."""
    now = datetime(2026, 11, 20, 10, 0, tzinfo=UTC)
    seed = seed_workspace_repo_and_sync_run(pg18_cluster, default_branch="main")
    ws_id = seed["workspace_id"]
    res_id = seed["source_resource_id"]
    access = _access_for(seed)

    def _seed_source_object_with_rev(
        cur: Any,
        *,
        object_type: str,
        provider_object_id: str,
        metadata: dict[str, Any],
    ) -> str:
        so_id = str(uuid.uuid4())
        rev_id = str(uuid.uuid4())
        cur.execute(
            """
            INSERT INTO public.source_objects (
                id, workspace_id, source_resource_id, object_type,
                provider_object_id, lifecycle_state
            )
            VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, 'ACTIVE')
            """,
            (so_id, ws_id, res_id, object_type, provider_object_id),
        )
        cur.execute(
            """
            INSERT INTO public.source_object_revisions (
                id, workspace_id, source_object_id, content_hash,
                hash_policy_version, observed_at, provider_updated_at,
                normalized_metadata, connector_version, schema_version, is_tombstone
            )
            VALUES (%s::uuid, %s::uuid, %s::uuid, %s, 'cm-canon-v1', %s, %s, %s::jsonb, 'gh-1', '1', false)
            """,
            (
                rev_id,
                ws_id,
                so_id,
                "sha256:" + hashlib.sha256(f"{object_type}:{provider_object_id}".encode()).hexdigest(),
                now,
                now,
                json.dumps(metadata),
            ),
        )
        return so_id

    head_sha = "c9634093f56e8ab906332248a89143949c00fb7e"
    merge_sha = "1343536808df52ffad6a38a271f5a7b9fd9b6647"
    squash_sha = "e980c1c7a9d47fa184d769ce59a0d6d2f7fc6a8f"
    squash_orig_head = "2e130fe111111111111111111111111111111111"
    unenriched_head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    unenriched_merge = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    pr4_title = "feat(m3-t301): implement source-anchored PR & DIRECT_COMMIT candidate builder (#3)"
    pr4_commit_subj = "feat(m3): implement source-anchored PR/DIRECT_COMMIT event candidate builder (T-301, T-301A)"
    pr4_ev_id = str(uuid.uuid4())
    pr110_ev_id = str(uuid.uuid4())
    pr55_ev_id = str(uuid.uuid4())

    with pg18_cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                # 1. Legacy Merge-Commit PR #4 (1 work commit + 1 GitHub merge commit, legacy commits lack subject)
                pr4_so = _seed_source_object_with_rev(
                    cur,
                    object_type="PR",
                    provider_object_id="4",
                    metadata={
                        "provider_number": 4,
                        "head_sha": head_sha,
                        "merge_commit_sha": merge_sha,
                        "author_login": "eddy81848",
                        "html_url": "https://github.com/eddy81848/Career-Memory/pull/4",
                    },
                )
                c_head_so = _seed_source_object_with_rev(
                    cur,
                    object_type="COMMIT",
                    provider_object_id=head_sha,
                    metadata={
                        "head_sha": head_sha,
                        "author_login": "eddy81848",
                        "html_url": f"https://github.com/eddy81848/Career-Memory/commit/{head_sha}",
                    },
                )
                c_merge_so = _seed_source_object_with_rev(
                    cur,
                    object_type="COMMIT",
                    provider_object_id=merge_sha,
                    metadata={
                        "head_sha": merge_sha,
                        "author_login": "eddy81848",
                        "html_url": f"https://github.com/eddy81848/Career-Memory/commit/{merge_sha}",
                    },
                )
                pr4_meta = {
                    "activity_kind": "PULL_REQUEST",
                    "pr_number": 4,
                    "pr_state": "MERGED",
                    "head_sha": head_sha,
                    "merge_commit_sha": merge_sha,
                    "commit_count": 1,
                    "changed_files": 9,
                    "additions": 5077,
                    "deletions": 0,
                    "top_paths": ["apps/api"],
                    "commit_subjects": [pr4_commit_subj],
                    "html_url": "https://github.com/eddy81848/Career-Memory/pull/4",
                    "summary_line": "PR #4 · 커밋 1개 · 파일 9개 변경(+5077/−0) · 주요 경로 apps/api",
                    "summary_version": 2,
                }
                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        version, title, summary_metadata, status, created_by,
                        occurred_start_at, occurred_end_at, created_at, updated_at
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, 'PR', 1, %s, %s::jsonb, 'CANDIDATE', 'RULE', %s, %s, %s, %s)
                    """,
                    (pr4_ev_id, ws_id, pr4_so, pr4_title, json.dumps(pr4_meta), now, now, now, now),
                )
                for so_id, rel_type in (
                    (pr4_so, "PRIMARY_ANCHOR"),
                    (c_merge_so, "PR_COMMIT"),
                    (c_head_so, "PR_COMMIT"),
                ):
                    cur.execute(
                        """
                        INSERT INTO public.event_memberships (
                            id, workspace_id, event_id, source_object_id,
                            relation_class, relation_type, origin, status, created_at
                        )
                        VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'MUST_LINK', %s, 'SOURCE', 'ACTIVE', %s)
                        """,
                        (str(uuid.uuid4()), ws_id, pr4_ev_id, so_id, rel_type, now),
                    )

                # 2. Squash-Merge PR #110 (2 branch commits squashed into 1 main commit = merge_commit_sha)
                pr110_so = _seed_source_object_with_rev(
                    cur,
                    object_type="PR",
                    provider_object_id="110",
                    metadata={
                        "provider_number": 110,
                        "title": "perf(api,db,web): full-stack latency optimization (#110)",
                        "head_sha": squash_orig_head,
                        "merge_commit_sha": squash_sha,
                        "commit_count": 2,
                    },
                )
                c_squash_so = _seed_source_object_with_rev(
                    cur,
                    object_type="COMMIT",
                    provider_object_id=squash_sha,
                    metadata={
                        "head_sha": squash_sha,
                        "subject": "perf(api,db,web): full-stack latency optimization (#110)",
                        "parent_count": 1,
                    },
                )
                pr110_meta = {
                    "activity_kind": "PULL_REQUEST",
                    "pr_number": 110,
                    "pr_state": "MERGED",
                    "head_sha": squash_orig_head,
                    "merge_commit_sha": squash_sha,
                    "commit_count": 2,
                    "summary_line": "PR #110 · 커밋 2개",
                    "summary_version": 2,
                }
                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        version, title, summary_metadata, status, created_by,
                        occurred_start_at, occurred_end_at, created_at, updated_at
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, 'PR', 1, %s, %s::jsonb, 'CANDIDATE', 'RULE', %s, %s, %s, %s)
                    """,
                    (
                        pr110_ev_id,
                        ws_id,
                        pr110_so,
                        "perf(api,db,web): full-stack latency optimization (#110)",
                        json.dumps(pr110_meta),
                        now,
                        now,
                        now,
                        now,
                    ),
                )
                for so_id, rel_type in ((pr110_so, "PRIMARY_ANCHOR"), (c_squash_so, "PR_COMMIT")):
                    cur.execute(
                        """
                        INSERT INTO public.event_memberships (
                            id, workspace_id, event_id, source_object_id,
                            relation_class, relation_type, origin, status, created_at
                        )
                        VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'MUST_LINK', %s, 'SOURCE', 'ACTIVE', %s)
                        """,
                        (str(uuid.uuid4()), ws_id, pr110_ev_id, so_id, rel_type, now),
                    )

                # 3. Unenriched Merge-Commit PR #55 with stale fallback commit_count=2 (including merge commit)
                pr55_so = _seed_source_object_with_rev(
                    cur,
                    object_type="PR",
                    provider_object_id="55",
                    metadata={
                        "provider_number": 55,
                        "title": "fix(ci): harden workflow (#55)",
                        "head_sha": unenriched_head,
                        "merge_commit_sha": unenriched_merge,
                    },
                )
                c55_head_so = _seed_source_object_with_rev(
                    cur,
                    object_type="COMMIT",
                    provider_object_id=unenriched_head,
                    metadata={"head_sha": unenriched_head, "subject": "fix(ci): pin action sha", "parent_count": 1},
                )
                c55_merge_so = _seed_source_object_with_rev(
                    cur,
                    object_type="COMMIT",
                    provider_object_id=unenriched_merge,
                    metadata={
                        "head_sha": unenriched_merge,
                        "subject": "Merge pull request #55 from eddy81848/fix/ci",
                        "parent_count": 2,
                    },
                )
                pr55_meta = {
                    "activity_kind": "PULL_REQUEST",
                    "pr_number": 55,
                    "head_sha": unenriched_head,
                    "merge_commit_sha": unenriched_merge,
                    "commit_count": 2,
                    "summary_line": "PR #55 · 커밋 2개",
                }
                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                        version, title, summary_metadata, status, created_by,
                        occurred_start_at, occurred_end_at, created_at, updated_at
                    )
                    VALUES (%s::uuid, %s::uuid, %s::uuid, 'PR', 1, %s, %s::jsonb, 'CANDIDATE', 'RULE', %s, %s, %s, %s)
                    """,
                    (pr55_ev_id, ws_id, pr55_so, "fix(ci): harden workflow (#55)", json.dumps(pr55_meta), now, now, now, now),
                )
                for so_id, rel_type in (
                    (pr55_so, "PRIMARY_ANCHOR"),
                    (c55_merge_so, "PR_COMMIT"),
                    (c55_head_so, "PR_COMMIT"),
                ):
                    cur.execute(
                        """
                        INSERT INTO public.event_memberships (
                            id, workspace_id, event_id, source_object_id,
                            relation_class, relation_type, origin, status, created_at
                        )
                        VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'MUST_LINK', %s, 'SOURCE', 'ACTIVE', %s)
                        """,
                        (str(uuid.uuid4()), ws_id, pr55_ev_id, so_id, rel_type, now),
                    )

    read_svc = PostgresWorkEventsReadService(api_connection_factory=pg18_cluster.api_connection)

    # Verify PR #4 list & detail: 3 MUST_LINK items preserved, top-line heals 1 -> 2 (작업 1 + 머지 1)
    listed = read_svc.list_work_events(access, source_resource_id=res_id, limit=20)
    by_id = {it.event_id: it for it in listed.items}
    it4 = by_id[pr4_ev_id]
    assert it4.activity_summary is not None
    assert it4.activity_summary.commit_count == 2
    assert (
        it4.activity_summary.summary_line
        == "PR #4 · 커밋 2개 (작업 1 + 머지 1) · 파일 9개 변경(+5077/−0) · 주요 경로 apps/api"
    )

    d4 = read_svc.get_work_event_detail(access, event_id=pr4_ev_id)
    assert d4.evidence_count == 3
    assert d4.activity_summary is not None
    assert d4.activity_summary.commit_count == 2
    assert (
        d4.activity_summary.summary_line
        == "PR #4 · 커밋 2개 (작업 1 + 머지 1) · 파일 9개 변경(+5077/−0) · 주요 경로 apps/api"
    )
    assert [m.provider_object_id for m in d4.evidence_memberships] == ["4", head_sha, merge_sha]
    work_rel = d4.evidence_memberships[1]
    merge_rel = d4.evidence_memberships[2]
    assert work_rel.is_merge_commit is False
    assert work_rel.title == pr4_commit_subj
    assert merge_rel.is_merge_commit is True
    assert merge_rel.title == "PR #4 머지 커밋"
    assert merge_rel.subtitle is not None and "GitHub 자동 병합 커밋" in merge_rel.subtitle

    # Verify PR #110 squash detail: sole squashed commit stays is_merge_commit=False, commit_count=2
    d110 = read_svc.get_work_event_detail(access, event_id=pr110_ev_id)
    assert d110.activity_summary is not None
    assert d110.activity_summary.commit_count == 2
    assert d110.activity_summary.summary_line == "PR #110 · 커밋 2개"
    squash_rel = next(m for m in d110.evidence_memberships if m.object_type is SourceObjectType.COMMIT)
    assert squash_rel.is_merge_commit is False

    # Verify unenriched PR #55 surfaces total 2 commits (작업 1 + 머지 1) & excludes merge subject in list AND detail
    it55 = by_id[pr55_ev_id]
    assert it55.activity_summary is not None
    assert it55.activity_summary.commit_count == 2
    assert it55.activity_summary.summary_line == "PR #55 · 커밋 2개 (작업 1 + 머지 1)"
    assert it55.activity_summary.commit_subjects == ["fix(ci): pin action sha"]

    d55 = read_svc.get_work_event_detail(access, event_id=pr55_ev_id)
    assert d55.activity_summary is not None
    assert d55.activity_summary.commit_count == 2
    assert d55.activity_summary.summary_line == "PR #55 · 커밋 2개 (작업 1 + 머지 1)"
    assert d55.activity_summary.commit_subjects == ["fix(ci): pin action sha"]


def test_step1_rewind_abandons_completed_sync_runs_allowing_fresh_resync_pg18(
    pg18_cluster: EphemeralBackfillPg18Cluster,
) -> None:
    """Rewinding to Step 1 abandons prior terminal SyncRuns so re-analyzing fetches latest PRs."""
    now = datetime(2026, 12, 15, 6, 0, 0, tzinfo=UTC)
    seed = seed_workspace_repo_and_sync_run(pg18_cluster, default_branch="main")
    ws_id = seed["workspace_id"]
    res_id = seed["source_resource_id"]
    old_run_id = seed["sync_run_id"]
    access = _access_for(seed)

    # Mark seeded sync_run as completed SUCCESS (simulating prior 44-PR import)
    with pg18_cluster.admin_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE public.sync_runs
                    SET status = 'SUCCESS',
                        import_ready = true,
                        processing_status = 'COMPLETE',
                        is_abandoned = false,
                        retry_allowed = false,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (now, ws_id, old_run_id),
                )

    sync_svc = PostgresSyncRunService(
        connection_factory=pg18_cluster.api_connection,
        worker_connection_factory=pg18_cluster.worker_connection,
        clock=lambda: now,
    )
    # Before Step 1 rewind, creating a new initial import is rejected with 409
    with pytest.raises(SyncRunApiError) as exc_info:
        sync_svc.create_initial_import(
            access,
            idempotency_key=str(uuid.uuid4()),
            request_payload={"source_resource_id": res_id, "mode": "INITIAL_BACKFILL"},
        )
    assert exc_info.value.status_code == 409

    # Rewind to Step 1 -> abandons old SUCCESS run so fresh backfill can collect newer PRs
    mut_svc = PostgresWorkEventMutationService(
        api_connection_factory=pg18_cluster.api_connection,
        search_indexer=PostgresSearchIndexer(connection_factory=pg18_cluster.api_connection),
    )
    mut_svc.rewind_pipeline(
        access,
        request=RewindPipelineRequest(source_resource_id=res_id, target_step=1),
        idempotency_key_header=f"rewind-step1-resync-{uuid.uuid4()}",
    )

    with pg18_cluster.admin_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT is_abandoned, retry_allowed FROM public.sync_runs WHERE id = %s::uuid",
                (old_run_id,),
            )
            assert cur.fetchone() == (True, False)

    # Fresh POST /v1/sync-runs now succeeds with a brand-new SyncRun ID!
    fresh = sync_svc.create_initial_import(
        access,
        idempotency_key=str(uuid.uuid4()),
        request_payload={"source_resource_id": res_id, "mode": "INITIAL_BACKFILL"},
    )
    assert fresh.target_id != old_run_id
