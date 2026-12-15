import type { AiConnectionStatus, AiProviderId, AiProviderPreset } from "@/domain/ai-connection-models";
import type { WorkEventSummaryItem } from "@/domain/event-review-models";

/**
 * Career Memory v2.2 — Notion-Aligned 4-Step Project Pipeline, Global Profile/LLM Settings & Memory Ops
 *
 * Architectural separation:
 * - Global Account/GitHub Auth & BYOK LLM API configuration live in the Profile &
 *   Settings modal (outside per-project pipelines) so changing LLM models/keys NEVER
 *   destroys project work.
 * - Workspace Memory Search (UC-07 / OD-008) & Source Deletion (UC-09 / OD-003) live
 *   in the global "검색 · 삭제 관리" view (/search).
 * - Per-project pipeline implements the complete Notion MVP review sequence:
 *   Step 1: 레포지토리 수집 (Public allowlist, immutable Repository Lock, one-time snapshot)
 *   Step 2: 작업 단위 정리 (Event Inbox: Keep/Edit/Split/Merge -> USER_COMPOSITE/Dissolve/Exclude)
 *   Step 3: 사실 · AI 제안 검토 (Fact Review + Grounded Claim generation/edit/bulk confirm)
 *   Step 4: 최종 결과물 (Final inline edit & Zero-Quote Markdown/JSON export)
 * - Non-destructive step inspection: `viewingStep` can freely inspect any step
 *   `<= currentStep` without triggering a reset; explicit re-run actions inside
 *   that step open the destructive confirmation guard.
 */

export type PipelineStepId = 1 | 2 | 3 | 4;

export type PipelineStepStatus =
  | "completed"
  | "active"
  | "pending"
  | "locked"
  | "error";

export type PipelineRuntimeMode = "demo" | "hosted" | "live";

export type AuthStatus =
  | "loading"
  | "unauthenticated"
  | "authenticated"
  | "auth_unavailable_503";

export type SettingsTabId = "profile" | "llm";

export interface AuthAccount {
  userId: string;
  displayName: string;
  email: string;
  avatarInitials: string;
  workspaceId: string;
  workspaceName: string;
}

export interface GitHubConnectionState {
  status: "disconnected" | "connected" | "revoked";
  accountHandle: string | null;
  scopeSummary: string;
  connectedAt: string | null;
  revocationReason?: string | null;
}

export interface LlmConnectionConfig {
  configured: boolean;
  provider: AiProviderId | null;
  model: string | null;
  keyHint: string | null;
  consentAcknowledged: boolean;
  verifiedAt: string | null;
  latencyMs: number | null;
  presets: AiProviderPreset[];
}

export type RepositoryVisibility = "public" | "private";
export type RepositoryCountSource = "IMPORTED" | "GITHUB_ESTIMATE" | "UNKNOWN";

export interface RepositoryCandidate {
  repoId: string;
  fullName: string;
  owner: string;
  name: string;
  visibility: RepositoryVisibility;
  defaultBranch: string;
  primaryLanguage: string;
  description: string;
  lastPushedAt: string | null;
  estimatedCommits: number | null;
  estimatedPullRequests: number | null;
  countSource: RepositoryCountSource;
  canonicalUrl: string;
  latestSyncRunId?: string | null;
  latestImportReady?: boolean;
}

/**
 * Write-once immutable once locked in Step 1.
 * Never mutated or replaced on the same project — even after explicit re-run.
 */
export interface LockedRepository {
  readonly repoId: string;
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly primaryLanguage: string;
  readonly canonicalUrl: string;
  readonly lockedAt: string;
}

export type AnalysisPhase =
  | "idle"
  | "running"
  | "succeeded"
  | "partial"
  | "partial_with_limit"
  | "rate_limited"
  | "failed";

export type ProcessingStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "PARTIAL"
  | "FAILED";

export interface AnalysisStageLog {
  id: string;
  label: string;
  detail: string;
  status: "pending" | "running" | "completed" | "warning" | "failed";
  timestamp: string | null;
}

export interface AnalysisRunState {
  stageMode?: "import" | "generate";
  phase: AnalysisPhase;
  syncRunId: string | null;
  processingStatus: ProcessingStatus;
  percent: number;
  currentMessage: string;
  startedAt: string | null;
  finishedAt: string | null;
  logs: AnalysisStageLog[];
  prAssociationUnknownCount: number;
  importedEventCount: number;
  generatedProposalCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  retryable: boolean;
}

export type ProposalAnchorType =
  | "PR"
  | "PR_SEGMENT"
  | "DIRECT_COMMIT"
  | "USER_COMPOSITE";

export type ProposalClaimGenerationState =
  | "generated"
  | "not_generated"
  | "rate_limited"
  | "failed";

export type ProposalVerificationLevel =
  | "SOURCE_VERIFIED"
  | "USER_CONFIRMED"
  | "MIXED"
  | "UNVERIFIED";

export type ProposalReviewStatus = "pending" | "confirmed" | "excluded";

export type ProposalAtomStatus =
  | "SUPPORTED"
  | "USER_CONFIRMED"
  | "UNSUPPORTED"
  | "STALE";

export type ProposalAtomType =
  | "PROBLEM"
  | "ACTION"
  | "TECHNOLOGY"
  | "TECH"
  | "RESULT"
  | "METRIC"
  | "ROLE"
  | "SCOPE"
  | "IMPACT";

export interface ProposalAtom {
  atomId: string;
  atomType: ProposalAtomType;
  text: string;
  status: ProposalAtomStatus;
  blockReason: string | null;
  contentUnitId: string | null;
  sourceRef: string | null;
}

export interface ProposalEditSnapshot {
  text: string;
  verification: ProposalVerificationLevel;
  atoms?: ProposalAtom[];
  approvable?: boolean;
  editedAt: string;
  reason?: string;
}

export interface ProposalItem {
  id: string;
  eventId: string;
  claimId: string | null;
  eventVersion: number;
  claimVersion: number;
  title: string;
  anchorType: ProposalAnchorType;
  anchorRef: string;
  periodLabel: string;
  contextRefs: string[];
  summaryLine: string;
  claimText: string;
  originalClaimText: string;
  editHistory: ProposalEditSnapshot[];
  userEdited: boolean;
  status: ProposalReviewStatus;
  verification: ProposalVerificationLevel;
  atoms: ProposalAtom[];
  supportGraphEpoch: string | number;
  primaryContentUnitId: string | null;
  sourceUrl: string | null;
  tags: string[];
  category: string;
  regenerating?: boolean;
  claimGenerationState?: ProposalClaimGenerationState;
  generationError?: string | null;
  compositeMemberCount?: number | null;
  approvable?: boolean;
}

export interface EvidenceFactSummary {
  factId: string;
  factType: string;
  predicate: string;
  objectText: string;
  status: string;
}

export type EvidenceResolutionStatus =
  | "MATCHED"
  | "REVISION_MISMATCH"
  | "INVALID_LOCATOR"
  | "DELETED"
  | "UNAVAILABLE"
  | "POLICY_BLOCKED"
  | "LIMIT";

export interface EphemeralEvidenceView {
  proposalId: string;
  proposalTitle: string;
  contentUnitId: string;
  resolutionStatus: EvidenceResolutionStatus;
  filePath: string | null;
  hunkHeader: string | null;
  lineRange: string | null;
  sourceUrl: string | null;
  revisionHash: string | null;
  observedAt: string | null;
  checkedAt: string;
  excerptLines: string[];
  notice: string;
  retryable: boolean;
  linkedFacts?: EvidenceFactSummary[];
}

export type FinalViewFormat = "resume" | "portfolio" | "markdown" | "json";
export type ExportFileFormat = "MARKDOWN" | "JSON";
export type ExportPolicyMode = "SOURCE_VERIFIED_ONLY" | "ALLOW_USER_CONFIRMED";

export interface ExportReceipt {
  exportId: string;
  format: ExportFileFormat;
  policy: ExportPolicyMode;
  claimCount: number;
  containsRawQuotes: false;
  createdAt: string;
  renderedContent: string;
  status?: "READY" | "INVALIDATED" | "DELETED";
  invalidationReason?: string | null;
}

export interface PipelineProject {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Actual progressed stage (1..4); restored automatically on Auto-Resume. */
  currentStep: PipelineStepId;
  /** Currently viewed stage in canvas (`<= currentStep`); allows non-destructive inspection. */
  viewingStep: PipelineStepId;
  highestCompletedStep: 0 | 1 | 2 | 3 | 4;
  lockedRepository: LockedRepository | null;
  analysis: AnalysisRunState;
  workEvents: WorkEventSummaryItem[];
  selectedWorkEventIds: string[];
  proposals: ProposalItem[];
  selectedProposalIds: string[];
  finalizedAt: string | null;
  finalHeadline: string;
  finalSummary: string;
  finalFormat: FinalViewFormat;
  showCitations: boolean;
  exportReceipts: ExportReceipt[];
}

export interface RollbackRequest {
  targetStep: PipelineStepId;
  fromStep: PipelineStepId;
  affectedSteps: PipelineStepId[];
  willPreserveRepoLock: boolean;
  lockedRepoFullName: string | null;
  /** When true, confirming rollback immediately starts re-analyzing the locked repo (Step 1). */
  autoStartReanalysis?: boolean;
}

export interface WorkspaceBannerNotice {
  tone: "info" | "success" | "warning" | "danger";
  message: string;
  code?: string;
}

export interface PipelineWorkspaceState {
  mode: PipelineRuntimeMode;
  routePath: string;
  view: "hub" | "pipeline" | "memory-ops";
  authStatus: AuthStatus;
  authError: string | null;
  csrfToken: string | null;
  account: AuthAccount | null;
  github: GitHubConnectionState;
  llm: LlmConnectionConfig;
  repositories: RepositoryCandidate[];
  projects: PipelineProject[];
  activeProjectId: string | null;
  pendingRollback: RollbackRequest | null;
  bannerNotice: WorkspaceBannerNotice | null;
}

export type PendingMutationKind =
  | "auth:signin"
  | "auth:signout"
  | "auth:withdraw"
  | "rollback:confirm"
  | "project:delete"
  | "repos:add"
  | "events:confirm"
  | "events:confirm-all"
  | "events:exclude"
  | "events:restore"
  | "events:edit"
  | "events:merge"
  | "events:dissolve"
  | "events:split"
  | "events:unsplit"
  | "events:refresh"
  | "proposals:confirm"
  | "proposals:confirm-all"
  | "proposals:exclude"
  | "proposals:restore"
  | "proposals:edit"
  | "proposals:undo"
  | "proposals:generate-missing"
  | "proposals:regenerate-bulk"
  | "export:create"
  | "export:download"
  | "export:delete";

export interface PendingMutationState {
  kind: PendingMutationKind;
  label: string;
  targetId?: string;
  completed?: number;
  total?: number;
}

export interface StepDefinition {
  id: PipelineStepId;
  shortTitle: string;
  title: string;
  description: string;
}

export const PIPELINE_STEPS: readonly StepDefinition[] = [
  {
    id: 1,
    shortTitle: "레포지토리 수집",
    title: "GitHub 레포지토리 선택 및 12개월 스냅샷 수집",
    description: "공개 저장소 1개를 고정하고 PR·직접 커밋 작업 후보를 수집합니다.",
  },
  {
    id: 2,
    shortTitle: "작업 단위 정리",
    title: "작업 단위(Work Event) 확정 · 병합 · 분할",
    description: "관련 PR·커밋을 하나로 병합하거나 분리하고 AI 분석 대상을 선택합니다.",
  },
  {
    id: 3,
    shortTitle: "사실 · AI 제안 검토",
    title: "추출 사실(Fact) 및 AI 성과 문장 검토 · 컨펌",
    description: "원문 근거·추출 사실을 확인하고 성과 문장을 수정하거나 일괄 확정합니다.",
  },
  {
    id: 4,
    shortTitle: "최종 결과물",
    title: "최종 Career Memory 편집 및 내보내기",
    description: "완성된 경력 서술을 다듬고 Zero-Quote Markdown·JSON으로 내보냅니다.",
  },
] as const;

export function mapAiStatusToLlmConfig(
  status: AiConnectionStatus,
  latencyMs: number | null = null
): LlmConnectionConfig {
  return {
    configured: status.configured,
    provider: status.provider,
    model: status.model,
    keyHint: status.key_hint,
    consentAcknowledged: status.consent_acknowledged,
    verifiedAt: status.updated_at,
    latencyMs,
    presets: status.presets,
  };
}
