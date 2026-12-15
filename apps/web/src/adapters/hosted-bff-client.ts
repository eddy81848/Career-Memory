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
import {
  mapBootstrapResourcesToMemoryOpsRepos,
  mapBootstrapResourceToPublicOption,
  type BootstrapResourceItem,
  type SampleRepositoryItem,
} from "@/adapters/live-runtime-client";
import { FetchMemoryOpsHttpTransport } from "@/adapters/memory-ops-http-transport";
import type {
  SyntheticHttpRequest,
  SyntheticHttpResponse,
  SyntheticHttpTransport,
} from "@/adapters/synthetic-http-transport";
import type { BootstrapPayload } from "@/domain/state-machine";
import type {
  GitHubConnectionViewModel,
  ImportRunProgressSnapshot,
  ImportRunViewModel,
  PublicRepositoryOption,
  ServiceAuthViewModel,
  UnconfirmedFaultViewModel,
} from "@/domain/view-models";

/**
 * Hosted OD-010 Next.js BFF client adapters for `NEXT_PUBLIC_API_MODE=hosted`.
 *
 * Security invariants:
 * - Strictly Same-Origin through `/auth/*` and `/bff/v1/*` Next.js Route Handlers.
 * - ZERO `Authorization: Bearer` header in browser JS (raw Supabase JWTs live
 *   exclusively inside encrypted `HttpOnly; Secure; SameSite=Lax` cookies).
 * - Automatically attaches `X-Workspace-ID` on all requests and session-bound
 *   `X-CSRF-Token` on state-changing methods (`POST`, `PATCH`, `PUT`, `DELETE`).
 * - ZERO `localStorage`, `sessionStorage`, or `document.cookie` usage.
 */

const STATE_CHANGING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export interface HostedBackendSession {
  mode: string;
  workspace_id: string;
  workspace_name: string;
  user_id: string;
  user_display_name: string;
  user_email: string;
  github_login: string;
  connected_account_id: string | null;
  resources: BootstrapResourceItem[];
  default_source_resource_id: string | null;
  default_confirmed_event_id: string | null;
  sample_repositories: SampleRepositoryItem[];
}

export interface HostedAuthSessionResponse {
  authenticated: boolean;
  csrf_token: string | null;
  session: HostedBackendSession | null;
  reason?: string;
}

export class HostedAuthUnavailableError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(message: string, status = 503, code = "AUTH_VERIFICATION_UNAVAILABLE") {
    super(message);
    this.name = "HostedAuthUnavailableError";
    this.status = status;
    this.code = code;
  }
}

export function isHostedApiMode(): boolean {
  return process.env.NEXT_PUBLIC_API_MODE === "hosted";
}

export async function fetchHostedAuthSession(
  fetchImpl: typeof fetch = fetch,
  options?: { fast?: boolean; signal?: AbortSignal }
): Promise<HostedAuthSessionResponse> {
  const url = options?.fast
    ? "/auth/session?enrich_github=cache_only"
    : "/auth/session";
  const res = await fetchImpl(url, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal: options?.signal,
    headers: {
      Accept: "application/json",
    },
  });

  if (res.status === 401) {
    return {
      authenticated: false,
      csrf_token: null,
      session: null,
      reason: "SESSION_TERMINATED",
    };
  }

  if (res.status === 503) {
    throw new HostedAuthUnavailableError(
      "인증 확인 서버가 일시적으로 응답하지 않습니다(503). 로그인 세션은 유지되며, 잠시 후 다시 확인할 수 있습니다."
    );
  }

  if (!res.ok) {
    throw new Error(`Failed to load /auth/session (HTTP ${res.status})`);
  }

  return (await res.json()) as HostedAuthSessionResponse;
}

export async function logoutHostedSession(
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
  scope: "local" | "global" = "local"
): Promise<void> {
  const res = await fetchImpl("/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify({ scope }),
  });
  if (!res.ok) {
    throw new Error(`Failed to logout via /auth/logout (HTTP ${res.status})`);
  }
}

export async function withdrawHostedAccount(
  csrfToken: string,
  options?: {
    workspaceId?: string | null;
    reason?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<{ ok: boolean; error?: string }> {
  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn("/auth/withdraw", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({
        ...(options?.workspaceId ? { workspace_id: options.workspaceId } : {}),
        reason: options?.reason ?? "User requested account withdrawal",
      }),
    });
    if (!res.ok) {
      let msg = `회원 탈퇴 처리에 실패했습니다 (HTTP ${res.status}).`;
      try {
        const parsed = (await res.json()) as {
          error?: { message?: string };
          message?: string;
        };
        if (parsed?.error?.message) msg = parsed.error.message;
        else if (parsed?.message) msg = parsed.message;
      } catch {
        // ignore JSON parse error
      }
      return { ok: false, error: msg };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : "회원 탈퇴 요청 중 네트워크 오류가 발생했습니다.",
    };
  }
}

/**
 * Wraps `fetch` for all `/bff/v1/*` requests:
 * - Always sends `credentials: "same-origin"` and `cache: "no-store"`.
 * - Always strips any `Authorization` header defensively.
 * - Sets `X-Workspace-ID`.
 * - Attaches `X-CSRF-Token` on state-changing HTTP methods.
 */
function resolveSafeFetch(fetchImpl?: typeof fetch): typeof fetch {
  if (!fetchImpl || fetchImpl === globalThis.fetch) {
    return globalThis.fetch.bind(globalThis);
  }
  return fetchImpl;
}

export function createHostedBffFetch(options: {
  workspaceId: string;
  csrfToken: string;
  fetchImpl?: typeof fetch;
}): typeof fetch {
  const baseFetch = resolveSafeFetch(options.fetchImpl);

  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method || "GET").trim().toUpperCase();
    const headers = new Headers(init?.headers);
    headers.delete("authorization");
    headers.set("X-Workspace-ID", options.workspaceId);
    if (STATE_CHANGING_METHODS.has(method)) {
      headers.set("X-CSRF-Token", options.csrfToken);
    }

    return baseFetch(input, {
      ...init,
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers,
    });
  }) as typeof fetch;
}

export function createHostedEventReviewTransport(
  session: HostedBackendSession,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch
): FetchEventReviewHttpTransport {
  const bffFetch = createHostedBffFetch({
    workspaceId: session.workspace_id,
    csrfToken,
    fetchImpl,
  });
  return new FetchEventReviewHttpTransport({
    baseUrl: "/bff",
    fetchImpl: bffFetch,
    defaultHeaders: {
      "X-Workspace-ID": session.workspace_id,
    },
  });
}

export function createHostedClaimReviewTransport(
  session: HostedBackendSession,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch
): FetchClaimReviewHttpTransport {
  const bffFetch = createHostedBffFetch({
    workspaceId: session.workspace_id,
    csrfToken,
    fetchImpl,
  });
  return new FetchClaimReviewHttpTransport({
    baseUrl: "/bff",
    workspaceId: session.workspace_id,
    fetchImpl: bffFetch,
  });
}

export function createHostedMemoryOpsTransport(
  session: HostedBackendSession,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch
): FetchMemoryOpsHttpTransport {
  const bffFetch = createHostedBffFetch({
    workspaceId: session.workspace_id,
    csrfToken,
    fetchImpl,
  });
  return new FetchMemoryOpsHttpTransport({
    baseUrl: "/bff",
    workspaceId: session.workspace_id,
    fetchImpl: bffFetch,
  });
}

export class SameOriginBffSyncRunTransport implements SyntheticHttpTransport {
  private readonly bffFetch: typeof fetch;
  private readonly basePathPrefix: string;

  constructor(options: {
    workspaceId: string;
    csrfToken: string;
    fetchImpl?: typeof fetch;
    basePathPrefix?: string;
  }) {
    this.bffFetch = createHostedBffFetch({
      workspaceId: options.workspaceId,
      csrfToken: options.csrfToken,
      fetchImpl: options.fetchImpl,
    });
    this.basePathPrefix = (options.basePathPrefix ?? "/bff").replace(/\/+$/, "");
  }

  public async send(
    request: SyntheticHttpRequest
  ): Promise<SyntheticHttpResponse> {
    const targetPath = request.path.startsWith(this.basePathPrefix)
      ? request.path
      : `${this.basePathPrefix}${request.path}`;
    const res = await this.bffFetch(targetPath, {
      method: request.method,
      headers: request.headers,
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

function buildHostedNetworkFault(message: string): UnconfirmedFaultViewModel {
  return {
    kind: "network_error",
    title: "Hosted BFF 백엔드 통신 오류",
    message,
    serverConfirmed: false,
    actionGuidance:
      "세션은 유지됩니다. 잠시 후 읽기 전용 상태 새로고침으로 확인하세요.",
  };
}

export class HostedImportServiceAdapter implements ImportServiceAdapter {
  private session: HostedBackendSession;
  private readonly csrfToken: string;
  private readonly rawFetch: typeof fetch;
  private readonly bffFetch: typeof fetch;
  private readonly syncClient: ContractSyncRunClient;
  private readonly onSignedOut?: () => void;
  private repositories: PublicRepositoryOption[];
  private selectedRepoId: string | null;
  private connected: boolean;
  private signedIn: boolean;
  private readonly runRepoByRunId = new Map<string, PublicRepositoryOption>();

  constructor(
    session: HostedBackendSession,
    csrfToken: string,
    options?: {
      fetchImpl?: typeof fetch;
      onSignedOut?: () => void;
    }
  ) {
    this.session = session;
    this.csrfToken = csrfToken;
    this.rawFetch = resolveSafeFetch(options?.fetchImpl);
    this.onSignedOut = options?.onSignedOut;
    this.bffFetch = createHostedBffFetch({
      workspaceId: session.workspace_id,
      csrfToken,
      fetchImpl: this.rawFetch,
    });
    this.syncClient = new ContractSyncRunClient({
      transport: new SameOriginBffSyncRunTransport({
        workspaceId: session.workspace_id,
        csrfToken,
        fetchImpl: this.rawFetch,
      }),
      initialAuthScope: `${session.user_id}:${session.workspace_id}`,
    });
    this.repositories = session.resources.map(mapBootstrapResourceToPublicOption);
    this.selectedRepoId =
      session.default_source_resource_id ??
      this.repositories[0]?.repoId ??
      null;
    this.connected = Boolean(session.connected_account_id);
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
        syntheticUserId: this.session.user_id,
        displayName: this.session.user_display_name,
        email: this.session.user_email,
      },
      sessionNote: `${this.session.workspace_name} 워크스페이스에 로그인되어 있습니다.`,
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
      accountHandle: `@${this.session.github_login}`,
      connectionRef: this.session.connected_account_id,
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
    const res = await this.bffFetch("/bff/v1/source-resources", {
      method: "GET",
      headers: {
        Accept: "application/json",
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
      this.session.resources.map((r) => [r.source_resource_id, r])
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
    skipRecoverLatestRun?: boolean;
  }): Promise<AdapterResult<BootstrapPayload>> {
    try {
      await this.refreshSourceResourcesFromApi();
    } catch {
      // Keep initial session resources if list refresh temporarily fails
    }

    const targetRepo = this.findRepo(
      options?.selectedRepoId ?? this.selectedRepoId
    );
    this.selectedRepoId = targetRepo?.repoId ?? null;

    let latestRun: ImportRunViewModel | null = null;
    if (
      !options?.skipRecoverLatestRun &&
      this.signedIn &&
      this.connected &&
      targetRepo
    ) {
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
    try {
      await logoutHostedSession(this.csrfToken, this.rawFetch);
    } catch {
      // Always transition local UI state to signed-out
    }
    this.signedIn = false;
    this.syncClient.clearAllCachesAndPendingKeys();
    this.onSignedOut?.();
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
      const auth = await fetchHostedAuthSession(this.rawFetch);
      if (auth.authenticated && auth.session) {
        this.session = auth.session;
        this.connected = Boolean(auth.session.connected_account_id);
        await this.refreshSourceResourcesFromApi();
      }
      return {
        ok: true,
        data: {
          serviceAuth: this.buildServiceAuth(),
          githubConnection: this.buildGitHubConnection(),
          repositories: [...this.repositories],
        },
      };
    } catch (err) {
      const fault = buildHostedNetworkFault(
        err instanceof Error ? err.message : "GitHub 연결 상태 조회에 실패했습니다."
      );
      return { ok: false, kind: fault.kind, fault };
    }
  }

  public async disconnectGitHub(): Promise<
    AdapterResult<ConnectionSyncPayload>
  > {
    if (this.session.connected_account_id) {
      try {
        await this.bffFetch(
          `/bff/v1/source-accounts/${encodeURIComponent(this.session.connected_account_id)}/disconnect`,
          {
            method: "POST",
          }
        );
      } catch {
        // Proceed with local disconnect notice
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
      const fault = buildHostedNetworkFault("활성 저장소 컨텍스트가 없습니다.");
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
      const fault = buildHostedNetworkFault("선택된 저장소를 찾을 수 없습니다.");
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
            ? `Hosted BFF를 통해 저장소(${repo.fullName})의 최신 SyncRun 상태를 복구했습니다.`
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
      const fault = buildHostedNetworkFault("재시도할 저장소 컨텍스트가 없습니다.");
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
      const res = await this.bffFetch(
        `/bff/v1/sync-runs/${encodeURIComponent(runId)}/abandon`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: "{}",
        }
      );
      if (!res.ok) {
        let msg = `이전 실패 실행 해제에 실패했습니다 (HTTP ${res.status}).`;
        try {
          const parsed = (await res.json()) as {
            error?: { message?: string };
          };
          if (parsed?.error?.message) msg = parsed.error.message;
        } catch {
          // ignore parse errors
        }
        return { ok: false, error: msg };
      }
      this.syncClient.clearPendingKeys();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "이전 실패 실행 해제 요청 중 네트워크 오류가 발생했습니다.",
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

export { mapBootstrapResourcesToMemoryOpsRepos };
