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
