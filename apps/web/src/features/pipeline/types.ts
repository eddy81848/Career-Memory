import type { AiConnectionStatus, AiProviderId, AiProviderPreset } from "@/domain/ai-connection-models";

/**
 * Career Memory v2.1 — Focused 3-Step Project Pipeline & Global Profile/LLM Settings
 *
 * Architectural separation:
 * - Global Account/GitHub Auth & BYOK LLM API configuration live in the Profile &
 *   Settings modal (outside per-project pipelines) so changing LLM models/keys NEVER
 *   destroys project work.
 * - Per-project pipeline focuses exclusively on the 3 core creation stages:
 *   Step 1: 레포지토리 선택 · 분석 (with immutable Repository Lock)
 *   Step 2: AI 제안 검토 · 수정 · 일괄 컨펌
 *   Step 3: 최종 결과물 · 문구 편집 · Zero-Quote 내보내기
 * - Non-destructive step inspection: `viewingStep` can freely inspect any step
 *   `<= currentStep` without triggering a reset; explicit re-run actions inside
 *   that step open the destructive confirmation guard.
 */

export type PipelineStepId = 1 | 2 | 3;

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

export type ProposalAnchorType = "PR" | "DIRECT_COMMIT" | "USER_COMPOSITE";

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
  | "ACTION"
  | "TECH"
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
}

export type EvidenceResolutionStatus =
  | "MATCHED"
  | "REVISION_MISMATCH"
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
}

export interface PipelineProject {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Actual progressed stage (1..3); restored automatically on Auto-Resume. */
  currentStep: PipelineStepId;
  /** Currently viewed stage in canvas (`<= currentStep`); allows non-destructive inspection. */
  viewingStep: PipelineStepId;
  highestCompletedStep: 0 | 1 | 2 | 3;
  lockedRepository: LockedRepository | null;
  analysis: AnalysisRunState;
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
  view: "hub" | "pipeline";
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

export interface StepDefinition {
  id: PipelineStepId;
  shortTitle: string;
  title: string;
  description: string;
}

export const PIPELINE_STEPS: readonly StepDefinition[] = [
  {
    id: 1,
    shortTitle: "레포지토리 분석",
    title: "GitHub 레포지토리 선택 및 분석",
    description: "최근 12개월 공개 활동을 분석할 저장소 1개를 선택·고정합니다.",
  },
  {
    id: 2,
    shortTitle: "AI 제안 검토",
    title: "AI 제안 수정 및 일괄 컨펌",
    description: "원문 근거를 확인하고 개별 수정 또는 다중 선택으로 일괄 확정합니다.",
  },
  {
    id: 3,
    shortTitle: "최종 결과물",
    title: "최종 Career Memory 편집 및 내보내기",
    description: "완성된 경력 서술을 직접 다듬고 이력서·Markdown·JSON으로 활용합니다.",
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
