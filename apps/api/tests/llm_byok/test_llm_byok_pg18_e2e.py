"""PostgreSQL 18 E2E tests for BYOK LLM endpoints & Stage 2A/2B + 3A/3B/3C pipeline via create_hosted_api_app."""

from __future__ import annotations

import base64
import json
import threading
import time
import uuid
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from career_memory_api.auth.postgres_guard import (
    WorkspaceRole,
    workspace_scoped_transaction,
)
from career_memory_api.authz import (
    AuthenticatedUser,
    AuthSubject,
    WorkspaceAccessContext,
    WorkspaceMembership,
)
from career_memory_api.canonicalization import (
    CANONICALIZATION_VERSION,
    PARSER_VERSION,
    SourceObjectKind,
    canonicalize_source_bytes,
    parse_content_units,
)
from career_memory_api.conformance.checks import default_repo_root
from career_memory_api.conformance.db_catalog import EphemeralConformancePg18Cluster
from career_memory_api.edge_guard.models import sign_origin_auth_header
from career_memory_api.fullstack_runtime.runtime_stack import LocalEs256KeyPair
from career_memory_api.fullstack_runtime.sample_github_provider import (
    SampleGitHubCredentialProvider,
    SamplePublicGitHubCatalog,
)
from career_memory_api.github_provider.models import (
    extract_canonical_source_bytes,
)
from career_memory_api.github_provider.transport import (
    WireHttpRequest,
    WireHttpResponse,
)
from career_memory_api.hosted_runtime.api_service import create_hosted_api_app
from career_memory_api.hosted_runtime.migration_runner import (
    enroll_pilot_user,
    run_staging_migrations,
)
from career_memory_api.hosted_runtime.models import (
    HostedApiServiceConfig,
    HostedDbPoolConfig,
)
from career_memory_api.llm_byok import (
    BYOK_API_KEY_HEADER,
    BYOK_CONSENT_ACK_HEADER,
    BYOK_MODEL_HEADER,
    BYOK_PROVIDER_ENDPOINTS,
    BYOK_PROVIDER_HEADER,
    ByokProvider,
    ByokWireResponse,
)

REPO_ROOT = default_repo_root()
MIGRATIONS_DIR = REPO_ROOT / "db" / "migrations"

RAW_PR_CANARY = "RAW_PR_BODY_CANARY_NEVER_PERSIST_42"
BYOK_SECRET_CANARY = "AIzaSyBYOK-SUPER-SECRET-CANARY-9999"


class _LoopbackAuthServer:
    def __init__(self, keypair: LocalEs256KeyPair, *, subject_id: str = "sub-byok-pilot") -> None:
        jwk = keypair.to_jwk()
        assert jwk.x is not None and jwk.y is not None
        self.public_jwk_json = {
            "kty": "EC",
            "crv": "P-256",
            "alg": "ES256",
            "use": "sig",
            "kid": jwk.kid,
            "x": base64.urlsafe_b64encode(jwk.x.to_bytes(32, "big")).rstrip(b"=").decode("ascii"),
            "y": base64.urlsafe_b64encode(jwk.y.to_bytes(32, "big")).rstrip(b"=").decode("ascii"),
        }
        self.user_subject_id = subject_id
        outer = self

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:  # noqa: N802
                if self.path.endswith("/.well-known/jwks.json"):
                    body = json.dumps({"keys": [outer.public_jwk_json]}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.endswith("/auth/v1/user"):
                    body = json.dumps({"id": outer.user_subject_id}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    @property
    def jwks_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/auth/v1/.well-known/jwks.json"

    @property
    def auth_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/auth/v1"

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


def _sign_jwt(keypair: LocalEs256KeyPair, *, issuer: str, subject: str) -> str:
    now_ts = int(datetime.now(UTC).timestamp())
    return keypair.sign_jwt(
        {
            "iss": issuer,
            "aud": "authenticated",
            "sub": subject,
            "iat": now_ts,
            "nbf": now_ts - 5,
            "exp": now_ts + 3600,
            "email": "byok-pilot@example.test",
            "name": "BYOK Pilot",
            "session_id": str(uuid.uuid4()),
        }
    )


class _StaticGitHubTransport:
    """Deterministic GitHub wire transport returning a public PR payload with canary body."""

    def __init__(self, pr_payload: dict[str, Any]) -> None:
        self._pr_payload = pr_payload
        self.requested_urls: list[str] = []

    def send(self, request: WireHttpRequest) -> WireHttpResponse:
        self.requested_urls.append(request.url)
        if "/pulls/42" in request.url:
            return WireHttpResponse(
                status_code=200,
                headers={"Content-Type": "application/json"},
                body=json.dumps(self._pr_payload).encode("utf-8"),
            )
        return WireHttpResponse(
            status_code=404,
            headers={"Content-Type": "application/json"},
            body=b'{"message":"Not Found"}',
        )


def _openai_json_response(payload_obj: dict[str, Any]) -> ByokWireResponse:
    envelope = {
        "id": f"chatcmpl-{uuid.uuid4()}",
        "object": "chat.completion",
        "choices": [
            {
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": json.dumps(payload_obj, ensure_ascii=False),
                },
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 120, "completion_tokens": 80, "total_tokens": 200},
    }
    return ByokWireResponse(
        status_code=200,
        body=json.dumps(envelope, ensure_ascii=False).encode("utf-8"),
    )


def _audit_database_for_leaks(
    admin_dsn: str,
    *,
    forbidden_substrings: tuple[str, ...],
) -> None:
    """Scan ALL domain tables in PostgreSQL 18 for zero API key & zero raw-text canary leaks."""
    tables = (
        "facts",
        "fact_support",
        "generation_runs",
        "claims",
        "claim_atoms",
        "claim_atom_support",
        "exports",
        "export_claims",
        "audit_events",
        "outbox_events",
        "review_actions",
        "work_events",
        "search_entries",
    )
    with psycopg.connect(admin_dsn, autocommit=True) as conn:
        with conn.cursor() as cur:
            # Verify extracted_span IS NULL on 100% of fact_support rows
            cur.execute("SELECT COUNT(*) FROM public.fact_support WHERE extracted_span IS NOT NULL")
            non_null_spans = int(cur.fetchone()[0])
            assert non_null_spans == 0, "Plan C violation: non-null fact_support.extracted_span"

            for tbl in tables:
                cur.execute(f"SELECT to_jsonb(t)::text FROM public.{tbl} t")  # noqa: S608
                for (row_text,) in cur.fetchall():
                    for needle in forbidden_substrings:
                        assert needle not in row_text, (
                            f"Leak detected in public.{tbl}: found {needle!r}"
                        )


@pytest.mark.postgres
def test_byok_full_e2e_content_units_metadata_fallback_approve_export_and_audit_pg18() -> None:
    keypair = LocalEs256KeyPair.generate(kid="byok-es256-1")
    auth_server = _LoopbackAuthServer(keypair, subject_id="sub-byok-pilot")
    origin_secret = "test-origin-hmac-byok-r4-2026"
    issuer = auth_server.auth_url

    pr_body = (
        "## Summary\n"
        "PostgreSQL 18 연결 풀러에 유휴 연결 검증 최적화를 적용하여 불필요한 SELECT 1 왕복을 제거했습니다.\n"
        f"Internal note: {RAW_PR_CANARY}\n"
        "FastAPI 백엔드와 psycopg 풀 구성을 정리했습니다.\n"
    )
    pr_payload: dict[str, Any] = {
        "id": 990042,
        "number": 42,
        "title": "Optimize PostgreSQL connection pooler idle liveness checks",
        "body": pr_body,
        "state": "closed",
        "html_url": "https://github.com/eddy81848/Career-Memory/pull/42",
        "updated_at": "2026-10-15T10:00:00Z",
        "head": {"sha": "abc1234567890def"},
        "base": {
            "repo": {
                "id": 778899,
                "full_name": "eddy81848/Career-Memory",
                "private": False,
                "visibility": "public",
            }
        },
    }
    raw_pr_bytes, _ = extract_canonical_source_bytes("PR", pr_payload, is_diff=False)
    canon_res = canonicalize_source_bytes(raw_pr_bytes)
    assert canon_res.document is not None
    canon_doc = canon_res.document
    parse_res = parse_content_units(canon_doc, SourceObjectKind.PR_BODY)
    assert len(parse_res.units) >= 1

    gh_transport = _StaticGitHubTransport(pr_payload)
    catalog = SamplePublicGitHubCatalog()
    sample_creds = SampleGitHubCredentialProvider(
        catalog, external_account_id="904210", login="eddy81848"
    )

    # Smart deterministic mock OpenAI-compatible wire transport
    llm_calls: list[dict[str, Any]] = []
    llm_mode: dict[str, Any] = {"force_error": None}

    def _mock_byok_wire(
        url: str, headers: dict[str, str], body: bytes, timeout: float
    ) -> ByokWireResponse:
        del timeout
        req_json = json.loads(body.decode("utf-8"))
        llm_calls.append({"url": url, "headers": dict(headers), "body": req_json})

        if llm_mode["force_error"] is not None:
            forced = llm_mode["force_error"]
            if forced == "timeout":
                raise TimeoutError("simulated timeout")
            status_code, err_text = forced
            return ByokWireResponse(
                status_code=status_code,
                body=json.dumps({"error": {"message": err_text}}).encode("utf-8"),
            )

        sys_msg = str(req_json["messages"][0]["content"])
        usr_msg = str(req_json["messages"][1]["content"])

        # 1. Connectivity probe
        if "connectivity check" in sys_msg.lower():
            return _openai_json_response({"ok": True})

        # 2. Stage 2A Fact Extraction (content units)
        if "fact extractor" in sys_msg.lower():
            return _openai_json_response(
                {
                    "facts": [
                        {
                            "unit_index": 0,
                            "fact_type": "ACTION",
                            "predicate": "연결 풀러 유휴 검증 최적화",
                            "object_text": "PostgreSQL 18 연결 풀러의 유휴 연결 검증을 최적화하여 불필요한 SELECT 1 왕복 제거",
                            "evidence_substring": "PostgreSQL 18 연결 풀러에 유휴 연결 검증 최적화를 적용하여 불필요한 SELECT 1 왕복을 제거했습니다.",
                            "confidence": 0.92,
                            "completion_state": "COMPLETED",
                            "scope": "UNSPECIFIED",
                            "environment_scope": "UNSPECIFIED",
                            "causal_basis": "UNSPECIFIED",
                            "metric_details": None,
                        },
                        {
                            "unit_index": 0,
                            "fact_type": "TECHNOLOGY",
                            "predicate": "사용 기술 스택",
                            "object_text": "FastAPI 및 psycopg 기반 PostgreSQL 18 풀링 구성",
                            "evidence_substring": "FastAPI 백엔드와 psycopg 풀 구성을 정리했습니다.",
                            "confidence": 0.9,
                            "completion_state": "COMPLETED",
                            "scope": "UNSPECIFIED",
                            "environment_scope": "UNSPECIFIED",
                            "causal_basis": "UNSPECIFIED",
                            "metric_details": None,
                        },
                    ]
                }
            )

        # 3. Stage 2B Fact Validation
        if "fact support validator" in sys_msg.lower():
            return _openai_json_response(
                {
                    "validations": [
                        {
                            "index": 0,
                            "support_type": "DIRECT",
                            "promotion_decision": "PROMOTE_SUPPORTED",
                        },
                        {
                            "index": 1,
                            "support_type": "DIRECT",
                            "promotion_decision": "PROMOTE_SUPPORTED",
                        },
                    ]
                }
            )

        # 4. Stage 2A Metadata-only Fallback
        if "career evidence organizer" in sys_msg.lower():
            return _openai_json_response(
                {
                    "facts": [
                        {
                            "fact_type": "ACTION",
                            "predicate": "PR 메타데이터 기반 기능 구현",
                            "object_text": "Next.js BFF 세션 라우트와 인증 미들웨어 정리 (5개 파일 변경)",
                            "confidence": 0.82,
                            "completion_state": "COMPLETED",
                            "scope": "UNSPECIFIED",
                            "environment_scope": "UNSPECIFIED",
                            "causal_basis": "UNSPECIFIED",
                            "metric_details": None,
                        },
                        {
                            "fact_type": "TECHNOLOGY",
                            "predicate": "적용 기술",
                            "object_text": "TypeScript 및 Next.js App Router 기반 BFF 구현",
                            "confidence": 0.85,
                            "completion_state": "COMPLETED",
                            "scope": "UNSPECIFIED",
                            "environment_scope": "UNSPECIFIED",
                            "causal_basis": "UNSPECIFIED",
                            "metric_details": None,
                        },
                    ]
                }
            )

        # 5. Stage 3A Claim Generation
        if "claim writer" in sys_msg.lower():
            manifest = json.loads(usr_msg)
            fact_ids = [f["fact_id"] for f in manifest["facts"]]
            if any("Next.js" in f["object_text"] for f in manifest["facts"]):
                text = "TypeScript와 Next.js App Router 기반으로 BFF 세션 라우트 및 인증 미들웨어를 구현하고 정리했습니다."
            else:
                text = "FastAPI와 psycopg 기반 PostgreSQL 18 연결 풀러의 유휴 연결 검증을 최적화하여 불필요한 SELECT 1 왕복을 제거했습니다."
            return _openai_json_response({"claim_text": text, "input_fact_ids": fact_ids})

        # 6. Stage 3B Claim Atomization
        if "claim atomizer" in sys_msg.lower():
            parsed_in = json.loads(usr_msg)
            ctext = parsed_in["claim_text"]
            if "99%" in ctext or "단독" in ctext:
                atoms = [
                    {
                        "ordinal": 0,
                        "atom_type": "METRIC",
                        "atom_text": ctext,
                    }
                ]
            elif "Next.js" in ctext:
                atoms = [
                    {
                        "ordinal": 0,
                        "atom_type": "ACTION",
                        "atom_text": "BFF 세션 라우트 및 인증 미들웨어를 구현하고 정리함",
                    },
                    {
                        "ordinal": 1,
                        "atom_type": "TECHNOLOGY",
                        "atom_text": "TypeScript와 Next.js App Router를 활용함",
                    },
                ]
            else:
                atoms = [
                    {
                        "ordinal": 0,
                        "atom_type": "ACTION",
                        "atom_text": "PostgreSQL 18 연결 풀러의 유휴 연결 검증을 최적화하여 불필요한 SELECT 1 왕복을 제거함",
                    },
                    {
                        "ordinal": 1,
                        "atom_type": "TECHNOLOGY",
                        "atom_text": "FastAPI와 psycopg 기반 풀링 구성을 적용함",
                    },
                ]
            return _openai_json_response({"atoms": atoms})

        # 7. Stage 3C Claim Support Validation
        if "claim support validator" in sys_msg.lower():
            parsed_in = json.loads(usr_msg)
            facts = parsed_in["facts"]
            atoms = parsed_in["atoms"]
            atom_vals = []
            for a in atoms:
                matching = [
                    f["fact_id"] for f in facts if f["fact_type"] == a["atom_type"]
                ] or [facts[0]["fact_id"]]
                atom_vals.append(
                    {
                        "ordinal": a["ordinal"],
                        "supported": True,
                        "support_type": "DIRECT",
                        "fact_ids": matching,
                        "unsupported_reason": None,
                    }
                )
            return _openai_json_response({"atom_validations": atom_vals})

        raise AssertionError(f"Unexpected LLM prompt: {sys_msg[:120]}")

    try:
        with EphemeralConformancePg18Cluster(prefix="cm-byok-e2e-") as cluster:
            dbname = "cm_byok_e2e"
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
                        CREATE ROLE cm_api_byok_login LOGIN PASSWORD 'api_pw'
                            NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS;
                        GRANT cm_api_app TO cm_api_byok_login;
                        """
                    )

            enrolled = enroll_pilot_user(
                admin_dsn,
                auth_issuer=issuer,
                auth_subject="sub-byok-pilot",
                workspace_name="BYOK E2E Workspace",
                email="byok-pilot@example.test",
                display_name="BYOK Pilot",
                github_login="eddy81848",
                github_external_id="904210",
                allow_insecure_local_test=True,
            )

            api_dsn = f"postgresql://cm_api_byok_login:api_pw@127.0.0.1:{cluster.port}/{dbname}"
            api_config = HostedApiServiceConfig(
                db_pool=HostedDbPoolConfig(
                    database_url=api_dsn,
                    min_size=0,
                    max_size=4,
                    require_tls=False,
                    allow_insecure_local_test=True,
                    expected_role_group="cm_api_app",
                ),
                jwt_issuer=issuer,
                jwks_url=auth_server.jwks_url,
                jwt_audience="authenticated",
                supabase_auth_url=auth_server.auth_url,
                supabase_anon_key="test-anon-key-public",
                require_origin_auth=True,
                origin_hmac_secrets=(origin_secret,),
                allow_run_app_host_with_origin_proof=True,
                allowed_web_origins=frozenset({"https://app.career-memory.example"}),
                allowed_redirect_uris=("https://app.career-memory.example/api/auth/github/callback",),
                allow_http_loopback_for_tests=True,
            )

            # Seed PUBLIC repo + Event A (with content_units) + Event B (metadata-only, 0 units) + Private Event C
            ws_id = enrolled.workspace_id
            uid = enrolled.user_id
            account_id = str(uuid.uuid4())
            public_res_id = str(uuid.uuid4())
            private_res_id = str(uuid.uuid4())
            so_a_id = str(uuid.uuid4())
            rev_a_id = str(uuid.uuid4())
            event_a_id = str(uuid.uuid4())
            so_b_id = str(uuid.uuid4())
            rev_b_id = str(uuid.uuid4())
            event_b_id = str(uuid.uuid4())
            so_priv_id = str(uuid.uuid4())
            event_priv_id = str(uuid.uuid4())
            now_iso = datetime.now(UTC)

            seed_access = WorkspaceAccessContext(
                user=AuthenticatedUser(
                    user_id=uid,
                    auth_subject=AuthSubject(issuer=issuer, subject="sub-byok-pilot"),
                ),
                membership=WorkspaceMembership(
                    workspace_id=ws_id,
                    user_id=uid,
                    role=WorkspaceRole.OWNER,
                ),
            )
            with psycopg.connect(api_dsn) as conn:
                with workspace_scoped_transaction(conn, seed_access) as cur:
                        cur.execute(
                            """
                            SELECT id::text
                            FROM public.source_accounts
                            WHERE workspace_id = %s::uuid
                              AND provider = 'GITHUB'
                            LIMIT 1
                            """,
                            (ws_id,),
                        )
                        existing_acct = cur.fetchone()
                        if existing_acct is not None:
                            account_id = str(existing_acct[0])
                        else:
                            cur.execute(
                                """
                                INSERT INTO public.source_accounts (
                                    id, workspace_id, provider, external_account_id,
                                    status, token_secret_ref, created_at
                                ) VALUES (
                                    %s::uuid, %s::uuid, 'GITHUB', '904210',
                                    'ACTIVE', 'secret:github:byok-test', %s
                                )
                                """,
                                (account_id, ws_id, now_iso),
                            )
                        cur.execute(
                            """
                            INSERT INTO public.source_resources (
                                id, workspace_id, source_account_id, provider_resource_id,
                                resource_type, name, canonical_url, visibility,
                                processing_mode, raw_storage_mode, status, policy_version, created_at
                            ) VALUES
                            (
                                %s::uuid, %s::uuid, %s::uuid, '778899',
                                'GITHUB_REPOSITORY', 'eddy81848/Career-Memory',
                                'https://github.com/eddy81848/Career-Memory',
                                'PUBLIC', 'PUBLIC_CLOUD', 'NONE', 'ACTIVE', 'policy-v1', %s
                            ),
                            (
                                %s::uuid, %s::uuid, %s::uuid, '778900',
                                'GITHUB_REPOSITORY', 'eddy81848/Secret-Private-Repo',
                                'https://github.com/eddy81848/Secret-Private-Repo',
                                'PRIVATE', 'PRIVATE_LOCAL', 'NONE', 'ACTIVE', 'policy-v1', %s
                            )
                            """,
                            (
                                public_res_id, ws_id, account_id, now_iso,
                                private_res_id, ws_id, account_id, now_iso,
                            ),
                        )
                        # Source objects for Event A (PR #42 with content_units), Event B (PR #99 no content_units), Event C (private)
                        cur.execute(
                            """
                            INSERT INTO public.source_objects (
                                id, workspace_id, source_resource_id, object_type,
                                provider_object_id, lifecycle_state,
                                first_seen_at, last_seen_at
                            ) VALUES
                            (
                                %s::uuid, %s::uuid, %s::uuid, 'PR', '42',
                                'ACTIVE', %s, %s
                            ),
                            (
                                %s::uuid, %s::uuid, %s::uuid, 'PR', '99',
                                'ACTIVE', %s, %s
                            ),
                            (
                                %s::uuid, %s::uuid, %s::uuid, 'PR', '7',
                                'ACTIVE', %s, %s
                            )
                            """,
                            (
                                so_a_id, ws_id, public_res_id, now_iso, now_iso,
                                so_b_id, ws_id, public_res_id, now_iso, now_iso,
                                so_priv_id, ws_id, private_res_id, now_iso, now_iso,
                            ),
                        )
                        cur.execute(
                            """
                            INSERT INTO public.source_object_revisions (
                                id, workspace_id, source_object_id, provider_revision_id,
                                content_hash, hash_policy_version, observed_at, is_tombstone,
                                connector_version, schema_version
                            ) VALUES
                            (
                                %s::uuid, %s::uuid, %s::uuid, 'pr-42-abc1234567890def',
                                %s, %s, %s, FALSE, 'github-v1', '1.0.0'
                            ),
                            (
                                %s::uuid, %s::uuid, %s::uuid, 'pr-99-emptybody',
                                %s, %s, %s, FALSE, 'github-v1', '1.0.0'
                            )
                            """,
                            (
                                rev_a_id, ws_id, so_a_id, canon_doc.metadata.content_sha256,
                                CANONICALIZATION_VERSION, now_iso,
                                rev_b_id, ws_id, so_b_id,
                                "sha256:" + ("0" * 64), CANONICALIZATION_VERSION, now_iso,
                            ),
                        )
                        # Insert real canonicalized content_units for Event A only
                        for unit in parse_res.units:
                            cur.execute(
                                """
                                INSERT INTO public.content_units (
                                    id, workspace_id, source_object_revision_id,
                                    unit_type, ordinal, content_hash,
                                    canonicalization_version, anchor, policy_state, created_at
                                ) VALUES (
                                    %s::uuid, %s::uuid, %s::uuid,
                                    %s, %s, %s,
                                    %s, %s::jsonb, 'ACTIVE', %s
                                )
                                """,
                                (
                                    str(uuid.uuid4()),
                                    ws_id,
                                    rev_a_id,
                                    unit.metadata.unit_type.value,
                                    unit.metadata.unit_index,
                                    unit.metadata.locator.span_sha256,
                                    CANONICALIZATION_VERSION,
                                    json.dumps(
                                        {
                                            "locator": unit.metadata.locator.to_dict(),
                                            "parser_version": PARSER_VERSION,
                                        }
                                    ),
                                    now_iso,
                                ),
                            )
                        # Seed Event A (CONFIRMED, with content_units), Event B (CONFIRMED, metadata-only), Event C (CONFIRMED, PRIVATE)
                        cur.execute(
                            """
                            INSERT INTO public.work_events (
                                id, workspace_id, primary_anchor_source_object_id,
                                anchor_mode, version, title, problem, action, outcome,
                                summary_metadata, status, created_by, created_at, updated_at
                            ) VALUES
                            (
                                %s::uuid, %s::uuid, %s::uuid,
                                'PR', 1, 'Optimize PostgreSQL connection pooler idle liveness checks',
                                NULL, NULL, NULL,
                                %s::jsonb, 'CONFIRMED', 'RULE', %s, %s
                            ),
                            (
                                %s::uuid, %s::uuid, %s::uuid,
                                'PR', 1, 'Next.js BFF 세션 라우트 및 인증 미들웨어 정리',
                                '세션 쿠키와 인증 헤더 전달 경로 분산',
                                'Next.js App Router BFF 라우트 핸들러로 통합',
                                '일관된 인증 프록시 경로 구성 완료',
                                %s::jsonb, 'CONFIRMED', 'RULE', %s, %s
                            ),
                            (
                                %s::uuid, %s::uuid, %s::uuid,
                                'PR', 1, 'Private repo internal change',
                                NULL, NULL, NULL,
                                '{}'::jsonb, 'CONFIRMED', 'RULE', %s, %s
                            )
                            """,
                            (
                                event_a_id,
                                ws_id,
                                so_a_id,
                                json.dumps({"activity_kind": "PULL_REQUEST", "pr_number": 42}),
                                now_iso,
                                now_iso,
                                event_b_id,
                                ws_id,
                                so_b_id,
                                json.dumps(
                                    {
                                        "activity_kind": "PULL_REQUEST",
                                        "pr_number": 99,
                                        "pr_state": "MERGED",
                                        "summary_line": "PR #99 · 5개 파일 변경 (+180/-42)",
                                        "commit_count": 3,
                                        "changed_files": 5,
                                        "additions": 180,
                                        "deletions": 42,
                                        "top_paths": ["apps/web/src/app/api/"],
                                        "file_extensions": [".ts", ".tsx"],
                                        "labels": ["bff", "auth"],
                                    }
                                ),
                                now_iso,
                                now_iso,
                                event_priv_id,
                                ws_id,
                                so_priv_id,
                                now_iso,
                                now_iso,
                            ),
                        )

            api_app = create_hosted_api_app(
                api_config,
                github_wire_transport=gh_transport,
                github_credential_provider=sample_creds,
                byok_wire_transport=_mock_byok_wire,
            )
            jwt_token = _sign_jwt(keypair, issuer=issuer, subject="sub-byok-pilot")

            def _hdrs(
                method: str,
                path: str,
                extra: dict[str, str] | None = None,
            ) -> dict[str, str]:
                sig = sign_origin_auth_header(
                    origin_secret, method=method, path=path, timestamp=int(time.time())
                )
                out = {
                    "Host": "cm-api-xyz.a.run.app",
                    "X-CM-Origin-Auth": sig,
                    "Authorization": f"Bearer {jwt_token}",
                    "X-Workspace-ID": ws_id,
                }
                if extra:
                    out.update(extra)
                return out

            byok_gemini_headers = {
                BYOK_PROVIDER_HEADER: "gemini",
                BYOK_MODEL_HEADER: "gemini-2.5-flash-lite",
                BYOK_API_KEY_HEADER: BYOK_SECRET_CANARY,
                BYOK_CONSENT_ACK_HEADER: "true",
            }

            with TestClient(api_app) as client:
                # =============================================================
                # 1. POST /v1/ai-connections/test across all 4 providers & errors
                # =============================================================
                for prov, model_id in (
                    (ByokProvider.GEMINI, "gemini-2.5-flash-lite"),
                    (ByokProvider.GROQ, "llama-3.3-70b-versatile"),
                    (ByokProvider.CEREBRAS, "qwen-3-32b"),
                    (ByokProvider.OPENAI, "gpt-4o-mini"),
                ):
                    r_test = client.post(
                        "/v1/ai-connections/test",
                        headers=_hdrs("POST", "/v1/ai-connections/test"),
                        json={
                            "provider": prov.value,
                            "model": model_id,
                            "api_key": BYOK_SECRET_CANARY,
                            "consent_acknowledged": True,
                        },
                    )
                    assert r_test.status_code == 200, r_test.text
                    assert r_test.headers["cache-control"] == "private, no-store"
                    assert BYOK_SECRET_CANARY not in r_test.text
                    t_body = r_test.json()
                    assert t_body["ok"] is True
                    assert t_body["provider"] == prov.value
                    assert t_body["model"] == model_id
                    assert t_body["error_code"] is None
                    assert llm_calls[-1]["url"] == BYOK_PROVIDER_ENDPOINTS[prov]

                # Must also succeed WITHOUT X-Workspace-ID (exact BFF POST /auth/ai-config call shape)
                no_ws_hdrs = {
                    k: v
                    for k, v in _hdrs(
                        "POST",
                        "/v1/ai-connections/test",
                        extra={
                            BYOK_PROVIDER_HEADER: "gemini",
                            BYOK_MODEL_HEADER: "gemini-2.5-flash-lite",
                            BYOK_API_KEY_HEADER: BYOK_SECRET_CANARY,
                            BYOK_CONSENT_ACK_HEADER: "true",
                        },
                    ).items()
                    if k.lower() != "x-workspace-id"
                }
                r_no_ws = client.post("/v1/ai-connections/test", headers=no_ws_hdrs, json={})
                assert r_no_ws.status_code == 200, r_no_ws.text
                assert r_no_ws.json()["ok"] is True

                # Error classifications on /v1/ai-connections/test
                for forced_err, expected_code in (
                    ((401, f"Invalid key {BYOK_SECRET_CANARY}"), "AI_AUTH_INVALID"),
                    ((429, "Rate limit exceeded"), "AI_RATE_LIMITED"),
                    ((404, "Model not found"), "AI_MODEL_NOT_FOUND"),
                    ("timeout", "AI_TIMEOUT"),
                ):
                    llm_mode["force_error"] = forced_err
                    r_err = client.post(
                        "/v1/ai-connections/test",
                        headers=_hdrs("POST", "/v1/ai-connections/test"),
                        json={
                            "provider": "gemini",
                            "model": "gemini-2.5-flash-lite",
                            "api_key": BYOK_SECRET_CANARY,
                            "consent_acknowledged": True,
                        },
                    )
                    assert r_err.status_code == 200
                    assert r_err.json()["ok"] is False
                    assert r_err.json()["error_code"] == expected_code
                    assert BYOK_SECRET_CANARY not in r_err.text
                llm_mode["force_error"] = None

                # =============================================================
                # 2. Default OFF_MANUAL_ONLY & AI_CONSENT_REQUIRED (0 LLM calls!)
                # =============================================================
                calls_before = len(llm_calls)
                r_default_no_facts = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={"confirmed_event_id": event_a_id},
                )
                assert r_default_no_facts.status_code == 200
                assert r_default_no_facts.json()["generation_status"] == "DRAFT_INVALID"
                assert r_default_no_facts.json()["reason_code"] == "NO_ELIGIBLE_SUPPORTED_FACTS"
                assert r_default_no_facts.json()["claims"] == []
                assert len(llm_calls) == calls_before

                r_no_consent = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {
                            "Idempotency-Key": str(uuid.uuid4()),
                            BYOK_PROVIDER_HEADER: "gemini",
                            BYOK_MODEL_HEADER: "gemini-2.5-flash-lite",
                            BYOK_API_KEY_HEADER: BYOK_SECRET_CANARY,
                        },
                    ),
                    json={"confirmed_event_id": event_a_id},
                )
                assert r_no_consent.status_code == 200
                assert r_no_consent.json()["generation_status"] == "MANUAL_ONLY_BLOCKED"
                assert r_no_consent.json()["reason_code"] == "AI_CONSENT_REQUIRED"
                assert len(llm_calls) == calls_before

                # =============================================================
                # 3. Path A E2E: Event WITH content_units -> Auto Fact Extraction
                #    -> Stage 3A/3B/3C -> Approve -> Markdown + JSON Exports
                # =============================================================
                r_gen_a = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {
                            "Idempotency-Key": str(uuid.uuid4()),
                            **byok_gemini_headers,
                        },
                    ),
                    json={"confirmed_event_id": event_a_id},
                )
                assert r_gen_a.status_code == 201, r_gen_a.text
                gen_a = r_gen_a.json()
                assert gen_a["generation_status"] == "SUCCEEDED"
                assert len(gen_a["claims"]) == 1
                claim_a = gen_a["claims"][0]
                assert claim_a["status"] == "SUPPORT_VALIDATED"
                assert claim_a["computed_verification"] == "SOURCE_VERIFIED"
                assert claim_a["approvable"] is True
                assert len(claim_a["atoms"]) == 2
                assert BYOK_SECRET_CANARY not in r_gen_a.text
                assert RAW_PR_CANARY not in r_gen_a.text

                # Verify GET /v1/facts?event_id=... exposes the auto-extracted SUPPORTED facts
                r_facts_a = client.get(
                    f"/v1/facts?event_id={event_a_id}",
                    headers=_hdrs("GET", "/v1/facts"),
                )
                assert r_facts_a.status_code == 200
                facts_a_items = r_facts_a.json()["items"]
                assert len(facts_a_items) == 2
                assert all(f["status"] == "SUPPORTED" for f in facts_a_items)
                assert all(f["direct_support_count"] >= 1 for f in facts_a_items)

                # Now that SUPPORTED facts exist on Event A, calling POST /v1/claims/generations
                # WITHOUT X-CM-AI-* headers MUST still return MANUAL_ONLY_BLOCKED with 0 LLM calls!
                calls_before_off = len(llm_calls)
                r_default_off = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={"confirmed_event_id": event_a_id},
                )
                assert r_default_off.status_code == 200
                assert r_default_off.json()["generation_status"] == "MANUAL_ONLY_BLOCKED"
                assert r_default_off.json()["claims"] == []
                assert len(llm_calls) == calls_before_off

                # Approve Claim A (live Plan C refetch executes here too!)
                approve_path_a = f"/v1/claims/{claim_a['claim_id']}/actions/approve"
                r_app_a = client.post(
                    approve_path_a,
                    headers=_hdrs(
                        "POST",
                        approve_path_a,
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={
                        "expected_version": claim_a["version"],
                        "expected_support_graph_epoch": claim_a["support_graph_epoch"],
                    },
                )
                assert r_app_a.status_code == 200, r_app_a.text
                assert r_app_a.json()["status"] == "APPROVED"
                assert r_app_a.json()["computed_verification"] == "SOURCE_VERIFIED"

                # Export Claim A as MARKDOWN & JSON (SOURCE_VERIFIED_ONLY)
                for fmt in ("MARKDOWN", "JSON"):
                    r_exp = client.post(
                        "/v1/exports",
                        headers=_hdrs(
                            "POST",
                            "/v1/exports",
                            {"Idempotency-Key": str(uuid.uuid4())},
                        ),
                        json={
                            "claim_ids": [claim_a["claim_id"]],
                            "format": fmt,
                            "export_policy": "SOURCE_VERIFIED_ONLY",
                        },
                    )
                    assert r_exp.status_code == 201, r_exp.text
                    exp_body = r_exp.json()
                    assert exp_body["status"] == "READY"
                    assert RAW_PR_CANARY not in r_exp.text
                    assert BYOK_SECRET_CANARY not in r_exp.text
                    if fmt == "MARKDOWN":
                        assert claim_a["claim_text"] in exp_body["rendered_markdown"]
                    else:
                        assert exp_body["rendered_json"]["claims"][0]["claim_id"] == claim_a["claim_id"]

                # =============================================================
                # 4. Path B E2E: Metadata-only Fallback (0 content_units)
                #    -> Direct POST /v1/facts/extractions (blocked without headers, succeeds with headers)
                #    -> Stage 3A/3B/3C -> Approve -> Export
                # =============================================================
                # First verify POST /v1/facts/extractions WITHOUT headers returns MANUAL_ONLY_BLOCKED
                calls_before_b = len(llm_calls)
                r_ext_blocked = client.post(
                    "/v1/facts/extractions",
                    headers=_hdrs("POST", "/v1/facts/extractions"),
                    json={"event_id": event_b_id},
                )
                assert r_ext_blocked.status_code == 200
                assert r_ext_blocked.json()["status"] == "MANUAL_ONLY_BLOCKED"
                assert r_ext_blocked.json()["facts_created"] == 0
                assert len(llm_calls) == calls_before_b

                # Direct POST /v1/facts/extractions WITH BYOK headers on metadata-only Event B
                r_ext_b = client.post(
                    "/v1/facts/extractions",
                    headers=_hdrs("POST", "/v1/facts/extractions", byok_gemini_headers),
                    json={"event_id": event_b_id},
                )
                assert r_ext_b.status_code == 200, r_ext_b.text
                ext_b_body = r_ext_b.json()
                assert ext_b_body["status"] == "SUCCEEDED"
                assert ext_b_body["facts_created"] == 2
                assert len(ext_b_body["facts"]) == 2
                assert BYOK_SECRET_CANARY not in r_ext_b.text

                # Run POST /v1/claims/generations on Event B with BYOK headers + verify idempotency replay
                idem_key_b = str(uuid.uuid4())
                r_gen_b = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {
                            "Idempotency-Key": idem_key_b,
                            **byok_gemini_headers,
                        },
                    ),
                    json={"confirmed_event_id": event_b_id},
                )
                assert r_gen_b.status_code == 201, r_gen_b.text
                gen_b = r_gen_b.json()
                assert gen_b["generation_status"] == "SUCCEEDED"
                claim_b = gen_b["claims"][0]
                assert claim_b["status"] == "SUPPORT_VALIDATED"
                assert claim_b["computed_verification"] == "USER_CONFIRMED"
                assert claim_b["approvable"] is True
                assert len(claim_b["atoms"]) == 2
                assert all(len(a["fact_ids"]) >= 1 for a in claim_b["atoms"])

                # Idempotent replay with same Idempotency-Key makes 0 extra LLM calls!
                calls_before_replay = len(llm_calls)
                r_gen_b_replay = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {
                            "Idempotency-Key": idem_key_b,
                            **byok_gemini_headers,
                        },
                    ),
                    json={"confirmed_event_id": event_b_id},
                )
                assert r_gen_b_replay.status_code == 201
                assert r_gen_b_replay.json()["claims"][0]["claim_id"] == claim_b["claim_id"]
                assert len(llm_calls) == calls_before_replay

                # Verify metadata fallback facts in GET /v1/facts?event_id=event_b_id
                r_facts_b = client.get(
                    f"/v1/facts?event_id={event_b_id}",
                    headers=_hdrs("GET", "/v1/facts"),
                )
                assert r_facts_b.status_code == 200
                facts_b_items = r_facts_b.json()["items"]
                assert len(facts_b_items) == 2
                assert all(
                    f["fact_metadata"].get("extraction_source") == "event_metadata_byok"
                    for f in facts_b_items
                )

                # Approve Claim B with acknowledge_user_confirmed_atoms=True
                approve_path_b = f"/v1/claims/{claim_b['claim_id']}/actions/approve"
                r_app_b = client.post(
                    approve_path_b,
                    headers=_hdrs(
                        "POST",
                        approve_path_b,
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={
                        "expected_version": claim_b["version"],
                        "expected_support_graph_epoch": claim_b["support_graph_epoch"],
                        "acknowledge_user_confirmed_atoms": True,
                    },
                )
                assert r_app_b.status_code == 200, r_app_b.text
                assert r_app_b.json()["status"] == "APPROVED"
                assert r_app_b.json()["computed_verification"] == "USER_CONFIRMED"

                # Export Claim B (ALLOW_USER_CONFIRMED) as MARKDOWN & JSON
                for fmt in ("MARKDOWN", "JSON"):
                    r_exp_b = client.post(
                        "/v1/exports",
                        headers=_hdrs(
                            "POST",
                            "/v1/exports",
                            {"Idempotency-Key": str(uuid.uuid4())},
                        ),
                        json={
                            "claim_ids": [claim_b["claim_id"]],
                            "format": fmt,
                            "export_policy": "ALLOW_USER_CONFIRMED",
                        },
                    )
                    assert r_exp_b.status_code == 201, r_exp_b.text
                    assert r_exp_b.json()["status"] == "READY"
                    assert BYOK_SECRET_CANARY not in r_exp_b.text

                # =============================================================
                # 4A. Manual Korean Edit -> POST /v1/claims/{id}/actions/revalidate
                #     Uses BYOK Stage 3B/3C for faithful edits & STILL blocks exaggeration!
                # =============================================================
                patch_a_path = f"/v1/claims/{claim_a['claim_id']}"
                r_edit_ok = client.patch(
                    patch_a_path,
                    headers=_hdrs(
                        "PATCH",
                        patch_a_path,
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={
                        "expected_version": r_app_a.json()["version"],
                        "claim_text": "PostgreSQL 18 연결 풀러의 유휴 연결 검증을 최적화하고 FastAPI 기반 풀링 구성을 적용했습니다.",
                    },
                )
                assert r_edit_ok.status_code == 200, r_edit_ok.text
                edited_claim_ok = r_edit_ok.json()
                assert edited_claim_ok["status"] == "DRAFT"

                calls_before_reval = len(llm_calls)
                reval_ok_path = f"/v1/claims/{edited_claim_ok['claim_id']}/actions/revalidate"
                r_reval_ok = client.post(
                    reval_ok_path,
                    headers=_hdrs(
                        "POST",
                        reval_ok_path,
                        {
                            "Idempotency-Key": str(uuid.uuid4()),
                            **byok_gemini_headers,
                        },
                    ),
                    json={"expected_version": edited_claim_ok["version"]},
                )
                assert r_reval_ok.status_code == 200, r_reval_ok.text
                reval_ok_body = r_reval_ok.json()
                assert len(llm_calls) == calls_before_reval + 2  # Stage 3B + 3C via BYOK
                assert reval_ok_body["status"] == "SUPPORT_VALIDATED"
                assert reval_ok_body["computed_verification"] == "SOURCE_VERIFIED"
                assert reval_ok_body["approvable"] is True
                assert BYOK_SECRET_CANARY not in r_reval_ok.text

                # Adversarial exaggerated Korean edit MUST still be blocked even with BYOK!
                patch_exag_path = f"/v1/claims/{edited_claim_ok['claim_id']}"
                r_edit_bad = client.patch(
                    patch_exag_path,
                    headers=_hdrs(
                        "PATCH",
                        patch_exag_path,
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={
                        "expected_version": reval_ok_body["version"],
                        "claim_text": "단독으로 전사 장애를 99% 줄였습니다.",
                    },
                )
                assert r_edit_bad.status_code == 200, r_edit_bad.text
                edited_claim_bad = r_edit_bad.json()
                reval_bad_path = f"/v1/claims/{edited_claim_bad['claim_id']}/actions/revalidate"
                r_reval_bad = client.post(
                    reval_bad_path,
                    headers=_hdrs(
                        "POST",
                        reval_bad_path,
                        {
                            "Idempotency-Key": str(uuid.uuid4()),
                            **byok_gemini_headers,
                        },
                    ),
                    json={"expected_version": edited_claim_bad["version"]},
                )
                assert r_reval_bad.status_code == 200, r_reval_bad.text
                reval_bad_body = r_reval_bad.json()
                assert reval_bad_body["status"] == "DRAFT_INVALID"
                assert reval_bad_body["approvable"] is False

                # =============================================================
                # 4B. USER_COMPOSITE Merged Event -> Traverses Member content_units
                #     -> Generates Genuine SOURCE_VERIFIED Claim on PG18!
                # =============================================================
                r_ev_list = client.get(
                    f"/v1/work-events?source_resource_id={public_res_id}&limit=50",
                    headers=_hdrs("GET", "/v1/work-events"),
                )
                assert r_ev_list.status_code == 200, r_ev_list.text
                by_id = {item["event_id"]: item for item in r_ev_list.json()["items"]}
                r_merge = client.post(
                    "/v1/work-events/actions/merge",
                    headers=_hdrs(
                        "POST",
                        "/v1/work-events/actions/merge",
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={
                        "title": "PG18 풀링 최적화 + BFF 인증 통합 작업",
                        "reason": "관련 풀링 및 인증 PR을 하나의 경력 단위로 병합",
                        "members": [
                            {
                                "event_id": event_a_id,
                                "expected_version": by_id[event_a_id]["version"],
                            },
                            {
                                "event_id": event_b_id,
                                "expected_version": by_id[event_b_id]["version"],
                            },
                        ],
                    },
                )
                assert r_merge.status_code in (200, 201), r_merge.text
                comp_event = r_merge.json()["composite_event"]
                assert comp_event["anchor_mode"] == "USER_COMPOSITE"
                comp_event_id = comp_event["event_id"]

                # Confirm composite event if returned as CANDIDATE
                if comp_event["status"] != "CONFIRMED":
                    confirm_comp_path = f"/v1/work-events/{comp_event_id}/actions/confirm"
                    r_confirm_comp = client.post(
                        confirm_comp_path,
                        headers=_hdrs(
                            "POST",
                            confirm_comp_path,
                            {"Idempotency-Key": str(uuid.uuid4())},
                        ),
                        json={"expected_version": comp_event["version"]},
                    )
                    assert r_confirm_comp.status_code == 200, r_confirm_comp.text

                # Generate claim on USER_COMPOSITE -> MUST resolve member PR content_units -> SOURCE_VERIFIED!
                r_gen_comp = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {
                            "Idempotency-Key": str(uuid.uuid4()),
                            **byok_gemini_headers,
                        },
                    ),
                    json={"confirmed_event_id": comp_event_id},
                )
                assert r_gen_comp.status_code == 201, r_gen_comp.text
                gen_comp_body = r_gen_comp.json()
                assert gen_comp_body["generation_status"] == "SUCCEEDED", gen_comp_body
                comp_claim = gen_comp_body["claims"][0]
                assert comp_claim["computed_verification"] == "SOURCE_VERIFIED"
                assert comp_claim["status"] == "SUPPORT_VALIDATED"
                assert comp_claim["approvable"] is True

                # Dissolve USER_COMPOSITE -> restores event_a_id & event_b_id as active top-level!
                r_comp_detail = client.get(
                    f"/v1/work-events/{comp_event_id}",
                    headers=_hdrs("GET", f"/v1/work-events/{comp_event_id}"),
                )
                assert r_comp_detail.status_code == 200, r_comp_detail.text
                dissolve_path = f"/v1/work-events/{comp_event_id}/actions/dissolve"
                r_dissolve = client.post(
                    dissolve_path,
                    headers=_hdrs(
                        "POST",
                        dissolve_path,
                        {"Idempotency-Key": str(uuid.uuid4())},
                    ),
                    json={
                        "expected_version": r_comp_detail.json()["version"],
                        "reason": "개별 PR 단위로 복원 검증",
                    },
                )
                assert r_dissolve.status_code == 200, r_dissolve.text
                assert r_dissolve.json()["dissolved_composite"]["status"] == "SUPERSEDED"
                # Re-confirm restored event_a_id so downstream Step 5 test runs cleanly
                r_ev_a_after = client.get(
                    f"/v1/work-events/{event_a_id}",
                    headers=_hdrs("GET", f"/v1/work-events/{event_a_id}"),
                )
                if r_ev_a_after.status_code == 200 and r_ev_a_after.json()["status"] != "CONFIRMED":
                    confirm_a_path = f"/v1/work-events/{event_a_id}/actions/confirm"
                    r_reconf_a = client.post(
                        confirm_a_path,
                        headers=_hdrs(
                            "POST",
                            confirm_a_path,
                            {"Idempotency-Key": str(uuid.uuid4())},
                        ),
                        json={"expected_version": r_ev_a_after.json()["version"]},
                    )
                    assert r_reconf_a.status_code == 200, r_reconf_a.text

                # =============================================================
                # 5. Private Repo Fence & Upstream Error Secret Hygiene
                # =============================================================
                calls_before_priv = len(llm_calls)
                r_priv = client.post(
                    "/v1/facts/extractions",
                    headers=_hdrs("POST", "/v1/facts/extractions", byok_gemini_headers),
                    json={"event_id": event_priv_id},
                )
                assert r_priv.status_code == 403
                assert r_priv.json()["error"]["code"] == "PRIVATE_REPO_LLM_FORBIDDEN"
                assert len(llm_calls) == calls_before_priv

                # Upstream 401 with leaked secret in provider error body -> safe sanitized 200 DRAFT_INVALID
                llm_mode["force_error"] = (401, f"Unauthorized key={BYOK_SECRET_CANARY}")
                r_upstream_err = client.post(
                    "/v1/claims/generations",
                    headers=_hdrs(
                        "POST",
                        "/v1/claims/generations",
                        {
                            "Idempotency-Key": str(uuid.uuid4()),
                            **byok_gemini_headers,
                        },
                    ),
                    json={"confirmed_event_id": event_a_id},
                )
                assert r_upstream_err.status_code == 200
                assert r_upstream_err.json()["generation_status"] == "DRAFT_INVALID"
                assert r_upstream_err.json()["reason_code"] == "AI_AUTH_INVALID"
                assert BYOK_SECRET_CANARY not in r_upstream_err.text
                llm_mode["force_error"] = None

            # =================================================================
            # 6. Plan C Zero-Raw-Text & Zero-API-Key Full PG18 DB Dump Audit!
            # =================================================================
            _audit_database_for_leaks(
                admin_dsn,
                forbidden_substrings=(BYOK_SECRET_CANARY, RAW_PR_CANARY),
            )
    finally:
        auth_server.close()
