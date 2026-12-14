import type {
  AiProviderId,
  SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import type {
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
  reApproved?: boolean;
  error?: string;
}

export interface PipelineAdapter {
  readonly mode: PipelineRuntimeMode;

  hydrate(): Promise<RuntimeHydrationResult>;

  signInAndConnectGitHub(): Promise<Step1AuthResult>;

  signOut(csrfToken: string | null): Promise<void>;

  saveLlmConfig(input: {
    provider: AiProviderId;
    model: string;
    apiKey: string;
    csrfToken: string | null;
  }): Promise<SaveAiConfigResult>;

  disconnectLlmConfig(csrfToken: string | null): Promise<LlmConnectionConfig>;

  refreshRepositories(): Promise<RepositoryCandidate[]>;

  /** Step 1: One-time snapshot import + WorkEvent discovery (no premature LLM calls). */
  runRepositoryImport(
    options: ImportExecutionOptions
  ): Promise<ImportExecutionResult>;

  /** Step 2 (Notion Event Inbox): Refresh & inspect WorkEvents. */
  refreshWorkEvents(repoId: string): Promise<WorkEventSummaryItem[]>;
  getWorkEventDetail(
    eventId: string
  ): Promise<{ ok: boolean; detail?: WorkEventDetailResponse; error?: string }>;
  confirmWorkEvents(
    events: WorkEventSummaryItem[]
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }>;
  editWorkEvent(input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }>;
  excludeWorkEvents(
    events: WorkEventSummaryItem[]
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
  mergeWorkEvents(input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: MergeWorkEventsResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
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
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }>;
  rejectFact(input: {
    fact: FactSummaryItem;
    reason: string;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }>;

  /** Legacy combined entry kept for backwards test compatibility. */
  runRepositoryAnalysis(
    options: AnalysisExecutionOptions
  ): Promise<AnalysisExecutionResult>;

  /** Global Memory Search (UC-07 / OD-008) & Source Deletion (UC-09 / OD-003). */
  getMemoryOpsAdapter(): MemoryOpsAdapter | null;

  confirmProposals(
    proposals: ProposalItem[]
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
    proposals: ProposalItem[]
  ): Promise<BulkProposalMutationResult>;

  restoreProposal?(proposal: ProposalItem): Promise<{
    ok: boolean;
    updated?: Partial<ProposalItem>;
    error?: string;
  }>;

  fetchEphemeralEvidence(
    proposal: ProposalItem
  ): Promise<EphemeralEvidenceView>;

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
