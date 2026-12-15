import {
  deleteAiConnectionConfig,
  fetchAiConnectionStatus,
  fetchLiveAiModels,
  saveAiConnectionConfig,
} from "@/adapters/ai-connection-client";
import {
  fetchPipelineState,
  savePipelineState,
  type PipelineStateWirePayload,
} from "@/adapters/pipeline-state-client";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import type { EventReviewAdapter } from "@/adapters/event-review-adapter";
import {
  createHostedBffFetch,
  createHostedClaimReviewTransport,
  createHostedEventReviewTransport,
  createHostedMemoryOpsTransport,
  fetchHostedAuthSession,
  HostedAuthUnavailableError,
  HostedImportServiceAdapter,
  logoutHostedSession,
  withdrawHostedAccount,
  type HostedBackendSession,
} from "@/adapters/hosted-bff-client";
import type { ImportServiceAdapter } from "@/adapters/import-service-adapter";
import { generateUuidV4 } from "@/adapters/synthetic-http-transport";
import {
  createLiveClaimReviewTransport,
  createLiveEventReviewTransport,
  createLiveMemoryOpsTransport,
  fetchLocalDevBootstrap,
  LiveImportServiceAdapter,
  mapBootstrapResourceToPublicOption,
  type BootstrapResourceItem,
  type LocalDevBootstrapResponse,
} from "@/adapters/live-runtime-client";
import type { MemoryOpsAdapter } from "@/adapters/memory-ops-adapter";
import {
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type FetchAiModelsResult,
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
  CannotLinkConflictItem,
  DissolveWorkEventResponse,
  MergeWorkEventsResponse,
  SplitPartitionInput,
  SplitWorkEventResponse,
  UnsplitWorkEventResponse,
  WorkEventDetailResponse,
  WorkEventSummaryItem,
} from "@/domain/event-review-models";
import type {
  ImportRunProgressSnapshot,
  PublicRepositoryOption,
} from "@/domain/view-models";
import {
  createDefaultGenerationLogs,
  createDefaultImportLogs,
  createIdleAnalysisState,
  createNewPipelineProject,
  isProposalConfirmable,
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
  AddPublicRepoResult,
  AnalysisExecutionOptions,
  AnalysisExecutionResult,
  BatchProgressCallback,
  BulkProposalMutationResult,
  ClaimGenerationExecutionOptions,
  DeleteProjectRepositoryResult,
  DisconnectLlmResult,
  DiscoverableGitHubRepo,
  DiscoverPublicReposResult,
  EditProposalOptions,
  EditProposalResult,
  ImportExecutionOptions,
  ImportExecutionResult,
  PipelineAdapter,
  PreviewDeleteProjectResult,
  ProposalMutationPatch,
  RefreshRepositoriesResult,
  RefreshWorkEventsResult,
  RewindPipelineResult,
  RuntimeHydrationResult,
  Step1AuthResult,
  WithdrawAccountResult,
} from "./pipeline-adapter";

/**
 * Epoch-accurate ISO-8601 comparison with sub-millisecond tie-breaking.
 * Prevents ASCII comparison bugs across timezone offsets (`+09:00` vs `Z`)
 * and fractional precision differences (`.123456+00:00` vs `Z`).
 */
export function compareIsoTimestamps(
  a: string | null | undefined,
  b: string | null | undefined
): number {
  const sa = (a ?? "").trim();
  const sb = (b ?? "").trim();
  if (!sa && !sb) return 0;
  if (!sa) return -1;
  if (!sb) return 1;
  const ta = Date.parse(sa);
  const tb = Date.parse(sb);
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) {
    if (ta !== tb) return ta - tb;
    const fracA = (sa.match(/\.(\d+)/)?.[1] ?? "").padEnd(6, "0").slice(0, 6);
    const fracB = (sb.match(/\.(\d+)/)?.[1] ?? "").padEnd(6, "0").slice(0, 6);
    if (fracA !== fracB) return fracA < fracB ? -1 : 1;
    return 0;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function maxIsoTimestamp(
  ...candidates: Array<string | null | undefined>
): string | null {
  let best: string | null = null;
  for (const c of candidates) {
    if (!c || !c.trim()) continue;
    if (!best || compareIsoTimestamps(c, best) > 0) {
      best = c;
    }
  }
  return best;
}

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

function isUnvalidatedDraftStatus(status: string): boolean {
  return status === "DRAFT" || status === "DRAFT_INVALID";
}

export function shouldPreferClaim(
  candidate: ClaimSummaryItem,
  existing: ClaimSummaryItem | undefined,
  supersededClaimIds?: ReadonlySet<string>
): boolean {
  if (candidate.status === "SUPERSEDED") return false;
  if (supersededClaimIds?.has(candidate.claim_id)) return false;
  if (!existing) return true;
  if (supersededClaimIds?.has(existing.claim_id)) return true;

  // ER-012: An unvalidated/failed DRAFT or DRAFT_INVALID edit attempt — OR an unapproved
  // SUPPORT_VALIDATED edit child whose re-approval failed — must never shadow a live APPROVED
  // claim that the backend preserved intact for export.
  const candUnvalidatedDraft = isUnvalidatedDraftStatus(candidate.status);
  const existUnvalidatedDraft = isUnvalidatedDraftStatus(existing.status);
  if (candUnvalidatedDraft && existing.status === "APPROVED") return false;
  if (existUnvalidatedDraft && candidate.status === "APPROVED") return true;
  if (
    candidate.status === "SUPPORT_VALIDATED" &&
    existing.status === "APPROVED" &&
    candidate.supersedes_claim_id === existing.claim_id
  ) {
    return false;
  }
  if (
    existing.status === "SUPPORT_VALIDATED" &&
    candidate.status === "APPROVED" &&
    existing.supersedes_claim_id === candidate.claim_id
  ) {
    return true;
  }

  // Prefer the most recent active lineage head so a newly regenerated or newly rejected claim
  // never reverts to an older APPROVED/SUPPORT_VALIDATED claim on reload.
  const candTs = candidate.updated_at || candidate.created_at || "";
  const existTs = existing.updated_at || existing.created_at || "";
  if (candTs !== existTs) return candTs > existTs;
  if (candidate.version !== existing.version) {
    return candidate.version > existing.version;
  }
  const candPri = mapClaimStatusPriority(candidate.status);
  const existPri = mapClaimStatusPriority(existing.status);
  return candPri > existPri;
}

export function selectPreferredClaimsByEvent(
  allClaims: readonly ClaimSummaryItem[]
): Map<string, ClaimSummaryItem> {
  // ER-012 preserves an APPROVED parent row when edited. Only an APPROVED, REJECTED, or STALE
  // descendant may supersede an APPROVED parent; a failed DRAFT/DRAFT_INVALID or unapproved
  // SUPPORT_VALIDATED edit child must never hide the preserved APPROVED claim.
  const approvedClaimIds = new Set<string>();
  for (const c of allClaims) {
    if (c.status === "APPROVED") {
      approvedClaimIds.add(c.claim_id);
    }
  }
  const supersededClaimIds = new Set<string>();
  for (const c of allClaims) {
    if (
      !c.supersedes_claim_id ||
      c.status === "SUPERSEDED" ||
      isUnvalidatedDraftStatus(c.status)
    ) {
      continue;
    }
    if (
      c.status === "SUPPORT_VALIDATED" &&
      approvedClaimIds.has(c.supersedes_claim_id)
    ) {
      continue;
    }
    supersededClaimIds.add(c.supersedes_claim_id);
  }
  const claimsByEvent = new Map<string, ClaimSummaryItem>();
  for (const c of allClaims) {
    if (
      shouldPreferClaim(
        c,
        claimsByEvent.get(c.event_id),
        supersededClaimIds
      )
    ) {
      claimsByEvent.set(c.event_id, c);
    }
  }
  return claimsByEvent;
}

const FATAL_LLM_CONFIG_ERROR_CODES = new Set([
  "MANUAL_ONLY_BLOCKED",
  "LIVE_LLM_HARD_OFF",
  "AI_CONSENT_REQUIRED",
  "HOSTED_DEPLOYMENT_NOT_APPROVED",
  "AI_AUTH_INVALID",
  "AI_MODEL_NOT_FOUND",
]);

function localizeGenerationReason(code?: string | null): string {
  switch (code) {
    case "MANUAL_ONLY_BLOCKED":
    case "LIVE_LLM_HARD_OFF":
    case "AI_CONSENT_REQUIRED":
    case "HOSTED_DEPLOYMENT_NOT_APPROVED":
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
  }
  if (
    detailAtoms.length === 0 &&
    claim &&
    claim.status !== "APPROVED" &&
    claim.status !== "REJECTED" &&
    (claim.unsupported_atom_count > 0 ||
      claim.stale_atom_count > 0 ||
      claim.status === "STALE" ||
      claim.status === "DRAFT_INVALID" ||
      claim.status === "DRAFT" ||
      (!claim.approvable && claim.approval_block_reasons.length > 0))
  ) {
    // Preserve unsupported/stale guard even when reconstructed from ClaimSummaryItem or 0-atom DRAFT_INVALID
    const isStale = claim.status === "STALE" || claim.stale_atom_count > 0;
    const reasonText =
      claim.approval_block_reasons.join(", ") ||
      (isStale ? "STALE_SUPPORT_GRAPH" : "UNSUPPORTED_ATOMS_PRESENT");
    detailAtoms = [
      {
        atomId: `summary_block_${claim.claim_id}`,
        atomType: "ACTION",
        text: isStale
          ? "연결된 사실(Fact)이 변경되어 문구 재검증 또는 재생성이 필요합니다."
          : "근거 재확인 또는 문구 수정이 필요한 항목이 포함되어 있습니다.",
        status: isStale ? "STALE" : "UNSUPPORTED",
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
  const verification: ProposalVerificationLevel = hasRealClaim
    ? mapVerification(claim!.computed_verification)
    : "UNVERIFIED";
  const approvable =
    hasRealClaim &&
    claim !== null &&
    verification !== "UNVERIFIED" &&
    (claim.status === "APPROVED" ||
      (claim.approvable &&
        claim.status !== "DRAFT" &&
        claim.status !== "DRAFT_INVALID" &&
        claim.status !== "STALE"));

  const summaryLine =
    anchorType === "USER_COMPOSITE"
      ? event.composite_summary?.merge_reason?.trim() ||
        `${event.composite_summary?.member_count ?? 2}개 작업을 하나로 병합한 작업 단위`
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
    verification,
    atoms: detailAtoms,
    approvable,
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
  private activeEventsByRepo = new Map<string, WorkEventSummaryItem[]>();
  private rejectedEventsByRepo = new Map<string, WorkEventSummaryItem[]>();
  private eventIdToRepoId = new Map<string, string>();
  private pipelineState: PipelineStateWirePayload | null = null;
  private maxClaimTsByRepo = new Map<string, string>();
  private maxExportTsByRepo = new Map<string, string>();
  private maxClaimTsGlobal: string | null = null;
  private maxExportTsGlobal: string | null = null;
  private deletedRepoIds = new Set<string>();

  private clearLocalSessionState(): void {
    this.csrfToken = null;
    this.workspaceId = null;
    this.hostedSession = null;
    this.liveBootstrap = null;
    this.importAdapter = null;
    this.eventAdapter = null;
    this.claimAdapter = null;
    this.memoryOpsAdapter = null;
    this.activeEventsByRepo.clear();
    this.rejectedEventsByRepo.clear();
    this.eventIdToRepoId.clear();
    this.pipelineState = null;
    this.maxClaimTsByRepo.clear();
    this.maxExportTsByRepo.clear();
    this.maxClaimTsGlobal = null;
    this.maxExportTsGlobal = null;
    this.deletedRepoIds.clear();
  }

  private createRuntimeApiRequest(): {
    basePrefix: string;
    fetchApi: typeof fetch;
  } | null {
    if (this.mode === "hosted") {
      if (!this.workspaceId || !this.csrfToken) return null;
      return {
        basePrefix: "/bff",
        fetchApi: createHostedBffFetch({
          workspaceId: this.workspaceId,
          csrfToken: this.csrfToken,
          fetchImpl: this.fetchImpl,
        }),
      };
    }
    if (!this.liveBootstrap) return null;
    const boot = this.liveBootstrap;
    const baseFetch = this.fetchImpl;
    const liveFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${boot.access_token}`);
      headers.set("X-Workspace-ID", boot.workspace_id);
      return baseFetch(input, {
        ...init,
        cache: "no-store",
        headers,
      });
    }) as typeof fetch;
    return {
      basePrefix: "",
      fetchApi: liveFetch,
    };
  }

  private toSummaryItem(
    detail: WorkEventDetailResponse,
    fallback?: WorkEventSummaryItem
  ): WorkEventSummaryItem {
    return {
      event_id: detail.event_id,
      workspace_id: detail.workspace_id,
      source_resource_id:
        detail.source_resource_id || fallback?.source_resource_id || "",
      anchor_mode: detail.anchor_mode,
      status: detail.status,
      version: detail.version,
      etag: detail.etag,
      is_active_top_level: detail.is_active_top_level,
      title: detail.title,
      problem: detail.problem,
      action: detail.action,
      outcome: detail.outcome,
      created_by: detail.created_by,
      occurred_start_at: detail.occurred_start_at,
      occurred_end_at: detail.occurred_end_at,
      reviewed_at: detail.reviewed_at,
      updated_at: detail.updated_at,
      review_flags: detail.review_flags,
      allowed_actions: detail.allowed_actions,
      evidence_count: detail.evidence_count,
      context_count: detail.context_count,
      direct_commit_badge:
        detail.direct_commit_badge ?? fallback?.direct_commit_badge ?? null,
      composite_summary:
        detail.composite_summary ?? fallback?.composite_summary ?? null,
      activity_summary:
        detail.activity_summary ?? fallback?.activity_summary ?? null,
      split_parent_event_id:
        detail.split_parent_event_id ?? fallback?.split_parent_event_id ?? null,
      policy_state: detail.policy_state,
    };
  }

  private mergeCachedRepoEvents(repoId: string): WorkEventSummaryItem[] {
    const active = this.activeEventsByRepo.get(repoId) ?? [];
    const rejected = this.rejectedEventsByRepo.get(repoId) ?? [];
    const merged: WorkEventSummaryItem[] = [];
    const seen = new Set<string>();
    for (const item of [...active, ...rejected]) {
      if (!seen.has(item.event_id)) {
        seen.add(item.event_id);
        this.eventIdToRepoId.set(item.event_id, repoId);
        merged.push(item);
      }
    }
    return merged;
  }

  private isEventNotConfirmedError(err: {
    code?: string;
    httpStatus?: number;
  }): boolean {
    return (
      err.code === "EVENT_NOT_CONFIRMED" ||
      err.code === "INVALID_STATE_TRANSITION" ||
      err.httpStatus === 409
    );
  }

  private recordClaimTimestamp(eventId: string, ts?: string | null): void {
    if (!ts) return;
    if (!this.maxClaimTsGlobal || compareIsoTimestamps(ts, this.maxClaimTsGlobal) > 0) {
      this.maxClaimTsGlobal = ts;
    }
    const repoId = this.eventIdToRepoId.get(eventId);
    if (repoId) {
      const prev = this.maxClaimTsByRepo.get(repoId);
      if (!prev || compareIsoTimestamps(ts, prev) > 0) {
        this.maxClaimTsByRepo.set(repoId, ts);
      }
    }
  }

  private recordExportTimestamp(repoId: string | null | undefined, ts?: string | null): void {
    if (!ts) return;
    if (!this.maxExportTsGlobal || compareIsoTimestamps(ts, this.maxExportTsGlobal) > 0) {
      this.maxExportTsGlobal = ts;
    }
    if (repoId) {
      const prev = this.maxExportTsByRepo.get(repoId);
      if (!prev || compareIsoTimestamps(ts, prev) > 0) {
        this.maxExportTsByRepo.set(repoId, ts);
      }
    }
  }

  constructor(options: { mode: "hosted" | "live"; fetchImpl?: typeof fetch }) {
    this.mode = options.mode;
    this.fetchImpl = resolveSafeFetch(options.fetchImpl);
  }

  public async hydrate(options?: {
    routePath?: string;
    signal?: AbortSignal;
  }): Promise<RuntimeHydrationResult> {
    if (this.mode === "hosted") {
      return this.hydrateHosted(options);
    }
    return this.hydrateLive(options);
  }

  private async hydrateHosted(options?: {
    routePath?: string;
    signal?: AbortSignal;
  }): Promise<RuntimeHydrationResult> {
    // Parallelize independent /auth/session, /auth/ai-config, and /auth/pipeline-state on Wave 1
    const aiStatusPromise = fetchAiConnectionStatus({
      fetchImpl: this.fetchImpl,
    }).catch(() => null);
    const pipelineStatePromise = fetchPipelineState({
      fetchImpl: this.fetchImpl,
    }).catch(() => null);

    let authRes;
    try {
      authRes = await fetchHostedAuthSession(this.fetchImpl, {
        fast: true,
        signal: options?.signal,
      });
    } catch (err) {
      if (
        (err instanceof DOMException && err.name === "AbortError") ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        throw err;
      }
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

    this.pipelineState = await pipelineStatePromise;
    const [aiStatus, projects] = await Promise.all([
      aiStatusPromise,
      this.reconstructProjectsFromServer(repositories, {
        routePath: options?.routePath,
      }),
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

    const preferredActiveProjectId =
      this.pipelineState?.active_repo_id
        ? projects.find(
            (p) => p.lockedRepository?.repoId === this.pipelineState?.active_repo_id
          )?.id ?? null
        : null;

    return {
      authStatus: "authenticated",
      csrfToken: authRes.csrf_token,
      account,
      github,
      llm,
      repositories,
      projects,
      activeProjectId: preferredActiveProjectId ?? projects[0]?.id ?? null,
    };
  }

  private async hydrateLive(options?: {
    routePath?: string;
    signal?: AbortSignal;
  }): Promise<RuntimeHydrationResult> {
    let bootstrap: LocalDevBootstrapResponse;
    try {
      bootstrap = await fetchLocalDevBootstrap(this.fetchImpl);
    } catch (err) {
      return {
        authStatus: "auth_unavailable_503",
        authError:
          err instanceof Error
            ? `로컬 PG18 런타임 부트스트랩에 연결할 수 없습니다: ${err.message}`
            : "로컬 PG18 런타임 부트스트랩에 연결할 수 없습니다.",
        csrfToken: null,
        account: null,
        github: {
          status: "disconnected",
          accountHandle: null,
          scopeSummary: "",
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

    const projects = await this.reconstructProjectsFromServer(repositories, {
      routePath: options?.routePath,
    });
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

  private async fetchAllWorkspaceClaims(maxPages = 8): Promise<{
    allClaims: ClaimSummaryItem[];
    claimsByEvent: Map<string, ClaimSummaryItem>;
    claimIdToEventId: Map<string, string>;
  }> {
    const claimIdToEventId = new Map<string, string>();
    if (!this.claimAdapter) {
      return {
        allClaims: [],
        claimsByEvent: new Map<string, ClaimSummaryItem>(),
        claimIdToEventId,
      };
    }

    const allClaims: ClaimSummaryItem[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const res = await this.claimAdapter.listClaims({
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) break;
      for (const c of res.data.items) {
        claimIdToEventId.set(c.claim_id, c.event_id);
        allClaims.push(c);
      }
      if (!res.data.page.has_more || !res.data.page.next_cursor) {
        break;
      }
      cursor = res.data.page.next_cursor;
    }

    const claimsByEvent = selectPreferredClaimsByEvent(allClaims);
    return { allClaims, claimsByEvent, claimIdToEventId };
  }

  /**
   * Auto-Resume from live backend DB state + encrypted HttpOnly BFF pipeline-state cookie (Zero Web Storage).
   * Throttles repo event fetches to stay well within EdgeGuard concurrency & rate limits.
   */
  private async reconstructProjectsFromServer(
    repositories: RepositoryCandidate[],
    options?: { routePath?: string }
  ): Promise<PipelineProject[]> {
    // Landing directly on /search (MemoryOps) skips Wave 2 pipeline data until user switches back to pipeline
    if (options?.routePath === "/search") {
      return [createNewPipelineProject({ id: "proj_primary", initialStep: 1 })];
    }

    const importedRepos = repositories
      .filter((r) => r.latestImportReady)
      .slice(0, 6);
    if (importedRepos.length === 0 || !this.eventAdapter || !this.claimAdapter) {
      return [createNewPipelineProject({ id: "proj_primary", initialStep: 1 })];
    }

    const preferredRepoId = this.pipelineState?.active_repo_id;
    const primaryRepoId =
      preferredRepoId && importedRepos.some((r) => r.repoId === preferredRepoId)
        ? preferredRepoId
        : importedRepos[0].repoId;

    // If every imported repo has an authoritative checkpoint at Step 1 or Step 2,
    // proposals and exports are not displayed on boot -> skip fetching them on Wave 2.
    const allReposPinnedAtOrBeforeStep2 = importedRepos.every((repo) => {
      const entry = this.pipelineState?.repos[repo.repoId];
      return Boolean(entry && entry.step <= 2);
    });

    const [{ allClaims, claimIdToEventId }, exportsRes, repoEventLists] =
      await Promise.all([
        allReposPinnedAtOrBeforeStep2
          ? Promise.resolve({
              allClaims: [] as ClaimSummaryItem[],
              claimsByEvent: new Map<string, ClaimSummaryItem>(),
              claimIdToEventId: new Map<string, string>(),
            })
          : this.fetchAllWorkspaceClaims(8),
        allReposPinnedAtOrBeforeStep2
          ? Promise.resolve(null)
          : this.claimAdapter.listExports().catch(() => null),
        runWithConcurrency(importedRepos, 3, async (repo) => {
          const res = await this.refreshWorkEventsSafe(repo.repoId, {
            includeRejected: repo.repoId === primaryRepoId,
          });
          return res.ok ? res.workEvents ?? [] : [];
        }),
      ]);

    const eventIdToRepoId = new Map<string, string>();
    importedRepos.forEach((repo, idx) => {
      const evItems = repoEventLists[idx] ?? [];
      for (const ev of evItems) {
        eventIdToRepoId.set(ev.event_id, repo.repoId);
        this.eventIdToRepoId.set(ev.event_id, repo.repoId);
      }
    });

    // Track server PostgreSQL timestamps before watermark filtering so subsequent rollbacks
    // always use genuine PostgreSQL timestamps (zero browser/server clock skew).
    for (const c of allClaims) {
      this.recordClaimTimestamp(c.event_id, c.updated_at || c.created_at);
    }

    const receiptsByRepo = new Map<string, ExportReceipt[]>();
    if (exportsRes && exportsRes.ok) {
      for (const exp of exportsRes.data.items) {
        if (exp.status === "DELETED") continue;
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

        this.recordExportTimestamp(ownerRepoId, exp.created_at);

        const pipeEntry = this.pipelineState?.repos[ownerRepoId];
        if (
          pipeEntry?.exports_after &&
          compareIsoTimestamps(exp.created_at, pipeEntry.exports_after) <= 0
        ) {
          continue;
        }

        const list = receiptsByRepo.get(ownerRepoId) ?? [];
        list.push({
          exportId: exp.export_id,
          format: exp.format,
          policy: exp.export_policy,
          claimCount: exp.claim_count ?? exp.claim_ids.length,
          containsRawQuotes: false,
          createdAt: exp.created_at,
          renderedContent: "",
          status: exp.status === "INVALIDATED" ? "INVALIDATED" : "READY",
          invalidationReason: exp.invalidation_reason ?? null,
        });
        receiptsByRepo.set(ownerRepoId, list.slice(0, 10));
      }
    }

    const projects: PipelineProject[] = importedRepos.map((repo, idx) => {
      const events = repoEventLists[idx] ?? [];
      const pipeEntry = this.pipelineState?.repos[repo.repoId];
      const repoEventIds = new Set(events.map((e) => e.event_id));
      const claimsAfter = pipeEntry?.claims_after ?? null;
      const repoClaims = allClaims.filter((c) => {
        if (!repoEventIds.has(c.event_id)) return false;
        if (claimsAfter) {
          const ts = c.updated_at || c.created_at || "";
          if (compareIsoTimestamps(ts, claimsAfter) <= 0) return false;
        }
        return true;
      });
      const claimsByEvent = selectPreferredClaimsByEvent(repoClaims);

      // Only include CONFIRMED events or events that already have an active non-STALE post-watermark Claim
      const proposalEvents = events.filter((ev) => {
        if (ev.status === "REJECTED") return false;
        if (ev.status === "CONFIRMED") return true;
        const c = claimsByEvent.get(ev.event_id);
        return Boolean(c && c.status !== "STALE");
      });
      const rawProposals = proposalEvents.map((ev) =>
        buildProposalFromBackend(ev, claimsByEvent.get(ev.event_id) ?? null)
      );
      const generatedCount = rawProposals.filter(isProposalGenerated).length;
      const anyApproved = rawProposals.some(
        (p) => p.status === "confirmed" && isProposalGenerated(p)
      );
      const repoReceipts = receiptsByRepo.get(repo.repoId) ?? [];
      const readyReceiptsCount = repoReceipts.filter(
        (r) => r.status !== "INVALIDATED"
      ).length;
      const hasPendingProposals = rawProposals.some((p) => p.status === "pending");
      const naturalReadyForFinal =
        anyApproved && (readyReceiptsCount > 0 || !hasPendingProposals);
      const naturalStep: PipelineStepId =
        events.length === 0
          ? 1
          : naturalReadyForFinal
            ? 4
            : generatedCount > 0 || anyApproved
              ? 3
              : 2;

      // Apply persisted BFF pipeline-state checkpoint clamped by authoritative server eligibility
      let currentStep: PipelineStepId = naturalStep;
      if (pipeEntry) {
        if (pipeEntry.step === 1) {
          currentStep = 1;
        } else if (pipeEntry.step === 2) {
          currentStep = events.length > 0 ? 2 : 1;
        } else if (pipeEntry.step === 3) {
          currentStep =
            events.length > 0 && rawProposals.length > 0
              ? 3
              : events.length > 0
                ? 2
                : 1;
        } else if (pipeEntry.step === 4) {
          currentStep = anyApproved
            ? 4
            : generatedCount > 0
              ? 3
              : events.length > 0
                ? 2
                : 1;
        }
      }

      const proposals = currentStep <= 2 ? [] : rawProposals;
      const visibleReceipts = currentStep <= 2 ? [] : repoReceipts;
      const finalized = currentStep === 4;

      const latestClaimUpdated = events.reduce((acc, ev) => {
        const c = claimsByEvent.get(ev.event_id);
        const ts = c?.updated_at || ev.updated_at || "";
        return compareIsoTimestamps(ts, acc) > 0 ? ts : acc;
      }, repo.lastPushedAt ?? "");

      const now = latestClaimUpdated || new Date().toISOString();
      return {
        id: `proj_${repo.repoId}`,
        title: repo.fullName,
        createdAt: repo.lastPushedAt ?? now,
        updatedAt:
          pipeEntry?.updated_at && compareIsoTimestamps(pipeEntry.updated_at, now) > 0
            ? pipeEntry.updated_at
            : now,
        currentStep,
        viewingStep: currentStep,
        highestCompletedStep: (finalized
          ? 4
          : currentStep >= 3
            ? 2
            : currentStep === 2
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
          phase: currentStep >= 2 ? "succeeded" : "idle",
          syncRunId: repo.latestSyncRunId ?? null,
          processingStatus: currentStep >= 2 ? "COMPLETED" : "PENDING",
          percent: currentStep >= 2 ? 100 : 0,
          importedEventCount: events.length,
          generatedProposalCount: proposals.filter(isProposalGenerated).length,
        },
        workEvents: events,
        selectedWorkEventIds: [],
        proposals,
        selectedProposalIds: [],
        finalizedAt: finalized ? now : null,
        finalHeadline: `${repo.fullName} 주요 기술 성과`,
        finalSummary: `${repo.fullName} 공개 저장소 활동을 근거 기반으로 정리한 Career Memory입니다.`,
        finalFormat: "resume",
        showCitations: true,
        exportReceipts: visibleReceipts,
      };
    });

    // Prioritize most progressed / most recently updated project for Auto-Resume
    projects.sort((a, b) => {
      if (a.currentStep !== b.currentStep) return b.currentStep - a.currentStep;
      return (b.updatedAt || "").localeCompare(a.updatedAt || "");
    });

    return projects;
  }

  public async rewindPipeline(input: {
    repoId: string;
    targetStep: 1 | 2 | 3;
    reason?: string;
  }): Promise<RewindPipelineResult> {
    if (!this.eventAdapter?.rewindPipeline) {
      return {
        ok: true,
        rewindTimestamp: new Date().toISOString(),
      };
    }
    const res = await this.eventAdapter.rewindPipeline({
      source_resource_id: input.repoId,
      target_step: input.targetStep,
      reason: input.reason ?? `User rewound pipeline to Step ${input.targetStep}`,
    });
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    const rewindTs = res.data.rewind_timestamp;
    if (input.targetStep === 1) {
      this.activeEventsByRepo.delete(input.repoId);
      this.rejectedEventsByRepo.delete(input.repoId);
    }
    if (input.targetStep <= 2) {
      const prevClaimTs = this.maxClaimTsByRepo.get(input.repoId);
      if (!prevClaimTs || compareIsoTimestamps(rewindTs, prevClaimTs) > 0) {
        this.maxClaimTsByRepo.set(input.repoId, rewindTs);
      }
      if (!this.maxClaimTsGlobal || compareIsoTimestamps(rewindTs, this.maxClaimTsGlobal) > 0) {
        this.maxClaimTsGlobal = rewindTs;
      }
    }
    this.recordExportTimestamp(input.repoId, rewindTs);
    return {
      ok: true,
      rewindTimestamp: rewindTs,
      resetWorkEventsCount: res.data.reset_work_events_count,
      supersededCompositeCount: res.data.superseded_composite_count,
      supersededSegmentCount: res.data.superseded_segment_count,
      revokedConstraintsCount: res.data.revoked_constraints_count,
      supersededFactsCount: res.data.superseded_facts_count,
      supersededClaimsCount: res.data.superseded_claims_count,
      invalidatedExportsCount: res.data.invalidated_exports_count,
    };
  }

  public async syncPipelineState(input: {
    repoId?: string;
    step?: 1 | 2 | 3 | 4;
    forceRegenerate?: boolean;
    watermarkAction?: "snapshot_all" | "snapshot_exports" | "clear" | "preserve";
    explicitWatermarkIso?: string | null;
    activeRepoId?: string | null;
    deleteRepoId?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    if (input.deleteRepoId) {
      this.activeEventsByRepo.delete(input.deleteRepoId);
      this.rejectedEventsByRepo.delete(input.deleteRepoId);
      this.maxClaimTsByRepo.delete(input.deleteRepoId);
      this.maxExportTsByRepo.delete(input.deleteRepoId);
    }

    const existing = input.repoId
      ? this.pipelineState?.repos[input.repoId]
      : undefined;

    let claimsAfter: string | null = existing?.claims_after ?? null;
    let exportsAfter: string | null = existing?.exports_after ?? null;
    const action = input.watermarkAction ?? "preserve";

    if (input.repoId) {
      if (action === "snapshot_all") {
        claimsAfter =
          maxIsoTimestamp(
            input.explicitWatermarkIso,
            this.maxClaimTsByRepo.get(input.repoId),
            this.maxClaimTsGlobal,
            existing?.claims_after
          ) ?? new Date().toISOString();
        exportsAfter =
          maxIsoTimestamp(
            input.explicitWatermarkIso,
            this.maxExportTsByRepo.get(input.repoId),
            this.maxExportTsGlobal,
            existing?.exports_after
          ) ?? new Date().toISOString();
      } else if (action === "snapshot_exports") {
        exportsAfter =
          maxIsoTimestamp(
            input.explicitWatermarkIso,
            this.maxExportTsByRepo.get(input.repoId),
            this.maxExportTsGlobal,
            existing?.exports_after
          ) ?? new Date().toISOString();
      } else if (action === "clear") {
        claimsAfter = null;
        exportsAfter = null;
      }
    }

    const patch = {
      ...(input.activeRepoId !== undefined
        ? { active_repo_id: input.activeRepoId }
        : {}),
      ...(input.deleteRepoId ? { delete_repo_id: input.deleteRepoId } : {}),
      ...(input.repoId && input.step
        ? {
            repo_id: input.repoId,
            step: input.step,
            force_regenerate:
              input.forceRegenerate ?? existing?.force_regenerate ?? false,
            claims_after: claimsAfter,
            exports_after: exportsAfter,
          }
        : {}),
    };

    if (Object.keys(patch).length === 0) {
      return { ok: true };
    }

    // Update local memory immediately so same-session calls (e.g. generateClaimsForEvents) see it
    const nowIso = new Date().toISOString();
    const nextRepos = { ...(this.pipelineState?.repos ?? {}) };
    if (input.deleteRepoId) {
      delete nextRepos[input.deleteRepoId];
    }
    if (input.repoId && input.step) {
      nextRepos[input.repoId] = {
        step: input.step,
        force_regenerate:
          input.forceRegenerate ?? existing?.force_regenerate ?? false,
        claims_after: claimsAfter,
        exports_after: exportsAfter,
        updated_at: nowIso,
      };
    }
    this.pipelineState = {
      active_repo_id:
        input.activeRepoId !== undefined
          ? input.activeRepoId
          : this.pipelineState?.active_repo_id ?? null,
      repos: nextRepos,
      updated_at: nowIso,
    };

    if (this.mode !== "hosted") {
      return { ok: true };
    }

    const res = await savePipelineState(patch, {
      csrfToken: this.csrfToken,
      fetchImpl: this.fetchImpl,
    });
    if (res.ok && res.state) {
      this.pipelineState = res.state;
      return { ok: true };
    }
    return { ok: false, error: res.error };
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
    if (this.mode === "hosted" && (csrfToken ?? this.csrfToken)) {
      await logoutHostedSession((csrfToken ?? this.csrfToken)!, this.fetchImpl);
    }
    this.clearLocalSessionState();
  }

  public async withdrawAccount(
    csrfToken: string | null
  ): Promise<WithdrawAccountResult> {
    if (this.mode === "hosted") {
      const token = csrfToken ?? this.csrfToken;
      if (!token) {
        return {
          ok: false,
          error: "인증 세션이 만료되었습니다. 새로고침 후 다시 시도해 주세요.",
        };
      }
      const res = await withdrawHostedAccount(token, {
        workspaceId: this.workspaceId,
        fetchImpl: this.fetchImpl,
      });
      if (!res.ok) return res;
      this.clearLocalSessionState();
      return { ok: true };
    }

    const runtimeReq = this.createRuntimeApiRequest();
    if (!runtimeReq) {
      return { ok: false, error: "활성 세션 정보를 찾을 수 없습니다." };
    }
    try {
      const res = await runtimeReq.fetchApi(
        `${runtimeReq.basePrefix}/v1/me/withdraw`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "User requested account withdrawal" }),
        }
      );
      if (!res.ok) {
        let msg = `회원 탈퇴 처리에 실패했습니다 (HTTP ${res.status}).`;
        try {
          const parsed = (await res.json()) as {
            error?: { message?: string };
          };
          if (parsed?.error?.message) msg = parsed.error.message;
        } catch {
          // ignore
        }
        return { ok: false, error: msg };
      }
      this.clearLocalSessionState();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "회원 탈퇴 요청 중 오류가 발생했습니다.",
      };
    }
  }

  public async saveLlmConfig(input: {
    provider: AiProviderId;
    model: string;
    apiKey?: string;
    useSavedKey?: boolean;
    csrfToken: string | null;
  }): Promise<SaveAiConfigResult> {
    return saveAiConnectionConfig(
      {
        provider: input.provider,
        model: input.model,
        ...(input.useSavedKey
          ? { use_saved_key: true }
          : { api_key: input.apiKey ?? "" }),
        consent_acknowledged: true,
        verify_before_save: true,
      },
      {
        csrfToken: input.csrfToken ?? this.csrfToken,
        workspaceId: this.workspaceId,
        fetchImpl: this.fetchImpl,
      }
    );
  }

  public async listAvailableAiModels(input: {
    provider: AiProviderId;
    apiKey?: string;
    model?: string;
    csrfToken?: string | null;
  }): Promise<FetchAiModelsResult> {
    if (this.mode !== "hosted") {
      const preset =
        DEFAULT_AI_PROVIDER_PRESETS.find((p) => p.provider === input.provider) ??
        DEFAULT_AI_PROVIDER_PRESETS[0];
      return {
        ok: true,
        provider: input.provider,
        models: [...preset.models],
        default_model: preset.default_model,
        deprecated_removed: [],
        current_model: input.model?.trim() || null,
        current_model_available: null,
        recommended_model: preset.default_model,
        source: "fallback",
        latency_ms: 0,
        error_code: null,
        message: "로컬 런타임에서는 기본 추천 모델 목록을 표시합니다.",
      };
    }

    return fetchLiveAiModels(
      {
        provider: input.provider,
        api_key: input.apiKey,
        model: input.model,
      },
      {
        csrfToken: input.csrfToken ?? this.csrfToken,
        workspaceId: this.workspaceId,
        fetchImpl: this.fetchImpl,
      }
    );
  }

  public async disconnectLlmConfig(
    csrfToken: string | null
  ): Promise<DisconnectLlmResult> {
    const res = await deleteAiConnectionConfig({
      csrfToken: csrfToken ?? this.csrfToken,
      fetchImpl: this.fetchImpl,
    });
    if (res.ok) {
      return { ok: true, llm: mapAiStatusToLlmConfig(res) };
    }
    return {
      ok: false,
      error: res.message || "AI 연결 해제 요청에 실패했습니다.",
    };
  }

  public async refreshRepositories(): Promise<RepositoryCandidate[]> {
    const res = await this.refreshRepositoriesSafe();
    return res.ok ? (res.repositories ?? []) : [];
  }

  public async refreshRepositoriesSafe(): Promise<RefreshRepositoriesResult> {
    if (!this.importAdapter) {
      return { ok: false, error: "저장소 서비스에 연결되지 않았습니다." };
    }
    const boot = await this.importAdapter.bootstrapSession({
      skipRecoverLatestRun: true,
    });
    if (!boot.ok) {
      return { ok: false, error: boot.fault.message };
    }
    return {
      ok: true,
      repositories: boot.data.repositories
        .filter((repo) => !this.deletedRepoIds.has(repo.repoId))
        .map(mapRepoOptionToCandidate),
    };
  }

  public async discoverPublicGitHubRepos(options?: {
    owner?: string;
    query?: string;
  }): Promise<DiscoverPublicReposResult> {
    const runtimeReq = this.createRuntimeApiRequest();
    if (!runtimeReq) {
      return { ok: false, error: "저장소 검색 서비스에 연결되지 않았습니다." };
    }
    const params = new URLSearchParams();
    if (options?.owner?.trim()) params.set("owner", options.owner.trim());
    if (options?.query?.trim()) params.set("q", options.query.trim());
    const qs = params.toString();
    const url = `${runtimeReq.basePrefix}/v1/sources/github/public-repos${qs ? `?${qs}` : ""}`;
    try {
      const res = await runtimeReq.fetchApi(url, {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        let msg = `GitHub 공개 저장소를 불러오지 못했습니다 (HTTP ${res.status}).`;
        try {
          const parsed = (await res.json()) as {
            error?: { message?: string };
          };
          if (parsed?.error?.message) msg = parsed.error.message;
        } catch {
          // ignore
        }
        return { ok: false, error: msg };
      }
      const data = (await res.json()) as {
        github_login?: string;
        target_owner?: string;
        items?: Array<{
          provider_resource_id?: string;
          full_name?: string;
          description?: string;
          primary_language?: string;
          default_branch?: string;
          html_url?: string;
          pushed_at?: string | null;
          already_added?: boolean;
          source_resource_id?: string | null;
        }>;
      };
      const items: DiscoverableGitHubRepo[] = Array.isArray(data.items)
        ? data.items
            .filter((item) => Boolean(item.full_name))
            .map((item) => ({
              providerResourceId: String(item.provider_resource_id ?? ""),
              fullName: String(item.full_name ?? ""),
              description: String(item.description ?? ""),
              primaryLanguage: String(item.primary_language ?? ""),
              defaultBranch: String(item.default_branch ?? "main"),
              htmlUrl:
                String(item.html_url ?? "") ||
                `https://github.com/${String(item.full_name ?? "")}`,
              pushedAt: item.pushed_at ?? null,
              alreadyAdded: Boolean(item.already_added),
              sourceResourceId: item.source_resource_id ?? null,
            }))
        : [];
      return {
        ok: true,
        githubLogin: data.github_login ?? "",
        targetOwner: data.target_owner ?? "",
        items,
      };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "GitHub 공개 저장소 조회 중 오류가 발생했습니다.",
      };
    }
  }

  public async addPublicGitHubRepo(
    repositoryFullName: string
  ): Promise<AddPublicRepoResult> {
    const trimmed = repositoryFullName.trim();
    if (!trimmed) {
      return { ok: false, error: "owner/repo 형식의 저장소 이름을 입력해 주세요." };
    }
    const runtimeReq = this.createRuntimeApiRequest();
    if (!runtimeReq) {
      return { ok: false, error: "저장소 추가 서비스에 연결되지 않았습니다." };
    }
    try {
      const res = await runtimeReq.fetchApi(
        `${runtimeReq.basePrefix}/v1/sources/github/public-repos`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ repository_full_name: trimmed }),
        }
      );
      if (!res.ok) {
        let msg = `공개 저장소 추가에 실패했습니다 (HTTP ${res.status}).`;
        try {
          const parsed = (await res.json()) as {
            error?: { message?: string };
          };
          if (parsed?.error?.message) msg = parsed.error.message;
        } catch {
          // ignore
        }
        return { ok: false, error: msg };
      }
      const data = (await res.json()) as {
        resource?: BootstrapResourceItem;
        readded_after_purge?: boolean;
      };
      if (!data.resource?.source_resource_id) {
        return {
          ok: false,
          error: "서버에서 추가된 저장소 정보를 반환하지 않았습니다.",
        };
      }
      const addedCandidate = mapRepoOptionToCandidate(
        mapBootstrapResourceToPublicOption(data.resource)
      );
      this.deletedRepoIds.delete(addedCandidate.repoId);

      // Sync importAdapter's internal allowlist so Step 1 import recognizes the new repo immediately
      let refreshedRepos: RepositoryCandidate[] | undefined;
      const refreshed = await this.refreshRepositoriesSafe();
      if (refreshed.ok && refreshed.repositories) {
        const hasAdded = refreshed.repositories.some(
          (r) => r.repoId === addedCandidate.repoId
        );
        refreshedRepos = hasAdded
          ? refreshed.repositories.map((r) =>
              r.repoId === addedCandidate.repoId
                ? {
                    ...r,
                    description: r.description || addedCandidate.description,
                    primaryLanguage:
                      r.primaryLanguage || addedCandidate.primaryLanguage,
                    defaultBranch:
                      r.defaultBranch || addedCandidate.defaultBranch,
                    lastPushedAt: r.lastPushedAt || addedCandidate.lastPushedAt,
                  }
                : r
            )
          : [addedCandidate, ...refreshed.repositories];
      }

      return {
        ok: true,
        repository: addedCandidate,
        repositories: refreshedRepos,
        readdedAfterPurge: Boolean(data.readded_after_purge),
      };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "공개 저장소 추가 중 네트워크 오류가 발생했습니다.",
      };
    }
  }

  public async previewDeleteProjectRepository(
    repoId: string
  ): Promise<PreviewDeleteProjectResult> {
    if (!this.memoryOpsAdapter) {
      return { ok: false, error: "삭제 서비스에 연결되지 않았습니다." };
    }
    const res = await this.memoryOpsAdapter.previewSourceDeletion(repoId);
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    const c = res.data.impact_counts;
    return {
      ok: true,
      impact: {
        workEvents: c.work_events,
        facts: c.facts,
        claims: c.claims_draft + c.claims_edited + c.claims_approved,
        exports: c.server_exports,
        sourceObjects: c.contributions + c.search_index_entries,
      },
    };
  }

  public async deleteProjectRepository(
    repoId: string
  ): Promise<DeleteProjectRepositoryResult> {
    if (!this.memoryOpsAdapter) {
      return { ok: false, error: "삭제 서비스에 연결되지 않았습니다." };
    }
    const preview = await this.memoryOpsAdapter.previewSourceDeletion(repoId);
    if (!preview.ok) {
      return { ok: false, error: preview.error.message };
    }
    const confirm = await this.memoryOpsAdapter.confirmSourceDeletion({
      source_resource_id: repoId,
      preview_token: preview.data.preview_token,
      expected_resource_version: preview.data.resource_version,
      expected_impact_scope_version: preview.data.impact_scope_version,
      acknowledge_irreversible_purge: true,
      idempotency_key: generateUuidV4(),
    });
    if (!confirm.ok) {
      return { ok: false, error: confirm.error.message };
    }

    this.deletedRepoIds.add(repoId);
    this.activeEventsByRepo.delete(repoId);
    this.rejectedEventsByRepo.delete(repoId);
    this.maxClaimTsByRepo.delete(repoId);
    this.maxExportTsByRepo.delete(repoId);

    // Wait briefly (best-effort, <= ~4.5s) for cm-worker 5-component purge to reach SUCCEEDED
    // so immediately re-adding the same GitHub repository in Step 1 starts clean from scratch.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const statusRes = await this.memoryOpsAdapter
        .getDeletionJobStatus(confirm.data.deletion_job_id)
        .catch(() => null);
      if (
        statusRes &&
        statusRes.ok &&
        (statusRes.data.status === "SUCCEEDED" ||
          statusRes.data.status === "PARTIAL" ||
          statusRes.data.status === "FAILED")
      ) {
        break;
      }
      if (attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 900));
      }
    }

    await this.syncPipelineState({ deleteRepoId: repoId });
    await this.importAdapter
      ?.bootstrapSession({ skipRecoverLatestRun: true })
      .catch(() => undefined);

    return { ok: true, jobId: confirm.data.deletion_job_id };
  }

  public getMemoryOpsAdapter(): MemoryOpsAdapter | null {
    return this.memoryOpsAdapter;
  }

  public async refreshWorkEvents(repoId: string): Promise<WorkEventSummaryItem[]> {
    const res = await this.refreshWorkEventsSafe(repoId);
    return res.ok ? (res.workEvents ?? []) : [];
  }

  public async refreshWorkEventsSafe(
    repoId: string,
    options?: { includeRejected?: boolean }
  ): Promise<RefreshWorkEventsResult> {
    if (!this.eventAdapter) {
      return { ok: false, error: "작업 이벤트 서비스에 연결되지 않았습니다." };
    }
    const collectByStatus = async (
      status: "ALL" | "REJECTED",
      maxPages: number
    ): Promise<{ ok: boolean; items: WorkEventSummaryItem[]; error?: string }> => {
      const out: WorkEventSummaryItem[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < maxPages; page += 1) {
        const res = await this.eventAdapter!.listWorkEvents({
          source_resource_id: repoId,
          status,
          limit: 100,
          cursor,
        });
        if (!res.ok) {
          return { ok: false, items: out, error: res.error.message };
        }
        out.push(...res.data.items);
        if (!res.data.page.has_more || !res.data.page.next_cursor) {
          break;
        }
        cursor = res.data.page.next_cursor;
      }
      return { ok: true, items: out };
    };

    const shouldFetchRejected = options?.includeRejected !== false;

    const [activeRes, rejectedRes] = await Promise.all([
      collectByStatus("ALL", 5),
      shouldFetchRejected
        ? collectByStatus("REJECTED", 2)
        : Promise.resolve({
            ok: true,
            items: this.rejectedEventsByRepo.get(repoId) ?? [],
          }),
    ]);
    if (!activeRes.ok) {
      return { ok: false, error: activeRes.error };
    }
    this.activeEventsByRepo.set(repoId, activeRes.items);
    if (shouldFetchRejected && rejectedRes.ok) {
      this.rejectedEventsByRepo.set(repoId, rejectedRes.items);
    }

    return { ok: true, workEvents: this.mergeCachedRepoEvents(repoId) };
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
    events: WorkEventSummaryItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const candidates = events.filter(
      (e) => e.status === "CANDIDATE" || e.status === "STALE"
    );
    const repoId = events[0]?.source_resource_id;
    const safeRefresh = async (id?: string) => {
      if (!id) return undefined;
      const r = await this.refreshWorkEventsSafe(id, { includeRejected: false });
      return r.ok ? r.workEvents : undefined;
    };
    if (candidates.length === 0) {
      return {
        ok: true,
        workEvents:
          repoId && this.activeEventsByRepo.has(repoId)
            ? this.mergeCachedRepoEvents(repoId)
            : await safeRefresh(repoId),
      };
    }
    options?.onProgress?.(0, candidates.length);
    const res = await this.eventAdapter.bulkConfirmWorkEvents({
      items: candidates.map((e) => ({
        event_id: e.event_id,
        expected_version: e.version,
      })),
    });
    options?.onProgress?.(candidates.length, candidates.length);
    if (!res.ok) {
      const refreshed = await safeRefresh(repoId);
      return { ok: false, workEvents: refreshed, error: res.error.message };
    }
    if (res.data.failed_count > 0) {
      const refreshed = await safeRefresh(repoId);
      return {
        ok: false,
        workEvents: refreshed,
        error:
          res.data.confirmed_count > 0
            ? `${res.data.confirmed_count}건은 확정되었으나 ${res.data.failed_count}건은 버전 충돌·정책 제한으로 확정하지 못했습니다. 목록을 새로고침했습니다.`
            : "선택한 작업 단위의 버전이 변경되었거나 확정할 수 없는 상태입니다. 목록을 새로고침했습니다.",
      };
    }
    const blockedSkips = res.data.results.filter(
      (r) => r.outcome === "SKIPPED" && Boolean(r.error_code)
    );
    if (blockedSkips.length > 0) {
      const refreshed = await safeRefresh(repoId);
      return {
        ok: false,
        workEvents: refreshed,
        error:
          res.data.confirmed_count > 0
            ? `${res.data.confirmed_count}건은 확정되었으나 ${blockedSkips.length}건은 정책 제한 또는 비활성 상태로 건너뛰었습니다. 목록을 새로고침했습니다.`
            : "정책 제한 또는 비활성 상태로 인해 새로 확정된 작업 단위가 없습니다. 목록을 새로고침했습니다.",
      };
    }
    if (
      candidates.length > 0 &&
      res.data.confirmed_count === 0 &&
      res.data.skipped_count > 0
    ) {
      const refreshed = await safeRefresh(repoId);
      return {
        ok: false,
        workEvents: refreshed,
        error:
          "정책 제한 또는 이미 처리된 상태로 인해 새로 확정된 작업 단위가 없습니다. 목록을 새로고침했습니다.",
      };
    }
    if (repoId && this.activeEventsByRepo.has(repoId)) {
      const versionByEventId = new Map<string, number>();
      for (const item of res.data.results) {
        if (
          (item.outcome === "CONFIRMED" || item.outcome === "ALREADY_CONFIRMED") &&
          typeof item.version === "number"
        ) {
          versionByEventId.set(item.event_id, item.version);
        }
      }
      const nowIso = new Date().toISOString();
      const updatedActive = (this.activeEventsByRepo.get(repoId) ?? []).map(
        (ev) => {
          const nextVersion = versionByEventId.get(ev.event_id);
          if (nextVersion === undefined) return ev;
          return {
            ...ev,
            status: "CONFIRMED" as const,
            version: nextVersion,
            etag: `"v${nextVersion}"`,
            reviewed_at: nowIso,
            updated_at: nowIso,
            allowed_actions: ev.allowed_actions.filter((a) => a !== "CONFIRM"),
          };
        }
      );
      this.activeEventsByRepo.set(repoId, updatedActive);
      return { ok: true, workEvents: this.mergeCachedRepoEvents(repoId) };
    }
    return { ok: true, workEvents: await safeRefresh(repoId) };
  }

  public async editWorkEvent(input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }): Promise<{
    ok: boolean;
    workEvents?: WorkEventSummaryItem[];
    detail?: WorkEventDetailResponse;
    error?: string;
  }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const repoId = input.event.source_resource_id;
    const res = await this.eventAdapter.editWorkEvent({
      event_id: input.event.event_id,
      expected_version: input.event.version,
      title: input.title,
      problem: input.problem,
      action: input.action,
      outcome: input.outcome,
    });
    if (!res.ok) {
      const refreshRes = await this.refreshWorkEventsSafe(repoId, {
        includeRejected: false,
      });
      return {
        ok: false,
        workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
        error: res.error.message,
      };
    }
    if (this.activeEventsByRepo.has(repoId)) {
      const patched = this.toSummaryItem(res.data, input.event);
      const nextActive = (this.activeEventsByRepo.get(repoId) ?? []).map((ev) =>
        ev.event_id === patched.event_id ? patched : ev
      );
      this.activeEventsByRepo.set(repoId, nextActive);
      return {
        ok: true,
        workEvents: this.mergeCachedRepoEvents(repoId),
        detail: res.data,
      };
    }
    const refreshRes = await this.refreshWorkEventsSafe(repoId, {
      includeRejected: false,
    });
    return {
      ok: true,
      workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
      detail: res.data,
    };
  }

  public async excludeWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    const compositeSkipped = events.filter(
      (e) => e.anchor_mode === "USER_COMPOSITE" && e.status !== "REJECTED"
    );
    const targets = events.filter(
      (e) => e.status !== "REJECTED" && e.anchor_mode !== "USER_COMPOSITE"
    );
    const repoId = events[0]?.source_resource_id;
    if (targets.length === 0) {
      return {
        ok: false,
        error:
          compositeSkipped.length > 0
            ? "병합된 작업(USER_COMPOSITE)은 직접 제외할 수 없습니다. 먼저 '병합 해제'를 실행해 주세요."
            : "제외할 수 있는 작업 단위가 없습니다.",
      };
    }
    let firstError: string | undefined;
    let completed = 0;
    const rejectedItems: WorkEventSummaryItem[] = [];
    options?.onProgress?.(0, targets.length);
    await runWithConcurrency(targets, 4, async (ev) => {
      const res = await this.eventAdapter!.rejectWorkEvent({
        event_id: ev.event_id,
        expected_version: ev.version,
        reason: "USER_EXCLUDED_IN_EVENT_INBOX",
      });
      completed += 1;
      options?.onProgress?.(completed, targets.length);
      if (!res.ok) {
        if (!firstError) firstError = res.error.message;
        return;
      }
      rejectedItems.push(this.toSummaryItem(res.data, ev));
    });
    if (!firstError && repoId && this.activeEventsByRepo.has(repoId)) {
      const rejectedIds = new Set(rejectedItems.map((item) => item.event_id));
      const nextActive = (this.activeEventsByRepo.get(repoId) ?? []).filter(
        (ev) => !rejectedIds.has(ev.event_id)
      );
      const existingRejected = (
        this.rejectedEventsByRepo.get(repoId) ?? []
      ).filter((ev) => !rejectedIds.has(ev.event_id));
      this.activeEventsByRepo.set(repoId, nextActive);
      this.rejectedEventsByRepo.set(repoId, [
        ...rejectedItems,
        ...existingRejected,
      ]);
      const merged = this.mergeCachedRepoEvents(repoId);
      if (compositeSkipped.length > 0) {
        return {
          ok: false,
          workEvents: merged,
          error: `${targets.length}건 제외 완료 · 병합된 작업(USER_COMPOSITE) ${compositeSkipped.length}건은 '병합 해제' 후 제외할 수 있습니다.`,
        };
      }
      return { ok: true, workEvents: merged };
    }
    const refreshRes = repoId
      ? await this.refreshWorkEventsSafe(repoId)
      : undefined;
    const refreshed = refreshRes?.ok ? refreshRes.workEvents : undefined;
    if (firstError) {
      return { ok: false, workEvents: refreshed, error: firstError };
    }
    if (compositeSkipped.length > 0) {
      return {
        ok: false,
        workEvents: refreshed,
        error: `${targets.length}건 제외 완료 · 병합된 작업(USER_COMPOSITE) ${compositeSkipped.length}건은 '병합 해제' 후 제외할 수 있습니다.`,
      };
    }
    return { ok: true, workEvents: refreshed };
  }

  public async restoreWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    if (!this.eventAdapter?.reopenWorkEvent) {
      return { ok: false, error: "작업 복원 기능이 지원되지 않습니다." };
    }
    const targets = events.filter((e) => e.status === "REJECTED");
    const repoId = events[0]?.source_resource_id;
    let firstError: string | undefined;
    let completed = 0;
    const reopenedItems: WorkEventSummaryItem[] = [];
    options?.onProgress?.(0, targets.length);
    await runWithConcurrency(targets, 4, async (ev) => {
      const res = await this.eventAdapter!.reopenWorkEvent!({
        event_id: ev.event_id,
        expected_version: ev.version,
        reason: "USER_RESTORED_IN_EVENT_INBOX",
      });
      completed += 1;
      options?.onProgress?.(completed, targets.length);
      if (!res.ok) {
        if (!firstError) firstError = res.error.message;
        return;
      }
      reopenedItems.push(this.toSummaryItem(res.data, ev));
    });
    if (!firstError && repoId && this.activeEventsByRepo.has(repoId)) {
      const reopenedIds = new Set(reopenedItems.map((item) => item.event_id));
      const existingActive = (this.activeEventsByRepo.get(repoId) ?? []).filter(
        (ev) => !reopenedIds.has(ev.event_id)
      );
      const nextRejected = (
        this.rejectedEventsByRepo.get(repoId) ?? []
      ).filter((ev) => !reopenedIds.has(ev.event_id));
      this.activeEventsByRepo.set(repoId, [...reopenedItems, ...existingActive]);
      this.rejectedEventsByRepo.set(repoId, nextRejected);
      return { ok: true, workEvents: this.mergeCachedRepoEvents(repoId) };
    }
    const refreshRes = repoId
      ? await this.refreshWorkEventsSafe(repoId)
      : undefined;
    const refreshed = refreshRes?.ok ? refreshRes.workEvents : undefined;
    if (firstError) {
      return { ok: false, workEvents: refreshed, error: firstError };
    }
    return { ok: true, workEvents: refreshed };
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
    const repoId = input.event.source_resource_id;
    const res = await this.eventAdapter.splitWorkEvent({
      event_id: input.event.event_id,
      expected_version: input.event.version,
      partitions: input.partitions,
      reason: input.reason ?? "User split mixed-purpose event into focused scopes",
    });
    if (!res.ok) {
      const refreshRes = await this.refreshWorkEventsSafe(repoId, {
        includeRejected: false,
      });
      return {
        ok: false,
        workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
        error: res.error.message,
      };
    }
    if (
      this.activeEventsByRepo.has(repoId) &&
      res.data.created_segments.length > 0
    ) {
      const segments = res.data.created_segments.map((seg) =>
        this.toSummaryItem(seg, input.event)
      );
      const prevActive = this.activeEventsByRepo.get(repoId) ?? [];
      const nextActive: WorkEventSummaryItem[] = [];
      let replaced = false;
      for (const ev of prevActive) {
        if (ev.event_id === input.event.event_id) {
          nextActive.push(...segments);
          replaced = true;
        } else {
          nextActive.push(ev);
        }
      }
      if (!replaced) {
        nextActive.unshift(...segments);
      }
      this.activeEventsByRepo.set(repoId, nextActive);
      return {
        ok: true,
        result: res.data,
        workEvents: this.mergeCachedRepoEvents(repoId),
      };
    }
    const refreshRes = await this.refreshWorkEventsSafe(repoId, {
      includeRejected: false,
    });
    return {
      ok: true,
      result: res.data,
      workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
    };
  }

  public async unsplitWorkEvent(input: {
    event: WorkEventSummaryItem;
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: UnsplitWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }> {
    if (!this.eventAdapter?.unsplitWorkEvent) {
      return { ok: false, error: "분할 취소 기능이 지원되지 않습니다." };
    }
    const repoId = input.event.source_resource_id;
    const res = await this.eventAdapter.unsplitWorkEvent({
      event_id: input.event.event_id,
      expected_version: input.event.version,
      reason:
        input.reason ?? "User restored original WorkEvent from split segments",
    });
    if (!res.ok) {
      const refreshRes = await this.refreshWorkEventsSafe(repoId, {
        includeRejected: false,
      });
      return {
        ok: false,
        workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
        error: res.error.message,
      };
    }
    if (this.activeEventsByRepo.has(repoId)) {
      const supersededIds = new Set(res.data.superseded_segment_ids);
      supersededIds.add(input.event.event_id);
      const restored = this.toSummaryItem(res.data.restored_parent);
      const prevActive = this.activeEventsByRepo.get(repoId) ?? [];
      const nextActive: WorkEventSummaryItem[] = [];
      let inserted = false;
      for (const ev of prevActive) {
        if (supersededIds.has(ev.event_id)) {
          if (!inserted) {
            nextActive.push(restored);
            inserted = true;
          }
        } else if (ev.event_id !== restored.event_id) {
          nextActive.push(ev);
        }
      }
      if (!inserted) {
        nextActive.unshift(restored);
      }
      this.activeEventsByRepo.set(repoId, nextActive);
      const prevRejected = this.rejectedEventsByRepo.get(repoId) ?? [];
      this.rejectedEventsByRepo.set(
        repoId,
        prevRejected.filter((ev) => !supersededIds.has(ev.event_id))
      );
      return {
        ok: true,
        result: res.data,
        workEvents: this.mergeCachedRepoEvents(repoId),
      };
    }
    const refreshRes = await this.refreshWorkEventsSafe(repoId);
    return {
      ok: true,
      result: res.data,
      workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
    };
  }

  public async mergeWorkEvents(input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
    revokeCannotLinkConstraintIds?: string[];
  }): Promise<{
    ok: boolean;
    result?: MergeWorkEventsResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
    cannotLinkConflicts?: CannotLinkConflictItem[];
  }> {
    if (!this.eventAdapter) return { ok: false, error: "연결되지 않음" };
    if (input.members.length < 2) {
      return {
        ok: false,
        error: "병합(USER_COMPOSITE)하려면 활성 작업 단위 2개 이상을 선택해야 합니다.",
      };
    }
    const repoId = input.members[0].source_resource_id;
    if (
      input.revokeCannotLinkConstraintIds &&
      input.revokeCannotLinkConstraintIds.length > 0
    ) {
      if (!this.eventAdapter.revokeEventConstraints) {
        return {
          ok: false,
          error: "분리 제약(CANNOT_LINK) 해제 기능이 지원되지 않습니다.",
        };
      }
      const revokeRes = await this.eventAdapter.revokeEventConstraints({
        constraint_ids: input.revokeCannotLinkConstraintIds,
        reason:
          input.reason ??
          "User explicitly revoked SPLIT/USER CANNOT_LINK constraint to re-merge events",
      });
      if (!revokeRes.ok) {
        return {
          ok: false,
          error: revokeRes.error.message,
        };
      }
    }
    const res = await this.eventAdapter.mergeWorkEvents({
      members: input.members.map((m) => ({
        event_id: m.event_id,
        expected_version: m.version,
      })),
      title: input.title,
      reason: input.reason ?? "User merged related work events into one deliverable",
    });
    if (!res.ok) {
      const refreshRes = await this.refreshWorkEventsSafe(repoId, {
        includeRejected: false,
      });
      return {
        ok: false,
        workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
        error: res.error.message,
        cannotLinkConflicts: res.error.cannotLinkConflicts,
      };
    }
    if (this.activeEventsByRepo.has(repoId) && res.data.composite_event) {
      const compositeItem = this.toSummaryItem(
        res.data.composite_event,
        input.members[0]
      );
      const superseded = new Set(
        res.data.superseded_member_ids.length > 0
          ? res.data.superseded_member_ids
          : input.members.map((m) => m.event_id)
      );
      const prevActive = this.activeEventsByRepo.get(repoId) ?? [];
      const nextActive: WorkEventSummaryItem[] = [];
      let inserted = false;
      for (const ev of prevActive) {
        if (superseded.has(ev.event_id)) {
          if (!inserted) {
            nextActive.push(compositeItem);
            inserted = true;
          }
        } else if (ev.event_id !== compositeItem.event_id) {
          nextActive.push(ev);
        }
      }
      if (!inserted) {
        nextActive.unshift(compositeItem);
      }
      this.activeEventsByRepo.set(repoId, nextActive);
      return {
        ok: true,
        result: res.data,
        workEvents: this.mergeCachedRepoEvents(repoId),
      };
    }
    const refreshRes = await this.refreshWorkEventsSafe(repoId, {
      includeRejected: false,
    });
    return {
      ok: true,
      result: res.data,
      workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
    };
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
    const repoId = input.event.source_resource_id;
    const res = await this.eventAdapter.dissolveWorkEvent({
      event_id: input.event.event_id,
      expected_version: input.event.version,
      reason: input.reason ?? "User dissolved USER_COMPOSITE event",
    });
    if (!res.ok) {
      const refreshRes = await this.refreshWorkEventsSafe(repoId, {
        includeRejected: false,
      });
      return {
        ok: false,
        workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
        error: res.error.message,
      };
    }
    if (
      this.activeEventsByRepo.has(repoId) &&
      res.data.restored_members.length > 0
    ) {
      const restored = res.data.restored_members.map((m) =>
        this.toSummaryItem(m, input.event)
      );
      const restoredIds = new Set(restored.map((m) => m.event_id));
      const prevActive = this.activeEventsByRepo.get(repoId) ?? [];
      const nextActive: WorkEventSummaryItem[] = [];
      let replaced = false;
      for (const ev of prevActive) {
        if (ev.event_id === input.event.event_id) {
          nextActive.push(...restored);
          replaced = true;
        } else if (!restoredIds.has(ev.event_id)) {
          nextActive.push(ev);
        }
      }
      if (!replaced) {
        nextActive.unshift(...restored);
      }
      this.activeEventsByRepo.set(repoId, nextActive);
      return {
        ok: true,
        result: res.data,
        workEvents: this.mergeCachedRepoEvents(repoId),
      };
    }
    const refreshRes = await this.refreshWorkEventsSafe(repoId, {
      includeRejected: false,
    });
    return {
      ok: true,
      result: res.data,
      workEvents: refreshRes.ok ? refreshRes.workEvents : undefined,
    };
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
    let res = await this.claimAdapter.extractEventFacts({ event_id: eventId });
    if (!res.ok && this.isEventNotConfirmedError(res.error)) {
      const confirmedOk = await this.ensureWorkEventConfirmed(eventId);
      if (confirmedOk) {
        res = await this.claimAdapter.extractEventFacts({ event_id: eventId });
      }
    }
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
  }): Promise<{
    ok: boolean;
    fact?: FactSummaryItem;
    invalidatedClaimsCount?: number;
    invalidatedClaimAtomsCount?: number;
    error?: string;
  }> {
    if (!this.claimAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.claimAdapter.editFact({
      fact_id: input.fact.fact_id,
      expected_version: input.fact.version,
      predicate: input.predicate,
      object_text: input.objectText,
      reason: input.reason ?? "User refined canonical fact wording",
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return {
      ok: true,
      fact: res.data.fact,
      invalidatedClaimsCount: res.data.invalidated_counts?.claims ?? 0,
      invalidatedClaimAtomsCount: res.data.invalidated_counts?.claim_atoms ?? 0,
    };
  }

  public async rejectFact(input: {
    fact: FactSummaryItem;
    reason: string;
  }): Promise<{
    ok: boolean;
    fact?: FactSummaryItem;
    invalidatedClaimsCount?: number;
    invalidatedClaimAtomsCount?: number;
    error?: string;
  }> {
    if (!this.claimAdapter) return { ok: false, error: "연결되지 않음" };
    const res = await this.claimAdapter.rejectFact({
      fact_id: input.fact.fact_id,
      expected_version: input.fact.version,
      reason: input.reason || "USER_REJECTED_IN_FACT_REVIEW",
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return {
      ok: true,
      fact: res.data.fact,
      invalidatedClaimsCount: res.data.invalidated_counts?.claims ?? 0,
      invalidatedClaimAtomsCount: res.data.invalidated_counts?.claim_atoms ?? 0,
    };
  }

  public async reopenFact(input: {
    fact: FactSummaryItem;
    reason?: string;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    if (!this.claimAdapter?.reopenFact) {
      return { ok: false, error: "사실 복원 서비스에 연결되지 않았습니다." };
    }
    const res = await this.claimAdapter.reopenFact({
      fact_id: input.fact.fact_id,
      expected_version: input.fact.version,
      reason: input.reason ?? "USER_REOPENED_IN_FACT_REVIEW",
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, fact: res.data.fact };
  }

  public async refreshProposalForEvent(
    proposal: ProposalItem
  ): Promise<{ ok: boolean; patch?: ProposalMutationPatch; error?: string }> {
    if (!this.claimAdapter || !proposal.claimId) {
      return { ok: false, error: "갱신할 클레임 정보가 없습니다." };
    }
    const detailRes = await this.claimAdapter.getClaimDetail(proposal.claimId);
    if (!detailRes.ok) {
      return { ok: false, error: detailRes.error.message };
    }
    const detail = detailRes.data;
    const verification = mapVerification(detail.computed_verification);
    const atoms = mapClaimAtoms(detail.atoms, proposal.anchorRef);
    const nextStatus: ProposalItem["status"] =
      detail.status === "APPROVED"
        ? "confirmed"
        : detail.status === "REJECTED"
          ? "excluded"
          : "pending";
    const approvable =
      verification !== "UNVERIFIED" &&
      (detail.status === "APPROVED" ||
        (detail.approvable &&
          detail.status !== "DRAFT" &&
          detail.status !== "DRAFT_INVALID" &&
          detail.status !== "STALE"));
    return {
      ok: true,
      patch: {
        proposalId: proposal.id,
        claimId: detail.claim_id,
        claimVersion: detail.version,
        supportGraphEpoch: detail.support_graph_epoch,
        verification,
        atoms,
        status: nextStatus,
        approvable,
      },
    };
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
      (activeRun.status === "partial" ||
        activeRun.status === "failed" ||
        activeRun.status === "canceled") &&
      activeRun.retryPolicy.allowed
    ) {
      const retryRes = await this.importAdapter.retryImportRun(activeRun.runId, {
        expectedRunVersion: activeRun.runVersion,
        mode: "new_retry",
      });
      if (retryRes.ok) {
        activeRun = retryRes.data.run;
      }
    } else if (
      (activeRun.status === "failed" ||
        activeRun.contractStatus === "FAILED" ||
        activeRun.contractStatus === "PARTIAL" ||
        activeRun.contractStatus === "PARTIAL_WITH_LIMIT") &&
      !activeRun.retryPolicy.allowed &&
      this.importAdapter.abandonImportRun
    ) {
      // Previously stuck non-retryable terminal run (e.g. legacy AUTH_REVOKED / PLAN_DRIFT):
      // abandon it cleanly (restoring live-verified public repo policy if needed) and start a fresh run.
      options.onProgress({
        stageMode: "import",
        percent: 18,
        currentMessage:
          "이전 실패 실행 기록을 정리하고 새 공개 스냅샷 수집을 시작하는 중입니다...",
        logs: markLog(0, "running"),
      });
      const abandonRes = await this.importAdapter.abandonImportRun(
        activeRun.runId
      );
      if (abandonRes.ok) {
        const freshStart = await this.importAdapter.startInitialImport({
          repoId: options.repository.repoId,
        });
        if (freshStart.ok) {
          activeRun = freshStart.data.run;
        }
      }
    }

    // Adaptive polling keeping request rate well below EdgeGuard 60 req/min limit (<25 req/min).
    // Preserves last known backend progress snapshot and enforces strict monotonicity so the
    // progress bar never oscillates backwards between even/odd poll ticks.
    const maxPolls = 90;
    let consecutivePollErrors = 0;
    let lastSnap: ImportRunProgressSnapshot | null = null;
    let lastReportedPercent = 18;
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

      if (pollCount === 0 || pollCount % 2 === 0) {
        const fetchedSnap =
          (await this.importAdapter.getImportRunProgress?.(activeRun.runId)) ??
          null;
        if (fetchedSnap) {
          lastSnap = fetchedSnap;
        }
      }
      const rawPct =
        lastSnap && typeof lastSnap.overallPercent === "number"
          ? Math.max(20, Math.min(86, Math.round(lastSnap.overallPercent * 0.86)))
          : Math.min(24, 18 + Math.floor(pollCount / 2));
      const pct = Math.max(lastReportedPercent, rawPct);
      lastReportedPercent = pct;

      const activeStage = lastSnap?.stages?.find(
        (st) => st.status === "active"
      );
      const stageMessage = activeStage
        ? [activeStage.label, activeStage.detail].filter(Boolean).join(" · ")
        : lastSnap?.currentStage &&
            !/^[a-z0-9_]+$/.test(String(lastSnap.currentStage))
          ? String(lastSnap.currentStage)
          : "GitHub 공개 PR · 커밋 스냅샷을 수집 중입니다...";

      options.onProgress({
        stageMode: "import",
        syncRunId: activeRun.runId,
        percent: pct,
        currentMessage: stageMessage,
        logs: markLog(0, "running", stageMessage),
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
      activeRun.status === "permission_revoked" ||
      activeRun.status === "partial" ||
      activeRun.status === "limit_reached" ||
      !activeRun.readiness.importReady
    ) {
      const isRateLimited =
        activeRun.limitDetail?.kind === "rate_limited" ||
        activeRun.error?.code === "RATE_LIMITED" ||
        activeRun.error?.code === "PROVIDER_RATE_LIMITED" ||
        (activeRun.remainingRange ?? "").includes("RATE_LIMITED");
      const errMsg =
        activeRun.status === "partial" && activeRun.retryPolicy.allowed
          ? isRateLimited
            ? "GitHub API 요청 제한으로 수집이 일시 중단되었습니다. 지금까지 수집된 구간은 체크포인트에 저장되었으니 잠시 후 '다시 시도'를 눌러 이어서 완료해 주세요."
            : "일시적인 오류로 수집이 중단되었습니다. 저장된 체크포인트부터 '다시 시도'를 누르면 이어서 완료됩니다."
          : activeRun.error?.message ??
            activeRun.limitDetail?.explanation ??
            "저장소 스냅샷 수집이 완료되지 않았습니다. '다시 시도'를 눌러 다시 진행해 주세요.";
      return {
        ok: false,
        phase: isRateLimited
          ? "rate_limited"
          : activeRun.status === "limit_reached"
            ? "partial_with_limit"
            : "failed",
        syncRunId: activeRun.runId,
        workEvents: [],
        logs: markLog(0, "failed", errMsg),
        errorCode:
          activeRun.error?.code ??
          activeRun.failureReason ??
          (activeRun.status === "limit_reached"
            ? "LIMIT_EXCEEDED"
            : activeRun.status === "partial"
              ? "IMPORT_PARTIAL"
              : "IMPORT_FAILED"),
        errorMessage: errMsg,
        retryable:
          activeRun.retryPolicy.allowed ||
          (activeRun.status !== "permission_revoked" &&
            Boolean(this.importAdapter.abandonImportRun)),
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

    const [eventsRes, rejectedRes] = await Promise.all([
      this.eventAdapter.listWorkEvents({
        source_resource_id: options.repository.repoId,
        status: "ALL",
        limit: 100,
      }),
      this.eventAdapter.listWorkEvents({
        source_resource_id: options.repository.repoId,
        status: "REJECTED",
        limit: 100,
      }),
    ]);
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

    // Continue pagination from page 1 cursor instead of discarding page 1
    const allActive: WorkEventSummaryItem[] = [...eventsRes.data.items];
    let activeCursor =
      eventsRes.data.page.has_more && eventsRes.data.page.next_cursor
        ? eventsRes.data.page.next_cursor
        : undefined;
    for (let page = 1; page < 5 && activeCursor; page += 1) {
      const nextRes = await this.eventAdapter.listWorkEvents({
        source_resource_id: options.repository.repoId,
        status: "ALL",
        limit: 100,
        cursor: activeCursor,
      });
      if (!nextRes.ok) break;
      allActive.push(...nextRes.data.items);
      activeCursor =
        nextRes.data.page.has_more && nextRes.data.page.next_cursor
          ? nextRes.data.page.next_cursor
          : undefined;
    }

    const allRejected: WorkEventSummaryItem[] = rejectedRes.ok
      ? [...rejectedRes.data.items]
      : [];
    if (rejectedRes.ok && rejectedRes.data.page.has_more && rejectedRes.data.page.next_cursor) {
      const nextRejRes = await this.eventAdapter.listWorkEvents({
        source_resource_id: options.repository.repoId,
        status: "REJECTED",
        limit: 100,
        cursor: rejectedRes.data.page.next_cursor,
      });
      if (nextRejRes.ok) {
        allRejected.push(...nextRejRes.data.items);
      }
    }
    this.activeEventsByRepo.set(options.repository.repoId, allActive);
    if (rejectedRes.ok) {
      this.rejectedEventsByRepo.set(options.repository.repoId, allRejected);
    }

    const workEvents: WorkEventSummaryItem[] = [];
    const seenIds = new Set<string>();
    for (const ev of [...allActive, ...allRejected]) {
      if (!seenIds.has(ev.event_id)) {
        seenIds.add(ev.event_id);
        this.eventIdToRepoId.set(ev.event_id, options.repository.repoId);
        workEvents.push(ev);
      }
    }
    if (workEvents.length === 0) {
      const noEventsMsg =
        "최근 12개월 내 공개 PR 또는 기본 브랜치 커밋에서 식별된 작업 단위가 없습니다. 저장소의 공개 활동 내역을 확인한 뒤 다시 시도해 주세요.";
      return {
        ok: false,
        phase: "failed",
        syncRunId: activeRun.runId,
        workEvents: [],
        logs: markLog(1, "failed", noEventsMsg),
        errorCode: "NO_WORK_EVENTS_FOUND",
        errorMessage: noEventsMsg,
        retryable: true,
      };
    }

    markLog(
      1,
      "completed",
      `${workEvents.length}건의 작업 단위(Work Event) 후보를 식별했습니다.`
    );

    return {
      ok: true,
      phase: "succeeded",
      syncRunId: activeRun.runId,
      workEvents,
      logs: [...logs],
      warningMessage: null,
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

    const persistedPipe = this.pipelineState?.repos[options.repository.repoId];
    const effectiveForceRegenerate = Boolean(
      options.forceRegenerate || persistedPipe?.force_regenerate
    );

    if (!effectiveForceRegenerate) {
      const { allClaims: loadedClaims, claimsByEvent: existingMap } =
        await this.fetchAllWorkspaceClaims(8);
      for (const c of loadedClaims) {
        this.recordClaimTimestamp(c.event_id, c.updated_at || c.created_at);
      }
      for (const [evId, c] of existingMap.entries()) {
        // Never treat a previously REJECTED or pre-rollback watermarked claim as already-generated
        if (c.status === "REJECTED") continue;
        if (
          persistedPipe?.claims_after &&
          compareIsoTimestamps(
            c.updated_at || c.created_at,
            persistedPipe.claims_after
          ) <= 0
        ) {
          continue;
        }
        claimsByEvent.set(evId, c);
      }
    }

    if (options.signal?.aborted) {
      return {
        ok: false,
        phase: "failed",
        syncRunId: null,
        proposals: [],
        errorCode: "CANCELLED",
        errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
        retryable: true,
      };
    }

    const targetsToGenerate = activeEvents.filter(
      (e) => effectiveForceRegenerate || !claimsByEvent.has(e.event_id)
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
        (ev) => ev.status === "CANDIDATE" || ev.status === "STALE"
      );
      if (candidateTargets.length > 0) {
        const confirmRes = await this.eventAdapter.bulkConfirmWorkEvents({
          items: candidateTargets.map((ev) => ({
            event_id: ev.event_id,
            expected_version: ev.version,
          })),
        });
        if (!confirmRes.ok) {
          return {
            ok: false,
            phase:
              confirmRes.error.httpStatus === 429 ? "rate_limited" : "failed",
            syncRunId: null,
            proposals: [],
            logs: markLog(0, "failed", confirmRes.error.message),
            errorCode: confirmRes.error.code,
            errorMessage: confirmRes.error.message,
            retryable: true,
          };
        }
      }
      if (options.signal?.aborted) {
        return {
          ok: false,
          phase: "failed",
          syncRunId: null,
          proposals: [],
          errorCode: "CANCELLED",
          errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
          retryable: true,
        };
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
      let fatalConfigError: { code: string; message: string } | null = null;
      let pacingDelayMs = 350;
      let firstReasonCode: string | null = null;
      let firstErrorMessage: string | null = null;

      // Notion AI / Career Memory Design §7: AI concurrency = 1/user with adaptive 429 pacing
      for (let i = 0; i < targetsToGenerate.length; i++) {
        const ev = targetsToGenerate[i];
        if (options.signal?.aborted) {
          return {
            ok: false,
            phase: "failed",
            syncRunId: null,
            proposals: [],
            errorCode: "CANCELLED",
            errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
            retryable: true,
          };
        }

        // Short-circuit immediately on fatal LLM config/auth errors instead of burning EdgeGuard quota
        if (fatalConfigError) {
          failedGen += 1;
          failureMetaByEvent.set(ev.event_id, {
            state: "failed",
            error: fatalConfigError.message,
          });
          continue;
        }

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
          if (options.signal?.aborted) {
            return {
              ok: false,
              phase: "failed",
              syncRunId: null,
              proposals: [],
              errorCode: "CANCELLED",
              errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
              retryable: true,
            };
          }
        }

        const attemptGenerate = async () =>
          this.claimAdapter!.generateClaims({
            confirmed_event_id: ev.event_id,
          });

        let genRes = await attemptGenerate();
        if (options.signal?.aborted) {
          return {
            ok: false,
            phase: "failed",
            syncRunId: null,
            proposals: [],
            errorCode: "CANCELLED",
            errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
            retryable: true,
          };
        }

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
          if (options.signal?.aborted) {
            return {
              ok: false,
              phase: "failed",
              syncRunId: null,
              proposals: [],
              errorCode: "CANCELLED",
              errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
              retryable: true,
            };
          }
          genRes = await attemptGenerate();
          if (options.signal?.aborted) {
            return {
              ok: false,
              phase: "failed",
              syncRunId: null,
              proposals: [],
              errorCode: "CANCELLED",
              errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
              retryable: true,
            };
          }
        }

        completedGen += 1;
        if (genRes.ok && genRes.data.claims.length > 0) {
          const created = genRes.data.claims[0];
          this.recordClaimTimestamp(ev.event_id, created.updated_at || created.created_at);
          claimsByEvent.set(ev.event_id, created);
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
          if (code && FATAL_LLM_CONFIG_ERROR_CODES.has(code)) {
            fatalConfigError = { code, message: msg };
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
        .filter(
          (f) => f.status === "SUPPORTED" || f.status === "USER_CONFIRMED"
        )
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
    if (detail.data.status === "CANDIDATE" || detail.data.status === "STALE") {
      const conf = await this.eventAdapter.confirmWorkEvent({
        event_id: eventId,
        expected_version: detail.data.version,
      });
      return conf.ok;
    }
    return false;
  }

  public async confirmProposals(
    proposals: ProposalItem[],
    options?: {
      acknowledgeUserConfirmed?: boolean;
      onProgress?: BatchProgressCallback;
    }
  ): Promise<BulkProposalMutationResult> {
    if (!this.claimAdapter || !this.eventAdapter) {
      return {
        ok: false,
        error: "백엔드 클레임 서비스에 연결되지 않았습니다.",
      };
    }

    const eligible = proposals.filter(
      (p) => p.status !== "confirmed" && isProposalConfirmable(p)
    );
    if (eligible.length === 0) {
      return { ok: true, updatedItems: [], failedItems: [] };
    }

    const updatedItems: ProposalMutationPatch[] = [];
    const failedItems: Array<{ proposalId: string; error: string }> = [];
    let completed = 0;
    options?.onProgress?.(0, eligible.length);

    await runWithConcurrency(eligible, 4, async (prop) => {
      if (!prop.claimId) {
        completed += 1;
        options?.onProgress?.(completed, eligible.length);
        failedItems.push({
          proposalId: prop.id,
          error:
            "AI 성과 문장 초안이 아직 생성되지 않아 서버에 확정할 수 없습니다. 'AI 재생성'으로 초안을 먼저 생성해 주세요.",
        });
        return;
      }

      const needsUserConfirmedAck =
        prop.verification === "USER_CONFIRMED" || prop.verification === "MIXED";
      const ackUserConfirmed =
        needsUserConfirmedAck && options?.acknowledgeUserConfirmed !== false;
      const validEpoch =
        typeof prop.supportGraphEpoch === "string" &&
        /^sha256:[0-9a-f]{64}$/.test(prop.supportGraphEpoch)
          ? prop.supportGraphEpoch
          : undefined;
      const res = await this.claimAdapter!.approveClaim({
        claim_id: prop.claimId,
        expected_version: prop.claimVersion,
        ...(validEpoch ? { expected_support_graph_epoch: validEpoch } : {}),
        acknowledge_user_confirmed_atoms: ackUserConfirmed,
      });
      completed += 1;
      options?.onProgress?.(completed, eligible.length);

      if (!res.ok) {
        failedItems.push({
          proposalId: prop.id,
          error: res.error.message,
        });
        return;
      }

      this.recordClaimTimestamp(prop.eventId, res.data.updated_at || res.data.created_at);
      updatedItems.push({
        proposalId: prop.id,
        claimId: res.data.claim_id,
        claimVersion: res.data.version,
        supportGraphEpoch: res.data.support_graph_epoch,
        verification: mapVerification(res.data.computed_verification),
        atoms: mapClaimAtoms(res.data.atoms, prop.anchorRef),
        status: "confirmed",
        approvable: true,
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
      const sameTextUnconfirmable =
        trimmed === proposal.claimText.trim() && !isProposalConfirmable(proposal);
      if (sameTextUnconfirmable) {
        // Revalidate the existing blocked/stale claim in place (with BYOK Stage 3B/3C
        // when configured) without rotating claim_id into a redundant SUPERSEDED row.
        nextClaimId = proposal.claimId;
        nextVersion = proposal.claimVersion;
        fallbackVerification = proposal.verification;
      } else {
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
      }
    } else {
      // No claim existed yet for this event -> try creating a fresh draft directly,
      // confirming the WorkEvent lazily ONLY if the backend rejects with EVENT_NOT_CONFIRMED.
      if (!this.claimAdapter.createClaimDraft) {
        return {
          ok: false,
          error:
            "이 항목은 아직 AI 초안이 생성되지 않았습니다. 먼저 'AI 재생성'으로 초안을 생성해 주세요.",
        };
      }
      let inputFactIds = await this.resolveEventInputFactIds(proposal.eventId);
      if (inputFactIds.length === 0 && this.claimAdapter.extractEventFacts) {
        let extRes = await this.claimAdapter.extractEventFacts({
          event_id: proposal.eventId,
        });
        if (!extRes.ok && this.isEventNotConfirmedError(extRes.error)) {
          const confirmedOk = await this.ensureWorkEventConfirmed(
            proposal.eventId
          );
          if (confirmedOk) {
            extRes = await this.claimAdapter.extractEventFacts({
              event_id: proposal.eventId,
            });
          }
        }
        if (extRes.ok && extRes.data.facts.length > 0) {
          inputFactIds = extRes.data.facts
            .filter(
              (f) => f.status === "SUPPORTED" || f.status === "USER_CONFIRMED"
            )
            .map((f) => f.fact_id)
            .filter(Boolean);
          if (inputFactIds.length === 0) {
            inputFactIds = await this.resolveEventInputFactIds(proposal.eventId);
          }
        }
      }
      if (inputFactIds.length === 0) {
        return {
          ok: false,
          error:
            "이 항목은 아직 검증 가능한 사실(Fact)이 추출되지 않았습니다. '추출 사실(Fact)'에서 사실을 추출하거나 'AI 문장 생성'을 먼저 실행해 주세요.",
        };
      }
      let draftRes = await this.claimAdapter.createClaimDraft({
        confirmed_event_id: proposal.eventId,
        input_fact_ids: inputFactIds,
        claim_text: trimmed,
      });
      if (!draftRes.ok && this.isEventNotConfirmedError(draftRes.error)) {
        const confirmedOk = await this.ensureWorkEventConfirmed(
          proposal.eventId
        );
        if (confirmedOk) {
          draftRes = await this.claimAdapter.createClaimDraft({
            confirmed_event_id: proposal.eventId,
            input_fact_ids: inputFactIds,
            claim_text: trimmed,
          });
        }
      }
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
      // Still propagate rotated claimId/claimVersion so old SUPERSEDED id is never stranded,
      // but mark approvable: false + blocking atom so unvalidated draft cannot bypass N-05!
      return {
        ok: true,
        claimId: nextClaimId,
        claimVersion: nextVersion,
        verification: fallbackVerification,
        approvable: false,
        atoms: [
          {
            atomId: `reval_required_${nextClaimId}`,
            atomType: "ACTION",
            text: "수정된 문장의 서버 근거 재검증이 완료되지 않았습니다. 다시 저장하거나 'AI 재생성'으로 재검증해 주세요.",
            status: "STALE",
            blockReason: revalRes.error.code || "REVALIDATION_FAILED",
            contentUnitId: null,
            sourceRef: proposal.anchorRef,
          },
        ],
      };
    }

    const revalVerification = mapVerification(revalRes.data.computed_verification);
    const revalAtoms = mapClaimAtoms(revalRes.data.atoms, proposal.anchorRef);
    const revalApprovable =
      revalVerification !== "UNVERIFIED" &&
      Boolean(revalRes.data.approvable) &&
      revalRes.data.status !== "DRAFT" &&
      revalRes.data.status !== "DRAFT_INVALID" &&
      revalRes.data.status !== "STALE";

    // If editing an already-confirmed claim (e.g., on Step 4 Final Result),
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

      this.recordClaimTimestamp(
        proposal.eventId,
        approveRes.data.updated_at || approveRes.data.created_at
      );
      return {
        ok: true,
        claimId: approveRes.data.claim_id,
        claimVersion: approveRes.data.version,
        supportGraphEpoch: approveRes.data.support_graph_epoch,
        verification: mapVerification(approveRes.data.computed_verification),
        atoms: mapClaimAtoms(approveRes.data.atoms, proposal.anchorRef),
        approvable: true,
        reApproved: true,
      };
    }

    this.recordClaimTimestamp(
      proposal.eventId,
      revalRes.data.updated_at || revalRes.data.created_at
    );
    return {
      ok: true,
      claimId: revalRes.data.claim_id,
      claimVersion: revalRes.data.version,
      supportGraphEpoch: revalRes.data.support_graph_epoch,
      verification: revalVerification,
      atoms: revalAtoms,
      approvable: revalApprovable,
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

    let genRes = await this.claimAdapter.generateClaims({
      confirmed_event_id: proposal.eventId,
    });
    if (!genRes.ok && this.isEventNotConfirmedError(genRes.error)) {
      const confirmedOk = await this.ensureWorkEventConfirmed(proposal.eventId);
      if (!confirmedOk) {
        return {
          ok: false,
          error:
            "대상 작업 단위를 확정 상태로 전환하지 못했습니다. Step 2에서 작업 상태를 확인해 주세요.",
        };
      }
      genRes = await this.claimAdapter.generateClaims({
        confirmed_event_id: proposal.eventId,
      });
    }
    if (!genRes.ok) {
      return { ok: false, error: genRes.error.message };
    }
    const first = genRes.data.claims[0];
    if (!first) {
      return {
        ok: false,
        error:
          genRes.data.reason_message ??
          localizeGenerationReason(
            genRes.data.reason_code ?? genRes.data.generation_status
          ),
      };
    }
    this.recordClaimTimestamp(
      proposal.eventId,
      first.updated_at || first.created_at
    );
    const verification = mapVerification(first.computed_verification);
    const atoms = mapClaimAtoms(first.atoms, proposal.anchorRef);
    const approvable =
      verification !== "UNVERIFIED" &&
      Boolean(first.approvable) &&
      first.status !== "DRAFT" &&
      first.status !== "DRAFT_INVALID" &&
      first.status !== "STALE";
    return {
      ok: true,
      updated: {
        claimId: first.claim_id,
        claimVersion: first.version,
        claimText: first.claim_text,
        verification,
        supportGraphEpoch: first.support_graph_epoch,
        atoms,
        approvable,
        status: "pending",
      },
    };
  }

  public async excludeProposals(
    proposals: ProposalItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<BulkProposalMutationResult> {
    if (!this.claimAdapter) {
      return {
        ok: false,
        error: "백엔드 클레임 서비스에 연결되지 않았습니다.",
      };
    }

    const updatedItems: ProposalMutationPatch[] = [];
    const failedItems: Array<{ proposalId: string; error: string }> = [];
    let completed = 0;
    options?.onProgress?.(0, proposals.length);

    await runWithConcurrency(proposals, 4, async (prop) => {
      if (prop.claimId) {
        const res = await this.claimAdapter!.rejectClaim({
          claim_id: prop.claimId,
          expected_version: prop.claimVersion,
          reason: "USER_EXCLUDED_IN_REVIEW",
        });
        completed += 1;
        options?.onProgress?.(completed, proposals.length);
        if (!res.ok) {
          failedItems.push({ proposalId: prop.id, error: res.error.message });
          return;
        }
        this.recordClaimTimestamp(prop.eventId, res.data.updated_at || res.data.created_at);
        updatedItems.push({
          proposalId: prop.id,
          claimId: res.data.claim_id,
          claimVersion: res.data.version,
          supportGraphEpoch: res.data.support_graph_epoch,
          status: "excluded",
        });
      } else if (this.eventAdapter && prop.anchorType !== "USER_COMPOSITE") {
        // Persist exclusion for ungenerated proposals by rejecting the underlying WorkEvent directly;
        // fetch detail ONLY on 409/version_conflict instead of paying an extra pre-GET every time.
        let rejRes = await this.eventAdapter.rejectWorkEvent({
          event_id: prop.eventId,
          expected_version: prop.eventVersion,
          reason: "USER_EXCLUDED_UNGENERATED_PROPOSAL",
        });
        if (
          !rejRes.ok &&
          (rejRes.error.httpStatus === 409 ||
            rejRes.error.kind === "version_conflict")
        ) {
          const detailRes = await this.eventAdapter.getWorkEventDetail(
            prop.eventId
          );
          if (detailRes.ok && detailRes.data.status === "REJECTED") {
            rejRes = detailRes;
          } else if (detailRes.ok) {
            rejRes = await this.eventAdapter.rejectWorkEvent({
              event_id: prop.eventId,
              expected_version: detailRes.data.version,
              reason: "USER_EXCLUDED_UNGENERATED_PROPOSAL",
            });
          }
        }
        completed += 1;
        options?.onProgress?.(completed, proposals.length);
        if (!rejRes.ok) {
          failedItems.push({ proposalId: prop.id, error: rejRes.error.message });
          return;
        }
        const ownerRepo = this.eventIdToRepoId.get(prop.eventId);
        if (ownerRepo) {
          this.activeEventsByRepo.delete(ownerRepo);
          this.rejectedEventsByRepo.delete(ownerRepo);
        }
        updatedItems.push({
          proposalId: prop.id,
          status: "excluded",
        });
      } else {
        completed += 1;
        options?.onProgress?.(completed, proposals.length);
        failedItems.push({
          proposalId: prop.id,
          error:
            "AI 초안이 없는 병합 작업(USER_COMPOSITE)은 Step 2에서 '병합 해제' 후 제외해 주세요.",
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
    if (!this.claimAdapter) {
      return {
        ok: false,
        error: "백엔드 클레임 서비스에 연결되지 않았습니다.",
      };
    }
    if (!proposal.claimId || !this.claimAdapter.createClaimDraft) {
      if (this.eventAdapter?.reopenWorkEvent) {
        let reopenRes = await this.eventAdapter.reopenWorkEvent({
          event_id: proposal.eventId,
          expected_version: proposal.eventVersion,
          reason: "USER_RESTORED_UNGENERATED_PROPOSAL",
        });
        if (
          !reopenRes.ok &&
          (reopenRes.error.httpStatus === 409 ||
            reopenRes.error.kind === "version_conflict")
        ) {
          const detailRes = await this.eventAdapter.getWorkEventDetail(
            proposal.eventId
          );
          if (detailRes.ok && detailRes.data.status === "REJECTED") {
            reopenRes = await this.eventAdapter.reopenWorkEvent({
              event_id: proposal.eventId,
              expected_version: detailRes.data.version,
              reason: "USER_RESTORED_UNGENERATED_PROPOSAL",
            });
          } else if (detailRes.ok) {
            reopenRes = detailRes;
          }
        }
        if (!reopenRes.ok) {
          return { ok: false, error: reopenRes.error.message };
        }
        const ownerRepo = this.eventIdToRepoId.get(proposal.eventId);
        if (ownerRepo) {
          this.activeEventsByRepo.delete(ownerRepo);
          this.rejectedEventsByRepo.delete(ownerRepo);
        }
        if (
          reopenRes.data.status === "CANDIDATE" ||
          reopenRes.data.status === "STALE"
        ) {
          await this.eventAdapter.confirmWorkEvent({
            event_id: proposal.eventId,
            expected_version: reopenRes.data.version,
          });
        }
      }
      return { ok: true, updated: { status: "pending" } };
    }

    // Backend REJECTED claims are immutable -> create a fresh draft with the exact same text
    // and revalidate it so subsequent Confirm/Edit/Export work cleanly with 200 OK!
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
    let draftRes = await this.claimAdapter.createClaimDraft({
      confirmed_event_id: proposal.eventId,
      input_fact_ids: inputFactIds,
      claim_text: proposal.claimText,
    });
    if (!draftRes.ok && this.isEventNotConfirmedError(draftRes.error)) {
      const confirmedOk = await this.ensureWorkEventConfirmed(proposal.eventId);
      if (confirmedOk) {
        draftRes = await this.claimAdapter.createClaimDraft({
          confirmed_event_id: proposal.eventId,
          input_fact_ids: inputFactIds,
          claim_text: proposal.claimText,
        });
      }
    }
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
          approvable: false,
          status: "pending",
        },
      };
    }

    const revalVerification = mapVerification(revalRes.data.computed_verification);
    const revalApprovable =
      revalVerification !== "UNVERIFIED" &&
      Boolean(revalRes.data.approvable) &&
      revalRes.data.status !== "DRAFT" &&
      revalRes.data.status !== "DRAFT_INVALID" &&
      revalRes.data.status !== "STALE";

    this.recordClaimTimestamp(
      proposal.eventId,
      revalRes.data.updated_at || revalRes.data.created_at
    );

    return {
      ok: true,
      updated: {
        claimId: revalRes.data.claim_id,
        claimVersion: revalRes.data.version,
        supportGraphEpoch: revalRes.data.support_graph_epoch,
        verification: revalVerification,
        atoms: mapClaimAtoms(revalRes.data.atoms, proposal.anchorRef),
        approvable: revalApprovable,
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
        revisionHash: null,
        observedAt: null,
        checkedAt: now,
        excerptLines: [],
        notice: !proposal.claimId
          ? "아직 AI 성과 문장이 생성되지 않아 연결된 원문 스팬이 없습니다. GitHub 링크에서 원문을 직접 확인하거나 'AI 문장 생성'을 먼저 실행해 주세요."
          : "이 항목은 저장소 메타데이터 요약 기반으로 생성되었습니다. GitHub 링크에서 원문을 직접 확인할 수 있습니다.",
        retryable: false,
      };
    }

    const supportsRes = await this.claimAdapter.getClaimSupports(proposal.claimId);
    if (!supportsRes.ok) {
      return {
        proposalId: proposal.id,
        proposalTitle: proposal.title,
        contentUnitId: proposal.primaryContentUnitId ?? "unavailable",
        resolutionStatus: "UNAVAILABLE",
        filePath: null,
        hunkHeader: null,
        lineRange: null,
        sourceUrl: proposal.sourceUrl,
        revisionHash: null,
        observedAt: null,
        checkedAt: now,
        excerptLines: [],
        notice:
          supportsRes.error.message ||
          "근거 연결 그래프를 불러오지 못했습니다. 다시 조회해 주세요.",
        retryable: Boolean(supportsRes.error.retryable),
      };
    }

    const linkedFacts: EvidenceFactSummary[] = [];
    const seenFacts = new Set<string>();
    let firstNode:
      | (typeof supportsRes.data.atoms)[number]["supports"][number]["fact_supports"][number]
      | null = null;
    let fallbackNode:
      | (typeof supportsRes.data.atoms)[number]["supports"][number]["fact_supports"][number]
      | null = null;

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
        for (const fs of sup.fact_supports) {
          if (!fs?.content_unit_id) continue;
          if (!fallbackNode) fallbackNode = fs;
          if (
            !firstNode &&
            fs.status === "ACTIVE" &&
            fs.support_type === "DIRECT"
          ) {
            firstNode = fs;
          }
        }
      }
    }
    const targetNode = firstNode ?? fallbackNode;

    if (!targetNode?.content_unit_id) {
      return {
        proposalId: proposal.id,
        proposalTitle: proposal.title,
        contentUnitId: "metadata_only",
        resolutionStatus: "UNAVAILABLE",
        filePath: null,
        hunkHeader: null,
        lineRange: null,
        sourceUrl: proposal.sourceUrl,
        revisionHash: null,
        observedAt: null,
        checkedAt: now,
        excerptLines: [],
        notice: "연결된 원문 스팬(Content Unit)이 없습니다.",
        retryable: false,
        linkedFacts,
      };
    }

    const contentRes = await this.claimAdapter.getContentUnitContent({
      content_unit_id: targetNode.content_unit_id,
      workspace_id: this.workspaceId,
      include_context: true,
    });

    if (!contentRes.ok) {
      const status: string =
        contentRes.error.sourceResolution?.status ?? "UNAVAILABLE";
      return {
        proposalId: proposal.id,
        proposalTitle: proposal.title,
        contentUnitId: targetNode.content_unit_id,
        resolutionStatus:
          status === "REVISION_MISMATCH" ||
          status === "INVALID_LOCATOR" ||
          status === "DELETED" ||
          status === "POLICY_BLOCKED"
            ? status
            : status === "PARTIAL_WITH_LIMIT"
              ? "LIMIT"
              : "UNAVAILABLE",
        filePath: targetNode.locator?.file_path ?? null,
        hunkHeader: targetNode.locator?.hunk_header ?? null,
        lineRange: targetNode.locator?.start_line
          ? `L${targetNode.locator.start_line}–L${targetNode.locator.end_line ?? targetNode.locator.start_line}`
          : null,
        sourceUrl: targetNode.locator?.source_url ?? proposal.sourceUrl,
        revisionHash: targetNode.revision_content_hash ?? null,
        observedAt: targetNode.revision_observed_at ?? null,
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
        targetNode.locator?.file_path ??
        null,
      hunkHeader:
        contentRes.data.context?.hunk_header ??
        targetNode.locator?.hunk_header ??
        null,
      lineRange: targetNode.locator?.start_line
        ? `L${targetNode.locator.start_line}–L${targetNode.locator.end_line ?? targetNode.locator.start_line}`
        : null,
      sourceUrl: targetNode.locator?.source_url ?? proposal.sourceUrl,
      revisionHash:
        contentRes.data.source_resolution.observed_revision_hash ?? null,
      observedAt: targetNode.revision_observed_at ?? null,
      checkedAt: contentRes.data.source_resolution.checked_at || now,
      excerptLines: contentRes.data.content.split("\n"),
      notice: "실시간 리비전 해시 검증에 성공했습니다. 창을 닫으면 즉시 폐기됩니다.",
      retryable: false,
      linkedFacts,
    };
  }

  public async fetchContentUnitEvidence(input: {
    contentUnitId: string;
    contentUnitIds?: string[];
    title: string;
    anchorRef?: string | null;
    sourceUrl?: string | null;
  }): Promise<EphemeralEvidenceView> {
    const now = new Date().toISOString();
    const orderedIds = Array.from(
      new Set(
        (input.contentUnitIds && input.contentUnitIds.length > 0
          ? input.contentUnitIds
          : [input.contentUnitId]
        )
          .map((id) => id.trim())
          .filter(Boolean)
      )
    ).slice(0, 9);

    const primaryId = orderedIds[0] ?? input.contentUnitId;
    if (!this.claimAdapter || !this.workspaceId || !primaryId) {
      return {
        proposalId: `event_cu_${primaryId || "unavailable"}`,
        proposalTitle: input.title,
        contentUnitId: primaryId || "unavailable",
        resolutionStatus: "UNAVAILABLE",
        filePath: input.anchorRef ?? null,
        hunkHeader: null,
        lineRange: null,
        sourceUrl: input.sourceUrl ?? null,
        revisionHash: null,
        observedAt: null,
        checkedAt: now,
        excerptLines: [],
        notice:
          "원문 스팬 조회 연결이 준비되지 않았습니다. GitHub 링크에서 원문을 직접 확인해 주세요.",
        retryable: false,
      };
    }

    // Use stride-3 center sampling with include_context=true so each request resolves
    // [idx - 1, idx, idx + 1] via preceding_text/content/following_text (1 call for <=3 sections!).
    const k = orderedIds.length;
    const centerIndices: number[] = [];
    if (k <= 2) {
      centerIndices.push(0);
    } else {
      for (let c = 1; c < k; c += 3) {
        centerIndices.push(c);
      }
      const lastCenter = centerIndices[centerIndices.length - 1] ?? 0;
      if (lastCenter + 1 < k - 1) {
        centerIndices.push(k - 1);
      }
    }

    const responses = await Promise.all(
      centerIndices.map(async (idx) => ({
        idx,
        res: await this.claimAdapter!.getContentUnitContent({
          content_unit_id: orderedIds[idx],
          workspace_id: this.workspaceId!,
          include_context: true,
        }),
      }))
    );

    const firstSuccess = responses.find((entry) => entry.res.ok);
    if (!firstSuccess || !firstSuccess.res.ok) {
      const firstErr = responses[0]?.res;
      const errObj = firstErr && !firstErr.ok ? firstErr.error : null;
      const status: string = errObj?.sourceResolution?.status ?? "UNAVAILABLE";
      return {
        proposalId: `event_cu_${primaryId}`,
        proposalTitle: input.title,
        contentUnitId: primaryId,
        resolutionStatus:
          status === "REVISION_MISMATCH" ||
          status === "INVALID_LOCATOR" ||
          status === "DELETED" ||
          status === "POLICY_BLOCKED"
            ? status
            : status === "PARTIAL_WITH_LIMIT"
              ? "LIMIT"
              : "UNAVAILABLE",
        filePath: input.anchorRef ?? null,
        hunkHeader: null,
        lineRange: null,
        sourceUrl: input.sourceUrl ?? null,
        revisionHash: null,
        observedAt: null,
        checkedAt: now,
        excerptLines: [],
        notice: errObj?.message ?? "원문 근거를 조회하지 못했습니다.",
        retryable: Boolean(errObj?.retryable),
      };
    }

    let combinedSections: string[] = [];
    if (k === 1) {
      const data = firstSuccess.res.data;
      const parts = [
        data.context?.preceding_text,
        data.content,
        data.context?.following_text,
      ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
      combinedSections = parts.map((p) => p.trimEnd());
    } else {
      const slots: Array<string | null> = new Array(k).fill(null);
      for (const entry of responses) {
        if (!entry.res.ok) continue;
        const { idx } = entry;
        const { content, context } = entry.res.data;
        if (content.trim().length > 0) {
          slots[idx] = content.trimEnd();
        }
        if (
          idx > 0 &&
          slots[idx - 1] === null &&
          typeof context?.preceding_text === "string" &&
          context.preceding_text.trim().length > 0
        ) {
          slots[idx - 1] = context.preceding_text.trimEnd();
        }
        if (
          idx + 1 < k &&
          slots[idx + 1] === null &&
          typeof context?.following_text === "string" &&
          context.following_text.trim().length > 0
        ) {
          slots[idx + 1] = context.following_text.trimEnd();
        }
      }

      // If any slot was not populated via adjacent context (e.g. mixed/isolated unit), fetch it once.
      const missingIndices = slots
        .map((val, idx) => (val === null ? idx : -1))
        .filter((idx) => idx >= 0)
        .slice(0, 4);
      if (missingIndices.length > 0) {
        const extras = await Promise.all(
          missingIndices.map(async (idx) => ({
            idx,
            res: await this.claimAdapter!.getContentUnitContent({
              content_unit_id: orderedIds[idx],
              workspace_id: this.workspaceId!,
              include_context: false,
            }),
          }))
        );
        for (const extra of extras) {
          if (extra.res.ok && extra.res.data.content.trim().length > 0) {
            slots[extra.idx] = extra.res.data.content.trimEnd();
          }
        }
      }

      combinedSections = slots.filter(
        (s): s is string => typeof s === "string" && s.trim().length > 0
      );
    }

    const firstData = firstSuccess.res.data;
    const combinedText =
      combinedSections.length > 0
        ? combinedSections.join("\n\n")
        : firstData.content;

    return {
      proposalId: `event_cu_${primaryId}`,
      proposalTitle: input.title,
      contentUnitId: firstData.content_unit_id,
      resolutionStatus: "MATCHED",
      filePath: firstData.context?.file_path ?? input.anchorRef ?? null,
      hunkHeader: firstData.context?.hunk_header ?? null,
      lineRange:
        combinedSections.length > 1
          ? `전체 ${combinedSections.length}개 섹션 (방안 C 검증)`
          : null,
      sourceUrl: input.sourceUrl ?? null,
      revisionHash:
        firstData.source_resolution.observed_revision_hash ?? null,
      observedAt: null,
      checkedAt: firstData.source_resolution.checked_at || now,
      excerptLines: combinedText.split("\n"),
      notice:
        "실시간 리비전 해시 검증에 성공했습니다. 원문은 DB나 브라우저에 저장되지 않으며 창을 닫으면 즉시 폐기됩니다.",
      retryable: false,
    };
  }

  public async createExport(input: {
    project: PipelineProject;
    format: ExportFileFormat;
    policy: ExportPolicyMode;
  }): Promise<{ ok: boolean; receipt?: ExportReceipt; error?: string; errorCode?: string }> {
    const confirmed = input.project.proposals.filter(
      (p) =>
        p.status === "confirmed" &&
        (input.policy === "SOURCE_VERIFIED_ONLY"
          ? p.verification === "SOURCE_VERIFIED"
          : true)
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
        this.recordExportTimestamp(
          input.project.lockedRepository?.repoId,
          res.data.created_at
        );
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
            status: "READY",
            invalidationReason: null,
          },
        };
      }
      return { ok: false, error: res.error.message, errorCode: res.error.code };
    }

    if (this.claimAdapter) {
      return {
        ok: false,
        error:
          input.policy === "SOURCE_VERIFIED_ONLY"
            ? "원문 검증됨(SOURCE_VERIFIED) 등급으로 승인된 항목이 없습니다. 내보내기 정책을 '사용자 확인 포함(ALLOW_USER_CONFIRMED)'으로 전환하거나 Step 3에서 원문 검증 항목을 컨펌해 주세요."
            : "서버에 승인된 AI 성과 문장이 없습니다. Step 3에서 AI 초안을 생성하고 컨펌한 뒤 내보내기를 진행해 주세요.",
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
        status: "READY",
        invalidationReason: null,
      },
    };
  }

  public async downloadExport(exportId: string): Promise<{
    ok: boolean;
    renderedContent?: string;
    format?: ExportFileFormat;
    error?: string;
    errorCode?: string;
  }> {
    if (!this.claimAdapter) {
      return { ok: false, error: "백엔드 내보내기 서비스에 연결되지 않았습니다." };
    }
    const res = await this.claimAdapter.getExportDetail(exportId);
    if (!res.ok) {
      return { ok: false, error: res.error.message, errorCode: res.error.code };
    }
    const fmt: ExportFileFormat =
      res.data.format === "JSON" ? "JSON" : "MARKDOWN";
    const renderedContent =
      fmt === "JSON"
        ? JSON.stringify(res.data.rendered_json ?? {}, null, 2)
        : res.data.rendered_markdown ?? "";
    return { ok: true, renderedContent, format: fmt };
  }

  public async deleteExport(
    exportId: string
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.claimAdapter) {
      return { ok: false, error: "백엔드 내보내기 서비스에 연결되지 않았습니다." };
    }
    const res = await this.claimAdapter.deleteExport({ export_id: exportId });
    if (!res.ok) {
      return { ok: false, error: res.error.message };
    }
    return { ok: true };
  }
}
