import type {
  AiProviderId,
  SaveAiConfigResult,
} from "@/domain/ai-connection-models";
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

  runRepositoryAnalysis(
    options: AnalysisExecutionOptions
  ): Promise<AnalysisExecutionResult>;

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
