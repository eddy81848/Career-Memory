import type { AiConnectionStatus, AiProviderId, AiProviderPreset } from "@/domain/ai-connection-models";

/**
 * Career Memory v2 — Unified 5-Step Pipeline Domain & State Types
 *
 * Security invariants:
 * - Zero raw API keys, OAuth tokens, or Plan C raw source quotes are persisted
 *   in state serialization or Web Storage.
 * - `lockedRepository` on a PipelineProject is write-once immutable.
 */

export type PipelineStepId = 1 | 2 | 3 | 4 | 5;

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
 * Immutable once locked in Step 3.
 * Never mutated or replaced on the same project — even across rollbacks.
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

/**
 * Plan C Zero-Raw Retention ephemeral view.
 * Held strictly in React memory while the drawer is open and discarded on close.
 */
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
  currentStep: PipelineStepId;
  highestCompletedStep: 0 | 1 | 2 | 3 | 4 | 5;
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
    shortTitle: "로그인 · GitHub",
    title: "계정 로그인 및 GitHub 연동",
    description: "서비스 계정 인증과 공개 저장소 읽기 권한을 연결합니다.",
  },
  {
    id: 2,
    shortTitle: "LLM API 연동",
    title: "LLM API 키 및 모델 설정",
    description: "성과 문장 생성에 사용할 AI 공급자와 API 키를 검증합니다.",
  },
  {
    id: 3,
    shortTitle: "레포지토리 선택",
    title: "분석할 GitHub 레포지토리 확정",
    description: "최근 12개월 공개 활동을 분석할 1개 저장소를 선택·고정합니다.",
  },
  {
    id: 4,
    shortTitle: "AI 제안 검토",
    title: "AI 제안 항목 수정 및 일괄 컨펌",
    description: "원문 근거를 확인하고 개별 수정 또는 다중 선택으로 일괄 확정합니다.",
  },
  {
    id: 5,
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
