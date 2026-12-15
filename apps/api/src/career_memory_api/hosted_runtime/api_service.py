"""Hosted Cloud Run API service factory (``cm-api``) with T-507 edge_guard and ``GET /v1/session``."""

from __future__ import annotations

import contextvars
import re
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse

from career_memory_api.app import create_app
from career_memory_api.auth.jwt_verifier import (
    JwksProviderPort,
    JwtAccessTokenVerifier,
    JwtVerificationConfig,
)
from career_memory_api.auth.oauth import InMemorySecretStore
from career_memory_api.auth.postgres_guard import (
    bind_postgres_workspace_context,
    workspace_scoped_transaction,
)
from career_memory_api.authz import (
    AccessVerificationUnavailableError,
    AuthenticatedUser,
    AuthSubject,
    SessionTerminatedError,
    UnauthenticatedError,
    WorkspaceAccessContext,
    WorkspaceMembership,
    WorkspaceMembershipDeniedError,
)
from career_memory_api.budgets import (
    DefaultQuotaPolicyConfig,
    PostgresQuotaBudgetService,
    QuotaMetricLimit,
    create_budgets_router,
)
from career_memory_api.claims import PostgresClaimService, create_claims_router
from career_memory_api.contracts_api.models import PRIVATE_NO_STORE_HEADER
from career_memory_api.contracts_api.router import (
    PostgresContractBoundaryService,
    create_contracts_router,
)
from career_memory_api.deletion import (
    EphemeralCacheRegistry,
    PostgresDeletionService,
    create_deletion_router,
)
from career_memory_api.dependencies import (
    get_auth_credentials,
    get_workspace_access_guard,
)
from career_memory_api.edge_guard.middleware import HmacWorkerTokenVerifier
from career_memory_api.edge_guard.models import (
    DEFAULT_ALLOWED_API_PREFIXES,
    CorsCsrfConfig,
    EdgeGuardConfig,
    ManualEdgePauseController,
    OriginAuthConfig,
    WorkerAuthConfig,
)
from career_memory_api.exports import PostgresExportService, create_exports_router
from career_memory_api.facts import PostgresFactService, create_facts_router
from career_memory_api.fullstack_runtime.models import (
    BootstrapResourceSummary,
    ResourceCountSource,
)
from career_memory_api.fullstack_runtime.runtime_stack import (
    PooledPostgresProvenanceMetadataStore,
)
from career_memory_api.fullstack_runtime.sample_github_provider import (
    LivePublicReadGitHubCredentialProvider,
    build_live_oauth_credential_provider,
)
from career_memory_api.github_connect import (
    PostgresGitHubConnectService,
    create_github_connect_router,
)
from career_memory_api.github_connect.models import (
    GitHubConnectError,
    parse_repository_full_name,
)
from career_memory_api.github_connect.ports import GitHubCredentialProviderPort
from career_memory_api.github_provider.import_client import HttpGitHubImportClient
from career_memory_api.github_provider.models import GitHubErrorCode, GitHubProviderError
from career_memory_api.github_provider.resolver_adapter import GitHubResolverContentFetcher
from career_memory_api.github_provider.transport import (
    GITHUB_API_ALLOWED_HOSTS,
    GitHubWireTransportPort,
    SafeGitHubHttpTransport,
    UrllibGitHubWireTransport,
)
from career_memory_api.hosted_runtime.jwks_client import (
    HostedPostgresWorkspaceAccessProvider,
    HttpsJwksProvider,
    SupabaseGoTrueLiveSessionVerifier,
)
from career_memory_api.hosted_runtime.models import (
    HostedApiServiceConfig,
    HostedSessionPayload,
)
from career_memory_api.hosted_runtime.pooler import HostedTransactionPool
from career_memory_api.hosted_runtime.worker_wake import HttpCloudRunWakeNotifier
from career_memory_api.identities import PostgresIdentityService, create_identities_router
from career_memory_api.jobs.models import (
    AuditActorType,
    NoopWakeNotifier,
    PostCommitWakeNotifierPort,
)
from career_memory_api.jobs.postgres_runtime import is_deletion_fence_active
from career_memory_api.llm_byok import (
    ByokLlmPipelineService,
    ByokOpenAiCompatibleClient,
    ByokWireTransport,
    create_ai_connections_router,
)
from career_memory_api.llm_gate import LlmProviderMode
from career_memory_api.resolver import (
    EndpointSecurityPolicy,
    OperationBudgetConfig,
    RefetchResolverService,
    create_resolver_router,
)
from career_memory_api.schema_contracts.enums import QuotaMetricKind
from career_memory_api.search import PostgresSearchIndexer, PostgresSearchService
from career_memory_api.sync_runs import (
    PostgresSyncRunService,
    create_sync_runs_router,
    install_sync_runs_error_handlers,
)
from career_memory_api.sync_runs.models import (
    ACTIVE_SYNC_RUN_STATUSES,
    SyncRunApiError,
    SyncRunStatus,
)
from career_memory_api.telemetry import (
    PostgresDevTelemetryQueryService,
    create_dev_telemetry_router,
)
from career_memory_api.work_events import (
    PostgresWorkEventMutationService,
    PostgresWorkEventsReadService,
    create_work_events_router,
)


def _session_error_response(
    *,
    request: Request,
    status_code: int,
    code: str,
    message: str,
    retryable: bool = False,
) -> JSONResponse:
    request_id = (request.headers.get("X-Request-ID") or "").strip() or str(uuid.uuid4())
    return JSONResponse(
        status_code=status_code,
        content={
            "error": {
                "code": code,
                "message": message,
                "retryable": retryable,
                "request_id": request_id,
            }
        },
        headers={
            "Cache-Control": PRIVATE_NO_STORE_HEADER,
            "CDN-Cache-Control": "no-store",
            "X-Request-ID": request_id,
        },
    )


HOSTED_GITHUB_PUBLIC_SECRET_REF = "hosted:github-public-read:v1"
EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER = "X-CM-GitHub-Public-Token"
REPO_SUMMARY_CACHE_TTL_SECONDS = 600.0
REPO_SUMMARY_PER_REPO_BUDGET_SECONDS = 2.0

_GITHUB_OWNER_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_GITHUB_LINK_LAST_RE = re.compile(r'<([^>]+)>\s*;\s*rel="last"')
_REQUEST_EPHEMERAL_GITHUB_TOKEN: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "cm_request_ephemeral_github_token", default=None
)


@dataclass(frozen=True, slots=True)
class _CachedRepoGitHubSummary:
    """In-process TTL-cached public GitHub repo metadata & optional count estimates (no raw content)."""

    fetched_at_monotonic: float
    default_branch: str
    description: str
    primary_language: str
    last_pushed_at: str | None
    has_estimates: bool
    estimated_commits: int | None
    estimated_pull_requests: int | None


def _parse_github_last_page_count(
    parsed_json: Any,
    link_header: str | None,
) -> int | None:
    """Derive total count from GitHub ``per_page=1`` response using ``Link: rel="last"``."""
    if link_header:
        match = _GITHUB_LINK_LAST_RE.search(link_header)
        if match is not None:
            qs = parse_qs(urlsplit(match.group(1).strip()).query)
            page_vals = qs.get("page")
            if page_vals:
                try:
                    page_num = int(page_vals[-1])
                    if page_num >= 0:
                        return page_num
                except ValueError:
                    pass
    if isinstance(parsed_json, list):
        return len(parsed_json)
    return None


def _sanitize_ephemeral_github_token(raw: str | None) -> str | None:
    cleaned = (raw or "").strip()
    if cleaned and len(cleaned) <= 512 and not any(ch.isspace() for ch in cleaned):
        return cleaned
    return None


def _guard_access_resolver(request: Request) -> WorkspaceAccessContext:
    auth_started_at = datetime.now(UTC)
    t0 = time.perf_counter()
    guard = get_workspace_access_guard(request)
    credentials = get_auth_credentials(authorization=request.headers.get("Authorization"))
    target_ws = (request.headers.get("X-Workspace-ID") or "").strip()
    access = guard.require_workspace_access(
        credentials=credentials,
        target_workspace_id=target_ws,
    )
    auth_latency_ms = max(0, int(round((time.perf_counter() - t0) * 1000.0)))
    request.state.auth_telemetry = {
        "started_at": auth_started_at,
        "ended_at": datetime.now(UTC),
        "latency_ms": auth_latency_ms,
        "workspace_id": access.workspace_id,
        "user_id": access.user_id,
        "path": request.url.path,
    }
    request.state.resolved_access = access
    runtime = getattr(request.app.state, "hosted_api_runtime", None)
    if runtime is not None:
        raw_gh_token = (request.headers.get(EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER) or "").strip()
        if raw_gh_token and len(raw_gh_token) <= 512 and not any(ch.isspace() for ch in raw_gh_token):
            runtime.set_ephemeral_public_github_token(raw_gh_token)
        if (
            request.method == "GET"
            and (
                request.url.path.startswith("/v1/sync-runs")
                or request.url.path == "/v1/work-events"
            )
            and isinstance(runtime.wake_notifier, HttpCloudRunWakeNotifier)
        ):
            runtime.wake_notifier.maybe_nudge_recover_async(
                workspace_id=access.workspace_id
            )
    return access


class HostedApiRuntime:
    """Wired M1-M5 hosted API service stack using ``cm_api_app`` (:6543, NOBYPASSRLS)."""

    def __init__(
        self,
        config: HostedApiServiceConfig,
        *,
        jwks_provider: JwksProviderPort | None = None,
        live_session_verifier: SupabaseGoTrueLiveSessionVerifier | None = None,
        wake_notifier: PostCommitWakeNotifierPort | None = None,
        github_wire_transport: GitHubWireTransportPort | None = None,
        github_credential_provider: GitHubCredentialProviderPort | None = None,
        pause_controller: ManualEdgePauseController | None = None,
        byok_wire_transport: ByokWireTransport | None = None,
    ) -> None:
        self.config = config
        self.pool = HostedTransactionPool(config.db_pool, verify_role_on_first_checkout=True)
        api_factory = self.pool.as_connection_factory()

        resolved_jwks: JwksProviderPort = jwks_provider or HttpsJwksProvider(
            jwks_url=config.jwks_url,
            cache_ttl_seconds=config.jwks_cache_ttl_seconds,
            timeout_seconds=config.auth_http_timeout_seconds,
            allow_http_loopback_for_tests=config.allow_http_loopback_for_tests,
        )
        self.token_verifier = JwtAccessTokenVerifier(
            config=JwtVerificationConfig(
                expected_issuer=config.jwt_issuer,
                expected_audience=config.jwt_audience,
                allowed_algorithms=config.allowed_jwt_algorithms,
            ),
            jwks_provider=resolved_jwks,
        )

        resolved_live_verifier = live_session_verifier
        if (
            resolved_live_verifier is None
            and config.supabase_auth_url
            and config.supabase_anon_key
        ):
            resolved_live_verifier = SupabaseGoTrueLiveSessionVerifier(
                supabase_auth_url=config.supabase_auth_url,
                supabase_anon_key=config.supabase_anon_key,
                timeout_seconds=config.auth_http_timeout_seconds,
                allow_http_loopback_for_tests=config.allow_http_loopback_for_tests,
            )

        self.access_provider = HostedPostgresWorkspaceAccessProvider(
            pool=self.pool,
            token_verifier=self.token_verifier,
            live_session_verifier=resolved_live_verifier,
        )

        self.secret_store = InMemorySecretStore()
        self._ephemeral_public_github_token: str | None = (
            config.github_public_read_token.strip()
            if config.github_public_read_token and config.github_public_read_token.strip()
            else None
        )
        self._repo_summary_cache_lock = threading.Lock()
        self._repo_summary_cache: dict[str, _CachedRepoGitHubSummary] = {}
        self._repo_summary_cache_ttl_seconds = REPO_SUMMARY_CACHE_TTL_SECONDS
        self._repo_summary_budget_seconds = REPO_SUMMARY_PER_REPO_BUDGET_SECONDS
        self._monotonic_clock: Callable[[], float] = time.monotonic
        self._utc_now: Callable[[], datetime] = lambda: datetime.now(UTC)
        self.cache_registry = EphemeralCacheRegistry()
        self.pause_controller = pause_controller or ManualEdgePauseController()

        # Post-commit worker wake notifier
        if wake_notifier is not None:
            self.wake_notifier: PostCommitWakeNotifierPort = wake_notifier
        elif config.worker_wake_url:
            hmac_verifier = (
                HmacWorkerTokenVerifier(secret=config.worker_hmac_secret)
                if config.worker_hmac_secret
                else None
            )
            self.wake_notifier = HttpCloudRunWakeNotifier(
                worker_url=config.worker_wake_url,
                audience=config.worker_wake_audience or config.worker_wake_url,
                timeout_seconds=config.worker_wake_timeout_seconds,
                hmac_verifier=hmac_verifier,
                allow_http_loopback_for_tests=config.allow_http_loopback_for_tests,
                github_public_token_getter=lambda: self._ephemeral_public_github_token,
                non_blocking_wake=True,
            )
        else:
            self.wake_notifier = NoopWakeNotifier()

        security_policy = EndpointSecurityPolicy(
            allowed_hosts=GITHUB_API_ALLOWED_HOSTS | frozenset({"raw.githubusercontent.com"}),
            allow_redirects=True,
            max_redirects=3,
        )
        wire_transport = github_wire_transport or UrllibGitHubWireTransport()
        self.github_transport = SafeGitHubHttpTransport(
            wire_transport=wire_transport,
            secret_store=self.secret_store,
            token_resolver=self._resolve_github_token,
            security_policy=security_policy,
        )
        if github_credential_provider is not None:
            self.credential_provider: GitHubCredentialProviderPort = github_credential_provider
        elif config.github_client_id and config.github_client_secret:
            self.credential_provider = build_live_oauth_credential_provider(
                client_id=config.github_client_id,
                client_secret=config.github_client_secret,
                allowed_redirect_uris=config.allowed_redirect_uris,
            )
        else:
            public_token_ref: str | None = None
            if config.github_public_read_token:
                public_token_ref = self.secret_store.store_secret(
                    "github-public-read", config.github_public_read_token
                )
            self.credential_provider = LivePublicReadGitHubCredentialProvider(
                transport=self.github_transport,
                public_read_token_ref=public_token_ref,
            )

        self.github_import_client = HttpGitHubImportClient(transport=self.github_transport)
        self.content_fetcher = GitHubResolverContentFetcher(
            transport=self.github_transport,
            require_credentials=False,
        )
        provenance_store = PooledPostgresProvenanceMetadataStore(api_factory)
        self.resolver = RefetchResolverService(
            metadata_store=provenance_store,
            fetcher=self.content_fetcher,
            default_budget=OperationBudgetConfig(
                max_requests=1000,
                max_total_bytes=64 * 1024 * 1024,
                max_unit_bytes=5 * 1024 * 1024,
            ),
            security_policy=security_policy,
        )

        self.github_connect_service = PostgresGitHubConnectService(
            connection_factory=api_factory,
            credential_provider=self.credential_provider,
            secret_store=self.secret_store,
            allowed_redirect_uris=config.allowed_redirect_uris,
        )
        self.sync_run_service = PostgresSyncRunService(
            connection_factory=api_factory,
            wake_notifier=self.wake_notifier,
        )
        self.search_indexer = PostgresSearchIndexer(connection_factory=api_factory)
        self.search_service = PostgresSearchService(api_connection_factory=api_factory)
        self.work_events_read_service = PostgresWorkEventsReadService(
            api_connection_factory=api_factory
        )
        self.work_events_mutation_service = PostgresWorkEventMutationService(
            api_connection_factory=api_factory,
            search_indexer=self.search_indexer,
        )
        self.identity_service = PostgresIdentityService(api_connection_factory=api_factory)
        self.fact_service = PostgresFactService(
            api_connection_factory=api_factory,
            resolver=self.resolver,
            search_indexer=self.search_indexer,
        )
        # Subscription LLM stays strictly HARD-OFF (OFF_MANUAL_ONLY, default_adapter=None)
        # while OD-002 / OD-014 are HELD.
        self.claim_service = PostgresClaimService(
            api_connection_factory=api_factory,
            resolver=self.resolver,
            default_adapter=None,
            default_provider_mode=LlmProviderMode.CHATGPT_SUBSCRIPTION_OAUTH,
            allow_synthetic_fixture_mode=False,
            search_indexer=self.search_indexer,
        )
        self.export_service = PostgresExportService(
            api_connection_factory=api_factory,
            resolver=self.resolver,
        )
        self.deletion_service = PostgresDeletionService(
            api_connection_factory=api_factory,
            ephemeral_cache_registry=self.cache_registry,
        )
        quota_policy = DefaultQuotaPolicyConfig(
            limits={
                QuotaMetricKind.IMPORT_OBJECTS: QuotaMetricLimit(
                    soft_warning_limit=4000, hard_cutoff_limit=5000
                ),
                QuotaMetricKind.PROVIDER_REQUESTS: QuotaMetricLimit(
                    soft_warning_limit=400, hard_cutoff_limit=500
                ),
                QuotaMetricKind.REFETCH_BYTES: QuotaMetricLimit(
                    soft_warning_limit=50_000_000, hard_cutoff_limit=64_000_000
                ),
                QuotaMetricKind.EXPORT_BUILDS: QuotaMetricLimit(
                    soft_warning_limit=80, hard_cutoff_limit=100
                ),
                QuotaMetricKind.SEARCH_QUERIES: QuotaMetricLimit(
                    soft_warning_limit=800, hard_cutoff_limit=1000
                ),
                QuotaMetricKind.ESTIMATED_COST_KRW: QuotaMetricLimit(
                    soft_warning_limit=0, hard_cutoff_limit=0
                ),
                QuotaMetricKind.LLM_TOKENS: QuotaMetricLimit(
                    soft_warning_limit=0, hard_cutoff_limit=0
                ),
            }
        )
        self.budget_service = PostgresQuotaBudgetService(
            api_connection_factory=api_factory,
            policy_config=quota_policy,
        )
        self.contracts_service = PostgresContractBoundaryService(
            claims_service=self.claim_service,
            search_service=self.search_service,
            deletion_service=self.deletion_service,
        )
        self.dev_telemetry_service = PostgresDevTelemetryQueryService(
            api_connection_factory=api_factory
        )
        # Ephemeral user-supplied BYOK LLM client & pipeline (zero server-side key storage;
        # default path without X-CM-AI-* headers remains strictly OFF_MANUAL_ONLY).
        self.byok_client = ByokOpenAiCompatibleClient(wire_transport=byok_wire_transport)
        self.byok_pipeline = ByokLlmPipelineService(
            api_connection_factory=api_factory,
            client=self.byok_client,
            resolver=self.resolver,
            fact_service=self.fact_service,
            claim_service=self.claim_service,
            search_indexer=self.search_indexer,
        )

        # Public API edge guard:
        # - Direct unauthenticated *.run.app requests fail closed (403 ORIGIN_AUTH_REQUIRED).
        # - Requests from cm-web BFF / Cloudflare carrying signed X-CM-Origin-Auth pass.
        # - WorkerAuthConfig(token_verifier=None) unconditionally denies /internal/worker/**.
        self.edge_guard_config = EdgeGuardConfig(
            origin_auth=OriginAuthConfig(
                require_origin_auth=config.require_origin_auth,
                origin_hmac_secrets=config.origin_hmac_secrets,
                block_direct_run_app_hosts=True,
                allow_run_app_host_with_origin_proof=config.allow_run_app_host_with_origin_proof,
            ),
            worker_auth=WorkerAuthConfig(token_verifier=None),
            cors_csrf=CorsCsrfConfig(allowed_web_origins=config.allowed_web_origins),
            caps=config.edge_caps,
            allowed_api_prefixes=(
                DEFAULT_ALLOWED_API_PREFIXES | frozenset({"/v1/dev", "/v1/ai-connections"})
            ),
        )

    def _fetch_repo_github_summary(
        self,
        repository_full_name: str,
        *,
        need_estimates: bool,
    ) -> _CachedRepoGitHubSummary:
        """Fetch non-raw public GitHub repo metadata & optional counts with 10m TTL cache and 2s budget."""
        repo_key = repository_full_name.strip().lower()
        now_mono = self._monotonic_clock()
        with self._repo_summary_cache_lock:
            cached = self._repo_summary_cache.get(repo_key)
            if (
                cached is not None
                and (now_mono - cached.fetched_at_monotonic) < self._repo_summary_cache_ttl_seconds
                and (not need_estimates or cached.has_estimates)
            ):
                return cached

        if not _GITHUB_OWNER_REPO_RE.match(repository_full_name.strip()):
            return _CachedRepoGitHubSummary(
                fetched_at_monotonic=now_mono,
                default_branch="",
                description="",
                primary_language="",
                last_pushed_at=None,
                has_estimates=False,
                estimated_commits=None,
                estimated_pull_requests=None,
            )

        owner, repo = repository_full_name.strip().split("/", 1)
        deadline = self._monotonic_clock() + self._repo_summary_budget_seconds
        has_token = bool(self._resolve_github_token(HOSTED_GITHUB_PUBLIC_SECRET_REF))
        token_ref: str | None = HOSTED_GITHUB_PUBLIC_SECRET_REF if has_token else None

        def _get_public_json(url: str, *, timeout_seconds: float) -> tuple[Any, Any]:
            nonlocal token_ref
            try:
                return self.github_transport.get_json(
                    url,
                    token_secret_ref=token_ref,
                    timeout_seconds=timeout_seconds,
                    max_bytes=256 * 1024,
                    require_credentials=False,
                )
            except GitHubProviderError as exc:
                if token_ref is not None and exc.code is GitHubErrorCode.AUTH_REVOKED:
                    token_ref = None
                    return self.github_transport.get_json(
                        url,
                        token_secret_ref=None,
                        timeout_seconds=timeout_seconds,
                        max_bytes=256 * 1024,
                        require_credentials=False,
                    )
                raise

        default_branch = cached.default_branch if cached is not None else ""
        description = cached.description if cached is not None else ""
        primary_language = cached.primary_language if cached is not None else ""
        last_pushed_at = cached.last_pushed_at if cached is not None else None
        meta_fetched = (
            cached is not None
            and (now_mono - cached.fetched_at_monotonic) < self._repo_summary_cache_ttl_seconds
        )
        any_success = meta_fetched

        # 1. GET /repos/{owner}/{repo} for description, primary_language, default_branch, pushed_at
        if not meta_fetched:
            remaining = deadline - self._monotonic_clock()
            if remaining > 0.05:
                try:
                    repo_data, _ = _get_public_json(
                        f"https://api.github.com/repos/{owner}/{repo}",
                        timeout_seconds=max(0.1, min(remaining, 1.5)),
                    )
                    if isinstance(repo_data, dict):
                        raw_desc = repo_data.get("description")
                        description = (
                            raw_desc.strip()[:500]
                            if isinstance(raw_desc, str) and raw_desc.strip()
                            else ""
                        )
                        raw_lang = repo_data.get("language")
                        primary_language = (
                            raw_lang.strip()[:64]
                            if isinstance(raw_lang, str) and raw_lang.strip()
                            else ""
                        )
                        raw_branch = repo_data.get("default_branch")
                        default_branch = (
                            raw_branch.strip()[:128]
                            if isinstance(raw_branch, str) and raw_branch.strip()
                            else ""
                        )
                        raw_pushed = repo_data.get("pushed_at")
                        last_pushed_at = (
                            raw_pushed.strip()[:64]
                            if isinstance(raw_pushed, str) and raw_pushed.strip()
                            else None
                        )
                        any_success = True
                except Exception:  # noqa: BLE001
                    pass

        estimated_commits: int | None = cached.estimated_commits if (cached and meta_fetched) else None
        estimated_prs: int | None = cached.estimated_pull_requests if (cached and meta_fetched) else None
        estimates_attempted = False

        # 2. If not imported yet, estimate recent-12m commits and total PRs via per_page=1 + Link rel="last"
        if need_estimates:
            remaining = deadline - self._monotonic_clock()
            if remaining > 0.05:
                estimates_attempted = True
                since_dt = self._utc_now() - timedelta(days=365)
                since_iso = since_dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
                try:
                    commits_json, commits_resp = _get_public_json(
                        f"https://api.github.com/repos/{owner}/{repo}/commits?since={since_iso}&per_page=1",
                        timeout_seconds=max(0.1, min(remaining, 1.2)),
                    )
                    estimated_commits = _parse_github_last_page_count(
                        commits_json, commits_resp.get_header("Link")
                    )
                    if estimated_commits is not None:
                        any_success = True
                except GitHubProviderError as exc:
                    if exc.http_status == 409:
                        estimated_commits = 0
                        any_success = True
                except Exception:  # noqa: BLE001
                    pass

            remaining = deadline - self._monotonic_clock()
            if remaining > 0.05:
                estimates_attempted = True
                try:
                    prs_json, prs_resp = _get_public_json(
                        f"https://api.github.com/repos/{owner}/{repo}/pulls?state=all&per_page=1",
                        timeout_seconds=max(0.1, min(remaining, 1.2)),
                    )
                    estimated_prs = _parse_github_last_page_count(
                        prs_json, prs_resp.get_header("Link")
                    )
                    if estimated_prs is not None:
                        any_success = True
                except Exception:  # noqa: BLE001
                    pass

        entry = _CachedRepoGitHubSummary(
            fetched_at_monotonic=self._monotonic_clock(),
            default_branch=default_branch,
            description=description,
            primary_language=primary_language,
            last_pushed_at=last_pushed_at,
            has_estimates=estimates_attempted and (
                estimated_commits is not None or estimated_prs is not None
            ),
            estimated_commits=estimated_commits,
            estimated_pull_requests=estimated_prs,
        )
        if any_success:
            with self._repo_summary_cache_lock:
                if len(self._repo_summary_cache) >= 512 and repo_key not in self._repo_summary_cache:
                    # Evict oldest entry to keep in-process cache bounded
                    oldest_key = min(
                        self._repo_summary_cache,
                        key=lambda k: self._repo_summary_cache[k].fetched_at_monotonic,
                    )
                    self._repo_summary_cache.pop(oldest_key, None)
                self._repo_summary_cache[repo_key] = entry
        return entry

    def _query_session_tables_in_tx(
        self,
        cur: Any,
        access: WorkspaceAccessContext,
    ) -> tuple[str | None, str, str | None, list[tuple[Any, ...]]]:
        """Execute the 2 batched read-only queries for session metadata & resources in an open tx."""
        connected_account_id: str | None = None
        github_login = ""
        default_confirmed_event_id: str | None = None

        cur.execute(
            """
            SELECT
                (
                    SELECT sa.id::text
                    FROM public.source_accounts sa
                    WHERE sa.workspace_id = %s::uuid
                      AND sa.status = 'ACTIVE'
                    ORDER BY sa.created_at DESC, sa.id ASC
                    LIMIT 1
                ) AS active_account_id,
                (
                    SELECT m.username
                    FROM public.external_identity_mappings m
                    JOIN public.identities i
                      ON i.workspace_id = m.workspace_id
                     AND i.id = m.identity_id
                    WHERE m.workspace_id = %s::uuid
                      AND i.canonical_user_id = %s::uuid
                      AND i.status = 'ACTIVE'
                      AND m.provider = 'GITHUB'
                      AND m.status = 'VERIFIED'
                    ORDER BY m.verified_at DESC NULLS LAST, m.created_at ASC
                    LIMIT 1
                ) AS github_login,
                (
                    SELECT we.id::text
                    FROM public.work_events we
                    WHERE we.workspace_id = %s::uuid
                      AND we.status = 'CONFIRMED'
                    ORDER BY we.updated_at DESC, we.created_at DESC
                    LIMIT 1
                ) AS default_confirmed_event_id
            """,
            (
                access.workspace_id,
                access.workspace_id,
                access.user_id,
                access.workspace_id,
            ),
        )
        meta_row = cur.fetchone()
        if meta_row is not None:
            connected_account_id = str(meta_row[0]) if meta_row[0] is not None else None
            github_login = str(meta_row[1]) if meta_row[1] is not None else ""
            default_confirmed_event_id = str(meta_row[2]) if meta_row[2] is not None else None

        cur.execute(
            """
            SELECT
                sr.id::text,
                sr.source_account_id::text,
                sr.provider_resource_id,
                sr.name,
                sr.canonical_url,
                sr.visibility,
                sr.status,
                EXISTS (
                    SELECT 1
                    FROM public.deletion_jobs dj
                    WHERE dj.workspace_id = sr.workspace_id
                      AND dj.source_resource_id = sr.id
                      AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                ) AS has_deletion_fence,
                latest_run.id::text AS latest_sync_run_id,
                latest_run.status AS latest_sync_run_status,
                latest_run.processing_status AS latest_processing_status,
                COALESCE(latest_run.import_ready, false) AS latest_import_ready,
                EXISTS (
                    SELECT 1
                    FROM public.sync_runs ok_run
                    WHERE ok_run.workspace_id = sr.workspace_id
                      AND ok_run.source_resource_id = sr.id
                      AND ok_run.status = 'SUCCESS'
                ) AS has_successful_import,
                COALESCE(obj_counts.commit_count, 0)::integer AS imported_commits,
                COALESCE(obj_counts.pr_count, 0)::integer AS imported_prs
            FROM public.source_resources sr
            LEFT JOIN LATERAL (
                SELECT
                    r.id,
                    r.status,
                    r.processing_status,
                    r.import_ready
                FROM public.sync_runs r
                WHERE r.workspace_id = sr.workspace_id
                  AND r.source_resource_id = sr.id
                ORDER BY
                    CASE WHEN r.status IN ('PENDING', 'RUNNING') THEN 0 ELSE 1 END ASC,
                    r.last_terminal_transition_at DESC NULLS LAST,
                    r.created_at DESC
                LIMIT 1
            ) latest_run ON true
            LEFT JOIN LATERAL (
                SELECT
                    COUNT(*) FILTER (WHERE so.object_type = 'COMMIT')::integer AS commit_count,
                    COUNT(*) FILTER (WHERE so.object_type = 'PR')::integer AS pr_count
                FROM public.source_objects so
                WHERE so.workspace_id = sr.workspace_id
                  AND so.source_resource_id = sr.id
                  AND so.lifecycle_state = 'ACTIVE'
            ) obj_counts ON true
            WHERE sr.workspace_id = %s::uuid
              AND sr.status <> 'DELETED'
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.deletion_jobs dj
                  WHERE dj.workspace_id = sr.workspace_id
                    AND dj.source_resource_id = sr.id
                    AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
              )
            ORDER BY sr.created_at DESC, sr.id ASC
            """,
            (access.workspace_id,),
        )
        repo_rows = list(cur.fetchall())
        return connected_account_id, github_login, default_confirmed_event_id, repo_rows

    def _assemble_session_payload(
        self,
        *,
        access: WorkspaceAccessContext,
        workspace_name: str,
        user_display_name: str,
        user_email: str,
        connected_account_id: str | None,
        github_login: str,
        default_confirmed_event_id: str | None,
        repo_rows: list[tuple[Any, ...]],
        ephemeral_github_token: str | None = None,
        enrich_github_mode: str = "sync",
    ) -> HostedSessionPayload:
        """Hydrate non-raw GitHub metadata (sync or cache_only+bg warm) after DB tx closes."""
        sanitized_gh_token = _sanitize_ephemeral_github_token(ephemeral_github_token)
        gh_summaries: dict[str, _CachedRepoGitHubSummary] = {}
        fetch_targets: list[tuple[str, bool]] = []
        now_mono = self._monotonic_clock()
        uncached_budget = 8
        for r in repo_rows:
            repo_name = str(r[3])
            visibility = str(r[5]).strip().upper()
            if visibility != "PUBLIC":
                continue
            has_fence = bool(r[7])
            has_success = (not has_fence) and bool(r[12])
            need_est = not has_success
            repo_key = repo_name.strip().lower()
            with self._repo_summary_cache_lock:
                cached = self._repo_summary_cache.get(repo_key)
            if (
                cached is not None
                and (now_mono - cached.fetched_at_monotonic) < self._repo_summary_cache_ttl_seconds
                and (not need_est or cached.has_estimates)
            ):
                gh_summaries[repo_name] = cached
            elif uncached_budget > 0:
                uncached_budget -= 1
                fetch_targets.append((repo_name, need_est))

        if fetch_targets and enrich_github_mode == "cache_only":
            # Fast workspace boot: return cached metadata immediately and warm cache in background
            # (with 0 DB connections held).
            targets_copy = list(fetch_targets)

            def _warm_cache_bg() -> None:
                tok_bg = _REQUEST_EPHEMERAL_GITHUB_TOKEN.set(sanitized_gh_token)
                try:
                    with ThreadPoolExecutor(max_workers=min(4, len(targets_copy))) as ex:
                        futs = [
                            ex.submit(
                                contextvars.copy_context().run,
                                self._fetch_repo_github_summary,
                                rname,
                                need_estimates=need_est,
                            )
                            for rname, need_est in targets_copy
                        ]
                        for f in futs:
                            try:
                                f.result(timeout=self._repo_summary_budget_seconds + 0.5)
                            except Exception:  # noqa: BLE001
                                pass
                finally:
                    _REQUEST_EPHEMERAL_GITHUB_TOKEN.reset(tok_bg)

            threading.Thread(target=_warm_cache_bg, daemon=True).start()
        elif fetch_targets and enrich_github_mode != "none":
            tok_reset = _REQUEST_EPHEMERAL_GITHUB_TOKEN.set(sanitized_gh_token)
            try:
                if len(fetch_targets) == 1:
                    rname, need_est = fetch_targets[0]
                    gh_summaries[rname] = self._fetch_repo_github_summary(
                        rname, need_estimates=need_est
                    )
                else:
                    def _run_fetch(target: tuple[str, bool]) -> tuple[str, _CachedRepoGitHubSummary]:
                        return target[0], self._fetch_repo_github_summary(
                            target[0], need_estimates=target[1]
                        )

                    overall_deadline = self._monotonic_clock() + self._repo_summary_budget_seconds + 0.5
                    with ThreadPoolExecutor(max_workers=min(4, len(fetch_targets))) as executor:
                        futures = [
                            executor.submit(contextvars.copy_context().run, _run_fetch, tgt)
                            for tgt in fetch_targets
                        ]
                        for fut in futures:
                            remaining = max(0.05, overall_deadline - self._monotonic_clock())
                            try:
                                rname, summary_obj = fut.result(timeout=remaining)
                                gh_summaries[rname] = summary_obj
                            except Exception:  # noqa: BLE001
                                pass
            finally:
                _REQUEST_EPHEMERAL_GITHUB_TOKEN.reset(tok_reset)

        resource_summaries: list[BootstrapResourceSummary] = []
        for r in repo_rows:
            res_id = str(r[0])
            acct_id = str(r[1])
            prov_res_id = str(r[2])
            repo_name = str(r[3])
            canonical_url = str(r[4])
            visibility = str(r[5])
            status = str(r[6])
            has_fence = bool(r[7])
            latest_id = None if has_fence else (str(r[8]) if r[8] is not None else None)
            latest_status = None if has_fence else (str(r[9]) if r[9] is not None else None)
            latest_proc = None if has_fence else (str(r[10]) if r[10] is not None else None)
            latest_ready = False if has_fence else bool(r[11])
            has_success = (not has_fence) and bool(r[12])
            imported_commits = int(r[13] or 0)
            imported_prs = int(r[14] or 0)

            gh_info = gh_summaries.get(repo_name)
            default_branch = gh_info.default_branch if gh_info is not None else ""
            description = gh_info.description if gh_info is not None else ""
            primary_language = gh_info.primary_language if gh_info is not None else ""
            last_pushed_at = gh_info.last_pushed_at if gh_info is not None else None

            estimated_commits: int | None
            estimated_prs: int | None
            count_source: ResourceCountSource
            if has_success:
                estimated_commits = imported_commits
                estimated_prs = imported_prs
                count_source = "IMPORTED"
            elif gh_info is not None and (
                gh_info.estimated_commits is not None
                or gh_info.estimated_pull_requests is not None
            ):
                estimated_commits = gh_info.estimated_commits
                estimated_prs = gh_info.estimated_pull_requests
                count_source = "GITHUB_ESTIMATE"
            else:
                estimated_commits = None
                estimated_prs = None
                count_source = "UNKNOWN"

            resource_summaries.append(
                BootstrapResourceSummary(
                    source_resource_id=res_id,
                    source_account_id=acct_id,
                    provider_resource_id=prov_res_id,
                    repository_full_name=repo_name,
                    canonical_url=canonical_url,
                    visibility=visibility,
                    status=status,
                    default_branch=default_branch,
                    description=description,
                    primary_language=primary_language,
                    estimated_commits=estimated_commits,
                    estimated_pull_requests=estimated_prs,
                    count_source=count_source,
                    last_pushed_at=last_pushed_at,
                    latest_sync_run_id=latest_id,
                    latest_sync_run_status=latest_status,
                    latest_processing_status=latest_proc,
                    latest_import_ready=latest_ready,
                )
            )

        default_source_resource_id = (
            resource_summaries[0].source_resource_id if resource_summaries else None
        )

        return HostedSessionPayload(
            mode="hosted_supabase",
            workspace_id=access.workspace_id,
            workspace_name=workspace_name,
            user_id=access.user_id,
            user_display_name=user_display_name,
            user_email=user_email,
            github_login=github_login,
            connected_account_id=connected_account_id,
            resources=tuple(resource_summaries),
            default_source_resource_id=default_source_resource_id,
            default_confirmed_event_id=default_confirmed_event_id,
            sample_repositories=(),
        )

    def build_session_payload(
        self,
        *,
        access: WorkspaceAccessContext,
        workspace_name: str,
        user_display_name: str,
        user_email: str,
        ephemeral_github_token: str | None = None,
        enrich_github_mode: str = "sync",
    ) -> HostedSessionPayload:
        """Read-only batched SELECT building ``GET /v1/session`` under RLS (O(1) SQL round-trips)."""
        from career_memory_api.auth.postgres_guard import _normalize_uuid

        ws_uuid = _normalize_uuid(access.workspace_id, "workspace_id")
        usr_uuid = _normalize_uuid(access.user_id, "user_id")
        # Single pooled transaction for ALL workspace session data (eliminates N+1 recover_latest checkouts).
        with self.pool.connection() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        SELECT
                            set_config('transaction_read_only', 'on', true),
                            set_config('app.current_workspace_id', %s, true),
                            set_config('app.current_user_id', %s, true)
                        """,
                        (ws_uuid, usr_uuid),
                    )
                    (
                        connected_account_id,
                        github_login,
                        default_confirmed_event_id,
                        repo_rows,
                    ) = self._query_session_tables_in_tx(cur, access)

        # DB connection is now released (connections_in_use == 0) BEFORE any GitHub API metadata calls.
        return self._assemble_session_payload(
            access=access,
            workspace_name=workspace_name,
            user_display_name=user_display_name,
            user_email=user_email,
            connected_account_id=connected_account_id,
            github_login=github_login,
            default_confirmed_event_id=default_confirmed_event_id,
            repo_rows=repo_rows,
            ephemeral_github_token=ephemeral_github_token,
            enrich_github_mode=enrich_github_mode,
        )

    def resolve_and_build_session_payload(
        self,
        *,
        claims: Any,
        requested_workspace_id: str | None = None,
        ephemeral_github_token: str | None = None,
        enrich_github_mode: str = "sync",
    ) -> tuple[str, HostedSessionPayload | None]:
        """Resolve enrolled user + active workspace + full session payload in ONE DB checkout/tx.

        Returns ``("OK", payload)``, ``("USER_NOT_ENROLLED", None)``, or ``("NO_WORKSPACE", None)``.
        Raises ``AccessVerificationUnavailableError`` on DB failure.
        """
        from career_memory_api.auth.postgres_guard import _normalize_uuid

        target_ws_uuid: str | None = None
        if requested_workspace_id and requested_workspace_id.strip():
            try:
                target_ws_uuid = _normalize_uuid(requested_workspace_id, "requested_workspace_id")
            except ValueError:
                return "NO_WORKSPACE", None

        try:
            with self.pool.connection() as conn:
                with conn.transaction():
                    with conn.cursor() as cur:
                        cur.execute(
                            """
                            SELECT
                                set_config('transaction_read_only', 'on', true),
                                set_config('app.current_auth_issuer', %s, true),
                                set_config('app.current_auth_subject', %s, true)
                            """,
                            (claims.auth_subject.issuer, claims.auth_subject.subject),
                        )
                        cur.execute(
                            """
                            SELECT id::text, auth_issuer, auth_subject, email, name
                            FROM public.users
                            WHERE auth_issuer = %s
                              AND auth_subject = %s
                            """,
                            (claims.auth_subject.issuer, claims.auth_subject.subject),
                        )
                        u_row = cur.fetchone()
                        if u_row is None:
                            return "USER_NOT_ENROLLED", None

                        user_uuid = _normalize_uuid(str(u_row[0]), "user_id")
                        auth_issuer = str(u_row[1])
                        auth_subject = str(u_row[2])
                        user_email = str(u_row[3] or claims.email or "")
                        user_display_name = str(u_row[4] or claims.name or "")

                        cur.execute(
                            "SELECT set_config('app.current_user_id', %s, true)",
                            (user_uuid,),
                        )
                        if target_ws_uuid is not None:
                            cur.execute(
                                """
                                SELECT workspace_id::text, role
                                FROM public.workspace_memberships
                                WHERE workspace_id = %s::uuid
                                  AND user_id = %s::uuid
                                  AND revoked_at IS NULL
                                LIMIT 1
                                """,
                                (target_ws_uuid, user_uuid),
                            )
                        else:
                            cur.execute(
                                """
                                SELECT workspace_id::text, role
                                FROM public.workspace_memberships
                                WHERE user_id = %s::uuid
                                  AND revoked_at IS NULL
                                ORDER BY
                                    CASE WHEN role = 'OWNER' THEN 0 ELSE 1 END ASC,
                                    created_at DESC
                                LIMIT 1
                                """,
                                (user_uuid,),
                            )
                        m_row = cur.fetchone()
                        if m_row is None:
                            return "NO_WORKSPACE", None

                        ws_id = _normalize_uuid(str(m_row[0]), "workspace_id")
                        role = str(m_row[1])

                        cur.execute(
                            "SELECT set_config('app.current_workspace_id', %s, true)",
                            (ws_id,),
                        )
                        cur.execute(
                            "SELECT name FROM public.workspaces WHERE id = %s::uuid",
                            (ws_id,),
                        )
                        ws_row = cur.fetchone()
                        ws_name = str(ws_row[0]) if ws_row is not None else "Career Memory Workspace"

                        access = WorkspaceAccessContext(
                            user=AuthenticatedUser(
                                user_id=user_uuid,
                                auth_subject=AuthSubject(issuer=auth_issuer, subject=auth_subject),
                            ),
                            membership=WorkspaceMembership(
                                workspace_id=ws_id,
                                user_id=user_uuid,
                                role=role,
                            ),
                        )
                        (
                            connected_account_id,
                            github_login,
                            default_confirmed_event_id,
                            repo_rows,
                        ) = self._query_session_tables_in_tx(cur, access)
        except AccessVerificationUnavailableError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AccessVerificationUnavailableError(
                "Session resolution failed due to database unavailability."
            ) from exc

        payload = self._assemble_session_payload(
            access=access,
            workspace_name=ws_name,
            user_display_name=user_display_name,
            user_email=user_email,
            connected_account_id=connected_account_id,
            github_login=github_login,
            default_confirmed_event_id=default_confirmed_event_id,
            repo_rows=repo_rows,
            ephemeral_github_token=ephemeral_github_token,
            enrich_github_mode=enrich_github_mode,
        )
        return "OK", payload

    def try_rejoin_withdrawn_account(
        self,
        *,
        claims: VerifiedJwtClaims,
        github_login: str | None = None,
    ) -> str | None:
        """Provision a brand-new empty workspace ONLY for a self-withdrawn enrolled user."""
        with self.pool.connection() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        SELECT
                            set_config('app.current_auth_issuer', %s, true),
                            set_config('app.current_auth_subject', %s, true)
                        """,
                        (claims.auth_subject.issuer, claims.auth_subject.subject),
                    )
                    cur.execute(
                        """
                        SELECT auth_ctx.rejoin_withdrawn_account(%s, %s, %s, %s, %s)
                        """,
                        (
                            None,
                            claims.email,
                            claims.name,
                            github_login.strip() if github_login and github_login.strip() else None,
                            None,
                        ),
                    )
                    row = cur.fetchone()
                    if row is None or not isinstance(row[0], dict):
                        return None
                    ws_id = row[0].get("workspace_id")
                    return str(ws_id) if ws_id else None

    def withdraw_current_account(
        self,
        access: WorkspaceAccessContext,
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Wipe all owned workspace records, revoke memberships, and mark self-withdrawal."""
        if access.role != "OWNER":
            raise WorkspaceMembershipDeniedError(
                "Only the workspace OWNER can withdraw this account."
            )
        cleaned_reason = reason.strip()[:240] if isinstance(reason, str) and reason.strip() else None
        try:
            with self.pool.connection() as conn:
                with workspace_scoped_transaction(conn, access) as cur:
                    cur.execute(
                        "SELECT auth_ctx.withdraw_current_account(%s)",
                        (cleaned_reason,),
                    )
                    row = cur.fetchone()
                    if row is None or not isinstance(row[0], dict):
                        raise WorkspaceMembershipDeniedError(
                            "Account withdrawal could not be completed."
                        )
                    result = dict(row[0])
        except psycopg.errors.InsufficientPrivilege as exc:
            raise WorkspaceMembershipDeniedError(
                "Active workspace OWNER membership is required for account withdrawal."
            ) from exc

        purged_ids = result.get("purged_workspace_ids")
        if isinstance(purged_ids, list):
            for ws_id in purged_ids:
                if isinstance(ws_id, str) and ws_id:
                    self.cache_registry.purge_for_workspace(ws_id)
        self.cache_registry.purge_for_workspace(access.workspace_id)
        return result

    def _verify_live_github_repo_public(self, full_name: str) -> dict[str, Any] | None:
        """Live read-only GitHub check verifying a repo is strictly PUBLIC (0 DB conns held)."""
        cleaned = full_name.strip().strip("/")
        if not _GITHUB_OWNER_REPO_RE.match(cleaned):
            return None
        owner, repo = cleaned.split("/", 1)
        has_token = bool(self._resolve_github_token(HOSTED_GITHUB_PUBLIC_SECRET_REF))
        token_ref: str | None = HOSTED_GITHUB_PUBLIC_SECRET_REF if has_token else None
        url = f"https://api.github.com/repos/{owner}/{repo}"
        try:
            payload, _ = self.github_transport.get_json(
                url,
                token_secret_ref=token_ref,
                timeout_seconds=4.0,
                max_bytes=256 * 1024,
                require_credentials=False,
            )
        except GitHubProviderError as exc:
            if token_ref is not None and exc.code is GitHubErrorCode.AUTH_REVOKED:
                try:
                    payload, _ = self.github_transport.get_json(
                        url,
                        token_secret_ref=None,
                        timeout_seconds=4.0,
                        max_bytes=256 * 1024,
                        require_credentials=False,
                    )
                except GitHubProviderError:
                    return None
            else:
                return None
        if not isinstance(payload, dict):
            return None
        if payload.get("private") is not False:
            return None
        vis = str(payload.get("visibility") or "public").strip().lower()
        if vis != "public":
            return None
        return payload

    def abandon_unretryable_sync_run(
        self,
        access: WorkspaceAccessContext,
        *,
        run_id: str,
        request_id: str | None = None,
    ) -> dict[str, Any]:
        """Mark a terminal unretryable SyncRun (e.g. ``PLAN_DRIFT``, ``AUTH_REVOKED``) ``is_abandoned=true``.

        When a public repository was previously marked ``POLICY_REVIEW_REQUIRED`` due to a stale
        ephemeral OAuth token (``AUTH_REVOKED`` / ``REAUTH_REQUIRED``), re-verifies live public
        visibility outside any DB transaction and restores the resource to ``ACTIVE`` so a fresh
        SyncRun can succeed immediately.
        """
        import json

        try:
            run_uuid = str(uuid.UUID((run_id or "").strip()))
        except ValueError:
            raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND") from None

        # Pre-check outside write tx whether a live GitHub public check is needed (0 DB conns during HTTP I/O).
        probe_repo_name: str | None = None
        with self.pool.connection() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    bind_postgres_workspace_context(cur, access)
                    cur.execute(
                        """
                        SELECT sr.failure_reason_code, res.name, res.status, res.visibility
                        FROM public.sync_runs sr
                        JOIN public.source_resources res
                          ON res.workspace_id = sr.workspace_id
                         AND res.id = sr.source_resource_id
                        WHERE sr.workspace_id = %s::uuid
                          AND sr.id = %s::uuid
                        """,
                        (access.workspace_id, run_uuid),
                    )
                    probe_row = cur.fetchone()
                    if probe_row is not None:
                        p_reason = str(probe_row[0] or "")
                        p_res_name = str(probe_row[1] or "")
                        p_res_status = str(probe_row[2] or "")
                        p_res_vis = str(probe_row[3] or "")
                        if (
                            p_reason in ("AUTH_REVOKED", "REAUTH_REQUIRED")
                            and p_res_status == "POLICY_REVIEW_REQUIRED"
                            and p_res_vis == "PUBLIC"
                            and p_res_name
                        ):
                            probe_repo_name = p_res_name

        live_public_verified = (
            self._verify_live_github_repo_public(probe_repo_name) is not None
            if probe_repo_name is not None
            else False
        )

        with self.pool.connection() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    bind_postgres_workspace_context(cur, access)
                    cur.execute(
                        """
                        SELECT 1
                        FROM public.workspace_memberships
                        WHERE workspace_id = %s::uuid
                          AND user_id = %s::uuid
                          AND revoked_at IS NULL
                        """,
                        (access.workspace_id, access.user_id),
                    )
                    if cur.fetchone() is None:
                        raise WorkspaceMembershipDeniedError(
                            "Access to the selected workspace has been revoked."
                        )

                    cur.execute(
                        """
                        SELECT
                            id::text,
                            source_resource_id::text,
                            run_version,
                            status,
                            retry_allowed,
                            failure_reason_code,
                            is_abandoned
                        FROM public.sync_runs
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        FOR UPDATE
                        """,
                        (access.workspace_id, run_uuid),
                    )
                    row = cur.fetchone()
                    if row is None:
                        raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND")

                    resource_id = str(row[1])
                    cur.execute(
                        """
                        SELECT status, visibility, source_account_id::text
                        FROM public.source_resources
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        FOR UPDATE
                        """,
                        (access.workspace_id, resource_id),
                    )
                    res_row = cur.fetchone()
                    if (
                        res_row is None
                        or res_row[0] == "DELETED"
                        or is_deletion_fence_active(cur, access.workspace_id, resource_id)
                    ):
                        raise SyncRunApiError(status_code=404, code="RESOURCE_NOT_FOUND")

                    res_status = str(res_row[0])
                    res_visibility = str(res_row[1])
                    res_account_id = str(res_row[2])
                    current_version = int(row[2])
                    current_status = SyncRunStatus(str(row[3]))
                    retry_allowed = bool(row[4])
                    failure_reason_code = str(row[5]) if row[5] is not None else None
                    is_abandoned = bool(row[6])

                    def _restore_public_resource_if_verified() -> bool:
                        if not (
                            live_public_verified
                            and failure_reason_code in ("AUTH_REVOKED", "REAUTH_REQUIRED")
                            and res_status == "POLICY_REVIEW_REQUIRED"
                            and res_visibility == "PUBLIC"
                        ):
                            return False
                        cur.execute(
                            """
                            UPDATE public.source_resources
                            SET status = 'ACTIVE',
                                last_visibility_checked_at = now()
                            WHERE workspace_id = %s::uuid
                              AND id = %s::uuid
                              AND status = 'POLICY_REVIEW_REQUIRED'
                              AND visibility = 'PUBLIC'
                            """,
                            (access.workspace_id, resource_id),
                        )
                        cur.execute(
                            """
                            UPDATE public.source_objects
                            SET lifecycle_state = 'ACTIVE'
                            WHERE workspace_id = %s::uuid
                              AND source_resource_id = %s::uuid
                              AND lifecycle_state = 'POLICY_REVIEW_REQUIRED'
                            """,
                            (access.workspace_id, resource_id),
                        )
                        cur.execute(
                            """
                            UPDATE public.content_units cu
                            SET policy_state = 'ACTIVE'
                            FROM public.source_object_revisions rev
                            JOIN public.source_objects so
                              ON so.workspace_id = rev.workspace_id
                             AND so.id = rev.source_object_id
                            WHERE cu.workspace_id = %s::uuid
                              AND rev.workspace_id = cu.workspace_id
                              AND rev.id = cu.source_object_revision_id
                              AND so.source_resource_id = %s::uuid
                              AND cu.policy_state = 'BLOCKED'
                            """,
                            (access.workspace_id, resource_id),
                        )
                        cur.execute(
                            """
                            UPDATE public.source_accounts
                            SET status = 'ACTIVE',
                                revoked_at = NULL
                            WHERE workspace_id = %s::uuid
                              AND id = %s::uuid
                              AND token_secret_ref = %s
                              AND status = 'REVOKED'
                            """,
                            (access.workspace_id, res_account_id, HOSTED_GITHUB_PUBLIC_SECRET_REF),
                        )
                        return True

                    if is_abandoned:
                        restored = _restore_public_resource_if_verified()
                        return {
                            "id": run_uuid,
                            "status": current_status.value,
                            "is_abandoned": True,
                            "run_version": current_version,
                            "resource_policy_restored": restored,
                        }

                    if current_status in ACTIVE_SYNC_RUN_STATUSES:
                        # Allow abandoning a zombie PENDING/RUNNING sync_run whose job already ended
                        # or whose lease has expired, rather than trapping the user in 409 forever.
                        cur.execute(
                            """
                            SELECT 1
                            FROM public.jobs j
                            WHERE j.workspace_id = %s::uuid
                              AND j.target_sync_run_id = %s::uuid
                              AND (
                                  j.status IN ('PENDING', 'RETRY_WAIT')
                                  OR (j.status = 'RUNNING' AND j.lease_until > now())
                              )
                            LIMIT 1
                            """,
                            (access.workspace_id, run_uuid),
                        )
                        if cur.fetchone() is not None:
                            raise SyncRunApiError(
                                status_code=409,
                                code="SYNC_ALREADY_RUNNING",
                                existing_run_id=run_uuid,
                            )
                        next_version = current_version + 1
                        cur.execute(
                            """
                            UPDATE public.sync_runs
                            SET status = 'FAILED',
                                import_ready = false,
                                processing_status = 'NOT_STARTED',
                                retry_allowed = false,
                                failure_reason_code = 'LEASE_EXPIRED_BUDGET_EXHAUSTED',
                                source_drift = false,
                                is_abandoned = true,
                                run_version = %s,
                                last_terminal_transition_at = now(),
                                updated_at = now()
                            WHERE workspace_id = %s::uuid
                              AND id = %s::uuid
                            """,
                            (next_version, access.workspace_id, run_uuid),
                        )
                        restored = _restore_public_resource_if_verified()
                        return {
                            "id": run_uuid,
                            "status": SyncRunStatus.FAILED.value,
                            "is_abandoned": True,
                            "run_version": next_version,
                            "resource_policy_restored": restored,
                        }

                    if (
                        current_status
                        not in (
                            SyncRunStatus.PARTIAL,
                            SyncRunStatus.PARTIAL_WITH_LIMIT,
                            SyncRunStatus.FAILED,
                        )
                        or retry_allowed
                    ):
                        raise SyncRunApiError(status_code=409)

                    next_version = current_version + 1
                    cur.execute(
                        """
                        UPDATE public.sync_runs
                        SET is_abandoned = true,
                            run_version = %s,
                            updated_at = now()
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                          AND run_version = %s
                        """,
                        (next_version, access.workspace_id, run_uuid, current_version),
                    )
                    if cur.rowcount != 1:
                        raise SyncRunApiError(
                            status_code=409, code="RESOURCE_VERSION_CONFLICT"
                        )

                    # Also cancel any non-running pending/retry_wait jobs targeting this abandoned run
                    cur.execute(
                        """
                        UPDATE public.jobs
                        SET status = 'CANCELED',
                            completed_at = now(),
                            updated_at = now()
                        WHERE workspace_id = %s::uuid
                          AND target_sync_run_id = %s::uuid
                          AND status IN ('PENDING', 'RETRY_WAIT')
                        """,
                        (access.workspace_id, run_uuid),
                    )
                    restored = _restore_public_resource_if_verified()

                    audit_meta: dict[str, Any] = {
                        "previous_run_version": current_version,
                        "new_run_version": next_version,
                        "source_resource_id": resource_id,
                        "resource_policy_restored": restored,
                    }
                    if failure_reason_code:
                        audit_meta["failure_reason_code"] = failure_reason_code
                    if request_id:
                        audit_meta["request_id"] = request_id
                    cur.execute(
                        """
                        INSERT INTO public.audit_events (
                            id, workspace_id, actor_type, actor_id,
                            action, target_type, target_id, redacted_metadata, created_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s, %s::uuid,
                            'SYNC_RUN_ABANDONED', 'SYNC_RUN', %s::uuid, %s::jsonb, now()
                        )
                        """,
                        (
                            str(uuid.uuid4()),
                            access.workspace_id,
                            AuditActorType.USER.value,
                            access.user_id,
                            run_uuid,
                            json.dumps(audit_meta, sort_keys=True),
                        ),
                    )

                    return {
                        "id": run_uuid,
                        "status": current_status.value,
                        "is_abandoned": True,
                        "run_version": next_version,
                        "resource_policy_restored": restored,
                    }

    def _inspect_live_github_repo_for_add(
        self, owner: str, repo: str
    ) -> tuple[dict[str, Any] | None, tuple[int, str, str] | None]:
        """Inspect a GitHub repo outside DB transactions with 401 anonymous public fallback."""
        safe_owner = quote(owner.strip(), safe="")
        safe_repo = quote(repo.strip(), safe="")
        url = f"https://api.github.com/repos/{safe_owner}/{safe_repo}"
        has_token = bool(self._resolve_github_token(HOSTED_GITHUB_PUBLIC_SECRET_REF))
        token_ref: str | None = HOSTED_GITHUB_PUBLIC_SECRET_REF if has_token else None
        try:
            payload, _ = self.github_transport.get_json(
                url,
                token_secret_ref=token_ref,
                timeout_seconds=6.0,
                max_bytes=256 * 1024,
                require_credentials=False,
            )
        except GitHubProviderError as exc:
            if token_ref is not None and exc.code is GitHubErrorCode.AUTH_REVOKED:
                try:
                    payload, _ = self.github_transport.get_json(
                        url,
                        token_secret_ref=None,
                        timeout_seconds=6.0,
                        max_bytes=256 * 1024,
                        require_credentials=False,
                    )
                except GitHubProviderError as retry_exc:
                    exc = retry_exc
                    payload = None
            else:
                payload = None
            if payload is None:
                if exc.code is GitHubErrorCode.RATE_LIMITED:
                    return None, (
                        429,
                        "GITHUB_RATE_LIMITED",
                        "GitHub API 요청 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
                    )
                if exc.code is GitHubErrorCode.NOT_FOUND_OR_INACCESSIBLE:
                    return None, (
                        404,
                        "REPOSITORY_NOT_FOUND",
                        f"공개 저장소({owner}/{repo})를 찾을 수 없거나 비공개 저장소입니다.",
                    )
                return None, (
                    503,
                    "GITHUB_PROVIDER_UNAVAILABLE",
                    "GitHub 저장소 정보를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.",
                )

        if not isinstance(payload, dict):
            return None, (
                503,
                "GITHUB_PROVIDER_UNAVAILABLE",
                "GitHub 응답 형식이 올바르지 않습니다.",
            )
        if payload.get("private") is not False or str(
            payload.get("visibility") or "public"
        ).strip().lower() != "public":
            return None, (
                403,
                "REPOSITORY_NOT_PUBLIC",
                "비공개(Private) 저장소는 보안 정책상 추가할 수 없습니다. 공개(Public) 저장소만 추가해 주세요.",
            )
        return payload, None

    def list_discoverable_public_github_repos(
        self,
        access: WorkspaceAccessContext,
        *,
        owner: str | None = None,
        query: str | None = None,
        ephemeral_github_token: str | None = None,
    ) -> dict[str, Any]:
        """List public GitHub repos for the signed-in GitHub user (or explicit owner/repo query)."""
        from career_memory_api.auth.postgres_guard import _normalize_uuid

        ws_uuid = _normalize_uuid(access.workspace_id, "workspace_id")
        usr_uuid = _normalize_uuid(access.user_id, "user_id")
        github_login = ""
        active_by_prov_id: dict[str, str] = {}
        active_by_full_name: dict[str, str] = {}

        with self.pool.connection() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        SELECT
                            set_config('transaction_read_only', 'on', true),
                            set_config('app.current_workspace_id', %s, true),
                            set_config('app.current_user_id', %s, true)
                        """,
                        (ws_uuid, usr_uuid),
                    )
                    cur.execute(
                        """
                        SELECT eim.username
                        FROM public.external_identity_mappings eim
                        WHERE eim.workspace_id = %s::uuid
                          AND eim.provider = 'GITHUB'
                          AND eim.username IS NOT NULL
                        ORDER BY eim.verified_at DESC NULLS LAST, eim.created_at DESC
                        LIMIT 1
                        """,
                        (ws_uuid,),
                    )
                    login_row = cur.fetchone()
                    if login_row and login_row[0]:
                        github_login = str(login_row[0]).strip()
                    cur.execute(
                        """
                        SELECT sr.id::text, sr.provider_resource_id, sr.name
                        FROM public.source_resources sr
                        WHERE sr.workspace_id = %s::uuid
                          AND sr.status <> 'DELETED'
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.deletion_jobs dj
                              WHERE dj.workspace_id = sr.workspace_id
                                AND dj.source_resource_id = sr.id
                                AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                          )
                        """,
                        (ws_uuid,),
                    )
                    for sr_id, prov_id, sr_name in cur.fetchall():
                        active_by_prov_id[str(prov_id).strip()] = str(sr_id)
                        active_by_full_name[str(sr_name).strip().lower()] = str(sr_id)

        cleaned_q = (query or "").strip()
        explicit_owner = (owner or "").strip().lstrip("@")
        target_owner = explicit_owner or github_login
        if cleaned_q and "/" in cleaned_q and _GITHUB_OWNER_REPO_RE.match(cleaned_q):
            q_owner = cleaned_q.split("/", 1)[0]
            if not target_owner:
                target_owner = q_owner

        sanitized_tok = _sanitize_ephemeral_github_token(ephemeral_github_token)
        tok_reset = _REQUEST_EPHEMERAL_GITHUB_TOKEN.set(sanitized_tok)
        try:
            raw_items: list[dict[str, Any]] = []
            seen_full_names: set[str] = set()

            # 1. If user typed exact "owner/repo", inspect that public repo directly first
            if cleaned_q and _GITHUB_OWNER_REPO_RE.match(cleaned_q):
                q_owner, q_repo = cleaned_q.split("/", 1)
                direct_repo, _err = self._inspect_live_github_repo_for_add(q_owner, q_repo)
                if direct_repo is not None:
                    fn = str(direct_repo.get("full_name") or cleaned_q).strip()
                    if fn.lower() not in seen_full_names:
                        seen_full_names.add(fn.lower())
                        raw_items.append(direct_repo)

            # 2. Fetch target_owner's public repos
            if target_owner and re.match(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$", target_owner):
                has_token = bool(self._resolve_github_token(HOSTED_GITHUB_PUBLIC_SECRET_REF))
                token_ref: str | None = HOSTED_GITHUB_PUBLIC_SECRET_REF if has_token else None
                list_url = (
                    f"https://api.github.com/users/{quote(target_owner, safe='')}/repos"
                    "?type=public&sort=pushed&direction=desc&per_page=100"
                )
                list_payload: Any = None
                try:
                    list_payload, _ = self.github_transport.get_json(
                        list_url,
                        token_secret_ref=token_ref,
                        timeout_seconds=6.0,
                        max_bytes=1024 * 1024,
                        require_credentials=False,
                    )
                except GitHubProviderError as exc:
                    if token_ref is not None and exc.code is GitHubErrorCode.AUTH_REVOKED:
                        try:
                            list_payload, _ = self.github_transport.get_json(
                                list_url,
                                token_secret_ref=None,
                                timeout_seconds=6.0,
                                max_bytes=1024 * 1024,
                                require_credentials=False,
                            )
                        except GitHubProviderError as retry_exc:
                            if retry_exc.code is GitHubErrorCode.RATE_LIMITED and not raw_items:
                                raise GitHubConnectError(
                                    status_code=429,
                                    code="GITHUB_RATE_LIMITED",
                                    message="GitHub API 요청 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
                                    retryable=True,
                                ) from retry_exc
                    elif exc.code is GitHubErrorCode.RATE_LIMITED and not raw_items:
                        raise GitHubConnectError(
                            status_code=429,
                            code="GITHUB_RATE_LIMITED",
                            message="GitHub API 요청 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
                            retryable=True,
                        ) from exc

                if isinstance(list_payload, list):
                    for item in list_payload:
                        if not isinstance(item, dict):
                            continue
                        if item.get("private") is not False:
                            continue
                        vis = str(item.get("visibility") or "public").strip().lower()
                        if vis != "public":
                            continue
                        fn = str(item.get("full_name") or "").strip()
                        if not fn or fn.lower() in seen_full_names:
                            continue
                        seen_full_names.add(fn.lower())
                        raw_items.append(item)
        finally:
            _REQUEST_EPHEMERAL_GITHUB_TOKEN.reset(tok_reset)

        q_lower = cleaned_q.lower()
        results: list[dict[str, Any]] = []
        for item in raw_items:
            full_name = str(item.get("full_name") or "").strip()
            if not full_name:
                continue
            desc = str(item.get("description") or "").strip()[:240]
            lang = str(item.get("language") or "").strip()[:60]
            if q_lower and "/" not in q_lower:
                if (
                    q_lower not in full_name.lower()
                    and q_lower not in desc.lower()
                    and q_lower not in lang.lower()
                ):
                    continue
            prov_id = str(item.get("id") or "").strip()
            default_branch = str(item.get("default_branch") or "main").strip()[:120]
            html_url = str(item.get("html_url") or f"https://github.com/{full_name}").strip()
            pushed_at = (
                str(item.get("pushed_at")).strip()[:64]
                if isinstance(item.get("pushed_at"), str) and item.get("pushed_at").strip()
                else None
            )
            existing_sr_id = active_by_prov_id.get(prov_id) or active_by_full_name.get(
                full_name.lower()
            )
            results.append(
                {
                    "provider_resource_id": prov_id,
                    "full_name": full_name,
                    "description": desc,
                    "primary_language": lang,
                    "default_branch": default_branch,
                    "html_url": html_url,
                    "pushed_at": pushed_at,
                    "already_added": existing_sr_id is not None,
                    "source_resource_id": existing_sr_id,
                }
            )

        return {
            "github_login": github_login,
            "target_owner": target_owner,
            "items": results[:100],
        }

    def add_or_readd_public_github_repo(
        self,
        access: WorkspaceAccessContext,
        *,
        repository_full_name: str,
        ephemeral_github_token: str | None = None,
    ) -> dict[str, Any]:
        """Verify a public GitHub repo live and add/re-add it to the workspace allowlist."""
        import json

        if access.role not in ("OWNER", "MEMBER"):
            raise WorkspaceMembershipDeniedError(
                "Workspace role does not permit registering repositories."
            )
        owner, repo_name = parse_repository_full_name(repository_full_name)

        sanitized_tok = _sanitize_ephemeral_github_token(ephemeral_github_token)
        tok_reset = _REQUEST_EPHEMERAL_GITHUB_TOKEN.set(sanitized_tok)
        try:
            repo_data, err_info = self._inspect_live_github_repo_for_add(owner, repo_name)
        finally:
            _REQUEST_EPHEMERAL_GITHUB_TOKEN.reset(tok_reset)

        if err_info is not None or repo_data is None:
            status_code, code, message = err_info or (
                503,
                "GITHUB_PROVIDER_UNAVAILABLE",
                "GitHub 저장소 정보를 확인하지 못했습니다.",
            )
            raise GitHubConnectError(
                status_code=status_code,
                code=code,
                message=message,
                retryable=status_code in (429, 503),
            )

        raw_id = repo_data.get("id")
        if raw_id is None or isinstance(raw_id, bool):
            raise GitHubConnectError(
                status_code=503,
                code="GITHUB_PROVIDER_UNAVAILABLE",
                message="GitHub 저장소 식별자를 확인할 수 없습니다.",
            )
        prov_res_id = str(raw_id).strip()
        full_name = str(repo_data.get("full_name") or f"{owner}/{repo_name}").strip()
        canonical_url = str(
            repo_data.get("html_url") or f"https://github.com/{full_name}"
        ).strip()
        default_branch = str(repo_data.get("default_branch") or "main").strip()[:120]
        description = str(repo_data.get("description") or "").strip()[:240]
        primary_language = str(repo_data.get("language") or "").strip()[:60]
        pushed_at = (
            str(repo_data.get("pushed_at")).strip()[:64]
            if isinstance(repo_data.get("pushed_at"), str) and repo_data.get("pushed_at").strip()
            else None
        )
        now = self._utc_now()

        with self.pool.connection() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                cur.execute(
                    """
                    SELECT role
                    FROM public.workspace_memberships
                    WHERE workspace_id = %s::uuid
                      AND user_id = %s::uuid
                      AND revoked_at IS NULL
                    """,
                    (access.workspace_id, access.user_id),
                )
                m_row = cur.fetchone()
                if m_row is None or str(m_row[0]) not in ("OWNER", "MEMBER"):
                    raise WorkspaceMembershipDeniedError(
                        "Workspace membership does not permit registering repositories."
                    )

                # Ensure active GITHUB source_account exists in workspace
                cur.execute(
                    """
                    SELECT id::text, status, token_secret_ref
                    FROM public.source_accounts
                    WHERE workspace_id = %s::uuid
                      AND provider = 'GITHUB'
                    ORDER BY
                        CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END ASC,
                        created_at DESC
                    LIMIT 1
                    FOR UPDATE
                    """,
                    (access.workspace_id,),
                )
                sa_row = cur.fetchone()
                if sa_row is not None:
                    source_account_id = str(sa_row[0])
                    if (
                        str(sa_row[1]) != "ACTIVE"
                        and str(sa_row[2]) == HOSTED_GITHUB_PUBLIC_SECRET_REF
                    ):
                        cur.execute(
                            """
                            UPDATE public.source_accounts
                            SET status = 'ACTIVE', revoked_at = NULL
                            WHERE workspace_id = %s::uuid
                              AND id = %s::uuid
                            """,
                            (access.workspace_id, source_account_id),
                        )
                else:
                    cur.execute(
                        """
                        SELECT external_user_id
                        FROM public.external_identity_mappings
                        WHERE workspace_id = %s::uuid
                          AND provider = 'GITHUB'
                        ORDER BY created_at DESC
                        LIMIT 1
                        """,
                        (access.workspace_id,),
                    )
                    ext_row = cur.fetchone()
                    ext_id = (
                        str(ext_row[0]).strip()
                        if ext_row and ext_row[0]
                        else f"gh-{access.user_id[:12]}"
                    )
                    source_account_id = str(uuid.uuid4())
                    cur.execute(
                        """
                        INSERT INTO public.source_accounts (
                            id, workspace_id, provider, external_account_id,
                            token_secret_ref, scopes, status, revoked_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, 'GITHUB', %s,
                            %s, ARRAY['read:user']::text[], 'ACTIVE', NULL
                        )
                        """,
                        (
                            source_account_id,
                            access.workspace_id,
                            ext_id,
                            HOSTED_GITHUB_PUBLIC_SECRET_REF,
                        ),
                    )

                cur.execute(
                    """
                    SELECT id::text, status
                    FROM public.source_resources
                    WHERE workspace_id = %s::uuid
                      AND source_account_id = %s::uuid
                      AND provider_resource_id = %s
                    FOR UPDATE
                    """,
                    (access.workspace_id, source_account_id, prov_res_id),
                )
                existing = cur.fetchone()
                resource_id: str | None = None
                recreated = False

                if existing is not None:
                    old_sr_id, old_status = str(existing[0]), str(existing[1])
                    cur.execute(
                        """
                        SELECT status
                        FROM public.deletion_jobs
                        WHERE workspace_id = %s::uuid
                          AND source_resource_id = %s::uuid
                        ORDER BY requested_at DESC
                        LIMIT 1
                        """,
                        (access.workspace_id, old_sr_id),
                    )
                    dj_row = cur.fetchone()
                    dj_status = str(dj_row[0]) if dj_row is not None else None

                    if dj_status in ("PENDING", "RUNNING", "PARTIAL"):
                        if isinstance(self.wake_notifier, HttpCloudRunWakeNotifier):
                            self.wake_notifier.notify_deletion_job_async(
                                workspace_id=access.workspace_id
                            )
                        raise GitHubConnectError(
                            status_code=409,
                            code="RESOURCE_DELETION_IN_PROGRESS",
                            message="이전 삭제 작업이 마무리 중입니다. 잠시 후 다시 추가해 주세요.",
                            retryable=True,
                        )

                    if old_status == "DELETED" or dj_status == "SUCCEEDED":
                        # Retire the fully purged old resource's provider_resource_id while preserving
                        # its DELETED status + SUCCEEDED deletion fence forever, then insert a fresh row.
                        cur.execute(
                            """
                            UPDATE public.source_resources
                            SET provider_resource_id = %s
                            WHERE workspace_id = %s::uuid
                              AND id = %s::uuid
                            """,
                            (
                                f"{prov_res_id}:deleted:{old_sr_id}",
                                access.workspace_id,
                                old_sr_id,
                            ),
                        )
                        recreated = True
                    else:
                        # Active (or previously POLICY_REVIEW_REQUIRED but now live-confirmed PUBLIC)
                        cur.execute(
                            """
                            UPDATE public.source_resources
                            SET name = %s,
                                canonical_url = %s,
                                visibility = 'PUBLIC',
                                status = 'ACTIVE',
                                last_visibility_checked_at = %s
                            WHERE workspace_id = %s::uuid
                              AND id = %s::uuid
                            """,
                            (
                                full_name,
                                canonical_url,
                                now,
                                access.workspace_id,
                                old_sr_id,
                            ),
                        )
                        resource_id = old_sr_id

                if resource_id is None:
                    resource_id = str(uuid.uuid4())
                    cur.execute(
                        """
                        INSERT INTO public.source_resources (
                            id, workspace_id, source_account_id, provider_resource_id,
                            resource_type, name, canonical_url, visibility,
                            processing_mode, raw_storage_mode, raw_retention_seconds,
                            status, policy_version, consent_version, last_visibility_checked_at,
                            created_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s,
                            'GITHUB_REPOSITORY', %s, %s, 'PUBLIC',
                            'PUBLIC_CLOUD', 'NONE', NULL,
                            'ACTIVE', 'plan-c-v1', NULL, %s, %s
                        )
                        """,
                        (
                            resource_id,
                            access.workspace_id,
                            source_account_id,
                            prov_res_id,
                            full_name,
                            canonical_url,
                            now,
                            now,
                        ),
                    )
                    cur.execute(
                        """
                        INSERT INTO public.audit_events (
                            id, workspace_id, actor_type, actor_id,
                            action, target_type, target_id, redacted_metadata, created_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s, %s::uuid,
                            'SOURCE_RESOURCE_REGISTERED', 'SOURCE_RESOURCE', %s::uuid, %s::jsonb, %s
                        )
                        """,
                        (
                            str(uuid.uuid4()),
                            access.workspace_id,
                            AuditActorType.USER.value,
                            access.user_id,
                            resource_id,
                            json.dumps(
                                {
                                    "source_account_id": source_account_id,
                                    "provider_resource_id": prov_res_id,
                                    "repository": full_name,
                                    "visibility": "PUBLIC",
                                    "readded_after_purge": recreated,
                                },
                                sort_keys=True,
                            ),
                            now,
                        ),
                    )

        # Warm summary cache with fresh live metadata
        with self._repo_summary_cache_lock:
            self._repo_summary_cache[full_name.lower()] = _CachedRepoGitHubSummary(
                fetched_at_monotonic=self._monotonic_clock(),
                default_branch=default_branch,
                description=description,
                primary_language=primary_language,
                last_pushed_at=pushed_at,
                has_estimates=False,
                estimated_commits=None,
                estimated_pull_requests=None,
            )

        summary = BootstrapResourceSummary(
            source_resource_id=resource_id,
            source_account_id=source_account_id,
            provider_resource_id=prov_res_id,
            repository_full_name=full_name,
            canonical_url=canonical_url,
            visibility="PUBLIC",
            status="ACTIVE",
            default_branch=default_branch,
            description=description,
            primary_language=primary_language,
            estimated_commits=None,
            estimated_pull_requests=None,
            count_source="UNKNOWN",
            last_pushed_at=pushed_at,
            latest_sync_run_id=None,
            latest_sync_run_status=None,
            latest_processing_status=None,
            latest_import_ready=False,
        )
        return {
            "resource": summary.to_dict(),
            "readded_after_purge": recreated,
        }

    def set_ephemeral_public_github_token(self, token: str) -> None:
        cleaned = token.strip()
        if cleaned and not any(ch.isspace() for ch in cleaned):
            self._ephemeral_public_github_token = cleaned

    def _resolve_github_token(self, secret_ref: str) -> str | None:
        if secret_ref == HOSTED_GITHUB_PUBLIC_SECRET_REF:
            req_token = _REQUEST_EPHEMERAL_GITHUB_TOKEN.get()
            if req_token:
                return req_token
            return self._ephemeral_public_github_token
        return self.secret_store.get_secret(secret_ref)

    def close(self) -> None:
        self.pool.close()


def create_hosted_api_app(
    config: HostedApiServiceConfig,
    *,
    jwks_provider: JwksProviderPort | None = None,
    live_session_verifier: SupabaseGoTrueLiveSessionVerifier | None = None,
    wake_notifier: PostCommitWakeNotifierPort | None = None,
    github_wire_transport: GitHubWireTransportPort | None = None,
    github_credential_provider: GitHubCredentialProviderPort | None = None,
    pause_controller: ManualEdgePauseController | None = None,
    byok_wire_transport: ByokWireTransport | None = None,
) -> FastAPI:
    """Create the production Cloud Run API FastAPI app with T-507 edge_guard & ``GET /v1/session``.

    ``career_memory_api.app:create_app()`` and ``career_memory_api.main:app`` remain
    100% untouched and fail-closed.
    """
    runtime = HostedApiRuntime(
        config,
        jwks_provider=jwks_provider,
        live_session_verifier=live_session_verifier,
        wake_notifier=wake_notifier,
        github_wire_transport=github_wire_transport,
        github_credential_provider=github_credential_provider,
        pause_controller=pause_controller,
        byok_wire_transport=byok_wire_transport,
    )

    app = create_app(
        access_provider=runtime.access_provider,
        sync_runs_router=create_sync_runs_router(
            service=runtime.sync_run_service,
            resolve_access=_guard_access_resolver,
        ),
        resolver_router=create_resolver_router(runtime.resolver),
        contracts_router=create_contracts_router(
            service=runtime.contracts_service,
            resolve_access=_guard_access_resolver,
        ),
        github_connect_router=create_github_connect_router(
            service=runtime.github_connect_service,
            resolve_access=_guard_access_resolver,
        ),
        work_events_router=create_work_events_router(
            service=runtime.work_events_read_service,
            mutation_service=runtime.work_events_mutation_service,
            resolve_access=_guard_access_resolver,
        ),
        identities_router=create_identities_router(
            service=runtime.identity_service,
            resolve_access=_guard_access_resolver,
        ),
        facts_router=create_facts_router(
            service=runtime.fact_service,
            resolve_access=_guard_access_resolver,
            byok_pipeline=runtime.byok_pipeline,
        ),
        claims_router=create_claims_router(
            service=runtime.claim_service,
            resolve_access=_guard_access_resolver,
            byok_pipeline=runtime.byok_pipeline,
        ),
        exports_router=create_exports_router(
            service=runtime.export_service,
            resolve_access=_guard_access_resolver,
        ),
        deletion_router=create_deletion_router(
            service=runtime.deletion_service,
            resolve_access=_guard_access_resolver,
        ),
        budgets_router=create_budgets_router(
            service=runtime.budget_service,
            resolve_access=_guard_access_resolver,
        ),
        install_contract_handlers=True,
        install_github_connect_handlers=True,
        install_work_events_handlers=True,
        install_identities_handlers=True,
        install_facts_handlers=True,
        install_claims_handlers=True,
        install_exports_handlers=True,
        install_deletion_handlers=True,
        install_budgets_handlers=True,
        edge_guard_config=runtime.edge_guard_config,
        edge_pause_controller=runtime.pause_controller,
    )
    install_sync_runs_error_handlers(app)
    app.include_router(
        create_dev_telemetry_router(
            service=runtime.dev_telemetry_service,
            resolve_access=_guard_access_resolver,
        )
    )
    def _ai_connection_test_access_resolver(request: Request) -> WorkspaceAccessContext:
        requested_ws = (request.headers.get("X-Workspace-ID") or "").strip()
        if requested_ws:
            return _guard_access_resolver(request)
        credentials = get_auth_credentials(authorization=request.headers.get("Authorization"))
        claims = runtime.access_provider.verify_claims(credentials)
        profile = runtime.access_provider.lookup_user_profile(claims)
        if profile is None:
            raise WorkspaceMembershipDeniedError("User is not enrolled in any active workspace.")
        auth_user = AuthenticatedUser(
            user_id=profile.user_id,
            auth_subject=AuthSubject(
                issuer=profile.auth_issuer,
                subject=profile.auth_subject,
            ),
        )
        membership_info = runtime.access_provider.resolve_active_workspace_membership(
            auth_user,
            requested_workspace_id=None,
        )
        if membership_info is None:
            raise WorkspaceMembershipDeniedError("No active workspace membership found for this user.")
        return WorkspaceAccessContext(
            user=auth_user,
            membership=WorkspaceMembership(
                workspace_id=membership_info.workspace_id,
                user_id=membership_info.user_id,
                role=membership_info.role,
            ),
        )

    app.include_router(
        create_ai_connections_router(
            client=runtime.byok_client,
            resolve_access=_ai_connection_test_access_resolver,
        )
    )
    app.state.hosted_api_runtime = runtime

    @asynccontextmanager
    async def _lifespan(_app: FastAPI) -> Iterator[None]:  # type: ignore[misc]
        try:
            yield
        finally:
            runtime.close()

    app.router.lifespan_context = _lifespan

    # Post-commit wake notification on deletion-confirm 202 (non-blocking & non-fatal)
    @app.middleware("http")
    async def wake_worker_on_deletion_confirm(request: Request, call_next: Any) -> Response:
        response: Response = await call_next(request)
        if (
            request.method == "POST"
            and request.url.path.endswith("/deletion-confirm")
            and response.status_code == 202
        ):
            ws_id = (
                (request.headers.get("X-Workspace-ID") or "").strip()
                or str(
                    getattr(getattr(request.state, "resolved_access", None), "workspace_id", "")
                    or ""
                ).strip()
            )
            if ws_id and isinstance(runtime.wake_notifier, HttpCloudRunWakeNotifier):
                runtime.wake_notifier.notify_deletion_job_async(workspace_id=ws_id)
        return response

    @app.get("/v1/session", include_in_schema=False)
    def get_hosted_session(request: Request, response: Response) -> Any:
        credentials = get_auth_credentials(authorization=request.headers.get("Authorization"))
        try:
            claims = runtime.access_provider.verify_claims(credentials)
        except SessionTerminatedError:
            return _session_error_response(
                request=request,
                status_code=401,
                code="SESSION_TERMINATED",
                message="The session has ended.",
                retryable=False,
            )
        except UnauthenticatedError:
            return _session_error_response(
                request=request,
                status_code=401,
                code="UNAUTHENTICATED",
                message="Valid bearer authentication is required.",
                retryable=False,
            )
        except AccessVerificationUnavailableError:
            return _session_error_response(
                request=request,
                status_code=503,
                code="AUTH_VERIFICATION_UNAVAILABLE",
                message="Authentication verification service is temporarily unavailable.",
                retryable=True,
            )

        requested_ws = (request.headers.get("X-Workspace-ID") or "").strip() or None
        ephemeral_gh_token = _sanitize_ephemeral_github_token(
            request.headers.get(EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER)
        )
        raw_enrich = (request.query_params.get("enrich_github") or "sync").strip().lower()
        enrich_mode = raw_enrich if raw_enrich in ("sync", "cache_only", "none") else "sync"
        try:
            outcome, payload = runtime.resolve_and_build_session_payload(
                claims=claims,
                requested_workspace_id=requested_ws,
                ephemeral_github_token=ephemeral_gh_token,
                enrich_github_mode=enrich_mode,
            )
        except AccessVerificationUnavailableError:
            return _session_error_response(
                request=request,
                status_code=503,
                code="AUTH_VERIFICATION_UNAVAILABLE",
                message="Authentication verification service is temporarily unavailable.",
                retryable=True,
            )

        if outcome == "NO_WORKSPACE" and requested_ws is None:
            rejoined_ws_id: str | None = None
            try:
                rejoined_ws_id = runtime.try_rejoin_withdrawn_account(claims=claims)
            except Exception:  # noqa: BLE001
                rejoined_ws_id = None
            if rejoined_ws_id is not None:
                try:
                    outcome, payload = runtime.resolve_and_build_session_payload(
                        claims=claims,
                        requested_workspace_id=rejoined_ws_id,
                        ephemeral_github_token=ephemeral_gh_token,
                        enrich_github_mode=enrich_mode,
                    )
                except AccessVerificationUnavailableError:
                    return _session_error_response(
                        request=request,
                        status_code=503,
                        code="AUTH_VERIFICATION_UNAVAILABLE",
                        message="Authentication verification service is temporarily unavailable.",
                        retryable=True,
                    )

        if outcome == "USER_NOT_ENROLLED":
            return _session_error_response(
                request=request,
                status_code=403,
                code="WORKSPACE_SCOPE_VIOLATION",
                message="User is not enrolled in any active workspace.",
                retryable=False,
            )
        if outcome != "OK" or payload is None:
            return _session_error_response(
                request=request,
                status_code=403,
                code="WORKSPACE_SCOPE_VIOLATION",
                message="No active workspace membership found for this user.",
                retryable=False,
            )

        response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
        response.headers["CDN-Cache-Control"] = "no-store"
        return payload.to_dict()

    @app.post("/v1/me/withdraw", include_in_schema=False)
    async def withdraw_account_route(
        request: Request, response: Response
    ) -> dict[str, Any]:
        access = _guard_access_resolver(request)
        reason: str | None = None
        try:
            body = await request.json()
            if isinstance(body, dict) and isinstance(body.get("reason"), str):
                reason = body["reason"]
        except ValueError:
            reason = None
        result = runtime.withdraw_current_account(access, reason=reason)
        response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
        response.headers["CDN-Cache-Control"] = "no-store"
        return result

    @app.get("/v1/sources/github/public-repos", include_in_schema=False)
    def list_public_github_repos_route(
        request: Request, response: Response
    ) -> dict[str, Any]:
        access = _guard_access_resolver(request)
        owner = (request.query_params.get("owner") or "").strip() or None
        query = (request.query_params.get("q") or "").strip() or None
        ephemeral_gh_token = _sanitize_ephemeral_github_token(
            request.headers.get(EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER)
        )
        result = runtime.list_discoverable_public_github_repos(
            access,
            owner=owner,
            query=query,
            ephemeral_github_token=ephemeral_gh_token,
        )
        response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
        response.headers["CDN-Cache-Control"] = "no-store"
        return result

    @app.post("/v1/sources/github/public-repos", status_code=201, include_in_schema=False)
    async def add_public_github_repo_route(
        request: Request, response: Response
    ) -> dict[str, Any]:
        access = _guard_access_resolver(request)
        try:
            body = await request.json()
        except ValueError as exc:
            raise GitHubConnectError(
                status_code=422,
                code="INVALID_REQUEST_BODY",
                message="Request body must be valid JSON.",
            ) from exc
        repo_full_name = (
            body.get("repository_full_name") if isinstance(body, dict) else None
        )
        if not isinstance(repo_full_name, str) or not repo_full_name.strip():
            raise GitHubConnectError(
                status_code=422,
                code="INVALID_REQUEST_BODY",
                message="repository_full_name (owner/repo) is required.",
            )
        ephemeral_gh_token = _sanitize_ephemeral_github_token(
            request.headers.get(EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER)
        )
        result = runtime.add_or_readd_public_github_repo(
            access,
            repository_full_name=repo_full_name.strip(),
            ephemeral_github_token=ephemeral_gh_token,
        )
        response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
        response.headers["CDN-Cache-Control"] = "no-store"
        return result

    @app.post("/v1/sync-runs/{run_id}/abandon", include_in_schema=False)
    def abandon_sync_run_route(
        run_id: str, request: Request, response: Response
    ) -> dict[str, Any]:
        access = _guard_access_resolver(request)
        result = runtime.abandon_unretryable_sync_run(
            access,
            run_id=run_id,
            request_id=(request.headers.get("X-Request-ID") or "").strip() or None,
        )
        response.headers["Cache-Control"] = PRIVATE_NO_STORE_HEADER
        response.headers["CDN-Cache-Control"] = "no-store"
        return result

    @app.get("/api/health", include_in_schema=False)
    def api_health() -> dict[str, str]:
        return {"status": "ok", "service": "career-memory-api"}

    return app


def create_hosted_api_app_from_env() -> FastAPI:
    """Build the hosted Cloud Run API app strictly from environment variables."""
    return create_hosted_api_app(HostedApiServiceConfig.from_env())


__all__ = [
    "HostedApiRuntime",
    "create_hosted_api_app",
    "create_hosted_api_app_from_env",
]
