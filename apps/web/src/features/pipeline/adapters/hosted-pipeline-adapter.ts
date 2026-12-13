import {
  deleteAiConnectionConfig,
  fetchAiConnectionStatus,
  saveAiConnectionConfig,
} from "@/adapters/ai-connection-client";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import type { EventReviewAdapter } from "@/adapters/event-review-adapter";
import {
  createHostedClaimReviewTransport,
  createHostedEventReviewTransport,
  fetchHostedAuthSession,
  HostedAuthUnavailableError,
  HostedImportServiceAdapter,
  logoutHostedSession,
  type HostedBackendSession,
} from "@/adapters/hosted-bff-client";
import type { ImportServiceAdapter } from "@/adapters/import-service-adapter";
import {
  createLiveClaimReviewTransport,
  createLiveEventReviewTransport,
  fetchLocalDevBootstrap,
  LiveImportServiceAdapter,
  mapBootstrapResourceToPublicOption,
  type LocalDevBootstrapResponse,
} from "@/adapters/live-runtime-client";
import {
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import type { ClaimDetailResponse, ClaimSummaryItem } from "@/domain/claim-review-models";
import type { WorkEventSummaryItem } from "@/domain/event-review-models";
import type { PublicRepositoryOption } from "@/domain/view-models";
import {
  createDefaultAnalysisLogs,
  createIdleAnalysisState,
  createNewPipelineProject,
  renderCareerMemoryJson,
  renderCareerMemoryMarkdown,
} from "../engine";
import {
  mapAiStatusToLlmConfig,
  type AnalysisStageLog,
  type AuthAccount,
  type EphemeralEvidenceView,
  type ExportFileFormat,
  type ExportPolicyMode,
  type ExportReceipt,
  type GitHubConnectionState,
  type LlmConnectionConfig,
  type LockedRepository,
  type PipelineProject,
  type PipelineStepId,
  type ProposalAnchorType,
  type ProposalItem,
  type ProposalVerificationLevel,
  type RepositoryCandidate,
} from "../types";
import type {
  AnalysisExecutionOptions,
  AnalysisExecutionResult,
  PipelineAdapter,
  RuntimeHydrationResult,
  Step1AuthResult,
} from "./pipeline-adapter";

/**
 * Production Hosted BFF (`NEXT_PUBLIC_API_MODE=hosted`) & Live PG18 (`live`) Adapter.
 *
 * Security invariants (N-09, N-10):
 * - STRICTLY ZERO `localStorage`, `sessionStorage`, or `document.cookie` writes.
 * - Auto-Resume derives exact project step purely from real backend DB state:
 *   `/auth/session`, `/auth/ai-config`, `/bff/v1/source-resources`, `/bff/v1/work-events`,
 *   `/bff/v1/claims`, `/bff/v1/exports`.
 * - Preserves `503 AUTH_VERIFICATION_UNAVAILABLE` without auto-POSTing.
 */

function toInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "CM";
  return cleaned.slice(0, 2).toUpperCase();
}

function mapRepoOptionToCandidate(repo: PublicRepositoryOption): RepositoryCandidate {
  const [owner = "", ...rest] = repo.fullName.split("/");
  const name = rest.join("/") || repo.fullName;
  return {
    repoId: repo.repoId,
    fullName: repo.fullName,
    owner,
    name,
    visibility: repo.visibility === "public" ? "public" : "private",
    defaultBranch: repo.defaultBranch || "main",
    primaryLanguage: repo.primaryLanguage || "Code",
    description: repo.description || "공개 GitHub 저장소",
    lastPushedAt: repo.lastPushedAt,
    estimatedCommits: repo.estimatedCommitsNullable ?? null,
    estimatedPullRequests: repo.estimatedPullRequestsNullable ?? null,
    countSource: repo.countSource ?? "UNKNOWN",
    canonicalUrl: `https://github.com/${repo.fullName}`,
    latestSyncRunId: repo.latestSyncRunId,
    latestImportReady: repo.latestImportReady,
  };
}

function mapAnchorType(raw: string): ProposalAnchorType {
  if (raw === "DIRECT_COMMIT") return "DIRECT_COMMIT";
  if (raw === "USER_COMPOSITE") return "USER_COMPOSITE";
  return "PR";
}

function mapVerification(raw: string): ProposalVerificationLevel {
  if (
    raw === "SOURCE_VERIFIED" ||
    raw === "USER_CONFIRMED" ||
    raw === "MIXED" ||
    raw === "UNVERIFIED"
  ) {
    return raw;
  }
  return "UNVERIFIED";
}

function formatPeriod(start?: string | null, end?: string | null): string {
  const fmt = (iso?: string | null) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  };
  const s = fmt(start);
  const e = fmt(end);
  if (s && e && s !== e) return `${s} — ${e}`;
  return e || s || "최근 12개월";
}

function buildProposalFromBackend(
  event: WorkEventSummaryItem,
  claim: ClaimSummaryItem | ClaimDetailResponse | null
): ProposalItem {
  const meta = event.activity_summary ?? null;
  const anchorType = mapAnchorType(event.anchor_mode);
  const anchorRef = meta?.pr_number
    ? `PR #${meta.pr_number}`
    : anchorType === "DIRECT_COMMIT"
      ? event.direct_commit_badge?.abbreviated_sha
        ? `commit ${event.direct_commit_badge.abbreviated_sha}`
        : "Direct Commit"
      : event.event_id.slice(0, 12);
  const detailAtoms =
    claim && "atoms" in claim && Array.isArray(claim.atoms)
      ? claim.atoms.map((a) => ({
          atomId: a.atom_id,
          atomType: (a.atom_type as ProposalItem["atoms"][number]["atomType"]) ?? "ACTION",
          text: a.atom_text,
          status: a.status,
          blockReason: a.block_reason ?? null,
          contentUnitId: null,
          sourceRef: anchorRef,
        }))
      : [];

  const claimText =
    claim?.claim_text?.trim() ||
    event.outcome?.trim() ||
    event.action?.trim() ||
    meta?.summary_line?.trim() ||
    event.title;

  const status: ProposalItem["status"] =
    claim?.status === "APPROVED"
      ? "confirmed"
      : event.status === "REJECTED" || claim?.status === "REJECTED"
        ? "excluded"
        : "pending";

  return {
    id: claim?.claim_id ?? `prop_${event.event_id}`,
    eventId: event.event_id,
    claimId: claim?.claim_id ?? null,
    eventVersion: event.version,
    claimVersion: claim?.version ?? 1,
    title: event.title,
    anchorType,
    anchorRef,
    periodLabel: formatPeriod(event.occurred_start_at, event.occurred_end_at),
    contextRefs: event.context_count > 0 ? [`Context ${event.context_count}건`] : [],
    summaryLine:
      meta?.summary_line ??
      `${anchorRef} · 활동 근거 ${event.evidence_count}건`,
    claimText,
    originalClaimText: claimText,
    editHistory: [],
    userEdited: event.created_by === "USER",
    status,
    verification: claim
      ? mapVerification(claim.computed_verification)
      : "USER_CONFIRMED",
    atoms: detailAtoms,
    supportGraphEpoch: claim?.support_graph_epoch ?? 1,
    primaryContentUnitId: null,
    sourceUrl: meta?.html_url ?? null,
    tags: (meta?.labels ?? []).slice(0, 3),
    category: anchorType === "PR" ? "Pull Request 기여" : "커밋 기여",
  };
}

export class HostedPipelineAdapter implements PipelineAdapter {
  public readonly mode: "hosted" | "live";
  private readonly fetchImpl: typeof fetch;
  private csrfToken: string | null = null;
  private workspaceId: string | null = null;
  private hostedSession: HostedBackendSession | null = null;
  private liveBootstrap: LocalDevBootstrapResponse | null = null;
  private importAdapter: ImportServiceAdapter | null = null;
  private eventAdapter: EventReviewAdapter | null = null;
  private claimAdapter: ClaimReviewAdapter | null = null;

  constructor(options: { mode: "hosted" | "live"; fetchImpl?: typeof fetch }) {
    this.mode = options.mode;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async hydrate(): Promise<RuntimeHydrationResult> {
    if (this.mode === "hosted") {
      return this.hydrateHosted();
    }
    return this.hydrateLive();
  }

  private async hydrateHosted(): Promise<RuntimeHydrationResult> {
    let authRes;
    try {
      authRes = await fetchHostedAuthSession(this.fetchImpl);
    } catch (err) {
      if (err instanceof HostedAuthUnavailableError) {
        return {
          authStatus: "auth_unavailable_503",
          authError: err.message,
          csrfToken: null,
          account: null,
          github: {
            status: "disconnected",
            accountHandle: null,
            scopeSummary: "인증 서버 일시 점검 중(503). 기존 세션은 보존됩니다.",
            connectedAt: null,
          },
          llm: {
            configured: false,
            provider: null,
            model: null,
            keyHint: null,
            consentAcknowledged: false,
            verifiedAt: null,
            latencyMs: null,
            presets: DEFAULT_AI_PROVIDER_PRESETS,
          },
          repositories: [],
          projects: [createNewPipelineProject({ id: "proj_primary", initialStep: 1 })],
          activeProjectId: "proj_primary",
        };
      }
      return {
        authStatus: "unauthenticated",
        authError:
          err instanceof Error
            ? err.message
            : "로그인 세션을 확인하지 못했습니다.",
        csrfToken: null,
        account: null,
        github: {
          status: "disconnected",
          accountHandle: null,
          scopeSummary: "GitHub OAuth 로그인 후 공개 저장소를 연결합니다.",
          connectedAt: null,
        },
        llm: {
          configured: false,
          provider: null,
          model: null,
          keyHint: null,
          consentAcknowledged: false,
          verifiedAt: null,
          latencyMs: null,
          presets: DEFAULT_AI_PROVIDER_PRESETS,
        },
        repositories: [],
        projects: [createNewPipelineProject({ id: "proj_primary", initialStep: 1 })],
        activeProjectId: "proj_primary",
      };
    }

    if (!authRes.authenticated || !authRes.session || !authRes.csrf_token) {
      return {
        authStatus: "unauthenticated",
        csrfToken: null,
        account: null,
        github: {
          status: "disconnected",
          accountHandle: null,
          scopeSummary:
            "공개 저장소 활동만 읽기 전용으로 확인하며 코드 원문은 저장하지 않습니다.",
          connectedAt: null,
        },
        llm: {
          configured: false,
          provider: null,
          model: null,
          keyHint: null,
          consentAcknowledged: false,
          verifiedAt: null,
          latencyMs: null,
          presets: DEFAULT_AI_PROVIDER_PRESETS,
        },
        repositories: [],
        projects: [createNewPipelineProject({ id: "proj_primary", initialStep: 1 })],
        activeProjectId: "proj_primary",
      };
    }

    this.hostedSession = authRes.session;
    this.csrfToken = authRes.csrf_token;
    this.workspaceId = authRes.session.workspace_id;

    this.importAdapter = new HostedImportServiceAdapter(
      authRes.session,
      authRes.csrf_token,
      { fetchImpl: this.fetchImpl }
    );
    this.eventAdapter = createHostedEventReviewTransport(
      authRes.session,
      authRes.csrf_token,
      this.fetchImpl
    );
    this.claimAdapter = createHostedClaimReviewTransport(
      authRes.session,
      authRes.csrf_token,
      this.fetchImpl
    );

    const account: AuthAccount = {
      userId: authRes.session.user_id,
      displayName: authRes.session.user_display_name,
      email: authRes.session.user_email,
      avatarInitials: toInitials(authRes.session.user_display_name),
      workspaceId: authRes.session.workspace_id,
      workspaceName: authRes.session.workspace_name,
    };

    const github: GitHubConnectionState = {
      status: authRes.session.connected_account_id ? "connected" : "disconnected",
      accountHandle: authRes.session.github_login
        ? `@${authRes.session.github_login}`
        : null,
      scopeSummary:
        "선택한 공개 저장소의 최근 12개월 활동만 읽기 전용으로 불러옵니다.",
      connectedAt: authRes.session.connected_account_id
        ? new Date().toISOString()
        : null,
    };

    const repositories = authRes.session.resources
      .filter((r) => r.status !== "DELETED")
      .map((r) => mapRepoOptionToCandidate(mapBootstrapResourceToPublicOption(r)));

    const [aiStatus, projects] = await Promise.all([
      fetchAiConnectionStatus({ fetchImpl: this.fetchImpl }),
      this.reconstructProjectsFromServer(repositories),
    ]);
    const llm = mapAiStatusToLlmConfig(aiStatus);

    return {
      authStatus: "authenticated",
      csrfToken: authRes.csrf_token,
      account,
      github,
      llm,
      repositories,
      projects,
      activeProjectId: projects[0]?.id ?? null,
    };
  }

  private async hydrateLive(): Promise<RuntimeHydrationResult> {
    const bootstrap = await fetchLocalDevBootstrap(this.fetchImpl);
    this.liveBootstrap = bootstrap;
    this.workspaceId = bootstrap.workspace_id;
    this.importAdapter = new LiveImportServiceAdapter(bootstrap, {
      fetchImpl: this.fetchImpl,
    });
    this.eventAdapter = createLiveEventReviewTransport(bootstrap, this.fetchImpl);
    this.claimAdapter = createLiveClaimReviewTransport(bootstrap, this.fetchImpl);

    const account: AuthAccount = {
      userId: bootstrap.user_id,
      displayName: bootstrap.user_display_name,
      email: bootstrap.user_email,
      avatarInitials: toInitials(bootstrap.user_display_name),
      workspaceId: bootstrap.workspace_id,
      workspaceName: bootstrap.workspace_name,
    };
    const github: GitHubConnectionState = {
      status: bootstrap.connected_account_id ? "connected" : "disconnected",
      accountHandle: `@${bootstrap.github_login}`,
      scopeSummary: "로컬 PG18 런타임 연결 (공개 저장소 읽기 전용)",
      connectedAt: new Date().toISOString(),
    };
    const repositories = bootstrap.resources
      .filter((r) => r.status !== "DELETED")
      .map((r) => mapRepoOptionToCandidate(mapBootstrapResourceToPublicOption(r)));

    const [aiStatus, projects] = await Promise.all([
      fetchAiConnectionStatus({ fetchImpl: this.fetchImpl }),
      this.reconstructProjectsFromServer(repositories),
    ]);
    const llm = mapAiStatusToLlmConfig(aiStatus);

    return {
      authStatus: "authenticated",
      csrfToken: null,
      account,
      github,
      llm,
      repositories,
      projects,
      activeProjectId: projects[0]?.id ?? null,
    };
  }

  /**
   * Auto-Resume from live backend DB state (Zero Web Storage).
   * Runs workspace claims + per-repo events in a single parallel batch for fast TTI.
   */
  private async reconstructProjectsFromServer(
    repositories: RepositoryCandidate[]
  ): Promise<PipelineProject[]> {
    const importedRepos = repositories
      .filter((r) => r.latestImportReady)
      .slice(0, 6);
    if (importedRepos.length === 0 || !this.eventAdapter || !this.claimAdapter) {
      return [createNewPipelineProject({ id: "proj_primary", initialStep: 1 })];
    }

    const [claimsRes, ...eventResponses] = await Promise.all([
      this.claimAdapter.listClaims({ limit: 100 }),
      ...importedRepos.map((repo) =>
        this.eventAdapter!.listWorkEvents({
          source_resource_id: repo.repoId,
          status: "ALL",
          limit: 50,
        })
      ),
    ]);

    const claimsByEvent = new Map<string, ClaimSummaryItem>();
    if (claimsRes.ok) {
      for (const c of claimsRes.data.items) {
        if (!claimsByEvent.has(c.event_id) || c.status === "APPROVED") {
          claimsByEvent.set(c.event_id, c);
        }
      }
    }

    const projects: PipelineProject[] = importedRepos.map((repo, idx) => {
      const eventsRes = eventResponses[idx];
      const events = eventsRes?.ok ? eventsRes.data.items : [];
      const proposals = events.map((ev) =>
        buildProposalFromBackend(ev, claimsByEvent.get(ev.event_id) ?? null)
      );
      const anyApproved = proposals.some((p) => p.status === "confirmed");
      const currentStep: PipelineStepId =
        proposals.length === 0 ? 1 : anyApproved ? 3 : 2;

      const now = new Date().toISOString();
      return {
        id: `proj_${repo.repoId}`,
        title: repo.fullName,
        createdAt: repo.lastPushedAt ?? now,
        updatedAt: now,
        currentStep,
        viewingStep: currentStep,
        highestCompletedStep: anyApproved ? 3 : proposals.length > 0 ? 1 : 0,
        lockedRepository: {
          repoId: repo.repoId,
          fullName: repo.fullName,
          owner: repo.owner,
          name: repo.name,
          defaultBranch: repo.defaultBranch,
          primaryLanguage: repo.primaryLanguage,
          canonicalUrl: repo.canonicalUrl,
          lockedAt: repo.lastPushedAt ?? now,
        },
        analysis: {
          ...createIdleAnalysisState(),
          phase: proposals.length > 0 ? "succeeded" : "idle",
          syncRunId: repo.latestSyncRunId ?? null,
          processingStatus: proposals.length > 0 ? "COMPLETED" : "PENDING",
          percent: proposals.length > 0 ? 100 : 0,
          importedEventCount: proposals.length,
          generatedProposalCount: proposals.length,
        },
        proposals,
        selectedProposalIds: [],
        finalizedAt: anyApproved ? now : null,
        finalHeadline: `${repo.fullName} 주요 기술 성과`,
        finalSummary: `${repo.fullName} 공개 저장소 활동을 근거 기반으로 정리한 Career Memory입니다.`,
        finalFormat: "resume",
        showCitations: true,
        exportReceipts: [],
      };
    });

    return projects;
  }

  public async signInAndConnectGitHub(): Promise<Step1AuthResult> {
    const hydrated = await this.hydrate();
    if (!hydrated.account) {
      throw new Error("인증 세션이 확인되지 않았습니다.");
    }
    return {
      ok: true,
      account: hydrated.account,
      github: hydrated.github,
      repositories: hydrated.repositories,
      csrfToken: hydrated.csrfToken,
    };
  }

  public async signOut(csrfToken: string | null): Promise<void> {
    if (this.mode === "hosted" && csrfToken) {
      await logoutHostedSession(csrfToken, this.fetchImpl);
    }
  }

  public async saveLlmConfig(input: {
    provider: AiProviderId;
    model: string;
    apiKey: string;
    csrfToken: string | null;
  }): Promise<SaveAiConfigResult> {
    return saveAiConnectionConfig(
      {
        provider: input.provider,
        model: input.model,
        api_key: input.apiKey,
        consent_acknowledged: true,
        verify_before_save: true,
      },
      {
        csrfToken: input.csrfToken ?? this.csrfToken,
        fetchImpl: this.fetchImpl,
      }
    );
  }

  public async disconnectLlmConfig(
    csrfToken: string | null
  ): Promise<LlmConnectionConfig> {
    const res = await deleteAiConnectionConfig({
      csrfToken: csrfToken ?? this.csrfToken,
      fetchImpl: this.fetchImpl,
    });
    if (res.ok) {
      return mapAiStatusToLlmConfig(res);
    }
    return {
      configured: false,
      provider: null,
      model: null,
      keyHint: null,
      consentAcknowledged: false,
      verifiedAt: null,
      latencyMs: null,
      presets: DEFAULT_AI_PROVIDER_PRESETS,
    };
  }

  public async refreshRepositories(): Promise<RepositoryCandidate[]> {
    if (!this.importAdapter) return [];
    const boot = await this.importAdapter.bootstrapSession();
    return boot.ok ? boot.data.repositories.map(mapRepoOptionToCandidate) : [];
  }

  public async runRepositoryAnalysis(
    options: AnalysisExecutionOptions
  ): Promise<AnalysisExecutionResult> {
    if (!this.importAdapter || !this.eventAdapter || !this.claimAdapter) {
      return {
        ok: false,
        phase: "failed",
        syncRunId: null,
        proposals: [],
        errorCode: "ADAPTER_NOT_READY",
        errorMessage: "백엔드 세션이 초기화되지 않았습니다.",
        retryable: true,
      };
    }

    const logs: AnalysisStageLog[] = createDefaultAnalysisLogs();
    const markLog = (
      index: number,
      status: AnalysisStageLog["status"],
      detail?: string
    ) => {
      const now = new Date().toISOString();
      logs[index] = {
        ...logs[index],
        status,
        detail: detail ?? logs[index].detail,
        timestamp: now,
      };
      return [...logs];
    };

    options.onProgress({
      percent: 15,
      currentMessage: `${options.repository.fullName} 스냅샷 가져오기를 시작하고 있습니다...`,
      logs: markLog(0, "running"),
    });

    const startRes = await this.importAdapter.startInitialImport({
      repoId: options.repository.repoId,
    });
    if (!startRes.ok) {
      return {
        ok: false,
        phase: "failed",
        syncRunId: null,
        proposals: [],
        logs: markLog(0, "failed", startRes.fault.message),
        errorCode: startRes.kind.toUpperCase(),
        errorMessage: startRes.fault.message,
        retryable: true,
      };
    }

    let activeRun = startRes.data.run;
    for (let pollCount = 0; pollCount < 45; pollCount++) {
      if (options.signal?.aborted) {
        return {
          ok: false,
          phase: "failed",
          syncRunId: activeRun.runId,
          proposals: [],
          errorCode: "CANCELLED",
          errorMessage: "분석이 취소되었습니다.",
          retryable: true,
        };
      }
      if (activeRun.status !== "running") {
        break;
      }
      const snap = await this.importAdapter.getImportRunProgress?.(activeRun.runId);
      const pct = Math.max(
        20,
        Math.min(60, Math.round((snap?.overallPercent ?? 35) * 0.6))
      );
      options.onProgress({
        syncRunId: activeRun.runId,
        percent: pct,
        currentMessage:
          snap?.currentStage ?? "GitHub 공개 PR · 커밋 스냅샷을 수집 중입니다...",
        logs: markLog(0, "running"),
      });
      await new Promise((r) => window.setTimeout(r, 900));
      const polled = await this.importAdapter.pollImportRun(activeRun.runId);
      if (polled.ok) {
        activeRun = polled.data.run;
      }
    }

    if (
      activeRun.status === "failed" ||
      activeRun.status === "canceled" ||
      activeRun.status === "permission_revoked"
    ) {
      const isRateLimited = activeRun.limitDetail?.kind === "rate_limited";
      const errMsg =
        activeRun.error?.message ??
        activeRun.limitDetail?.explanation ??
        "저장소 스냅샷 수집이 완료되지 않았습니다.";
      return {
        ok: false,
        phase: isRateLimited ? "rate_limited" : "failed",
        syncRunId: activeRun.runId,
        proposals: [],
        logs: markLog(0, "failed", errMsg),
        errorCode: activeRun.error?.code ?? "IMPORT_FAILED",
        errorMessage: errMsg,
        retryable: activeRun.retryPolicy.allowed,
      };
    }

    options.onProgress({
      syncRunId: activeRun.runId,
      percent: 65,
      currentMessage: "작업 단위(Work Event) 목록을 불러오고 있습니다...",
      logs: markLog(1, "running"),
    });
    markLog(0, "completed");

    const eventsRes = await this.eventAdapter.listWorkEvents({
      source_resource_id: options.repository.repoId,
      status: "ALL",
      limit: 50,
    });
    const events = eventsRes.ok ? eventsRes.data.items : [];
    markLog(1, "completed", `${events.length}건의 작업 이벤트를 식별했습니다.`);

    options.onProgress({
      percent: 78,
      currentMessage: "핵심 기여 사실 확인 및 AI 성과 문장 초안 생성 중...",
      logs: markLog(3, "running"),
    });
    markLog(2, "completed");

    // Generate claims sequentially for top events (keeping timeout budget safe)
    const claimsByEvent = new Map<string, ClaimDetailResponse | ClaimSummaryItem>();
    const existingClaimsRes = await this.claimAdapter.listClaims({ limit: 100 });
    if (existingClaimsRes.ok) {
      for (const c of existingClaimsRes.data.items) {
        if (!claimsByEvent.has(c.event_id)) {
          claimsByEvent.set(c.event_id, c);
        }
      }
    }

    const targetsToGenerate = events
      .filter((e) => e.status !== "REJECTED" && !claimsByEvent.has(e.event_id))
      .slice(0, 8);

    for (const ev of targetsToGenerate) {
      if (ev.status === "CANDIDATE") {
        await this.eventAdapter.confirmWorkEvent({
          event_id: ev.event_id,
          expected_version: ev.version,
        });
      }
      const genRes = await this.claimAdapter.generateClaims({
        confirmed_event_id: ev.event_id,
      });
      if (genRes.ok && genRes.data.claims.length > 0) {
        claimsByEvent.set(ev.event_id, genRes.data.claims[0]);
      }
    }

    markLog(3, "completed");
    markLog(4, "completed");

    const proposals = events.map((ev) =>
      buildProposalFromBackend(ev, claimsByEvent.get(ev.event_id) ?? null)
    );

    return {
      ok: true,
      phase:
        activeRun.status === "limit_reached"
          ? "partial_with_limit"
          : activeRun.status === "partial"
            ? "partial"
            : "succeeded",
      syncRunId: activeRun.runId,
      proposals,
      logs: [...logs],
    };
  }

  public async confirmProposals(
    proposals: ProposalItem[]
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.claimAdapter || !this.eventAdapter) return { ok: true };
    for (const prop of proposals) {
      if (!prop.claimId) continue;
      const ackUserConfirmed =
        prop.verification === "USER_CONFIRMED" || prop.verification === "MIXED";
      const res = await this.claimAdapter.approveClaim({
        claim_id: prop.claimId,
        expected_version: prop.claimVersion,
        expected_support_graph_epoch: prop.supportGraphEpoch,
        acknowledge_user_confirmed_atoms: ackUserConfirmed,
      });
      if (!res.ok) {
        return { ok: false, error: res.error.message };
      }
    }
    return { ok: true };
  }

  public async editProposal(
    proposal: ProposalItem,
    nextText: string
  ): Promise<{
    ok: boolean;
    claimVersion?: number;
    verification?: ProposalItem["verification"];
    error?: string;
  }> {
    if (!this.claimAdapter || !proposal.claimId) {
      return { ok: true };
    }
    const patchRes = await this.claimAdapter.editClaim({
      claim_id: proposal.claimId,
      expected_version: proposal.claimVersion,
      claim_text: nextText,
    });
    if (!patchRes.ok) {
      return { ok: false, error: patchRes.error.message };
    }
    const revalRes = await this.claimAdapter.revalidateClaim({
      claim_id: proposal.claimId,
      expected_version: patchRes.data.version,
    });
    if (revalRes.ok) {
      return {
        ok: true,
        claimVersion: revalRes.data.version,
        verification: mapVerification(revalRes.data.computed_verification),
      };
    }
    return {
      ok: true,
      claimVersion: patchRes.data.version,
      verification: mapVerification(patchRes.data.computed_verification),
    };
  }

  public async regenerateProposal(
    proposal: ProposalItem
  ): Promise<{
    ok: boolean;
    updated?: Partial<ProposalItem> & { claimText: string };
    error?: string;
  }> {
    if (!this.claimAdapter) return { ok: false, error: "연결되지 않음" };
    const genRes = await this.claimAdapter.generateClaims({
      confirmed_event_id: proposal.eventId,
    });
    if (!genRes.ok) {
      return { ok: false, error: genRes.error.message };
    }
    const first = genRes.data.claims[0];
    if (!first) {
      return { ok: false, error: "생성된 성과 문장이 없습니다." };
    }
    return {
      ok: true,
      updated: {
        claimId: first.claim_id,
        claimVersion: first.version,
        claimText: first.claim_text,
        verification: mapVerification(first.computed_verification),
      },
    };
  }

  public async excludeProposals(
    proposals: ProposalItem[]
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.claimAdapter) return { ok: true };
    for (const prop of proposals) {
      if (!prop.claimId) continue;
      await this.claimAdapter.rejectClaim({
        claim_id: prop.claimId,
        expected_version: prop.claimVersion,
        reason: "USER_EXCLUDED_IN_REVIEW",
      });
    }
    return { ok: true };
  }

  public async fetchEphemeralEvidence(
    proposal: ProposalItem
  ): Promise<EphemeralEvidenceView> {
    const now = new Date().toISOString();
    if (!this.claimAdapter || !this.workspaceId || !proposal.claimId) {
      return {
        proposalId: proposal.id,
        proposalTitle: proposal.title,
        contentUnitId: proposal.primaryContentUnitId ?? "metadata_only",
        resolutionStatus: "UNAVAILABLE",
        filePath: null,
        hunkHeader: null,
        lineRange: null,
        sourceUrl: proposal.sourceUrl,
        revisionHash: String(proposal.supportGraphEpoch),
        observedAt: null,
        checkedAt: now,
        excerptLines: [],
        notice:
          "이 항목은 저장소 메타데이터 요약 기반으로 생성되었습니다. GitHub 링크에서 원문을 직접 확인할 수 있습니다.",
        retryable: false,
      };
    }

    const supportsRes = await this.claimAdapter.getClaimSupports(proposal.claimId);
    const firstNode = supportsRes.ok
      ? supportsRes.data.atoms[0]?.supports[0]?.fact_supports[0] ?? null
      : null;

    if (!firstNode?.content_unit_id) {
      return {
        proposalId: proposal.id,
        proposalTitle: proposal.title,
        contentUnitId: "metadata_only",
        resolutionStatus: "UNAVAILABLE",
        filePath: null,
        hunkHeader: null,
        lineRange: null,
        sourceUrl: proposal.sourceUrl,
        revisionHash: String(proposal.supportGraphEpoch),
        observedAt: null,
        checkedAt: now,
        excerptLines: [],
        notice: "연결된 원문 스팬(Content Unit)이 없습니다.",
        retryable: false,
      };
    }

    const contentRes = await this.claimAdapter.getContentUnitContent({
      content_unit_id: firstNode.content_unit_id,
      workspace_id: this.workspaceId,
      include_context: true,
    });

    if (!contentRes.ok) {
      const status =
        contentRes.error.sourceResolution?.status ?? "UNAVAILABLE";
      return {
        proposalId: proposal.id,
        proposalTitle: proposal.title,
        contentUnitId: firstNode.content_unit_id,
        resolutionStatus:
          status === "REVISION_MISMATCH" || status === "POLICY_BLOCKED"
            ? status
            : status === "PARTIAL_WITH_LIMIT"
              ? "LIMIT"
              : "UNAVAILABLE",
        filePath: firstNode.locator?.file_path ?? null,
        hunkHeader: firstNode.locator?.hunk_header ?? null,
        lineRange: firstNode.locator?.start_line
          ? `L${firstNode.locator.start_line}–L${firstNode.locator.end_line ?? firstNode.locator.start_line}`
          : null,
        sourceUrl: firstNode.locator?.source_url ?? proposal.sourceUrl,
        revisionHash: firstNode.revision_content_hash ?? null,
        observedAt: firstNode.revision_observed_at ?? null,
        checkedAt: now,
        excerptLines: [],
        notice: contentRes.error.message,
        retryable: Boolean(contentRes.error.retryable),
      };
    }

    return {
      proposalId: proposal.id,
      proposalTitle: proposal.title,
      contentUnitId: contentRes.data.content_unit_id,
      resolutionStatus: "MATCHED",
      filePath:
        contentRes.data.context?.file_path ??
        firstNode.locator?.file_path ??
        null,
      hunkHeader:
        contentRes.data.context?.hunk_header ??
        firstNode.locator?.hunk_header ??
        null,
      lineRange: firstNode.locator?.start_line
        ? `L${firstNode.locator.start_line}–L${firstNode.locator.end_line ?? firstNode.locator.start_line}`
        : null,
      sourceUrl: firstNode.locator?.source_url ?? proposal.sourceUrl,
      revisionHash:
        contentRes.data.source_resolution.observed_revision_hash ?? null,
      observedAt: firstNode.revision_observed_at ?? null,
      checkedAt: contentRes.data.source_resolution.checked_at || now,
      excerptLines: contentRes.data.content.split("\n"),
      notice: "실시간 리비전 해시 검증에 성공했습니다. 창을 닫으면 즉시 폐기됩니다.",
      retryable: false,
    };
  }

  public async createExport(input: {
    project: PipelineProject;
    format: ExportFileFormat;
    policy: ExportPolicyMode;
  }): Promise<{ ok: boolean; receipt?: ExportReceipt; error?: string }> {
    const confirmed = input.project.proposals.filter(
      (p) => p.status === "confirmed"
    );
    const claimIds = confirmed
      .map((p) => p.claimId)
      .filter((id): id is string => Boolean(id));

    if (this.claimAdapter && claimIds.length > 0) {
      const expectedVersions: Record<string, number> = {};
      for (const p of confirmed) {
        if (p.claimId) expectedVersions[p.claimId] = p.claimVersion;
      }
      const res = await this.claimAdapter.createExport({
        format: input.format,
        claim_ids: claimIds,
        expected_claim_versions: expectedVersions,
        export_policy: input.policy,
        source_resource_id: input.project.lockedRepository?.repoId,
      });
      if (res.ok) {
        const renderedContent =
          input.format === "JSON"
            ? JSON.stringify(res.data.rendered_json ?? {}, null, 2)
            : res.data.rendered_markdown ?? renderCareerMemoryMarkdown(input.project);
        return {
          ok: true,
          receipt: {
            exportId: res.data.export_id,
            format: input.format,
            policy: input.policy,
            claimCount: res.data.manifest.claim_count,
            containsRawQuotes: false,
            createdAt: res.data.created_at,
            renderedContent,
          },
        };
      }
      return { ok: false, error: res.error.message };
    }

    return {
      ok: true,
      receipt: {
        exportId: `exp_local_${Date.now().toString(36)}`,
        format: input.format,
        policy: input.policy,
        claimCount: confirmed.length,
        containsRawQuotes: false,
        createdAt: new Date().toISOString(),
        renderedContent:
          input.format === "JSON"
            ? renderCareerMemoryJson(input.project)
            : renderCareerMemoryMarkdown(input.project),
      },
    };
  }
}
