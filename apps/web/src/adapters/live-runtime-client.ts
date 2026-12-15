import { FetchClaimReviewHttpTransport } from "@/adapters/claim-review-http-transport";
import { ContractSyncRunClient } from "@/adapters/contract-sync-run-client";
import { FetchEventReviewHttpTransport } from "@/adapters/event-review-http-transport";
import type {
  AdapterResult,
  ConnectionSyncPayload,
  ImportServiceAdapter,
  RecoverRepositoryRunInput,
  RecoverRepositoryRunPayload,
  RetryImportRunOptions,
  RunSyncPayload,
  StartInitialImportInput,
} from "@/adapters/import-service-adapter";
import { FetchMemoryOpsHttpTransport } from "@/adapters/memory-ops-http-transport";
import type {
  SyntheticHttpRequest,
  SyntheticHttpResponse,
  SyntheticHttpTransport,
} from "@/adapters/synthetic-http-transport";
import {
  sanitizePrimaryLanguage,
  sanitizeRepoDescription,
} from "@/domain/import-status-presenter";
import type { WorkspaceSourceResourceSummary } from "@/domain/memory-ops-models";
import type { BootstrapPayload } from "@/domain/state-machine";
import type {
  GitHubConnectionViewModel,
  ImportRunProgressSnapshot,
  ImportRunViewModel,
  PublicRepositoryOption,
  RepositoryCountSource,
  ServiceAuthViewModel,
  UnconfirmedFaultViewModel,
} from "@/domain/view-models";

/**
 * Live PG18 Fullstack client adapters for `NEXT_PUBLIC_API_MODE=live`.
 *
 * Security invariants:
 * - Strictly Same-Origin (`baseUrl: ""`) through Next.js rewrites -> FastAPI.
 * - Zero `localStorage`, `sessionStorage`, or `document.cookie` token/content persistence.
 *   Access tokens live strictly in React/JS memory for the active page lifecycle.
 */

export interface BootstrapResourceItem {
  source_resource_id: string;
  source_account_id: string;
  provider_resource_id: string;
  repository_full_name: string;
  canonical_url: string;
  visibility: string;
  status: string;
  default_branch?: string | null;
  description?: string | null;
  primary_language?: string | null;
  estimated_commits?: number | null;
  estimated_pull_requests?: number | null;
  count_source?: RepositoryCountSource | string | null;
  last_pushed_at?: string | null;
  latest_sync_run_id?: string | null;
  latest_sync_run_status?: string | null;
  latest_processing_status?: string | null;
  latest_import_ready?: boolean | null;
}

export interface SampleRepositoryItem {
  provider_resource_id: string;
  owner: string;
  name: string;
  full_name: string;
  canonical_url: string;
  default_branch: string;
  primary_language: string;
  description: string;
  estimated_commits: number;
  estimated_pull_requests: number;
}

export interface LocalDevBootstrapResponse {
  mode: "local_sample" | "live_public_github" | string;
  workspace_id: string;
  workspace_name: string;
  user_id: string;
  user_display_name: string;
  user_email: string;
  github_login: string;
  access_token: string;
  connected_account_id: string | null;
  resources: BootstrapResourceItem[];
  default_source_resource_id: string | null;
  default_confirmed_event_id: string | null;
  sample_repositories: SampleRepositoryItem[];
}

export function isLiveApiMode(): boolean {
  return process.env.NEXT_PUBLIC_API_MODE === "live";
}

export async function fetchLocalDevBootstrap(
  fetchImpl: typeof fetch = fetch
): Promise<LocalDevBootstrapResponse> {
  const res = await fetchImpl("/local-dev/bootstrap", {
    method: "GET",
    cache: "no-store",
    headers: {
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to load /local-dev/bootstrap (HTTP ${res.status})`);
  }
  return (await res.json()) as LocalDevBootstrapResponse;
}

export function buildLiveAuthHeaders(
  bootstrap: Pick<LocalDevBootstrapResponse, "access_token" | "workspace_id">
): Record<string, string> {
  return {
    Authorization: `Bearer ${bootstrap.access_token}`,
    "X-Workspace-ID": bootstrap.workspace_id,
  };
}

export function mapBootstrapResourcesToMemoryOpsRepos(
  resources: BootstrapResourceItem[]
): WorkspaceSourceResourceSummary[] {
  return resources.map((res) => ({
    source_resource_id: res.source_resource_id,
    repository_full_name: res.repository_full_name,
    provider: "GITHUB",
    visibility: "PUBLIC",
    fence_active: res.status === "DELETED",
    deleted: res.status === "DELETED",
    active_deletion_job_id: null,
  }));
}

function normalizeOptionalCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return null;
}

function normalizeCountSource(
  rawSource: unknown,
  commits: number | null,
  prs: number | null,
  latestImportReady: boolean
): RepositoryCountSource {
  if (
    rawSource === "IMPORTED" ||
    rawSource === "GITHUB_ESTIMATE" ||
    rawSource === "UNKNOWN"
  ) {
    return rawSource;
  }
  if (commits !== null && prs !== null && (commits > 0 || prs > 0)) {
    return latestImportReady ? "IMPORTED" : "GITHUB_ESTIMATE";
  }
  return "UNKNOWN";
}

function resolveSafeFetch(fetchImpl?: typeof fetch): typeof fetch {
  if (!fetchImpl || fetchImpl === globalThis.fetch) {
    return globalThis.fetch.bind(globalThis);
  }
  return fetchImpl;
}

export function mapBootstrapResourceToPublicOption(
  res: BootstrapResourceItem
): PublicRepositoryOption {
  const commits = normalizeOptionalCount(res.estimated_commits);
  const prs = normalizeOptionalCount(res.estimated_pull_requests);
  const latestImportReady = res.latest_import_ready === true;
  const countSource = normalizeCountSource(
    res.count_source,
    commits,
    prs,
    latestImportReady
  );
  const lastPushedAt =
    typeof res.last_pushed_at === "string" && res.last_pushed_at.trim().length > 0
      ? res.last_pushed_at.trim()
      : null;

  const effectiveCountSource: RepositoryCountSource =
    commits === null || prs === null ? "UNKNOWN" : countSource;
  const normalizedVisibility =
    String(res.visibility ?? "PUBLIC")
      .trim()
      .toUpperCase() === "PUBLIC"
      ? "public"
      : "private";

  return {
    repoId: res.source_resource_id,
    fullName: res.repository_full_name,
    visibility: normalizedVisibility,
    defaultBranch:
      typeof res.default_branch === "string" ? res.default_branch.trim() : "",
    primaryLanguage: sanitizePrimaryLanguage(res.primary_language),
    description: sanitizeRepoDescription(res.description),
    lastPushedAt,
    estimatedCommits: effectiveCountSource === "UNKNOWN" ? 0 : (commits ?? 0),
    estimatedPullRequests: effectiveCountSource === "UNKNOWN" ? 0 : (prs ?? 0),
    estimatedCommitsNullable: effectiveCountSource === "UNKNOWN" ? null : commits,
    estimatedPullRequestsNullable: effectiveCountSource === "UNKNOWN" ? null : prs,
    countSource: effectiveCountSource,
    latestSyncRunId: res.latest_sync_run_id ?? null,
    latestSyncRunStatus: res.latest_sync_run_status ?? null,
    latestProcessingStatus: res.latest_processing_status ?? null,
    latestImportReady,
  };
}

export function createLiveEventReviewTransport(
  bootstrap: LocalDevBootstrapResponse,
  fetchImpl: typeof fetch = fetch
): FetchEventReviewHttpTransport {
  return new FetchEventReviewHttpTransport({
    baseUrl: "",
    fetchImpl,
    defaultHeaders: buildLiveAuthHeaders(bootstrap),
  });
}

export function createLiveClaimReviewTransport(
  bootstrap: LocalDevBootstrapResponse,
  fetchImpl: typeof fetch = fetch
): FetchClaimReviewHttpTransport {
  return new FetchClaimReviewHttpTransport({
    baseUrl: "",
    workspaceId: bootstrap.workspace_id,
    authorization: `Bearer ${bootstrap.access_token}`,
    fetchImpl,
  });
}

export function createLiveMemoryOpsTransport(
  bootstrap: LocalDevBootstrapResponse,
  fetchImpl: typeof fetch = fetch
): FetchMemoryOpsHttpTransport {
  return new FetchMemoryOpsHttpTransport({
    baseUrl: "",
    workspaceId: bootstrap.workspace_id,
    authorization: `Bearer ${bootstrap.access_token}`,
    fetchImpl,
  });
}

export class SameOriginFetchSyncRunTransport implements SyntheticHttpTransport {
  private readonly defaultHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    defaultHeaders: Record<string, string>;
    fetchImpl?: typeof fetch;
  }) {
    this.defaultHeaders = { ...options.defaultHeaders };
    this.fetchImpl = resolveSafeFetch(options.fetchImpl);
  }

  public async send(
    request: SyntheticHttpRequest
  ): Promise<SyntheticHttpResponse> {
    const res = await this.fetchImpl(request.path, {
      method: request.method,
      cache: "no-store",
      headers: {
        ...this.defaultHeaders,
        ...request.headers,
      },
      body: request.body,
    });
    const rawBody = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return {
      status: res.status,
      headers,
      rawBody,
    };
  }
}

function buildLiveNetworkFault(message: string): UnconfirmedFaultViewModel {
  return {
    kind: "network_error",
    title: "로컬 PG18 백엔드 통신 오류",
    message,
    serverConfirmed: false,
    actionGuidance:
      "FastAPI 서버와 PostgreSQL 18 연결 상태를 확인한 뒤 상태 새로고침을 시도하세요.",
  };
}

export class LiveImportServiceAdapter implements ImportServiceAdapter {
  private bootstrap: LocalDevBootstrapResponse;
  private readonly fetchImpl: typeof fetch;
  private readonly syncClient: ContractSyncRunClient;
  private repositories: PublicRepositoryOption[];
  private selectedRepoId: string | null;
  private connected: boolean;
  private signedIn: boolean;
  private readonly runRepoByRunId = new Map<string, PublicRepositoryOption>();

  constructor(
    bootstrap: LocalDevBootstrapResponse,
    options?: { fetchImpl?: typeof fetch }
  ) {
    this.bootstrap = bootstrap;
    this.fetchImpl = resolveSafeFetch(options?.fetchImpl);
    this.syncClient = new ContractSyncRunClient({
      transport: new SameOriginFetchSyncRunTransport({
        defaultHeaders: buildLiveAuthHeaders(bootstrap),
        fetchImpl: this.fetchImpl,
      }),
      initialAuthScope: `${bootstrap.user_id}:${bootstrap.workspace_id}`,
    });
    this.repositories = bootstrap.resources.map(mapBootstrapResourceToPublicOption);
    this.selectedRepoId =
      bootstrap.default_source_resource_id ??
      this.repositories[0]?.repoId ??
      null;
    this.connected = Boolean(bootstrap.connected_account_id);
    this.signedIn = true;
  }

  private buildServiceAuth(): ServiceAuthViewModel {
    const now = new Date().toISOString();
    if (!this.signedIn) {
      return {
        status: "signed_out",
        account: null,
        sessionNote: "서비스에서 로그아웃되었습니다.",
        lastCheckedAt: now,
      };
    }
    return {
      status: "authenticated",
      account: {
        syntheticUserId: this.bootstrap.user_id,
        displayName: this.bootstrap.user_display_name,
        email: this.bootstrap.user_email,
      },
      sessionNote: `${this.bootstrap.workspace_name} 워크스페이스에 로그인되어 있습니다.`,
      lastCheckedAt: now,
    };
  }

  private buildGitHubConnection(): GitHubConnectionViewModel {
    if (!this.connected) {
      return {
        status: "disconnected",
        accountHandle: null,
        connectionRef: null,
        scopeSummary:
          "공개 저장소 활동만 읽기 전용으로 확인하며 코드 원문은 저장하지 않습니다.",
        revocationReason: null,
        connectedAt: null,
      };
    }
    return {
      status: "connected",
      accountHandle: `@${this.bootstrap.github_login}`,
      connectionRef: this.bootstrap.connected_account_id,
      scopeSummary:
        "선택한 공개 저장소의 최근 12개월 활동만 읽기 전용으로 불러옵니다.",
      revocationReason: null,
      connectedAt: new Date().toISOString(),
    };
  }

  private findRepo(repoId: string | null): PublicRepositoryOption | null {
    if (!repoId) return this.repositories[0] ?? null;
    return this.repositories.find((r) => r.repoId === repoId) ?? null;
  }

  public selectRepository(repoId: string): void {
    this.selectedRepoId = repoId;
    this.syncClient.clearPendingKeysForTargetChange(repoId);
  }

  private async refreshSourceResourcesFromApi(): Promise<void> {
    const res = await this.fetchImpl("/v1/source-resources", {
      method: "GET",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...buildLiveAuthHeaders(this.bootstrap),
      },
    });
    if (!res.ok) return;
    const data = (await res.json()) as {
      items?: Array<{
        id: string;
        name: string;
        visibility: string;
        status: string;
        default_branch?: string | null;
        description?: string | null;
        primary_language?: string | null;
        estimated_commits?: number | null;
        estimated_pull_requests?: number | null;
        count_source?: string | null;
        last_pushed_at?: string | null;
        latest_sync_run_id?: string | null;
        latest_sync_run_status?: string | null;
        latest_processing_status?: string | null;
        latest_import_ready?: boolean | null;
      }>;
    };
    if (!Array.isArray(data.items)) return;

    const existingMeta = new Map(
      this.bootstrap.resources.map((r) => [r.source_resource_id, r])
    );
    this.repositories = data.items
      .filter((item) => item.status !== "DELETED")
      .map((item) => {
        const meta = existingMeta.get(item.id);
        return mapBootstrapResourceToPublicOption({
          source_resource_id: item.id,
          source_account_id: meta?.source_account_id ?? "",
          provider_resource_id: meta?.provider_resource_id ?? "",
          repository_full_name: item.name,
          canonical_url: meta?.canonical_url ?? "",
          visibility: item.visibility,
          status: item.status,
          default_branch: item.default_branch ?? meta?.default_branch ?? "",
          description: item.description ?? meta?.description ?? "",
          primary_language: item.primary_language ?? meta?.primary_language ?? "",
          estimated_commits:
            item.estimated_commits !== undefined
              ? item.estimated_commits
              : meta?.estimated_commits ?? null,
          estimated_pull_requests:
            item.estimated_pull_requests !== undefined
              ? item.estimated_pull_requests
              : meta?.estimated_pull_requests ?? null,
          count_source: item.count_source ?? meta?.count_source ?? null,
          last_pushed_at: item.last_pushed_at ?? meta?.last_pushed_at ?? null,
          latest_sync_run_id:
            item.latest_sync_run_id ?? meta?.latest_sync_run_id ?? null,
          latest_sync_run_status:
            item.latest_sync_run_status ?? meta?.latest_sync_run_status ?? null,
          latest_processing_status:
            item.latest_processing_status ??
            meta?.latest_processing_status ??
            null,
          latest_import_ready:
            item.latest_import_ready ?? meta?.latest_import_ready ?? false,
        });
      });
  }

  public async bootstrapSession(options?: {
    simulateReload?: boolean;
    selectedRepoId?: string | null;
  }): Promise<AdapterResult<BootstrapPayload>> {
    try {
      await this.refreshSourceResourcesFromApi();
    } catch {
      // Fall back to initial bootstrap resources if list refresh temporarily fails
    }

    const targetRepo = this.findRepo(
      options?.selectedRepoId ?? this.selectedRepoId
    );
    this.selectedRepoId = targetRepo?.repoId ?? null;

    let latestRun: ImportRunViewModel | null = null;
    if (this.signedIn && this.connected && targetRepo) {
      const recovered = await this.syncClient.recoverLatestRunForRepository({
        repo: targetRepo,
      });
      if (recovered.ok && recovered.data.run) {
        latestRun = recovered.data.run;
        this.runRepoByRunId.set(latestRun.runId, targetRepo);
      }
    }

    return {
      ok: true,
      data: {
        serviceAuth: this.buildServiceAuth(),
        githubConnection: this.buildGitHubConnection(),
        repositories: [...this.repositories],
        selectedRepoId: this.selectedRepoId,
        latestRun,
        scenarioId: "success_full",
        recoveredFromReload: Boolean(options?.simulateReload && latestRun),
        recoveryLookupMode: latestRun ? "recovery_get" : null,
        recoveryFault: null,
        workspaceAccessRevoked: false,
        checkedAt: new Date().toISOString(),
      },
    };
  }

  public async signInService(): Promise<AdapterResult<ConnectionSyncPayload>> {
    this.signedIn = true;
    return {
      ok: true,
      data: {
        serviceAuth: this.buildServiceAuth(),
        githubConnection: this.buildGitHubConnection(),
        repositories: [...this.repositories],
      },
    };
  }

  public async signOutService(): Promise<AdapterResult<ConnectionSyncPayload>> {
    this.signedIn = false;
    this.syncClient.clearAllCachesAndPendingKeys();
    return {
      ok: true,
      data: {
        serviceAuth: this.buildServiceAuth(),
        githubConnection: this.buildGitHubConnection(),
        repositories: [],
        latestRun: null,
      },
    };
  }

  public async connectGitHub(): Promise<AdapterResult<ConnectionSyncPayload>> {
    try {
      this.bootstrap = await fetchLocalDevBootstrap(this.fetchImpl);
      this.connected = Boolean(this.bootstrap.connected_account_id);
      await this.refreshSourceResourcesFromApi();
      return {
        ok: true,
        data: {
          serviceAuth: this.buildServiceAuth(),
          githubConnection: this.buildGitHubConnection(),
          repositories: [...this.repositories],
        },
      };
    } catch (err) {
      const fault = buildLiveNetworkFault(
        err instanceof Error ? err.message : "GitHub 연결 상태 조회에 실패했습니다."
      );
      return { ok: false, kind: fault.kind, fault };
    }
  }

  public async disconnectGitHub(): Promise<
    AdapterResult<ConnectionSyncPayload>
  > {
    if (this.bootstrap.connected_account_id) {
      try {
        await this.fetchImpl(
          `/v1/source-accounts/${encodeURIComponent(this.bootstrap.connected_account_id)}/disconnect`,
          {
            method: "POST",
            cache: "no-store",
            headers: buildLiveAuthHeaders(this.bootstrap),
          }
        );
      } catch {
        // Proceed with local state disconnect notice if network fails
      }
    }
    this.connected = false;
    this.syncClient.clearAllCachesAndPendingKeys();
    return {
      ok: true,
      data: {
        serviceAuth: this.buildServiceAuth(),
        githubConnection: this.buildGitHubConnection(),
        repositories: [],
        latestRun: null,
      },
    };
  }

  public async startInitialImport(
    input: StartInitialImportInput
  ): Promise<AdapterResult<RunSyncPayload>> {
    const repo = this.findRepo(input.repoId);
    if (!repo) {
      const fault: UnconfirmedFaultViewModel = {
        kind: "resource_not_found",
        title: "선택된 저장소를 찾을 수 없습니다",
        message: `source_resource_id=${input.repoId}가 Allowlist에 없습니다.`,
        serverConfirmed: false,
        actionGuidance: "저장소 목록을 새로고침한 뒤 다시 선택하세요.",
      };
      return { ok: false, kind: fault.kind, fault };
    }
    this.selectedRepoId = repo.repoId;
    const res = await this.syncClient.createInitialImport({ repo });
    if (!res.ok) return res;
    this.runRepoByRunId.set(res.data.run.runId, repo);
    return {
      ok: true,
      data: {
        run: res.data.run,
        githubConnection: this.buildGitHubConnection(),
        recoveryNotice: res.data.recoveryNotice,
        pendingRetry: res.data.pendingRetry,
      },
    };
  }

  public async pollImportRun(
    runId: string
  ): Promise<AdapterResult<RunSyncPayload>> {
    const repo =
      this.runRepoByRunId.get(runId) ?? this.findRepo(this.selectedRepoId);
    if (!repo) {
      const fault = buildLiveNetworkFault("활성 저장소 컨텍스트가 없습니다.");
      return { ok: false, kind: fault.kind, fault };
    }
    const res = await this.syncClient.getImportStatus({ runId, repo });
    if (!res.ok) return res;
    this.runRepoByRunId.set(res.data.run.runId, repo);
    return {
      ok: true,
      data: {
        run: res.data.run,
        githubConnection: this.buildGitHubConnection(),
        recoveryNotice: res.data.recoveryNotice,
        pendingRetry: res.data.pendingRetry,
      },
    };
  }

  public async getImportRunProgress(
    runId: string
  ): Promise<ImportRunProgressSnapshot | null> {
    return this.syncClient.getImportProgress({ runId });
  }

  public async recoverRepositoryRun(
    input: RecoverRepositoryRunInput
  ): Promise<AdapterResult<RecoverRepositoryRunPayload>> {
    const repo = this.findRepo(input.repoId);
    if (!repo) {
      const fault = buildLiveNetworkFault("선택된 저장소를 찾을 수 없습니다.");
      return { ok: false, kind: fault.kind, fault };
    }
    this.selectedRepoId = repo.repoId;
    const res = await this.syncClient.recoverLatestRunForRepository({ repo });
    if (!res.ok) return res;
    if (res.data.run) {
      this.runRepoByRunId.set(res.data.run.runId, repo);
    }
    const now = new Date().toISOString();
    return {
      ok: true,
      data: {
        run: res.data.run,
        lookupMode: "recovery_get",
        githubConnection: this.buildGitHubConnection(),
        recoveryNotice: {
          kind: res.data.run
            ? res.data.run.status === "running"
              ? "restored_running"
              : "restored_terminal"
            : "checked_clean",
          message: res.data.run
            ? `PostgreSQL 18에서 저장소(${repo.fullName})의 최신 SyncRun 상태를 복구했습니다.`
            : `저장소(${repo.fullName})에는 아직 실행된 최초 가져오기가 없습니다.`,
          restoredAt: now,
        },
        pendingRetry: res.data.pendingRetry,
        checkedAt: now,
      },
    };
  }

  public async retryImportRun(
    runId: string,
    options?: RetryImportRunOptions
  ): Promise<AdapterResult<RunSyncPayload>> {
    const repo =
      this.runRepoByRunId.get(runId) ?? this.findRepo(this.selectedRepoId);
    if (!repo) {
      const fault = buildLiveNetworkFault("재시도할 저장소 컨텍스트가 없습니다.");
      return { ok: false, kind: fault.kind, fault };
    }
    const res = await this.syncClient.retryInitialImport({
      runId,
      repo,
      expectedRunVersion: options?.expectedRunVersion,
      mode: options?.mode,
    });
    if (!res.ok) return res;
    this.runRepoByRunId.set(res.data.run.runId, repo);
    return {
      ok: true,
      data: {
        run: res.data.run,
        githubConnection: this.buildGitHubConnection(),
        recoveryNotice: res.data.recoveryNotice,
        pendingRetry: res.data.pendingRetry,
      },
    };
  }

  public async abandonImportRun(
    runId: string
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await this.fetchImpl(
        `/v1/sync-runs/${encodeURIComponent(runId)}/abandon`,
        {
          method: "POST",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            ...buildLiveAuthHeaders(this.bootstrap),
          },
          body: "{}",
        }
      );
      if (!res.ok) {
        return {
          ok: false,
          error: `이전 실패 실행 해제에 실패했습니다 (HTTP ${res.status}).`,
        };
      }
      this.syncClient.clearPendingKeys();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "이전 실패 실행 해제 요청 중 오류가 발생했습니다.",
      };
    }
  }

  public async resetActiveRun(): Promise<
    AdapterResult<ConnectionSyncPayload>
  > {
    this.syncClient.clearPendingKeys();
    return {
      ok: true,
      data: {
        serviceAuth: this.buildServiceAuth(),
        githubConnection: this.buildGitHubConnection(),
        repositories: [...this.repositories],
        latestRun: null,
      },
    };
  }
}
