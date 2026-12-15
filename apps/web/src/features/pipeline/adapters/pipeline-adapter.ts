import type {
  AiProviderId,
  FetchAiModelsResult,
  SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import type {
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
import type { MemoryOpsAdapter } from "@/adapters/memory-ops-adapter";
import type {
  AnalysisRunState,
  AnalysisStageLog,
  AuthAccount,
  AuthStatus,
  EphemeralEvidenceView,
  ExportFileFormat,
  ExportPolicyMode,
  ExportReceipt,
  GitHubConnectionState,
  LlmConnectionConfig,
  LockedRepository,
  PipelineProject,
  PipelineRuntimeMode,
  ProposalItem,
  RepositoryCandidate,
} from "../types";

export interface RuntimeHydrationResult {
  authStatus: AuthStatus;
  authError?: string | null;
  csrfToken: string | null;
  account: AuthAccount | null;
  github: GitHubConnectionState;
  llm: LlmConnectionConfig;
  repositories: RepositoryCandidate[];
  projects: PipelineProject[];
  activeProjectId: string | null;
}

export interface Step1AuthResult {
  ok: true;
  account: AuthAccount;
  github: GitHubConnectionState;
  repositories: RepositoryCandidate[];
  csrfToken?: string | null;
}

export interface ImportExecutionOptions {
  repository: LockedRepository;
  simulateError?: "rate_limit" | "timeout" | null;
  onProgress: (patch: Partial<AnalysisRunState>) => void;
  signal?: AbortSignal;
}

export interface ImportExecutionResult {
  ok: boolean;
  phase: "succeeded" | "partial" | "partial_with_limit" | "rate_limited" | "failed";
  syncRunId: string | null;
  workEvents: WorkEventSummaryItem[];
  prAssociationUnknownCount?: number;
  logs?: AnalysisStageLog[];
  warningMessage?: string | null;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
}

export interface ClaimGenerationExecutionOptions {
  repository: LockedRepository;
  events: WorkEventSummaryItem[];
  llm: LlmConnectionConfig;
  forceRegenerate?: boolean;
  onProgress: (patch: Partial<AnalysisRunState>) => void;
  signal?: AbortSignal;
}

export interface AnalysisExecutionOptions {
  repository: LockedRepository;
  llm: LlmConnectionConfig;
  simulateError?: "rate_limit" | "timeout" | null;
  forceRegenerate?: boolean;
  onProgress: (patch: Partial<AnalysisRunState>) => void;
  signal?: AbortSignal;
}

export interface AnalysisExecutionResult {
  ok: boolean;
  phase: "succeeded" | "partial" | "partial_with_limit" | "rate_limited" | "failed";
  syncRunId: string | null;
  proposals: ProposalItem[];
  prAssociationUnknownCount?: number;
  logs?: AnalysisStageLog[];
  warningMessage?: string | null;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
}

export interface ProposalMutationPatch {
  proposalId: string;
  claimId?: string | null;
  claimVersion?: number;
  supportGraphEpoch?: string | number;
  verification?: ProposalItem["verification"];
  atoms?: ProposalItem["atoms"];
  status?: ProposalItem["status"];
  approvable?: boolean;
}

export interface BulkProposalMutationResult {
  ok: boolean;
  updatedItems?: ProposalMutationPatch[];
  failedItems?: Array<{ proposalId: string; error: string }>;
  error?: string;
}

export interface EditProposalOptions {
  reApproveIfConfirmed?: boolean;
}

export interface EditProposalResult {
  ok: boolean;
  claimId?: string | null;
  claimVersion?: number;
  supportGraphEpoch?: string | number;
  verification?: ProposalItem["verification"];
  atoms?: ProposalItem["atoms"];
  approvable?: boolean;
  reApproved?: boolean;
  error?: string;
}

export interface DisconnectLlmResult {
  ok: boolean;
  llm?: LlmConnectionConfig;
  error?: string;
}

export interface RefreshWorkEventsResult {
  ok: boolean;
  workEvents?: WorkEventSummaryItem[];
  error?: string;
}

export interface RefreshRepositoriesResult {
  ok: boolean;
  repositories?: RepositoryCandidate[];
  error?: string;
}

export interface DiscoverableGitHubRepo {
  providerResourceId: string;
  fullName: string;
  description: string;
  primaryLanguage: string;
  defaultBranch: string;
  htmlUrl: string;
  pushedAt: string | null;
  alreadyAdded: boolean;
  sourceResourceId: string | null;
}

export interface DiscoverPublicReposResult {
  ok: boolean;
  githubLogin?: string;
  targetOwner?: string;
  items?: DiscoverableGitHubRepo[];
  error?: string;
}

export interface AddPublicRepoResult {
  ok: boolean;
  repository?: RepositoryCandidate;
  repositories?: RepositoryCandidate[];
  readdedAfterPurge?: boolean;
  error?: string;
}

export interface PreviewDeleteProjectResult {
  ok: boolean;
  impact?: {
    workEvents: number;
    facts: number;
    claims: number;
    exports: number;
    sourceObjects: number;
  };
  error?: string;
}

export interface DeleteProjectRepositoryResult {
  ok: boolean;
  jobId?: string;
  error?: string;
}

export interface WithdrawAccountResult {
  ok: boolean;
  error?: string;
}

export type BatchProgressCallback = (completed: number, total: number) => void;

export interface RewindPipelineResult {
  ok: boolean;
  rewindTimestamp?: string;
  resetWorkEventsCount?: number;
  supersededCompositeCount?: number;
  supersededSegmentCount?: number;
  revokedConstraintsCount?: number;
  supersededFactsCount?: number;
  supersededClaimsCount?: number;
  invalidatedExportsCount?: number;
  error?: string;
}

export interface PipelineAdapter {
  readonly mode: PipelineRuntimeMode;

  hydrate(options?: {
    routePath?: string;
    signal?: AbortSignal;
  }): Promise<RuntimeHydrationResult>;

  signInAndConnectGitHub(): Promise<Step1AuthResult>;

  signOut(csrfToken: string | null): Promise<void>;

  withdrawAccount?(csrfToken: string | null): Promise<WithdrawAccountResult>;

  saveLlmConfig(input: {
    provider: AiProviderId;
    model: string;
    apiKey?: string;
    useSavedKey?: boolean;
    csrfToken: string | null;
  }): Promise<SaveAiConfigResult>;

  listAvailableAiModels?(input: {
    provider: AiProviderId;
    apiKey?: string;
    model?: string;
    csrfToken?: string | null;
  }): Promise<FetchAiModelsResult>;

  disconnectLlmConfig(csrfToken: string | null): Promise<DisconnectLlmResult>;

  refreshRepositories(): Promise<RepositoryCandidate[]>;
  refreshRepositoriesSafe?(): Promise<RefreshRepositoriesResult>;
  discoverPublicGitHubRepos?(options?: {
    owner?: string;
    query?: string;
  }): Promise<DiscoverPublicReposResult>;
  addPublicGitHubRepo?(repositoryFullName: string): Promise<AddPublicRepoResult>;
  previewDeleteProjectRepository?(
    repoId: string
  ): Promise<PreviewDeleteProjectResult>;
  deleteProjectRepository?(
    repoId: string
  ): Promise<DeleteProjectRepositoryResult>;

  /** Step 1: One-time snapshot import + WorkEvent discovery (no premature LLM calls). */
  runRepositoryImport(
    options: ImportExecutionOptions
  ): Promise<ImportExecutionResult>;

  /** Step 2 (Notion Event Inbox): Refresh & inspect WorkEvents. */
  refreshWorkEvents(repoId: string): Promise<WorkEventSummaryItem[]>;
  refreshWorkEventsSafe?(repoId: string): Promise<RefreshWorkEventsResult>;
  getWorkEventDetail(
    eventId: string
  ): Promise<{ ok: boolean; detail?: WorkEventDetailResponse; error?: string }>;
  confirmWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }>;
  editWorkEvent(input: {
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
  }>;
  excludeWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }>;
  restoreWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }>;
  splitWorkEvent(input: {
    event: WorkEventSummaryItem;
    partitions: SplitPartitionInput[];
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: SplitWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }>;
  unsplitWorkEvent?(input: {
    event: WorkEventSummaryItem;
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: UnsplitWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }>;
  mergeWorkEvents(input: {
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
  }>;
  dissolveWorkEvent(input: {
    event: WorkEventSummaryItem;
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: DissolveWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }>;

  /** Step 2 -> Step 3 & Batch Ungenerated Retry: Paced BYOK Fact/Claim generation on confirmed events. */
  generateClaimsForEvents(
    options: ClaimGenerationExecutionOptions
  ): Promise<AnalysisExecutionResult>;

  /** Step 3 (Notion Fact Review UC-04): Inspect & review Canonical Facts per WorkEvent. */
  listEventFacts(
    eventId: string
  ): Promise<{ ok: boolean; facts: FactSummaryItem[]; error?: string }>;
  extractEventFacts(
    eventId: string
  ): Promise<{ ok: boolean; facts: FactSummaryItem[]; error?: string }>;
  getFactSupports(
    factId: string
  ): Promise<{ ok: boolean; supports?: FactSupportsResponse; error?: string }>;
  approveFact(input: {
    fact: FactSummaryItem;
    reason?: string;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }>;
  editFact(input: {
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
  }>;
  rejectFact(input: {
    fact: FactSummaryItem;
    reason: string;
  }): Promise<{
    ok: boolean;
    fact?: FactSummaryItem;
    invalidatedClaimsCount?: number;
    invalidatedClaimAtomsCount?: number;
    error?: string;
  }>;
  reopenFact?(input: {
    fact: FactSummaryItem;
    reason?: string;
  }): Promise<{
    ok: boolean;
    fact?: FactSummaryItem;
    error?: string;
  }>;
  refreshProposalForEvent?(
    proposal: ProposalItem
  ): Promise<{ ok: boolean; patch?: ProposalMutationPatch; error?: string }>;

  /** ER-012 non-destructive server/demo rewind ignoring all downstream work after targetStep. */
  rewindPipeline?(input: {
    repoId: string;
    targetStep: 1 | 2 | 3;
    reason?: string;
  }): Promise<RewindPipelineResult>;

  /** Hosted HttpOnly BFF pipeline-state persistence (Zero Web Storage compliant). */
  syncPipelineState?(input: {
    repoId?: string;
    step?: 1 | 2 | 3 | 4;
    forceRegenerate?: boolean;
    watermarkAction?: "snapshot_all" | "snapshot_exports" | "clear" | "preserve";
    explicitWatermarkIso?: string | null;
    activeRepoId?: string | null;
    deleteRepoId?: string;
  }): Promise<{ ok: boolean; error?: string }>;

  /** Download an existing READY export (triggers live Plan C EXPORT_DOWNLOAD refetch). */
  downloadExport?(exportId: string): Promise<{
    ok: boolean;
    renderedContent?: string;
    format?: ExportFileFormat;
    error?: string;
    errorCode?: string;
  }>;

  /** Delete an existing export artifact (DELETE /v1/exports/{id}). */
  deleteExport?(exportId: string): Promise<{ ok: boolean; error?: string }>;

  /** Legacy combined entry kept for backwards test compatibility. */
  runRepositoryAnalysis(
    options: AnalysisExecutionOptions
  ): Promise<AnalysisExecutionResult>;

  /** Global Memory Search (UC-07 / OD-008) & Source Deletion (UC-09 / OD-003). */
  getMemoryOpsAdapter(): MemoryOpsAdapter | null;

  confirmProposals(
    proposals: ProposalItem[],
    options?: {
      acknowledgeUserConfirmed?: boolean;
      onProgress?: BatchProgressCallback;
    }
  ): Promise<BulkProposalMutationResult>;

  editProposal(
    proposal: ProposalItem,
    nextText: string,
    options?: EditProposalOptions
  ): Promise<EditProposalResult>;

  regenerateProposal(
    proposal: ProposalItem,
    repository: LockedRepository
  ): Promise<{
    ok: boolean;
    updated?: Partial<ProposalItem> & { claimText: string };
    error?: string;
  }>;

  excludeProposals(
    proposals: ProposalItem[],
    options?: { onProgress?: BatchProgressCallback }
  ): Promise<BulkProposalMutationResult>;

  restoreProposal?(proposal: ProposalItem): Promise<{
    ok: boolean;
    updated?: Partial<ProposalItem>;
    error?: string;
  }>;

  fetchEphemeralEvidence(
    proposal: ProposalItem
  ): Promise<EphemeralEvidenceView>;

  fetchContentUnitEvidence?(input: {
    contentUnitId: string;
    contentUnitIds?: string[];
    title: string;
    anchorRef?: string | null;
    sourceUrl?: string | null;
  }): Promise<EphemeralEvidenceView>;

  createExport(input: {
    project: PipelineProject;
    format: ExportFileFormat;
    policy: ExportPolicyMode;
  }): Promise<{ ok: boolean; receipt?: ExportReceipt; error?: string }>;

  persistWorkspace?(state: {
    activeProjectId: string | null;
    signedIn: boolean;
    llm: LlmConnectionConfig;
    projects: PipelineProject[];
  }): void;
}
