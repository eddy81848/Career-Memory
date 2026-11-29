"""PG18 E2E test for hosted worker `/internal/worker/recover` summary backfill pass (ROUND3-TRACK-B2)."""

from __future__ import annotations

import json
import time
import uuid
from datetime import UTC, datetime

import psycopg
from fastapi.testclient import TestClient

from career_memory_api.conformance.checks import default_repo_root
from career_memory_api.conformance.db_catalog import EphemeralConformancePg18Cluster
from career_memory_api.edge_guard.middleware import HmacWorkerTokenVerifier
from career_memory_api.event_candidates import SUMMARY_METADATA_VERSION
from career_memory_api.github_provider.transport import InMemoryWireTransport
from career_memory_api.hosted_runtime.migration_runner import (
    enroll_pilot_user,
    run_staging_migrations,
)
from career_memory_api.hosted_runtime.models import (
    HostedDbPoolConfig,
    HostedWorkerServiceConfig,
)
from career_memory_api.hosted_runtime.worker_service import create_hosted_worker_app
from career_memory_api.schema_contracts.metadata_guard import (
    assert_no_forbidden_raw_keys,
    assert_no_forbidden_secret_keys,
)
from tests.initial_import.fake_github_repo import (
    CANARY_COMMIT_MSG,
    CANARY_PR_BODY,
    OfflineGitHubRepoFixture,
)

REPO_ROOT = default_repo_root()
MIGRATIONS_DIR = REPO_ROOT / "db" / "migrations"


def test_worker_recover_endpoint_backfills_legacy_events_idempotently_and_preserves_user_state() -> None:
    fixture = OfflineGitHubRepoFixture.build_standard_multipage()
    sha_direct = "e" * 40
    fixture.pr_detail_stats = {
        10: {"changed_files": 8, "additions": 120, "deletions": 30, "commits": 3},
    }
    fixture.pr_files = {
        10: [
            {"filename": "apps/web/src/Timeline.tsx", "patch": "@@ -1 +1 @@\n+CANARY_PATCH\n"},
            {"filename": "apps/api/src/builder.py", "patch": "@@ -1 +1 @@\n+CANARY_PATCH\n"},
        ]
    }
    fixture.commit_detail_extras = {
        sha_direct: {
            "stats": {"additions": 14, "deletions": 2, "total": 16},
            "files": [{"filename": "scripts/check.py", "patch": "@@ -1 +1 @@\n+CANARY_PATCH\n"}],
        }
    }

    worker_hmac_secret = "worker-hmac-r3-b2-test-secret"
    worker_audience = "https://cm-worker.internal.test"
    issuer = "https://accounts.google.com"
    verifier = HmacWorkerTokenVerifier(secret=worker_hmac_secret)

    with EphemeralConformancePg18Cluster() as cluster:
        dbname = "cm_r3_b2_worker_recover"
        cluster.create_database(dbname)
        admin_dsn = cluster.dsn(dbname)
        mig_report = run_staging_migrations(
            admin_dsn,
            migrations_dir=MIGRATIONS_DIR,
            allow_insecure_local_test=True,
        )
        assert mig_report.audit.passed is True

        with psycopg.connect(admin_dsn, autocommit=True) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    CREATE ROLE cm_worker_r3_login LOGIN PASSWORD 'worker_pw'
                        NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;
                    GRANT cm_worker_app TO cm_worker_r3_login;
                    """
                )

        enrolled = enroll_pilot_user(
            admin_dsn,
            auth_issuer="https://supabase.test/auth/v1",
            auth_subject="sub-r3-b2-pilot",
            workspace_name="R3 B2 Worker Recover Workspace",
            email="r3b2@example.test",
            display_name="R3 B2 Pilot",
            github_login="alice",
            github_external_id="1001",
            allow_insecure_local_test=True,
        )
        ws_id = enrolled.workspace_id
        now = datetime(2026, 11, 27, 12, 0, 0, tzinfo=UTC)

        # Seed a legacy SUCCESS/import_ready repo whose source_object_revisions lack titles/stats
        # and whose work_events have placeholder titles + missing summary_version.
        acct_id = str(uuid.uuid4())
        res_id = str(uuid.uuid4())
        run_id = str(uuid.uuid4())
        pr10_so_id = str(uuid.uuid4())
        pr11_so_id = str(uuid.uuid4())
        dc_so_id = str(uuid.uuid4())
        ev_pr10_id = str(uuid.uuid4())
        ev_pr11_confirmed_id = str(uuid.uuid4())
        ev_dc_id = str(uuid.uuid4())

        with psycopg.connect(admin_dsn) as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        INSERT INTO public.source_accounts (
                            id, workspace_id, provider, external_account_id,
                            token_secret_ref, scopes, status
                        )
                        VALUES (%s::uuid, %s::uuid, 'GITHUB', '1001',
                                'hosted:github-public-read:v1', ARRAY['read:user'], 'ACTIVE')
                        ON CONFLICT (workspace_id, provider, external_account_id)
                        DO UPDATE SET token_secret_ref = EXCLUDED.token_secret_ref,
                                      status = 'ACTIVE'
                        RETURNING id::text
                        """,
                        (acct_id, ws_id),
                    )
                    acct_id = str(cur.fetchone()[0])
                    cur.execute(
                        """
                        INSERT INTO public.source_resources (
                            id, workspace_id, source_account_id, provider_resource_id,
                            resource_type, name, canonical_url, visibility,
                            processing_mode, raw_storage_mode, status, policy_version
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s,
                            'GITHUB_REPOSITORY', %s, %s, 'PUBLIC',
                            'PUBLIC_CLOUD', 'NONE', 'ACTIVE', 'v1'
                        )
                        """,
                        (
                            res_id,
                            ws_id,
                            acct_id,
                            fixture.repo_id,
                            fixture.full_name,
                            f"https://github.com/{fixture.full_name}",
                        ),
                    )
                    cur.execute(
                        """
                        INSERT INTO public.sync_runs (
                            id, workspace_id, source_resource_id, mode,
                            status, processing_status, import_ready, is_abandoned,
                            plan_spec, started_at, updated_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s::uuid, 'INITIAL_BACKFILL',
                            'SUCCESS', 'COMPLETE', true, false,
                            %s::jsonb, %s, %s
                        )
                        """,
                        (
                            run_id,
                            ws_id,
                            res_id,
                            json.dumps({"default_branch": "trunk"}),
                            now,
                            now,
                        ),
                    )
                    # Source objects + legacy revisions (WITHOUT title / subject / stats)
                    for so_id, obj_type, pid, rev_meta in (
                        (pr10_so_id, "PR", "10", {"provider_number": 10, "base_ref": "trunk", "merged": True}),
                        (pr11_so_id, "PR", "11", {"provider_number": 11, "base_ref": "trunk", "merged": True}),
                        (dc_so_id, "COMMIT", sha_direct, {"head_sha": sha_direct}),
                    ):
                        cur.execute(
                            """
                            INSERT INTO public.source_objects (
                                id, workspace_id, source_resource_id, object_type,
                                provider_object_id, lifecycle_state, first_seen_at, last_seen_at
                            )
                            VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, 'ACTIVE', %s, %s)
                            """,
                            (so_id, ws_id, res_id, obj_type, pid, now, now),
                        )
                        cur.execute(
                            """
                            INSERT INTO public.source_object_revisions (
                                id, workspace_id, source_object_id, content_hash,
                                hash_policy_version, observed_at, is_tombstone,
                                normalized_metadata, connector_version, schema_version
                            )
                            VALUES (
                                %s::uuid, %s::uuid, %s::uuid, %s,
                                'cm-canon-nfc-lf-v1', %s, false,
                                %s::jsonb, 'cm-github-rest-v1', 'cm-github-meta-v1'
                            )
                            """,
                            (
                                str(uuid.uuid4()),
                                ws_id,
                                so_id,
                                "a" * 64,
                                now,
                                json.dumps(rev_meta),
                            ),
                        )

                    # Legacy work_events: PR #10 placeholder, PR #11 CONFIRMED, Direct commit placeholder
                    cur.execute(
                        """
                        INSERT INTO public.work_events (
                            id, workspace_id, primary_anchor_source_object_id, anchor_mode,
                            version, title, summary_metadata, status, created_by
                        )
                        VALUES
                            (%s::uuid, %s::uuid, %s::uuid, 'PR', 1, 'PR #10', '{"pr_number": 10}'::jsonb, 'CANDIDATE', 'RULE'),
                            (%s::uuid, %s::uuid, %s::uuid, 'PR', 2, '확정 완료된 작업', '{"pr_number": 11}'::jsonb, 'CONFIRMED', 'RULE'),
                            (%s::uuid, %s::uuid, %s::uuid, 'DIRECT_COMMIT', 1, %s, %s::jsonb, 'CANDIDATE', 'RULE')
                        """,
                        (
                            ev_pr10_id,
                            ws_id,
                            pr10_so_id,
                            ev_pr11_confirmed_id,
                            ws_id,
                            pr11_so_id,
                            ev_dc_id,
                            ws_id,
                            dc_so_id,
                            f"Direct commit {sha_direct[:12]} on trunk",
                            json.dumps({"commit_sha": sha_direct, "default_branch": "trunk"}),
                        ),
                    )

        worker_dsn = f"postgresql://cm_worker_r3_login:worker_pw@127.0.0.1:{cluster.port}/{dbname}"
        worker_config = HostedWorkerServiceConfig(
            db_pool=HostedDbPoolConfig(
                database_url=worker_dsn,
                min_size=0,
                max_size=2,
                require_tls=False,
                allow_insecure_local_test=True,
                expected_role_group="cm_worker_app",
            ),
            worker_id="cm-worker-r3-b2-test",
            allowed_worker_audiences=frozenset({worker_audience}),
            allowed_worker_issuers=frozenset({issuer}),
            allowed_worker_service_accounts=frozenset({"cm-api-sa@local.invalid"}),
            worker_hmac_secret=worker_hmac_secret,
            default_workspace_ids=(ws_id,),
            allow_http_loopback_for_tests=True,
        )
        worker_app = create_hosted_worker_app(
            worker_config,
            github_wire_transport=InMemoryWireTransport(fixture.handle_wire_request),
        )

        token = verifier.mint_token(
            subject="cm-api-sa@local.invalid",
            issuer=issuer,
            audience=worker_audience,
            expires_at=time.time() + 120.0,
        )
        headers = {
            "Authorization": f"Bearer {token}",
            "X-CM-Worker-Auth": token,
            "Content-Type": "application/json",
        }

        with TestClient(worker_app) as client:
            # 1st recover pass enriches the 2 legacy CANDIDATE events via GitHub wire transport
            resp1 = client.post(
                "/internal/worker/recover",
                headers=headers,
                json={"workspace_id": ws_id, "max_slices": 5},
            )
            assert resp1.status_code == 200
            body1 = resp1.json()
            assert body1["status"] == "ok"
            ws_report1 = body1["workspaces"][0]
            assert ws_report1["summary_events_scanned"] == 2
            assert ws_report1["summary_events_updated"] == 2
            assert ws_report1["summary_rate_limited"] is False

            # Verify DB state after 1st recover pass
            with psycopg.connect(admin_dsn) as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        SELECT id::text, title, status, version, summary_metadata
                        FROM public.work_events
                        WHERE workspace_id = %s::uuid
                        """,
                        (ws_id,),
                    )
                    rows = {
                        str(r[0]): {
                            "title": str(r[1]),
                            "status": str(r[2]),
                            "version": int(r[3]),
                            "summary_metadata": dict(r[4] or {}),
                        }
                        for r in cur.fetchall()
                    }

            assert rows[ev_pr10_id]["title"] == "Add streaming parser"
            pr10_meta = rows[ev_pr10_id]["summary_metadata"]
            assert pr10_meta["activity_kind"] == "PULL_REQUEST"
            assert pr10_meta["changed_files"] == 8
            assert pr10_meta["additions"] == 120
            assert pr10_meta["deletions"] == 30
            assert pr10_meta["top_paths"] == ["apps/api", "apps/web"]
            assert pr10_meta["file_extensions"] == [".py", ".tsx"]
            assert pr10_meta["summary_version"] == SUMMARY_METADATA_VERSION
            assert pr10_meta["summary_line"].startswith("PR #10")
            assert_no_forbidden_raw_keys(pr10_meta, field_name="summary_metadata")
            assert_no_forbidden_secret_keys(pr10_meta, field_name="summary_metadata")

            assert rows[ev_dc_id]["title"] == "chore: direct hotfix on trunk"
            dc_meta = rows[ev_dc_id]["summary_metadata"]
            assert dc_meta["activity_kind"] == "DIRECT_COMMIT"
            assert dc_meta["changed_files"] == 1
            assert dc_meta["additions"] == 14
            assert dc_meta["deletions"] == 2
            assert dc_meta["top_paths"] == ["scripts"]
            assert dc_meta["file_extensions"] == [".py"]
            assert dc_meta["summary_version"] == SUMMARY_METADATA_VERSION
            assert CANARY_COMMIT_MSG not in json.dumps(rows)
            assert CANARY_PR_BODY not in json.dumps(rows)

            # Confirmed event was NEVER modified
            assert rows[ev_pr11_confirmed_id]["title"] == "확정 완료된 작업"
            assert rows[ev_pr11_confirmed_id]["status"] == "CONFIRMED"
            assert rows[ev_pr11_confirmed_id]["version"] == 2
            assert "summary_version" not in rows[ev_pr11_confirmed_id]["summary_metadata"]

            # 2nd recover pass is 100% idempotent (0 scanned, 0 updated, 0 GitHub calls!)
            reqs_before = len(fixture.request_log)
            resp2 = client.post(
                "/internal/worker/recover",
                headers=headers,
                json={"workspace_id": ws_id, "max_slices": 5},
            )
            assert resp2.status_code == 200
            ws_report2 = resp2.json()["workspaces"][0]
            assert ws_report2["summary_events_scanned"] == 0
            assert ws_report2["summary_events_updated"] == 0
            assert len(fixture.request_log) == reqs_before
