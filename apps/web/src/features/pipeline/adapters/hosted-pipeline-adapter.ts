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
  createHostedMemoryOpsTransport,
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
  createLiveMemoryOpsTransport,
  fetchLocalDevBootstrap,
  LiveImportServiceAdapter,
  mapBootstrapResourceToPublicOption,
  type LocalDevBootstrapResponse,
} from "@/adapters/live-runtime-client";
import type { MemoryOpsAdapter } from "@/adapters/memory-ops-adapter";
import {
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import type {
  ClaimAtomDetailItem,
  ClaimDetailResponse,
  ClaimSummaryItem,
  FactSummaryItem,
  FactSupportsResponse,
} from "@/domain/claim-review-models";
import type {
  DissolveWorkEventResponse,
  MergeWorkEventsResponse,
  SplitPartitionInput,
  SplitWorkEventResponse,
  WorkEventDetailResponse,
  WorkEventSummaryItem,
} from "@/domain/event-review-models";
import type { PublicRepositoryOption } from "@/domain/view-models";
import {
  createDefaultGenerationLogs,
  createDefaultImportLogs,
  createIdleAnalysisState,
  createNewPipelineProject,
  hasUnsupportedAtoms,
  isProposalGenerated,
  renderCareerMemoryJson,
  renderCareerMemoryMarkdown,
} from "../engine";
import {
  mapAiStatusToLlmConfig,
  type AnalysisStageLog,
  type AuthAccount,
  type EphemeralEvidenceView,
  type EvidenceFactSummary,
  type ExportFileFormat,
  type ExportPolicyMode,
  type ExportReceipt,
  type GitHubConnectionState,
  type LlmConnectionConfig,
  type PipelineProject,
  type PipelineStepId,
  type ProposalAnchorType,
  type ProposalAtom,
  type ProposalClaimGenerationState,
  type ProposalItem,
  type ProposalVerificationLevel,
  type RepositoryCandidate,
} from "../types";
import type {
  AnalysisExecutionOptions,
  AnalysisExecutionResult,
  BulkProposalMutationResult,
  ClaimGenerationExecutionOptions,
  EditProposalOptions,
  EditProposalResult,
  ImportExecutionOptions,
  ImportExecutionResult,
  PipelineAdapter,
  ProposalMutationPatch,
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

function resolveSafeFetch(fetchImpl?: typeof fetch): typeof fetch {
  if (!fetchImpl || fetchImpl === globalThis.fetch) {
    return globalThis.fetch.bind(globalThis);
  }
  return fetchImpl;
}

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
  if (raw === "PR_SEGMENT") return "PR_SEGMENT";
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

function mapClaimAtoms(
  atoms: ClaimAtomDetailItem[],
  anchorRef: string
): ProposalAtom[] {
  return atoms.map((a) => ({
    atomId: a.atom_id,
    atomType: (a.atom_type as ProposalAtom["atomType"]) ?? "ACTION",
    text: a.atom_text,
    status: a.status,
    blockReason: a.block_reason ?? null,
    contentUnitId: null,
    sourceRef: anchorRef,
  }));
}

function mapClaimStatusPriority(status: string): number {
  switch (status) {
    case "APPROVED":
      return 5;
    case "SUPPORT_VALIDATED":
      return 4;
    case "DRAFT":
      return 3;
    case "DRAFT_INVALID":
      return 2;
    case "STALE":
      return 1;
    case "REJECTED":
      return 0;
    default:
      return -1;
  }
}

function shouldPreferClaim(
  candidate: ClaimSummaryItem,
  existing: ClaimSummaryItem | undefined
): boolean {
  if (candidate.status === "SUPERSEDED") return false;
  if (!existing) return true;
  const candPri = mapClaimStatusPriority(candidate.status);
  const existPri = mapClaimStatusPriority(existing.status);
  if (candPri !== existPri) return candPri > existPri;
  if (candidate.version !== existing.version) {
    return candidate.version > existing.version;
  }
  return (candidate.updated_at || "") > (existing.updated_at || "");
}

function localizeGenerationReason(code?: string | null): string {
  switch (code) {
    case "MANUAL_ONLY_BLOCKED":
    case "LIVE_LLM_HARD_OFF":
    case "AI_CONSENT_REQUIRED":
      return "LLM API 키가 연결되어 있지 않아 AI 초안을 생성하지 못했습니다. 우측 상단에서 API 키를 연결한 뒤 'AI 재생성' 또는 다시 분석을 실행해 주세요.";
    case "AI_AUTH_INVALID":
      return "연결된 LLM API 키 인증에 실패했습니다. 프로필 설정에서 키를 다시 확인해 주세요.";
    case "AI_RATE_LIMITED":
      return "LLM 공급자 요청 한도(429)에 도달했습니다. 잠시 후 개별 항목의 'AI 재생성'을 시도해 주세요.";
    case "AI_TIMEOUT":
      return "LLM 응답 시간이 초과되었습니다. 잠시 후 'AI 재생성'으로 다시 시도해 주세요.";
    case "AI_MODEL_NOT_FOUND":
      return "설정한 LLM 모델을 찾을 수 없습니다. 프로필 설정에서 사용 가능한 모델로 변경해 주세요.";
    case "AI_SCHEMA_INVALID":
    case "AI_UPSTREAM_ERROR":
      return "LLM 응답 형식 검증에 실패했습니다. 'AI 재생성'으로 다시 시도하거나 다른 모델을 선택해 주세요.";
    case "NO_ELIGIBLE_SUPPORTED_FACTS":
      return "원문에서 검증 가능한 기여 사실을 충분히 찾지 못했습니다. 'AI 재생성'으로 다시 시도하거나 원문을 확인해 주세요.";
    default:
      return code
        ? `AI 성과 문장 생성이 완료되지 않았습니다 (${code}).`
        : "AI 성과 문장 생성에 실패했습니다.";
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));

  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  });

  await Promise.all(runners);
  return results;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildProposalFromBackend(
  event: WorkEventSummaryItem,
  claim: ClaimSummaryItem | ClaimDetailResponse | null,
  genMeta?: {
    state?: ProposalClaimGenerationState;
    error?: string | null;
  }
): ProposalItem {
  const meta = event.activity_summary ?? null;
  const anchorType = mapAnchorType(event.anchor_mode);
  const anchorRef =
    anchorType === "USER_COMPOSITE"
      ? event.composite_summary?.badge_label ||
        `병합된 작업 (${event.composite_summary?.member_count ?? 2}건)`
      : meta?.pr_number
        ? anchorType === "PR_SEGMENT"
          ? `PR #${meta.pr_number} (분할)`
          : `PR #${meta.pr_number}`
        : anchorType === "DIRECT_COMMIT"
          ? event.direct_commit_badge?.abbreviated_sha
            ? `commit ${event.direct_commit_badge.abbreviated_sha}`
            : "Direct Commit"
          : event.event_id.slice(0, 12);

  let detailAtoms: ProposalAtom[] = [];
  if (claim && "atoms" in claim && Array.isArray(claim.atoms)) {
    detailAtoms = mapClaimAtoms(claim.atoms, anchorRef);
  } else if (
    claim &&
    claim.status !== "APPROVED" &&
    claim.status !== "REJECTED" &&
    (claim.unsupported_atom_count > 0 ||
      claim.stale_atom_count > 0 ||
      (!claim.approvable && claim.approval_block_reasons.length > 0))
  ) {
    // Preserve unsupported-atom guard even when reconstructed from ClaimSummaryItem (after reload)
    const reasonText =
      claim.approval_block_reasons.join(", ") || "UNSUPPORTED_ATOMS_PRESENT";
    detailAtoms = [
      {
        atomId: `summary_block_${claim.claim_id}`,
        atomType: "ACTION",
        text: "근거 재확인 또는 문구 수정이 필요한 항목이 포함되어 있습니다.",
        status: "UNSUPPORTED",
        blockReason: reasonText,
        contentUnitId: null,
        sourceRef: anchorRef,
      },
    ];
  }

  // Honest claim generation state: NEVER fabricate USER_CONFIRMED or duplicate summaryLine when claim === null!
  const hasRealClaim = Boolean(claim && claim.claim_text?.trim());
  const claimText = hasRealClaim ? claim!.claim_text.trim() : "";
  const claimGenerationState: ProposalClaimGenerationState = hasRealClaim
    ? "generated"
    : genMeta?.state ?? "not_generated";

  const status: ProposalItem["status"] =
    claim?.status === "APPROVED"
      ? "confirmed"
      : event.status === "REJECTED" || claim?.status === "REJECTED"
        ? "excluded"
        : "pending";

  const summaryLine =
    anchorType === "USER_COMPOSITE"
      ? event.composite_summary?.merge_reason?.trim() ||
        `${event.composite_summary?.member_count ?? 2}개 작업을 하나로 병합 · 근거 ${event.evidence_count}건`
      : meta?.summary_line ??
        `${anchorRef} · 활동 근거 ${event.evidence_count}건`;

  return {
    // Stable event-scoped UI ID so claimId version rotation (v1 -> v2) never breaks keys or editHistory
    id: `prop_${event.event_id}`,
    eventId: event.event_id,
    claimId: claim?.claim_id ?? null,
    eventVersion: event.version,
    claimVersion: claim?.version ?? 1,
    title: event.title,
    anchorType,
    anchorRef,
    periodLabel: formatPeriod(event.occurred_start_at, event.occurred_end_at),
    contextRefs: event.context_count > 0 ? [`Context ${event.context_count}건`] : [],
    summaryLine,
    claimText,
    originalClaimText: claimText,
    editHistory: [],
    userEdited: Boolean(claim?.supersedes_claim_id) || event.created_by === "USER",
    status,
    verification: hasRealClaim
      ? mapVerification(claim!.computed_verification)
      : "UNVERIFIED",
    atoms: detailAtoms,
    supportGraphEpoch: claim?.support_graph_epoch ?? 1,
    primaryContentUnitId: null,
    sourceUrl: meta?.html_url ?? null,
    tags: (meta?.labels ?? []).slice(0, 3),
    category:
      anchorType === "USER_COMPOSITE"
        ? "사용자 병합 작업"
        : anchorType === "PR_SEGMENT"
          ? "분할된 PR 작업"
          : anchorType === "PR"
            ? "Pull Request 기여"
            : "직접 커밋 기여",
    claimGenerationState,
    generationError: hasRealClaim ? null : (genMeta?.error ?? null),
    compositeMemberCount: event.composite_summary?.member_count ?? null,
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
  private memoryOpsAdapter: MemoryOpsAdapter | null = null;

  constructor(options: { mode: "hosted" | "live"; fetchImpl?: typeof fetch }) {
    this.mode = options.mode;
    this.fetchImpl = resolveSafeFetch(options.fetchImpl);
  }

  public async hydrate(): Promise<RuntimeHydrationResult> {
    if (this.mode === "hosted") {
      return this.hydrateHosted();
    }
    return this.hydrateLive();
  }

  private async hydrateHosted(): Promise<RuntimeHydrationResult> {
    // Parallelize independent /auth/session and /auth/ai-config on Wave 1
    const aiStatusPromise = fetchAiConnectionStatus({
      fetchImpl: this.fetchImpl,
    }).catch(() => null);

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
    this.memoryOpsAdapter = createHostedMemoryOpsTransport(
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
      aiStatusPromise,
      this.reconstructProjectsFromServer(repositories),
    ]);
    const llm: LlmConnectionConfig = aiStatus
      ? mapAiStatusToLlmConfig(aiStatus)
      : {
          configured: false,
          provider: null,
          model: null,
          keyHint: null,
          consentAcknowledged: false,
          verifiedAt: null,
          latencyMs: null,
          presets: DEFAULT_AI_PROVIDER_PRESETS,
        };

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
    this.memoryOpsAdapter = createLiveMemoryOpsTransport(bootstrap, this.fetchImpl);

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

    const projects = await this.reconstructProjectsFromServer(repositories);
    // Live local PG18 stack uses built-in local deterministic claim generator (no BFF cookie required)
    const llm: LlmConnectionConfig = {
      configured: true,
      provider: "gemini",
      model: "local-pg18-generator",
      keyHint: "local-dev",
      consentAcknowledged: true,
      verifiedAt: new Date().toISOString(),
      latencyMs: 0,
      presets: DEFAULT_AI_PROVIDER_PRESETS,
    };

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

  private async fetchAllWorkspaceClaims(maxPages = 3): Promise<{
    claimsByEvent: Map<string, ClaimSummaryItem>;
    claimIdToEventId: Map<string, string>;
  }> {
    const claimsByEvent = new Map<string, ClaimSummaryItem>();
    const claimIdToEventId = new Map<string, string>();
    if (!this.claimAdapter) return { claimsByEvent, claimIdToEventId };

    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const res = await this.claimAdapter.listClaims({
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) break;
      for (const c of res.data.items) {
        claimIdToEventId.set(c.claim_id, c.event_id);
        if (shouldPreferClaim(c, claimsByEvent.get(c.event_id))) {
          claimsByEvent.set(c.event_id, c);
        }
      }
      if (!res.data.page.has_more || !res.data.page.next_cursor) {
        break;
      }
      cursor = res.data.page.next_cursor;
    }
    return { claimsByEvent, claimIdToEventId };
  }

  /**
   * Auto-Resume from live backend DB state (Zero Web Storage).
   * Runs workspace claims + exports + per-repo events in parallel for fast TTI.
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

    const [{ claimsByEvent, claimIdToEventId }, exportsRes, ...eventResponses] =
      await Promise.all([
        this.fetchAllWorkspaceClaims(3),
        this.claimAdapter.listExports().catch(() => null),
        ...importedRepos.map((repo) =>
          this.eventAdapter!.listWorkEvents({
            source_resource_id: repo.repoId,
            status: "ALL",
            limit: 50,
          })
        ),
      ]);

    const eventIdToRepoId = new Map<string, string>();
    importedRepos.forEach((repo, idx) => {
      const eventsRes = eventResponses[idx];
      if (!eventsRes?.ok) return;
      for (const ev of eventsRes.data.items) {
        eventIdToRepoId.set(ev.event_id, repo.repoId);
      }
    });

    const receiptsByRepo = new Map<string, ExportReceipt[]>();
    if (exportsRes && exportsRes.ok) {
      for (const exp of exportsRes.data.items) {
        if (exp.status !== "READY") continue;
        let ownerRepoId: string | null = exp.source_resource_id ?? null;
        if (!ownerRepoId) {
          for (const cid of exp.claim_ids) {
            const evId = claimIdToEventId.get(cid);
            const repoId = evId ? eventIdToRepoId.get(evId) : undefined;
            if (repoId) {
              ownerRepoId = repoId;
              break;
            }
          }
        }
        if (!ownerRepoId && importedRepos.length === 1) {
          ownerRepoId = importedRepos[0].repoId;
        }
        if (!ownerRepoId) continue;

        const list = receiptsByRepo.get(ownerRepoId) ?? [];
        list.push({
          exportId: exp.export_id,
          format: exp.format,
          policy: exp.export_policy,
          claimCount: exp.claim_count ?? exp.claim_ids.length,
          containsRawQuotes: false,
          createdAt: exp.created_at,
          renderedContent: "",
        });
        receiptsByRepo.set(ownerRepoId, list.slice(0, 10));
      }
    }

    const projects: PipelineProject[] = importedRepos.map((repo, idx) => {
      const eventsRes = eventResponses[idx];
      const events = eventsRes?.ok ? eventsRes.data.items : [];
      // Only include CONFIRMED events or events that already have a Claim in Step 3 proposals
      const proposalEvents = events.filter(
        (ev) => ev.status === "CONFIRMED" || claimsByEvent.has(ev.event_id)
      );
      const proposals = proposalEvents.map((ev) =>
        buildProposalFromBackend(ev, claimsByEvent.get(ev.event_id) ?? null)
      );
      const generatedCount = proposals.filter(isProposalGenerated).length;
      const anyApproved = proposals.some(
        (p) => p.status === "confirmed" && isProposalGenerated(p)
      );
      const currentStep: PipelineStepId =
        events.length === 0
          ? 1
          : anyApproved
            ? 4
            : generatedCount > 0
              ? 3
              : 2;

      const latestClaimUpdated = events.reduce((acc, ev) => {
        const c = claimsByEvent.get(ev.event_id);
        const ts = c?.updated_at || ev.updated_at || "";
        return ts > acc ? ts : acc;
      }, repo.lastPushedAt ?? "");

      const now = latestClaimUpdated || new Date().toISOString();
      return {
        id: `proj_${repo.repoId}`,
        title: repo.fullName,
        createdAt: repo.lastPushedAt ?? now,
        updatedAt: now,
        currentStep,
        viewingStep: currentStep,
        highestCompletedStep: (anyApproved
          ? 4
          : generatedCount > 0
            ? 2
            : events.length > 0
              ? 1
              : 0) as 0 | 1 | 2 | 3 | 4,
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
          phase: events.length > 0 ? "succeeded" : "idle",
          syncRunId: repo.latestSyncRunId ?? null,
          processingStatus: events.length > 0 ? "COMPLETED" : "PENDING",
          percent: events.length > 0 ? 100 : 0,
          importedEventCount: events.length,
          generatedProposalCount: generatedCount,
        },
        workEvents: events,
        selectedWorkEventIds: [],
        proposals,
        selectedProposalIds: [],
        finalizedAt: anyApproved ? now : null,
        finalHeadline: `${repo.fullName} 주요 기술 성과`,
        finalSummary: `${repo.fullName} 공개 저장소 활동을 근거 기반으로 정리한 Career Memory입니다.`,
        finalFormat: "resume",
        showCitations: true,
        exportReceipts: receiptsByRepo.get(repo.repoId) ?? [],
      };
    });

    // Prioritize most progressed / most recently updated project for Auto-Resume
    projects.sort((a, b) => {
      if (a.currentStep !== b.currentStep) return b.currentStep - a.currentStep;
      return (b.updatedAt || "").localeCompare(a.updatedAt || "");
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

  public getMemoryOpsAdapter(): MemoryOpsAdapter | null {
    return this.memoryOpsAdapter;
  }

  public async refreshWorkEvents(repoId: string): Promise<WorkEventSummaryItem[]> {
    if (!this.eventAdapter) return [];
    const res = await this.eventAdapter.listWorkEvents({
      source_resource_id: repoId,
      status: "ALL",
      limit: 50,
    });
    return res.ok ? res.data.items : [];
  }

  public async getWorkEventDetail(
    eventId: string
  ): Promise<{ ok: boolean; detail?: WorkEventDetailResponse; error?: string }> {
    if (!this.eventAdapter) {
      return { ok: false, error: "작업 이벤트 서비스에 연결되지 않았습니다." };
    }
    const res = await this.eventAdapter.getWorkEventDetail(eventId);
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, detail: res.data };
  }

  public async confirmWorkEvents(
    events: WorkEventSummaryItem[]
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const candidates = events.filter(
      (e) => e.status === "CANDIDATE" || e.status === "STALE"
    );
    const repoId = events[0]?.source_resource_id;
    if (candidates.length === 0) {
      return {
        ok: true,
        workEvents: repoId ? await this.refreshWorkEvents(repoId) : undefined,
      };
    }
    const res = await this.eventAdapter.bulkConfirmWorkEvents({
      items: candidates.map((e) => ({
        event_id: e.event_id,
        expected_version: e.version,
      })),
    });
    const refreshed = repoId ? await this.refreshWorkEvents(repoId) : undefined;
    if (!res.ok) {
      return { ok: false, workEvents: refreshed, error: res.error.message };
    }
    if (res.data.failed_count > 0 && res.data.confirmed_count === 0) {
      return {
        ok: false,
        workEvents: refreshed,
        error: "일부 작업 단위의 버전이 변경되어 확정하지 못했습니다. 목록을 새로고침했습니다.",
      };
    }
    return { ok: true, workEvents: refreshed };
  }

  public async editWorkEvent(input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.eventAdapter.editWorkEvent({
      event_id: input.event.event_id,
      expected_version: input.event.version,
      title: input.title,
      problem: input.problem,
      action: input.action,
      outcome: input.outcome,
    });
    const refreshed = await this.refreshWorkEvents(input.event.source_resource_id);
    if (!res.ok) {
      return { ok: false, workEvents: refreshed, error: res.error.message };
    }
    return { ok: true, workEvents: refreshed };
  }

  public async excludeWorkEvents(
    events: WorkEventSummaryItem[]
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const targets = events.filter((e) => e.status !== "REJECTED");
    const repoId = events[0]?.source_resource_id;
    let firstError: string | undefined;
    await runWithConcurrency(targets, 3, async (ev) => {
      const res = await this.eventAdapter!.rejectWorkEvent({
        event_id: ev.event_id,
        expected_version: ev.version,
        reason: "USER_EXCLUDED_IN_EVENT_INBOX",
      });
      if (!res.ok && !firstError) {
        firstError = res.error.message;
      }
    });
    const refreshed = repoId ? await this.refreshWorkEvents(repoId) : undefined;
    return firstError
      ? { ok: false, workEvents: refreshed, error: firstError }
      : { ok: true, workEvents: refreshed };
  }

  public async splitWorkEvent(input: {
    event: WorkEventSummaryItem;
    partitions: SplitPartitionInput[];
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: SplitWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.eventAdapter.splitWorkEvent({
      event_id: input.event.event_id,
      expected_version: input.event.version,
      partitions: input.partitions,
      reason: input.reason ?? "User split mixed-purpose event into focused scopes",
    });
    const refreshed = await this.refreshWorkEvents(input.event.source_resource_id);
    if (!res.ok) {
      return { ok: false, workEvents: refreshed, error: res.error.message };
    }
    return { ok: true, result: res.data, workEvents: refreshed };
  }

  public async mergeWorkEvents(input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: MergeWorkEventsResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    if (input.members.length < 2) {
      return {
        ok: false,
        error: "병합(USER_COMPOSITE)하려면 활성 작업 단위 2개 이상을 선택해야 합니다.",
      };
    }
    const repoId = input.members[0].source_resource_id;
    const res = await this.eventAdapter.mergeWorkEvents({
      members: input.members.map((m) => ({
        event_id: m.event_id,
        expected_version: m.version,
      })),
      title: input.title,
      reason: input.reason ?? "User merged related work events into one deliverable",
    });
    const refreshed = await this.refreshWorkEvents(repoId);
    if (!res.ok) {
      return { ok: false, workEvents: refreshed, error: res.error.message };
    }
    return { ok: true, result: res.data, workEvents: refreshed };
  }

  public async dissolveWorkEvent(input: {
    event: WorkEventSummaryItem;
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: DissolveWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.eventAdapter.dissolveWorkEvent({
      event_id: input.event.event_id,
      expected_version: input.event.version,
      reason: input.reason ?? "User dissolved USER_COMPOSITE event",
    });
    const refreshed = await this.refreshWorkEvents(input.event.source_resource_id);
    if (!res.ok) {
      return { ok: false, workEvents: refreshed, error: res.error.message };
    }
    return { ok: true, result: res.data, workEvents: refreshed };
  }

  public async listEventFacts(
    eventId: string
  ): Promise<{ ok: boolean; facts: FactSummaryItem[]; error?: string }> {
    if (!this.claimAdapter) return { ok: false, facts: [], error: "연결되지 않음" };
    const res = await this.claimAdapter.listFacts({
      event_id: eventId,
      include_superseded: false,
      limit: 50,
    });
    if (!res.ok) return { ok: false, facts: [], error: res.error.message };
    return { ok: true, facts: res.data.items };
  }

  public async extractEventFacts(
    eventId: string
  ): Promise<{ ok: boolean; facts: FactSummaryItem[]; error?: string }> {
    if (!this.claimAdapter?.extractEventFacts) {
      return { ok: false, facts: [], error: "연결되지 않음" };
    }
    await this.ensureWorkEventConfirmed(eventId);
    const res = await this.claimAdapter.extractEventFacts({ event_id: eventId });
    if (!res.ok) return { ok: false, facts: [], error: res.error.message };
    if (res.data.extraction_status !== "SUCCEEDED" && res.data.facts.length === 0) {
      return {
        ok: false,
        facts: [],
        error:
          res.data.reason_message ??
          localizeGenerationReason(res.data.reason_code),
      };
    }
    return { ok: true, facts: res.data.facts };
  }

  public async getFactSupports(
    factId: string
  ): Promise<{ ok: boolean; supports?: FactSupportsResponse; error?: string }> {
    if (!this.claimAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.claimAdapter.getFactSupports(factId);
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, supports: res.data };
  }

  public async approveFact(input: {
    fact: FactSummaryItem;
    reason?: string;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    if (!this.claimAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.claimAdapter.approveFact({
      fact_id: input.fact.fact_id,
      expected_version: input.fact.version,
      reason: input.reason ?? "User verified fact against source evidence",
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, fact: res.data.fact };
  }

  public async editFact(input: {
    fact: FactSummaryItem;
    predicate: string;
    objectText: string;
    reason?: string;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    if (!this.claimAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.claimAdapter.editFact({
      fact_id: input.fact.fact_id,
      expected_version: input.fact.version,
      predicate: input.predicate,
      object_text: input.objectText,
      reason: input.reason ?? "User refined canonical fact wording",
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, fact: res.data.fact };
  }

  public async rejectFact(input: {
    fact: FactSummaryItem;
    reason: string;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    if (!this.claimAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.claimAdapter.rejectFact({
      fact_id: input.fact.fact_id,
      expected_version: input.fact.version,
      reason: input.reason || "USER_REJECTED_IN_FACT_REVIEW",
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, fact: res.data.fact };
  }

  /**
   * Step 1: One-time snapshot import + WorkEvent discovery (Notion UC-02 -> UC-03).
   * Intentionally runs ZERO LLM calls so users can inspect, merge, split, and exclude
   * WorkEvents BEFORE spending LLM quota.
   */
  public async runRepositoryImport(
    options: ImportExecutionOptions
  ): Promise<ImportExecutionResult> {
    if (!this.importAdapter || !this.eventAdapter) {
      return {
        ok: false,
        phase: "failed",
        syncRunId: null,
        workEvents: [],
        errorCode: "ADAPTER_NOT_READY",
        errorMessage: "백엔드 세션이 초기화되지 않았습니다.",
        retryable: true,
      };
    }

    const logs: AnalysisStageLog[] = createDefaultImportLogs();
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
      stageMode: "import",
      percent: 15,
      currentMessage: `${options.repository.fullName} 12개월 공개 스냅샷 수집을 시작하고 있습니다...`,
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
        workEvents: [],
        logs: markLog(0, "failed", startRes.fault.message),
        errorCode: startRes.kind.toUpperCase(),
        errorMessage: startRes.fault.message,
        retryable: true,
      };
    }

    let activeRun = startRes.data.run;

    if (
      (activeRun.status === "failed" || activeRun.status === "canceled") &&
      activeRun.retryPolicy.allowed
    ) {
      const retryRes = await this.importAdapter.retryImportRun(activeRun.runId, {
        expectedRunVersion: activeRun.runVersion,
        mode: "new_retry",
      });
      if (retryRes.ok) {
        activeRun = retryRes.data.run;
      }
    }

    // Adaptive polling keeping request rate well below EdgeGuard 60 req/min limit (<25 req/min)
    const maxPolls = 40;
    let consecutivePollErrors = 0;
    for (let pollCount = 0; pollCount < maxPolls; pollCount++) {
      if (options.signal?.aborted) {
        return {
          ok: false,
          phase: "failed",
          syncRunId: activeRun.runId,
          workEvents: [],
          errorCode: "CANCELLED",
          errorMessage: "수집이 취소되었습니다.",
          retryable: true,
        };
      }
      if (activeRun.status !== "running") {
        break;
      }

      let snap = null;
      if (pollCount === 0 || pollCount % 2 === 0) {
        snap =
          (await this.importAdapter.getImportRunProgress?.(activeRun.runId)) ??
          null;
      }
      const pct = Math.max(
        20,
        Math.min(82, Math.round((snap?.overallPercent ?? 25 + pollCount * 3) * 0.82))
      );
      options.onProgress({
        stageMode: "import",
        syncRunId: activeRun.runId,
        percent: pct,
        currentMessage:
          snap?.currentStage ?? "GitHub 공개 PR · 커밋 스냅샷을 수집 중입니다...",
        logs: markLog(0, "running"),
      });

      const delayMs = pollCount < 3 ? 1400 : pollCount < 10 ? 2200 : 3000;
      await sleepAbortable(delayMs, options.signal);
      if (options.signal?.aborted) {
        return {
          ok: false,
          phase: "failed",
          syncRunId: activeRun.runId,
          workEvents: [],
          errorCode: "CANCELLED",
          errorMessage: "수집이 취소되었습니다.",
          retryable: true,
        };
      }

      const polled = await this.importAdapter.pollImportRun(activeRun.runId);
      if (polled.ok) {
        consecutivePollErrors = 0;
        activeRun = polled.data.run;
      } else {
        if (polled.fault.httpStatus === 429) {
          return {
            ok: false,
            phase: "rate_limited",
            syncRunId: activeRun.runId,
            workEvents: [],
            logs: markLog(0, "failed", polled.fault.message),
            errorCode: "RATE_LIMIT_EXCEEDED",
            errorMessage:
              "요청 한도(429)에 도달했습니다. 잠시 후 '다시 시도'를 눌러 진행 중인 스냅샷 결과를 이어서 확인해 주세요.",
            retryable: true,
          };
        }
        consecutivePollErrors += 1;
        if (consecutivePollErrors >= 3) {
          return {
            ok: false,
            phase: "failed",
            syncRunId: activeRun.runId,
            workEvents: [],
            logs: markLog(0, "failed", polled.fault.message),
            errorCode: polled.fault.errorCode ?? "POLL_FAILED",
            errorMessage: polled.fault.message,
            retryable: true,
          };
        }
      }
    }

    if (activeRun.status === "running") {
      return {
        ok: false,
        phase: "failed",
        syncRunId: activeRun.runId,
        workEvents: [],
        logs: markLog(0, "failed", "백그라운드 스냅샷 수집이 계속 진행 중입니다."),
        errorCode: "IMPORT_TIMEOUT",
        errorMessage:
          "저장소 스냅샷 수집이 백그라운드에서 계속 진행 중입니다. 잠시 후 '다시 시도'를 누르면 완료된 데이터를 바로 불러옵니다.",
        retryable: true,
      };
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
        workEvents: [],
        logs: markLog(0, "failed", errMsg),
        errorCode: activeRun.error?.code ?? "IMPORT_FAILED",
        errorMessage: errMsg,
        retryable: activeRun.retryPolicy.allowed,
      };
    }

    markLog(0, "completed", "공개 PR · 커밋 스냅샷 수집을 완료했습니다.");
    options.onProgress({
      stageMode: "import",
      syncRunId: activeRun.runId,
      percent: 88,
      currentMessage: "작업 단위(Work Event) 목록을 불러오고 있습니다...",
      logs: markLog(1, "running"),
    });

    const eventsRes = await this.eventAdapter.listWorkEvents({
      source_resource_id: options.repository.repoId,
      status: "ALL",
      limit: 50,
    });
    if (!eventsRes.ok) {
      return {
        ok: false,
        phase: eventsRes.error.httpStatus === 429 ? "rate_limited" : "failed",
        syncRunId: activeRun.runId,
        workEvents: [],
        logs: markLog(1, "failed", eventsRes.error.message),
        errorCode: eventsRes.error.code,
        errorMessage: eventsRes.error.message,
        retryable: true,
      };
    }

    const workEvents = eventsRes.data.items;
    markLog(
      1,
      "completed",
      `${workEvents.length}건의 작업 단위(Work Event) 후보를 식별했습니다.`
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
      workEvents,
      logs: [...logs],
      warningMessage:
        activeRun.status === "limit_reached"
          ? "설정된 수집 상한에 도달하여 일부 기간만 포함되었습니다."
          : null,
    };
  }

  /**
   * Step 2 -> Step 3 & Batch Ungenerated Retry:
   * Generates grounded Facts + Claims ONLY for user-selected/confirmed WorkEvents,
   * using Notion §7 concurrency=1 with adaptive 429 cooldown & retry, and NEVER
   * fabricating USER_CONFIRMED or duplicating summaryLine for ungenerated items.
   */
  public async generateClaimsForEvents(
    options: ClaimGenerationExecutionOptions
  ): Promise<AnalysisExecutionResult> {
    if (!this.eventAdapter || !this.claimAdapter) {
      return {
        ok: false,
        phase: "failed",
        syncRunId: null,
        proposals: [],
        errorCode: "ADAPTER_NOT_READY",
        errorMessage: "백엔드 클레임 서비스에 연결되지 않았습니다.",
        retryable: true,
      };
    }

    const logs: AnalysisStageLog[] = createDefaultGenerationLogs();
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

    const activeEvents = options.events.filter(
      (e) => e.status !== "REJECTED" && e.status !== "SUPERSEDED"
    );
    if (activeEvents.length === 0) {
      return {
        ok: false,
        phase: "failed",
        syncRunId: null,
        proposals: [],
        errorCode: "NO_CONFIRMED_EVENTS",
        errorMessage:
          "AI 성과 문장을 생성할 확정된 작업 단위가 없습니다. Step 2에서 작업을 확정해 주세요.",
        retryable: false,
      };
    }

    const claimsByEvent = new Map<string, ClaimDetailResponse | ClaimSummaryItem>();
    const failureMetaByEvent = new Map<
      string,
      { state: ProposalClaimGenerationState; error: string }
    >();

    if (!options.forceRegenerate) {
      const { claimsByEvent: existingMap } =
        await this.fetchAllWorkspaceClaims(3);
      for (const [evId, c] of existingMap.entries()) {
        claimsByEvent.set(evId, c);
      }
    }

    const targetsToGenerate = activeEvents.filter(
      (e) => options.forceRegenerate || !claimsByEvent.has(e.event_id)
    );

    let warningMessage: string | null = null;
    const isHostedUnconfigured =
      this.mode === "hosted" && !options.llm.configured;

    if (targetsToGenerate.length > 0 && isHostedUnconfigured) {
      markLog(
        0,
        "warning",
        "LLM API 키 미연결 상태로 AI 생성을 건너뛰었습니다."
      );
      markLog(
        1,
        "warning",
        "우측 상단 'AI 키 연결'에서 키를 설정한 뒤 '미생성 항목 이어서 AI 생성'을 실행해 주세요."
      );
      markLog(2, "warning", "AI 미생성 항목은 컨펌 대상에서 자동 제외됩니다.");
      warningMessage =
        "LLM API 키가 연결되지 않아 AI 성과 문장을 생성하지 않았습니다. 우측 상단에서 API 키를 연결한 뒤 '미생성 항목 이어서 AI 생성'을 눌러 주세요.";
      for (const ev of targetsToGenerate) {
        failureMetaByEvent.set(ev.event_id, {
          state: "not_generated",
          error: "LLM API 키를 연결하면 AI 성과 문장을 생성할 수 있습니다.",
        });
      }
    } else if (targetsToGenerate.length > 0) {
      options.onProgress({
        stageMode: "generate",
        percent: 14,
        currentMessage: `선택한 작업 단위 ${targetsToGenerate.length}건 확정 상태 확인 및 사실 추출 준비 중...`,
        logs: markLog(0, "running"),
      });

      const candidateTargets = targetsToGenerate.filter(
        (ev) => ev.status === "CANDIDATE"
      );
      if (candidateTargets.length > 0) {
        await this.eventAdapter.bulkConfirmWorkEvents({
          items: candidateTargets.map((ev) => ({
            event_id: ev.event_id,
            expected_version: ev.version,
          })),
        });
      }
      markLog(
        0,
        "completed",
        `${targetsToGenerate.length}건의 작업 단위를 확인하고 사실(Fact) 추출을 준비했습니다.`
      );

      options.onProgress({
        stageMode: "generate",
        percent: 22,
        currentMessage: `AI 성과 문장 생성 중 (0/${targetsToGenerate.length}) — 한도 안전 순차 처리`,
        logs: markLog(1, "running"),
      });

      let completedGen = 0;
      let succeededGen = 0;
      let failedGen = 0;
      let rateLimitedCount = 0;
      let consecutiveRateLimits = 0;
      let pacingDelayMs = 350;
      let firstReasonCode: string | null = null;
      let firstErrorMessage: string | null = null;

      // Notion AI / Career Memory Design §7: AI concurrency = 1/user with adaptive 429 pacing
      for (let i = 0; i < targetsToGenerate.length; i++) {
        const ev = targetsToGenerate[i];
        if (options.signal?.aborted) break;

        // If 2 consecutive events hit 429 even after backoff retry, pause cleanly and mark remaining as rate_limited
        if (consecutiveRateLimits >= 2) {
          rateLimitedCount += 1;
          failedGen += 1;
          failureMetaByEvent.set(ev.event_id, {
            state: "rate_limited",
            error:
              "LLM 공급자 분당 요청 한도(429)로 대기 중입니다. 잠시 후 '미생성 항목 이어서 AI 생성'으로 재시도해 주세요.",
          });
          continue;
        }

        if (i > 0 && pacingDelayMs > 0) {
          await sleepAbortable(pacingDelayMs, options.signal);
          if (options.signal?.aborted) break;
        }

        const attemptGenerate = async () =>
          this.claimAdapter!.generateClaims({
            confirmed_event_id: ev.event_id,
          });

        let genRes = await attemptGenerate();
        const is429 = (r: typeof genRes) =>
          (r.ok && r.data.reason_code === "AI_RATE_LIMITED") ||
          (!r.ok &&
            (r.error.code === "AI_RATE_LIMITED" ||
              r.error.httpStatus === 429));

        // Automatic single cooldown retry on 429 before giving up on this event
        if (is429(genRes) && !options.signal?.aborted) {
          options.onProgress({
            stageMode: "generate",
            percent: Math.min(
              92,
              22 + Math.round((completedGen / targetsToGenerate.length) * 68)
            ),
            currentMessage: `LLM 분당 한도(429) 감지 — 6초 대기 후 자동 재시도 중 (${completedGen}/${targetsToGenerate.length})...`,
            logs: markLog(
              1,
              "running",
              `요청 한도(429) 완화를 위해 자동 대기 후 재시도 중...`
            ),
          });
          await sleepAbortable(6000, options.signal);
          pacingDelayMs = 3000;
          if (!options.signal?.aborted) {
            genRes = await attemptGenerate();
          }
        }

        completedGen += 1;
        if (genRes.ok && genRes.data.claims.length > 0) {
          claimsByEvent.set(ev.event_id, genRes.data.claims[0]);
          succeededGen += 1;
          consecutiveRateLimits = 0;
        } else {
          failedGen += 1;
          const hitRateLimit = is429(genRes);
          if (hitRateLimit) {
            rateLimitedCount += 1;
            consecutiveRateLimits += 1;
          } else {
            consecutiveRateLimits = 0;
          }
          const code = genRes.ok
            ? genRes.data.reason_code ?? genRes.data.generation_status
            : genRes.error.code;
          const msg = genRes.ok
            ? genRes.data.reason_message ?? localizeGenerationReason(code)
            : genRes.error.message;
          if (!firstReasonCode) {
            firstReasonCode = code;
            firstErrorMessage = msg;
          }
          failureMetaByEvent.set(ev.event_id, {
            state: hitRateLimit ? "rate_limited" : "failed",
            error: msg,
          });
        }

        const genPct =
          22 + Math.round((completedGen / targetsToGenerate.length) * 70);
        options.onProgress({
          stageMode: "generate",
          percent: Math.min(94, genPct),
          currentMessage: `AI 성과 문장 생성 중 (${completedGen}/${targetsToGenerate.length} · 완료 ${succeededGen}건${failedGen > 0 ? ` · 미생성 ${failedGen}건` : ""})`,
          logs: markLog(
            1,
            "running",
            `${succeededGen}건 생성 완료${failedGen > 0 ? ` · 미생성 ${failedGen}건` : ""}`
          ),
        });
      }

      if (failedGen > 0) {
        markLog(
          1,
          succeededGen === 0 ? "warning" : "completed",
          `${succeededGen}/${targetsToGenerate.length}건 AI 성과 문장 생성 완료 (미생성 ${failedGen}건)`
        );
        warningMessage =
          rateLimitedCount > 0
            ? `LLM 공급자 요청 한도(429)에 도달해 ${succeededGen}건 생성 후 ${failedGen}건이 대기 상태입니다. 잠시 후 상단의 '미생성 ${failedGen}건 이어서 AI 생성' 버튼을 눌러 나머지를 이어서 생성해 주세요.`
            : `${firstErrorMessage ?? localizeGenerationReason(firstReasonCode)} (미생성 ${failedGen}/${targetsToGenerate.length}건)`;
      } else {
        markLog(
          1,
          "completed",
          `${succeededGen}건의 AI 성과 문장 초안을 모두 생성했습니다.`
        );
      }
      markLog(
        2,
        "completed",
        "원자(Atom) 단위 근거 대조 및 서버 검증 등급 계산을 완료했습니다."
      );
    } else {
      markLog(0, "completed", "기존 확정 작업 및 추출 사실을 재사용합니다.");
      markLog(1, "completed", "기존 생성된 AI 성과 문장을 불러왔습니다.");
      markLog(2, "completed", "근거 검증 상태를 확인했습니다.");
    }

    const proposals = activeEvents.map((ev) =>
      buildProposalFromBackend(
        ev,
        claimsByEvent.get(ev.event_id) ?? null,
        failureMetaByEvent.get(ev.event_id)
      )
    );

    return {
      ok: true,
      phase: warningMessage ? "partial" : "succeeded",
      syncRunId: null,
      proposals,
      logs: [...logs],
      warningMessage,
    };
  }

  public async runRepositoryAnalysis(
    options: AnalysisExecutionOptions
  ): Promise<AnalysisExecutionResult> {
    const imp = await this.runRepositoryImport({
      repository: options.repository,
      simulateError: options.simulateError,
      onProgress: options.onProgress,
      signal: options.signal,
    });
    if (!imp.ok) {
      return {
        ok: false,
        phase: imp.phase,
        syncRunId: imp.syncRunId,
        proposals: [],
        logs: imp.logs,
        errorCode: imp.errorCode,
        errorMessage: imp.errorMessage,
        retryable: imp.retryable,
      };
    }
    const gen = await this.generateClaimsForEvents({
      repository: options.repository,
      events: imp.workEvents,
      llm: options.llm,
      forceRegenerate: options.forceRegenerate,
      onProgress: options.onProgress,
      signal: options.signal,
    });
    return {
      ...gen,
      syncRunId: imp.syncRunId,
    };
  }

  private async resolveEventInputFactIds(
    eventId: string,
    fallbackClaimId?: string | null
  ): Promise<string[]> {
    if (!this.claimAdapter) return [];
    const factsRes = await this.claimAdapter.listFacts({
      event_id: eventId,
      include_superseded: false,
      limit: 20,
    });
    if (factsRes.ok) {
      const ids = factsRes.data.items
        .filter((f) => f.status !== "REJECTED" && f.status !== "SUPERSEDED")
        .map((f) => f.fact_id)
        .filter(Boolean);
      if (ids.length > 0) return ids;
    }
    if (fallbackClaimId) {
      const supportsRes = await this.claimAdapter.getClaimSupports(fallbackClaimId);
      if (supportsRes.ok) {
        const seen = new Set<string>();
        for (const atom of supportsRes.data.atoms) {
          for (const sup of atom.supports) {
            if (sup.fact?.fact_id) seen.add(sup.fact.fact_id);
          }
        }
        if (seen.size > 0) return Array.from(seen);
      }
    }
    return [];
  }

  private async ensureWorkEventConfirmed(eventId: string): Promise<boolean> {
    if (!this.eventAdapter) return false;
    const detail = await this.eventAdapter.getWorkEventDetail(eventId);
    if (!detail.ok) return false;
    if (detail.data.status === "CONFIRMED") return true;
    if (detail.data.status === "CANDIDATE") {
      const conf = await this.eventAdapter.confirmWorkEvent({
        event_id: eventId,
        expected_version: detail.data.version,
      });
      return conf.ok;
    }
    return false;
  }

  public async confirmProposals(
    proposals: ProposalItem[]
  ): Promise<BulkProposalMutationResult> {
    if (!this.claimAdapter || !this.eventAdapter) return { ok: true };

    const eligible = proposals.filter(
      (p) => p.status !== "confirmed" && !hasUnsupportedAtoms(p)
    );
    if (eligible.length === 0) {
      return { ok: true, updatedItems: [], failedItems: [] };
    }

    const updatedItems: ProposalMutationPatch[] = [];
    const failedItems: Array<{ proposalId: string; error: string }> = [];

    await runWithConcurrency(eligible, 4, async (prop) => {
      if (!prop.claimId) {
        failedItems.push({
          proposalId: prop.id,
          error:
            "AI 성과 문장 초안이 아직 생성되지 않아 서버에 확정할 수 없습니다. 'AI 재생성'으로 초안을 먼저 생성해 주세요.",
        });
        return;
      }

      const ackUserConfirmed =
        prop.verification === "USER_CONFIRMED" || prop.verification === "MIXED";
      const res = await this.claimAdapter!.approveClaim({
        claim_id: prop.claimId,
        expected_version: prop.claimVersion,
        expected_support_graph_epoch: prop.supportGraphEpoch,
        acknowledge_user_confirmed_atoms: ackUserConfirmed,
      });

      if (!res.ok) {
        failedItems.push({
          proposalId: prop.id,
          error: res.error.message,
        });
        return;
      }

      updatedItems.push({
        proposalId: prop.id,
        claimId: res.data.claim_id,
        claimVersion: res.data.version,
        supportGraphEpoch: res.data.support_graph_epoch,
        verification: mapVerification(res.data.computed_verification),
        atoms: mapClaimAtoms(res.data.atoms, prop.anchorRef),
        status: "confirmed",
      });
    });

    return {
      ok: failedItems.length === 0,
      updatedItems,
      failedItems,
      error: failedItems[0]?.error,
    };
  }

  public async editProposal(
    proposal: ProposalItem,
    nextText: string,
    options?: EditProposalOptions
  ): Promise<EditProposalResult> {
    if (!this.claimAdapter) {
      return { ok: false, error: "백엔드 클레임 서비스에 연결되지 않았습니다." };
    }

    const trimmed = nextText.trim();
    if (!trimmed) {
      return { ok: false, error: "수정할 문장이 비어 있습니다." };
    }

    let nextClaimId: string;
    let nextVersion: number;
    let fallbackVerification: ProposalItem["verification"] = "UNVERIFIED";

    if (proposal.claimId) {
      const patchRes = await this.claimAdapter.editClaim({
        claim_id: proposal.claimId,
        expected_version: proposal.claimVersion,
        claim_text: trimmed,
      });
      if (!patchRes.ok) {
        return { ok: false, error: patchRes.error.message };
      }
      // ER-012: PATCH /v1/claims/{id} inserts a BRAND NEW claim_id (version = v + 1)
      nextClaimId = patchRes.data.claim_id;
      nextVersion = patchRes.data.version;
      fallbackVerification = mapVerification(patchRes.data.computed_verification);
    } else {
      // No claim existed yet for this event -> confirm event & create fresh draft claim
      const confirmedOk = await this.ensureWorkEventConfirmed(proposal.eventId);
      if (!confirmedOk || !this.claimAdapter.createClaimDraft) {
        return {
          ok: false,
          error:
            "이 항목은 아직 AI 초안이 생성되지 않았습니다. 먼저 'AI 재생성'으로 초안을 생성해 주세요.",
        };
      }
      const inputFactIds = await this.resolveEventInputFactIds(proposal.eventId);
      if (inputFactIds.length === 0) {
        return {
          ok: false,
          error:
            "이 항목은 아직 검증 가능한 사실(Fact)이 추출되지 않았습니다. 먼저 'AI 재생성'으로 초안을 생성해 주세요.",
        };
      }
      const draftRes = await this.claimAdapter.createClaimDraft({
        confirmed_event_id: proposal.eventId,
        input_fact_ids: inputFactIds,
        claim_text: trimmed,
      });
      if (!draftRes.ok) {
        return { ok: false, error: draftRes.error.message };
      }
      nextClaimId = draftRes.data.claim_id;
      nextVersion = draftRes.data.version;
      fallbackVerification = mapVerification(draftRes.data.computed_verification);
    }

    // Revalidate the NEW claim version (NOT the old superseded proposal.claimId!)
    const revalRes = await this.claimAdapter.revalidateClaim({
      claim_id: nextClaimId,
      expected_version: nextVersion,
    });

    if (!revalRes.ok) {
      if (options?.reApproveIfConfirmed) {
        return {
          ok: false,
          error: `수정한 문장의 근거 재검증에 실패했습니다 (${revalRes.error.message}). 기존 승인 문장은 유지됩니다.`,
        };
      }
      return {
        ok: true,
        claimId: nextClaimId,
        claimVersion: nextVersion,
        verification: fallbackVerification,
      };
    }

    const revalVerification = mapVerification(revalRes.data.computed_verification);
    const revalAtoms = mapClaimAtoms(revalRes.data.atoms, proposal.anchorRef);

    // If editing an already-confirmed claim (e.g., on Step 3 Final Result),
    // automatically re-approve the newly validated claim so Export immediately succeeds!
    if (options?.reApproveIfConfirmed) {
      if (!revalRes.data.approvable) {
        const blockDetail =
          revalRes.data.approval_block_reasons.join(", ") || "UNSUPPORTED";
        return {
          ok: false,
          error: `수정한 문장에 원문 근거로 확인되지 않는 내용이 포함되어 최종 승인 상태를 유지할 수 없습니다 (${blockDetail}). 원래 사실에 맞는 표현으로 수정해 주세요.`,
        };
      }

      const approveRes = await this.claimAdapter.approveClaim({
        claim_id: revalRes.data.claim_id,
        expected_version: revalRes.data.version,
        expected_support_graph_epoch: revalRes.data.support_graph_epoch,
        acknowledge_user_confirmed_atoms:
          revalVerification === "USER_CONFIRMED" ||
          revalVerification === "MIXED",
      });
      if (!approveRes.ok) {
        return {
          ok: false,
          error: `수정 후 재승인에 실패했습니다: ${approveRes.error.message}`,
        };
      }

      return {
        ok: true,
        claimId: approveRes.data.claim_id,
        claimVersion: approveRes.data.version,
        supportGraphEpoch: approveRes.data.support_graph_epoch,
        verification: mapVerification(approveRes.data.computed_verification),
        atoms: mapClaimAtoms(approveRes.data.atoms, proposal.anchorRef),
        reApproved: true,
      };
    }

    return {
      ok: true,
      claimId: revalRes.data.claim_id,
      claimVersion: revalRes.data.version,
      supportGraphEpoch: revalRes.data.support_graph_epoch,
      verification: revalVerification,
      atoms: revalAtoms,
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

    // Ensure the target WorkEvent is CONFIRMED before calling /v1/claims/generations
    await this.ensureWorkEventConfirmed(proposal.eventId);

    const genRes = await this.claimAdapter.generateClaims({
      confirmed_event_id: proposal.eventId,
    });
    if (!genRes.ok) {
      return { ok: false, error: genRes.error.message };
    }
    const first = genRes.data.claims[0];
    if (!first) {
      return {
        ok: false,
        error: localizeGenerationReason(
          genRes.data.reason_code ?? genRes.data.generation_status
        ),
      };
    }
    return {
      ok: true,
      updated: {
        claimId: first.claim_id,
        claimVersion: first.version,
        claimText: first.claim_text,
        verification: mapVerification(first.computed_verification),
        supportGraphEpoch: first.support_graph_epoch,
        atoms: mapClaimAtoms(first.atoms, proposal.anchorRef),
        status: "pending",
      },
    };
  }

  public async excludeProposals(
    proposals: ProposalItem[]
  ): Promise<BulkProposalMutationResult> {
    if (!this.claimAdapter) return { ok: true };

    const updatedItems: ProposalMutationPatch[] = [];
    const failedItems: Array<{ proposalId: string; error: string }> = [];

    await runWithConcurrency(proposals, 4, async (prop) => {
      if (prop.claimId) {
        const res = await this.claimAdapter!.rejectClaim({
          claim_id: prop.claimId,
          expected_version: prop.claimVersion,
          reason: "USER_EXCLUDED_IN_REVIEW",
        });
        if (!res.ok) {
          failedItems.push({ proposalId: prop.id, error: res.error.message });
          return;
        }
        updatedItems.push({
          proposalId: prop.id,
          claimId: res.data.claim_id,
          claimVersion: res.data.version,
          supportGraphEpoch: res.data.support_graph_epoch,
          status: "excluded",
        });
      } else {
        updatedItems.push({
          proposalId: prop.id,
          status: "excluded",
        });
      }
    });

    return {
      ok: failedItems.length === 0,
      updatedItems,
      failedItems,
      error: failedItems[0]?.error,
    };
  }

  public async restoreProposal(proposal: ProposalItem): Promise<{
    ok: boolean;
    updated?: Partial<ProposalItem>;
    error?: string;
  }> {
    if (!this.claimAdapter) return { ok: true };
    if (!proposal.claimId || !this.claimAdapter.createClaimDraft) {
      return { ok: true, updated: { status: "pending" } };
    }

    // Backend REJECTED claims are immutable -> create a fresh draft with the exact same text
    // and revalidate it so subsequent Confirm/Edit/Export work cleanly with 200 OK!
    await this.ensureWorkEventConfirmed(proposal.eventId);
    const inputFactIds = await this.resolveEventInputFactIds(
      proposal.eventId,
      proposal.claimId
    );
    if (inputFactIds.length === 0) {
      return {
        ok: false,
        error:
          "이 항목의 근거 사실(Fact)을 찾을 수 없어 복원할 수 없습니다. 'AI 재생성'을 시도해 주세요.",
      };
    }
    const draftRes = await this.claimAdapter.createClaimDraft({
      confirmed_event_id: proposal.eventId,
      input_fact_ids: inputFactIds,
      claim_text: proposal.claimText,
    });
    if (!draftRes.ok) {
      return { ok: false, error: draftRes.error.message };
    }

    const revalRes = await this.claimAdapter.revalidateClaim({
      claim_id: draftRes.data.claim_id,
      expected_version: draftRes.data.version,
    });
    if (!revalRes.ok) {
      return {
        ok: true,
        updated: {
          claimId: draftRes.data.claim_id,
          claimVersion: draftRes.data.version,
          verification: mapVerification(draftRes.data.computed_verification),
          status: "pending",
        },
      };
    }

    return {
      ok: true,
      updated: {
        claimId: revalRes.data.claim_id,
        claimVersion: revalRes.data.version,
        supportGraphEpoch: revalRes.data.support_graph_epoch,
        verification: mapVerification(revalRes.data.computed_verification),
        atoms: mapClaimAtoms(revalRes.data.atoms, proposal.anchorRef),
        status: "pending",
      },
    };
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
    const linkedFacts: EvidenceFactSummary[] = [];
    if (supportsRes.ok) {
      const seenFacts = new Set<string>();
      for (const atom of supportsRes.data.atoms) {
        for (const sup of atom.supports) {
          const f = sup.fact;
          if (f && f.fact_id && !seenFacts.has(f.fact_id)) {
            seenFacts.add(f.fact_id);
            linkedFacts.push({
              factId: f.fact_id,
              factType: f.fact_type,
              predicate: f.predicate,
              objectText: f.object_text,
              status: f.status,
            });
          }
        }
      }
    }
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
        linkedFacts,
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
        linkedFacts,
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
      linkedFacts,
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

    if (this.claimAdapter) {
      return {
        ok: false,
        error:
          "서버에 승인된 AI 성과 문장이 없습니다. Step 3에서 AI 초안을 생성하고 컨펌한 뒤 내보내기를 진행해 주세요.",
      };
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
