import { DEFAULT_AI_PROVIDER_PRESETS } from "@/domain/ai-connection-models";
import type { WorkEventSummaryItem } from "@/domain/event-review-models";
import {
  PIPELINE_STEPS,
  type AnalysisRunState,
  type AnalysisStageLog,
  type AuthAccount,
  type AuthStatus,
  type ExportPolicyMode,
  type ExportReceipt,
  type FinalViewFormat,
  type GitHubConnectionState,
  type LlmConnectionConfig,
  type LockedRepository,
  type PipelineProject,
  type PipelineRuntimeMode,
  type PipelineStepId,
  type PipelineStepStatus,
  type PipelineWorkspaceState,
  type ProposalItem,
  type ProposalVerificationLevel,
  type RepositoryCandidate,
  type RollbackRequest,
  type WorkspaceBannerNotice,
} from "./types";

/**
 * Pure deterministic state machine for Career Memory v2.1 (3-Step Project Pipeline).
 *
 * Key UX & Security Invariants:
 * 1. Global Auth & LLM Settings are decoupled from project progress — switching LLM
 *    models/keys in Profile Settings never resets any project's proposals or exports.
 * 2. Non-destructive step inspection: clicking any completed step (`stepId <= currentStep`)
 *    changes `viewingStep` immediately without showing a destructive modal or wiping data.
 * 3. Explicit Re-run Guard: inside an inspected previous step, clicking "다시 실행" triggers
 *    `REQUEST_ROLLBACK` -> destructive warning modal -> `CONFIRM_ROLLBACK` wipes downstream
 *    stage data while STRICTLY preserving `lockedRepository`.
 * 4. Strict Repository Lock: once locked in Step 1, `lockedRepository` can never be changed
 *    to another repository on the same project.
 * 5. Unsupported-Atom Guard (N-05): proposals with >= 1 UNSUPPORTED atom cannot be confirmed
 *    until edited or regenerated.
 */

export const LOCAL_PERSISTENCE_KEY = "career_memory_v2_pipeline_projects";
export const LOCAL_PERSISTENCE_SCHEMA_VERSION = 4;

export function createIdleAnalysisState(): AnalysisRunState {
  return {
    stageMode: "import",
    phase: "idle",
    syncRunId: null,
    processingStatus: "PENDING",
    percent: 0,
    currentMessage: "분석 시작 대기 중입니다.",
    startedAt: null,
    finishedAt: null,
    logs: createDefaultImportLogs(),
    prAssociationUnknownCount: 0,
    importedEventCount: 0,
    generatedProposalCount: 0,
    errorCode: null,
    errorMessage: null,
    retryable: false,
  };
}

export function createDefaultImportLogs(): AnalysisStageLog[] {
  return [
    {
      id: "stage_snapshot",
      label: "12개월 공개 커밋 · PR 스냅샷 수집",
      detail: "기본 브랜치 머지 PR과 PR 미연결 직접 커밋 메타데이터를 수집합니다.",
      status: "pending",
      timestamp: null,
    },
    {
      id: "stage_events",
      label: "작업 단위(Work Event) 경계 구성",
      detail: "PR 앵커와 DIRECT_COMMIT 후보·Context 참조·검토 플래그를 구성합니다.",
      status: "pending",
      timestamp: null,
    },
  ];
}

export function createDefaultGenerationLogs(): AnalysisStageLog[] {
  return [
    {
      id: "stage_facts",
      label: "핵심 기여 사실(Fact) 추출 · 해시 고정",
      detail: "확정된 작업 단위에서 원문을 저장하지 않고 스팬 위치와 사실을 추출합니다.",
      status: "pending",
      timestamp: null,
    },
    {
      id: "stage_claims",
      label: "LLM 기반 성과 문장 초안 생성",
      detail: "연결된 LLM 공급자 한도를 준수하며 근거 기반 성과 문장을 생성합니다.",
      status: "pending",
      timestamp: null,
    },
    {
      id: "stage_verify",
      label: "원자(Atom) 근거 대조 · 과장 검증",
      detail: "수치·역할·기술 주장의 근거 매칭 등급을 독립적으로 계산합니다.",
      status: "pending",
      timestamp: null,
    },
  ];
}

export function createDefaultAnalysisLogs(): AnalysisStageLog[] {
  return [...createDefaultImportLogs(), ...createDefaultGenerationLogs()];
}

export function createNewPipelineProject(options?: {
  id?: string;
  nowIso?: string;
  initialStep?: PipelineStepId;
  highestCompletedStep?: 0 | 1 | 2 | 3 | 4;
}): PipelineProject {
  const now = options?.nowIso ?? new Date().toISOString();
  const id =
    options?.id ??
    `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const initialStep = options?.initialStep ?? 1;
  const highestCompletedStep =
    options?.highestCompletedStep ??
    ((initialStep > 1 ? initialStep - 1 : 0) as 0 | 1 | 2 | 3 | 4);

  return {
    id,
    title: "새 Career Memory 프로젝트",
    createdAt: now,
    updatedAt: now,
    currentStep: initialStep,
    viewingStep: initialStep,
    highestCompletedStep,
    lockedRepository: null,
    analysis: createIdleAnalysisState(),
    workEvents: [],
    selectedWorkEventIds: [],
    proposals: [],
    selectedProposalIds: [],
    finalizedAt: null,
    finalHeadline: "",
    finalSummary: "",
    finalFormat: "resume",
    showCitations: true,
    exportReceipts: [],
  };
}

export function createInitialWorkspaceState(options: {
  mode: PipelineRuntimeMode;
  routePath: string;
}): PipelineWorkspaceState {
  return {
    mode: options.mode,
    routePath: options.routePath,
    view: "pipeline",
    authStatus: options.mode === "demo" ? "unauthenticated" : "loading",
    authError: null,
    csrfToken: null,
    account: null,
    github: {
      status: "disconnected",
      accountHandle: null,
      scopeSummary:
        "공개 저장소 메타데이터·PR·커밋 활동만 읽기 전용으로 확인하며 코드 원문은 저장하지 않습니다.",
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
    projects: [],
    activeProjectId: null,
    pendingRollback: null,
    bannerNotice: null,
  };
}

export function getActiveProject(
  state: PipelineWorkspaceState
): PipelineProject | null {
  if (!state.activeProjectId) return state.projects[0] ?? null;
  return (
    state.projects.find((p) => p.id === state.activeProjectId) ??
    state.projects[0] ??
    null
  );
}

export function hasUnsupportedAtoms(proposal: ProposalItem): boolean {
  return proposal.atoms.some((atom) => atom.status === "UNSUPPORTED");
}

export function hasStaleAtoms(proposal: ProposalItem): boolean {
  return proposal.atoms.some((atom) => atom.status === "STALE");
}

export function isProposalGenerated(proposal: ProposalItem): boolean {
  if (
    proposal.claimGenerationState === "not_generated" ||
    proposal.claimGenerationState === "rate_limited" ||
    proposal.claimGenerationState === "failed"
  ) {
    return false;
  }
  return proposal.claimText.trim().length > 0;
}

export function isProposalConfirmable(proposal: ProposalItem): boolean {
  return (
    proposal.status !== "excluded" &&
    isProposalGenerated(proposal) &&
    proposal.approvable !== false &&
    proposal.verification !== "UNVERIFIED" &&
    !hasUnsupportedAtoms(proposal) &&
    !hasStaleAtoms(proposal)
  );
}

export function hasUserConfirmedAtoms(proposal: ProposalItem): boolean {
  return (
    proposal.verification === "USER_CONFIRMED" ||
    proposal.verification === "MIXED" ||
    proposal.atoms.some((atom) => atom.status === "USER_CONFIRMED")
  );
}

export function computeExportPolicyForProposals(
  proposals: ProposalItem[]
): ExportPolicyMode {
  const confirmed = proposals.filter((p) => p.status === "confirmed");
  const includesUserConfirmed = confirmed.some(hasUserConfirmedAtoms);
  return includesUserConfirmed
    ? "ALLOW_USER_CONFIRMED"
    : "SOURCE_VERIFIED_ONLY";
}

export function computeProjectProgressPercent(project: PipelineProject): number {
  if (project.currentStep === 4) return 100;
  if (project.currentStep === 3) {
    const active = project.proposals.filter((p) => p.status !== "excluded");
    if (active.length === 0) return 68;
    const confirmedCount = active.filter((p) => p.status === "confirmed").length;
    return Math.min(94, 68 + Math.round((confirmedCount / active.length) * 26));
  }
  if (project.currentStep === 2) {
    if (project.analysis.phase === "running" && project.analysis.stageMode === "generate") {
      return Math.min(68, 60 + Math.round(project.analysis.percent * 0.08));
    }
    const activeEvents = project.workEvents.filter((e) => e.status !== "REJECTED");
    if (activeEvents.length === 0) return 35;
    const confirmedEvents = activeEvents.filter((e) => e.status === "CONFIRMED").length;
    return Math.min(60, 35 + Math.round((confirmedEvents / activeEvents.length) * 25));
  }
  if (project.analysis.phase === "running") {
    return Math.min(34, 20 + Math.round(project.analysis.percent * 0.14));
  }
  return project.lockedRepository ? 20 : 8;
}

export function computeStepStatus(
  project: PipelineProject,
  stepId: PipelineStepId
): PipelineStepStatus {
  if (stepId === project.currentStep) {
    if (
      (stepId === 1 || stepId === 2) &&
      (project.analysis.phase === "failed" ||
        project.analysis.phase === "rate_limited")
    ) {
      return "error";
    }
    return "active";
  }
  if (stepId < project.currentStep) {
    if (stepId === 1 && project.lockedRepository) {
      return "locked";
    }
    return "completed";
  }
  return "pending";
}

export function canInspectStep(
  project: PipelineProject,
  stepId: PipelineStepId
): boolean {
  if (project.analysis.phase === "running") return false;
  return stepId <= project.currentStep;
}

export function canTriggerRollbackToStep(
  project: PipelineProject,
  targetStep: PipelineStepId
): boolean {
  if (project.analysis.phase === "running") return false;
  return targetStep < project.currentStep;
}

export function buildRollbackRequest(
  project: PipelineProject,
  targetStep: PipelineStepId,
  autoStartReanalysis = false
): RollbackRequest | null {
  if (!canTriggerRollbackToStep(project, targetStep)) {
    return null;
  }
  const affectedSteps = PIPELINE_STEPS.map((s) => s.id).filter(
    (id) => id > targetStep && id <= Math.max(project.currentStep, project.highestCompletedStep)
  );
  return {
    targetStep,
    fromStep: project.currentStep,
    affectedSteps:
      affectedSteps.length > 0
        ? affectedSteps
        : PIPELINE_STEPS.map((s) => s.id).filter((id) => id > targetStep),
    willPreserveRepoLock: project.lockedRepository !== null,
    lockedRepoFullName: project.lockedRepository?.fullName ?? null,
    autoStartReanalysis,
  };
}

export type PipelineAction =
  | {
      type: "HYDRATE_RUNTIME";
      payload: {
        authStatus: AuthStatus;
        authError?: string | null;
        csrfToken?: string | null;
        account: AuthAccount | null;
        github: GitHubConnectionState;
        llm: LlmConnectionConfig;
        repositories: RepositoryCandidate[];
        projects: PipelineProject[];
        activeProjectId: string | null;
        view?: "hub" | "pipeline" | "memory-ops";
        routePath?: string;
      };
    }
  | {
      type: "SET_VIEW";
      view: "hub" | "pipeline" | "memory-ops";
    }
  | {
      type: "VIEW_STEP";
      stepId: PipelineStepId;
    }
  | {
      type: "SET_BANNER";
      notice: WorkspaceBannerNotice | null;
    }
  | {
      type: "COMPLETE_AUTH";
      payload: {
        account: AuthAccount;
        github: GitHubConnectionState;
        repositories: RepositoryCandidate[];
        csrfToken?: string | null;
      };
    }
  | {
      type: "SIGN_OUT";
      bannerNotice?: WorkspaceBannerNotice | null;
    }
  | {
      type: "SET_LLM_CONFIG";
      llm: LlmConnectionConfig;
    }
  | {
      type: "SET_REPOSITORIES";
      repositories: RepositoryCandidate[];
    }
  | {
      type: "REMOVE_REPOSITORY_AND_PROJECTS";
      repoId: string;
      bannerNotice?: WorkspaceBannerNotice | null;
    }
  | {
      type: "CREATE_NEW_PROJECT";
      project?: PipelineProject;
    }
  | {
      type: "OPEN_PROJECT";
      projectId: string;
    }
  | {
      type: "DELETE_PROJECT";
      projectId: string;
    }
  | {
      type: "LOCK_REPOSITORY";
      repository: RepositoryCandidate;
      nowIso?: string;
    }
  | {
      type: "START_IMPORT";
      syncRunId?: string | null;
      nowIso?: string;
    }
  | {
      type: "COMPLETE_IMPORT";
      projectId?: string;
      payload: {
        phase: "succeeded" | "partial" | "partial_with_limit";
        syncRunId: string | null;
        workEvents: WorkEventSummaryItem[];
        prAssociationUnknownCount?: number;
        logs?: AnalysisStageLog[];
        warningMessage?: string | null;
        nowIso?: string;
      };
    }
  | {
      type: "SET_WORK_EVENTS";
      projectId?: string;
      workEvents: WorkEventSummaryItem[];
      clearSelection?: boolean;
      bannerNotice?: WorkspaceBannerNotice | null;
      nowIso?: string;
    }
  | {
      type: "TOGGLE_WORK_EVENT_SELECTION";
      eventId: string;
    }
  | {
      type: "SELECT_ALL_WORK_EVENTS";
      eventIds: string[];
    }
  | {
      type: "CLEAR_WORK_EVENT_SELECTION";
    }
  | {
      type: "START_CLAIM_GENERATION";
      targetCount: number;
      nowIso?: string;
    }
  | {
      type: "MERGE_GENERATED_PROPOSALS";
      projectId?: string;
      proposals: ProposalItem[];
      phase?: "succeeded" | "partial" | "partial_with_limit";
      warningMessage?: string | null;
      nowIso?: string;
    }
  | {
      type: "START_ANALYSIS";
      syncRunId?: string | null;
      nowIso?: string;
    }
  | {
      type: "UPDATE_ANALYSIS_PROGRESS";
      projectId?: string;
      patch: Partial<AnalysisRunState>;
    }
  | {
      type: "COMPLETE_ANALYSIS";
      projectId?: string;
      payload: {
        phase: "succeeded" | "partial" | "partial_with_limit";
        syncRunId: string | null;
        proposals: ProposalItem[];
        prAssociationUnknownCount?: number;
        logs?: AnalysisStageLog[];
        warningMessage?: string | null;
        nowIso?: string;
      };
    }
  | {
      type: "FAIL_ANALYSIS";
      projectId?: string;
      payload: {
        phase: "failed" | "rate_limited";
        errorCode: string;
        errorMessage: string;
        retryable: boolean;
        logs?: AnalysisStageLog[];
        nowIso?: string;
      };
    }
  | {
      type: "CANCEL_ANALYSIS";
    }
  | {
      type: "REQUEST_ROLLBACK";
      targetStep: PipelineStepId;
      autoStartReanalysis?: boolean;
    }
  | {
      type: "CANCEL_ROLLBACK";
    }
  | {
      type: "CONFIRM_ROLLBACK";
      nowIso?: string;
    }
  | {
      type: "TOGGLE_PROPOSAL_SELECTION";
      proposalId: string;
    }
  | {
      type: "SELECT_ALL_PROPOSALS";
      proposalIds: string[];
    }
  | {
      type: "CLEAR_PROPOSAL_SELECTION";
    }
  | {
      type: "CONFIRM_PROPOSAL";
      proposalId: string;
    }
  | {
      type: "CONFIRM_ALL_VERIFIED_PROPOSALS";
    }
  | {
      type: "BULK_CONFIRM_SELECTED";
    }
  | {
      type: "EXCLUDE_PROPOSAL";
      proposalId: string;
    }
  | {
      type: "BULK_EXCLUDE_SELECTED";
    }
  | {
      type: "RESTORE_PROPOSAL";
      proposalId: string;
    }
  | {
      type: "EDIT_PROPOSAL_TEXT";
      proposalId: string;
      claimText: string;
      claimId?: string | null;
      verification?: ProposalVerificationLevel;
      claimVersion?: number;
      supportGraphEpoch?: string | number;
      atoms?: ProposalItem["atoms"];
      approvable?: boolean;
      nowIso?: string;
      reason?: string;
    }
  | {
      type: "UNDO_PROPOSAL_EDIT";
      proposalId: string;
      claimId?: string | null;
      claimVersion?: number;
      supportGraphEpoch?: string | number;
      verification?: ProposalVerificationLevel;
      atoms?: ProposalItem["atoms"];
      approvable?: boolean;
    }
  | {
      type: "APPLY_SERVER_PROPOSAL_UPDATES";
      projectId?: string;
      updates: Array<{
        proposalId: string;
        claimId?: string | null;
        claimVersion?: number;
        supportGraphEpoch?: string | number;
        verification?: ProposalVerificationLevel;
        atoms?: ProposalItem["atoms"];
        status?: ProposalItem["status"];
        approvable?: boolean;
      }>;
      clearSelectionIds?: string[];
      bannerNotice?: WorkspaceBannerNotice | null;
      nowIso?: string;
    }
  | {
      type: "SET_PROPOSAL_REGENERATING";
      projectId?: string;
      proposalId: string;
      regenerating: boolean;
    }
  | {
      type: "APPLY_REGENERATED_PROPOSAL";
      projectId?: string;
      proposalId: string;
      updated: Partial<ProposalItem> & { claimText: string };
      nowIso?: string;
    }
  | {
      type: "ADVANCE_TO_FINAL";
      nowIso?: string;
    }
  | {
      type: "UPDATE_FINAL_DOCUMENT";
      payload: {
        finalHeadline?: string;
        finalSummary?: string;
        finalFormat?: FinalViewFormat;
        showCitations?: boolean;
      };
      nowIso?: string;
    }
  | {
      type: "ADD_EXPORT_RECEIPT";
      receipt: ExportReceipt;
      nowIso?: string;
    }
  | {
      type: "CACHE_EXPORT_CONTENT";
      exportId: string;
      renderedContent: string;
    }
  | {
      type: "REMOVE_EXPORT_RECEIPT";
      exportId: string;
      nowIso?: string;
    };

function updateActiveProject(
  state: PipelineWorkspaceState,
  updater: (project: PipelineProject) => PipelineProject
): PipelineWorkspaceState {
  const active = getActiveProject(state);
  if (!active) return state;
  const updated = updater(active);
  return {
    ...state,
    projects: state.projects.map((p) => (p.id === active.id ? updated : p)),
  };
}

function updateProjectById(
  state: PipelineWorkspaceState,
  projectId: string | undefined,
  updater: (project: PipelineProject) => PipelineProject
): PipelineWorkspaceState {
  if (!projectId) {
    return updateActiveProject(state, updater);
  }
  const target = state.projects.find((p) => p.id === projectId);
  if (!target) return state;
  const updated = updater(target);
  return {
    ...state,
    projects: state.projects.map((p) => (p.id === projectId ? updated : p)),
  };
}

function projectPriorityScore(project: PipelineProject): [number, number, number, string] {
  return [
    project.currentStep,
    project.workEvents.length,
    project.proposals.length,
    project.updatedAt || "",
  ];
}

function isHigherPriorityProject(a: PipelineProject, b: PipelineProject): boolean {
  const [aStep, aEv, aProp, aUpd] = projectPriorityScore(a);
  const [bStep, bEv, bProp, bUpd] = projectPriorityScore(b);
  if (aStep !== bStep) return aStep > bStep;
  if (aEv !== bEv) return aEv > bEv;
  if (aProp !== bProp) return aProp > bProp;
  return aUpd > bUpd;
}

function dedupeLockedProjects(
  projects: PipelineProject[],
  activeProjectId: string | null
): { projects: PipelineProject[]; activeProjectId: string | null } {
  const bestByRepo = new Map<string, PipelineProject>();
  for (const project of projects) {
    const repoId = project.lockedRepository?.repoId;
    if (!repoId) continue;
    const prev = bestByRepo.get(repoId);
    if (!prev || isHigherPriorityProject(project, prev)) {
      bestByRepo.set(repoId, project);
    }
  }

  let nextActiveId = activeProjectId;
  const emittedRepos = new Set<string>();
  const deduped: PipelineProject[] = [];

  for (const project of projects) {
    const repoId = project.lockedRepository?.repoId;
    if (!repoId) {
      deduped.push(project);
      continue;
    }
    const winner = bestByRepo.get(repoId)!;
    if (project.id === activeProjectId && winner.id !== project.id) {
      nextActiveId = winner.id;
    }
    if (!emittedRepos.has(repoId)) {
      emittedRepos.add(repoId);
      deduped.push(winner);
    }
  }

  return { projects: deduped, activeProjectId: nextActiveId };
}

export function pipelineReducer(
  state: PipelineWorkspaceState,
  action: PipelineAction
): PipelineWorkspaceState {
  switch (action.type) {
    case "HYDRATE_RUNTIME": {
      const {
        authStatus,
        authError,
        csrfToken,
        account,
        github,
        llm,
        repositories,
        projects,
        activeProjectId,
        view,
        routePath,
      } = action.payload;

      const dedupedResult = dedupeLockedProjects(
        projects.map((p) => ({
          ...p,
          // Auto-Resume opens directly at the project's actual progress step unless a deep-link route targets a completed step
          viewingStep: p.currentStep,
        })),
        activeProjectId
      );
      let resolvedActiveId = dedupedResult.activeProjectId;
      let resolvedProjects = dedupedResult.projects;

      if (resolvedProjects.length === 0) {
        const created = createNewPipelineProject({
          id: "proj_primary",
          initialStep: 1,
        });
        resolvedProjects = [created];
        resolvedActiveId = created.id;
      } else if (
        !resolvedActiveId ||
        !resolvedProjects.some((p) => p.id === resolvedActiveId)
      ) {
        resolvedActiveId = resolvedProjects[0].id;
      }

      if (routePath === "/event-review" || routePath === "/claim-review") {
        const targetStep: PipelineStepId =
          routePath === "/event-review" ? 2 : 3;
        resolvedProjects = resolvedProjects.map((p) =>
          p.id === resolvedActiveId && p.currentStep >= targetStep
            ? { ...p, viewingStep: targetStep }
            : p
        );
      }

      return {
        ...state,
        authStatus,
        authError: authError ?? null,
        csrfToken: csrfToken ?? state.csrfToken,
        account,
        github,
        llm,
        repositories,
        projects: resolvedProjects,
        activeProjectId: resolvedActiveId,
        view: view ?? "pipeline",
        pendingRollback: null,
      };
    }

    case "SET_VIEW":
      return {
        ...state,
        view: action.view,
        pendingRollback: null,
      };

    case "VIEW_STEP": {
      return updateActiveProject(
        { ...state, view: "pipeline", pendingRollback: null },
        (project) => {
          if (!canInspectStep(project, action.stepId)) return project;
          return {
            ...project,
            viewingStep: action.stepId,
          };
        }
      );
    }

    case "SET_BANNER":
      return {
        ...state,
        bannerNotice: action.notice,
      };

    case "COMPLETE_AUTH": {
      const now = new Date().toISOString();
      const baseState: PipelineWorkspaceState = {
        ...state,
        authStatus: "authenticated",
        authError: null,
        csrfToken: action.payload.csrfToken ?? state.csrfToken,
        account: action.payload.account,
        github: action.payload.github,
        repositories: action.payload.repositories,
        bannerNotice: {
          tone: "success",
          message: `${action.payload.account.displayName} 계정 및 GitHub(${action.payload.github.accountHandle ?? "연결됨"}) 연동이 완료되었습니다.`,
        },
      };

      if (baseState.projects.length === 0) {
        const proj = createNewPipelineProject({
          id: "proj_primary",
          nowIso: now,
          initialStep: 1,
        });
        return {
          ...baseState,
          projects: [proj],
          activeProjectId: proj.id,
          view: "pipeline",
        };
      }

      return baseState;
    }

    case "SIGN_OUT": {
      const initial = createInitialWorkspaceState({
        mode: state.mode,
        routePath: state.routePath,
      });
      const resetProject = createNewPipelineProject({
        id: "proj_primary",
        initialStep: 1,
      });
      return {
        ...initial,
        authStatus: "unauthenticated",
        projects: [resetProject],
        activeProjectId: resetProject.id,
        bannerNotice:
          action.bannerNotice !== undefined
            ? action.bannerNotice
            : {
                tone: "info",
                message: "로그아웃되었습니다.",
              },
      };
    }

    case "SET_LLM_CONFIG":
      return {
        ...state,
        llm: action.llm,
      };

    case "SET_REPOSITORIES":
      return {
        ...state,
        repositories: action.repositories,
      };

    case "REMOVE_REPOSITORY_AND_PROJECTS": {
      const nextRepos = state.repositories.filter(
        (r) => r.repoId !== action.repoId
      );
      const remainingProjects = state.projects.filter(
        (p) => p.lockedRepository?.repoId !== action.repoId
      );
      if (remainingProjects.length === 0) {
        const fresh = createNewPipelineProject({ initialStep: 1 });
        return {
          ...state,
          repositories: nextRepos,
          projects: [fresh],
          activeProjectId: fresh.id,
          pendingRollback: null,
          ...(action.bannerNotice !== undefined
            ? { bannerNotice: action.bannerNotice }
            : {}),
        };
      }
      const activeStillExists = remainingProjects.some(
        (p) => p.id === state.activeProjectId
      );
      return {
        ...state,
        repositories: nextRepos,
        projects: remainingProjects,
        activeProjectId: activeStillExists
          ? state.activeProjectId
          : remainingProjects[0].id,
        pendingRollback: null,
        ...(action.bannerNotice !== undefined
          ? { bannerNotice: action.bannerNotice }
          : {}),
      };
    }

    case "CREATE_NEW_PROJECT": {
      const created =
        action.project ??
        createNewPipelineProject({
          initialStep: 1,
        });
      return {
        ...state,
        projects: [created, ...state.projects],
        activeProjectId: created.id,
        view: "pipeline",
        pendingRollback: null,
        bannerNotice: {
          tone: "info",
          message: "새 프로젝트가 생성되었습니다. 분석할 공개 레포지토리를 선택해 주세요.",
        },
      };
    }

    case "OPEN_PROJECT": {
      const found = state.projects.find((p) => p.id === action.projectId);
      if (!found) return state;
      return {
        ...state,
        projects: state.projects.map((p) =>
          p.id === found.id ? { ...p, viewingStep: p.currentStep } : p
        ),
        activeProjectId: found.id,
        view: "pipeline",
        pendingRollback: null,
        bannerNotice: null,
      };
    }

    case "DELETE_PROJECT": {
      const remaining = state.projects.filter((p) => p.id !== action.projectId);
      if (remaining.length === 0) {
        const fresh = createNewPipelineProject({ initialStep: 1 });
        return {
          ...state,
          projects: [fresh],
          activeProjectId: fresh.id,
          pendingRollback: null,
        };
      }
      const nextActiveId =
        state.activeProjectId === action.projectId
          ? remaining[0].id
          : state.activeProjectId;
      return {
        ...state,
        projects: remaining,
        activeProjectId: nextActiveId,
        pendingRollback: null,
      };
    }

    case "LOCK_REPOSITORY": {
      const active = getActiveProject(state);
      if (!active) return state;

      if (action.repository.visibility !== "public") {
        return {
          ...state,
          bannerNotice: {
            tone: "warning",
            code: "PRIVATE_REPO_BLOCKED",
            message:
              "비공개(Private) 저장소는 MVP 보안 정책상 지원하지 않습니다. 공개(Public) 저장소만 선택할 수 있습니다.",
          },
        };
      }

      if (
        active.lockedRepository !== null &&
        active.lockedRepository.repoId !== action.repository.repoId
      ) {
        return {
          ...state,
          bannerNotice: {
            tone: "warning",
            code: "REPOSITORY_LOCKED",
            message: `이 프로젝트는 이미 ${active.lockedRepository.fullName} 레포지토리에 고정되어 있습니다. 다른 레포지토리를 분석하려면 새 프로젝트를 생성해 주세요.`,
          },
        };
      }

      if (active.lockedRepository === null) {
        const existingForRepo = state.projects.find(
          (p) =>
            p.id !== active.id &&
            p.lockedRepository?.repoId === action.repository.repoId
        );
        if (existingForRepo) {
          const remaining = state.projects
            .filter((p) => p.id !== active.id)
            .map((p) =>
              p.id === existingForRepo.id
                ? { ...p, viewingStep: p.currentStep }
                : p
            );
          return {
            ...state,
            projects: remaining,
            activeProjectId: existingForRepo.id,
            view: "pipeline",
            pendingRollback: null,
            bannerNotice:
              existingForRepo.currentStep >= 2
                ? {
                    tone: "info",
                    message: `${existingForRepo.lockedRepository?.fullName ?? action.repository.fullName} 프로젝트가 이미 존재해 기존 프로젝트(Step ${existingForRepo.currentStep})로 이동했습니다.`,
                  }
                : null,
          };
        }
      }

      const now = action.nowIso ?? new Date().toISOString();
      const locked: LockedRepository = active.lockedRepository ?? {
        repoId: action.repository.repoId,
        fullName: action.repository.fullName,
        owner: action.repository.owner,
        name: action.repository.name,
        defaultBranch: action.repository.defaultBranch,
        primaryLanguage: action.repository.primaryLanguage,
        canonicalUrl: action.repository.canonicalUrl,
        lockedAt: now,
      };

      return {
        ...updateActiveProject(state, (project) => ({
          ...project,
          title: locked.fullName,
          lockedRepository: locked,
          highestCompletedStep: Math.max(project.highestCompletedStep, 1) as
            | 0
            | 1
            | 2
            | 3
            | 4,
          finalHeadline:
            project.finalHeadline || `${locked.fullName} 주요 기술 성과`,
          finalSummary:
            project.finalSummary ||
            `${locked.fullName} 공개 저장소의 최근 12개월 개발 활동을 원문 근거와 대조해 정리한 Career Memory입니다.`,
          updatedAt: now,
        })),
        bannerNotice: null,
      };
    }

    case "START_IMPORT": {
      const now = action.nowIso ?? new Date().toISOString();
      return updateActiveProject(
        {
          ...state,
          bannerNotice: null,
        },
        (project) => {
          if (!project.lockedRepository) return project;
          const logs = createDefaultImportLogs().map((log, idx) =>
            idx === 0
              ? { ...log, status: "running" as const, timestamp: now }
              : log
          );
          return {
            ...project,
            currentStep: 1,
            viewingStep: 1,
            analysis: {
              stageMode: "import",
              phase: "running",
              syncRunId: action.syncRunId ?? null,
              processingStatus: "RUNNING",
              percent: 15,
              currentMessage: `${project.lockedRepository.fullName}의 최근 12개월 공개 커밋·PR 스냅샷을 수집하고 있습니다...`,
              startedAt: now,
              finishedAt: null,
              logs,
              prAssociationUnknownCount: 0,
              importedEventCount: 0,
              generatedProposalCount: 0,
              errorCode: null,
              errorMessage: null,
              retryable: false,
            },
            updatedAt: now,
          };
        }
      );
    }

    case "COMPLETE_IMPORT": {
      const now = action.payload.nowIso ?? new Date().toISOString();
      const base = updateProjectById(state, action.projectId, (project) => ({
        ...project,
        currentStep: 2,
        viewingStep: 2,
        highestCompletedStep: Math.max(project.highestCompletedStep, 1) as
          | 0
          | 1
          | 2
          | 3
          | 4,
        analysis: {
          ...project.analysis,
          stageMode: "import",
          phase: action.payload.phase,
          syncRunId: action.payload.syncRunId,
          processingStatus:
            action.payload.phase === "succeeded" ? "COMPLETED" : "PARTIAL",
          percent: 100,
          currentMessage: `${action.payload.workEvents.length}건의 작업 단위(Work Event) 수집이 완료되었습니다.`,
          finishedAt: now,
          logs: action.payload.logs ?? project.analysis.logs,
          prAssociationUnknownCount:
            action.payload.prAssociationUnknownCount ?? 0,
          importedEventCount: action.payload.workEvents.length,
          errorCode: null,
          errorMessage: null,
          retryable: false,
        },
        workEvents: action.payload.workEvents,
        selectedWorkEventIds: [],
        updatedAt: now,
      }));
      if (action.payload.warningMessage) {
        return {
          ...base,
          bannerNotice: {
            tone: "warning",
            message: action.payload.warningMessage,
          },
        };
      }
      return base;
    }

    case "SET_WORK_EVENTS": {
      const now = action.nowIso ?? new Date().toISOString();
      const targetId = action.projectId ?? state.activeProjectId ?? undefined;
      const validIds = new Set(action.workEvents.map((e) => e.event_id));
      const base = updateProjectById(state, targetId, (project) => ({
        ...project,
        workEvents: action.workEvents,
        selectedWorkEventIds: action.clearSelection
          ? []
          : project.selectedWorkEventIds.filter((id) => validIds.has(id)),
        updatedAt: now,
      }));
      return action.bannerNotice !== undefined
        ? { ...base, bannerNotice: action.bannerNotice }
        : base;
    }

    case "TOGGLE_WORK_EVENT_SELECTION": {
      return updateActiveProject(state, (project) => {
        const exists = project.selectedWorkEventIds.includes(action.eventId);
        return {
          ...project,
          selectedWorkEventIds: exists
            ? project.selectedWorkEventIds.filter((id) => id !== action.eventId)
            : [...project.selectedWorkEventIds, action.eventId],
        };
      });
    }

    case "SELECT_ALL_WORK_EVENTS": {
      return updateActiveProject(state, (project) => ({
        ...project,
        selectedWorkEventIds: [...action.eventIds],
      }));
    }

    case "CLEAR_WORK_EVENT_SELECTION": {
      return updateActiveProject(state, (project) => ({
        ...project,
        selectedWorkEventIds: [],
      }));
    }

    case "START_CLAIM_GENERATION": {
      const now = action.nowIso ?? new Date().toISOString();
      return updateActiveProject(
        {
          ...state,
          bannerNotice: null,
        },
        (project) => {
          if (!project.lockedRepository) return project;
          const logs = createDefaultGenerationLogs().map((log, idx) =>
            idx === 0
              ? { ...log, status: "running" as const, timestamp: now }
              : log
          );
          return {
            ...project,
            currentStep: Math.max(project.currentStep, 2) as PipelineStepId,
            viewingStep: 2,
            analysis: {
              ...project.analysis,
              stageMode: "generate",
              phase: "running",
              processingStatus: "RUNNING",
              percent: 10,
              currentMessage: `확정된 작업 단위 ${action.targetCount}건에서 사실(Fact) 추출 및 AI 성과 문장을 생성하고 있습니다...`,
              startedAt: now,
              finishedAt: null,
              logs,
              errorCode: null,
              errorMessage: null,
              retryable: false,
            },
            updatedAt: now,
          };
        }
      );
    }

    case "MERGE_GENERATED_PROPOSALS": {
      const now = action.nowIso ?? new Date().toISOString();
      const byEventId = new Map(action.proposals.map((p) => [p.eventId, p]));
      const base = updateProjectById(state, action.projectId, (project) => {
        const existingEventIds = new Set<string>();
        const merged = project.proposals.map((existing) => {
          existingEventIds.add(existing.eventId);
          const fresh = byEventId.get(existing.eventId);
          if (!fresh) return existing;
          // Never overwrite an already-confirmed proposal unless it had no generated claim before
          if (existing.status === "confirmed" && isProposalGenerated(existing)) {
            return existing;
          }
          return fresh;
        });
        for (const p of action.proposals) {
          if (!existingEventIds.has(p.eventId)) {
            merged.push(p);
          }
        }
        const generatedCount = merged.filter(isProposalGenerated).length;
        const stillHasUngenerated = merged.some(
          (p) => p.status !== "excluded" && !isProposalGenerated(p)
        );
        const resolvedPhase =
          action.phase ??
          (action.warningMessage || stillHasUngenerated
            ? "partial"
            : "succeeded");
        return {
          ...project,
          proposals: merged,
          analysis: {
            ...project.analysis,
            phase: resolvedPhase,
            processingStatus:
              resolvedPhase === "succeeded" ? "COMPLETED" : "PARTIAL",
            percent: 100,
            finishedAt: now,
            generatedProposalCount: generatedCount,
          },
          updatedAt: now,
        };
      });
      if (action.warningMessage) {
        return {
          ...base,
          bannerNotice: {
            tone: "warning",
            message: action.warningMessage,
          },
        };
      }
      return {
        ...base,
        bannerNotice: {
          tone: "success",
          message: `${action.proposals.filter(isProposalGenerated).length}건의 AI 성과 문장을 생성했습니다.`,
        },
      };
    }

    case "START_ANALYSIS": {
      const now = action.nowIso ?? new Date().toISOString();
      return updateActiveProject(
        {
          ...state,
          bannerNotice: null,
        },
        (project) => {
          if (!project.lockedRepository) return project;
          const logs = createDefaultAnalysisLogs().map((log, idx) =>
            idx === 0
              ? { ...log, status: "running" as const, timestamp: now }
              : log
          );
          return {
            ...project,
            currentStep: 1,
            viewingStep: 1,
            analysis: {
              stageMode: "import",
              phase: "running",
              syncRunId: action.syncRunId ?? null,
              processingStatus: "RUNNING",
              percent: 12,
              currentMessage: `${project.lockedRepository.fullName}의 최근 12개월 커밋·PR 스냅샷을 수집하고 있습니다...`,
              startedAt: now,
              finishedAt: null,
              logs,
              prAssociationUnknownCount: 0,
              importedEventCount: 0,
              generatedProposalCount: 0,
              errorCode: null,
              errorMessage: null,
              retryable: false,
            },
            updatedAt: now,
          };
        }
      );
    }

    case "UPDATE_ANALYSIS_PROGRESS": {
      return updateProjectById(state, action.projectId, (project) => ({
        ...project,
        analysis: {
          ...project.analysis,
          ...action.patch,
        },
      }));
    }

    case "COMPLETE_ANALYSIS": {
      const now = action.payload.nowIso ?? new Date().toISOString();
      const generatedCount = action.payload.proposals.filter(isProposalGenerated).length;
      const base = updateProjectById(state, action.projectId, (project) => ({
        ...project,
        currentStep: 3,
        viewingStep: 3,
        highestCompletedStep: Math.max(project.highestCompletedStep, 2) as
          | 0
          | 1
          | 2
          | 3
          | 4,
        analysis: {
          ...project.analysis,
          stageMode: "generate",
          phase: action.payload.phase,
          syncRunId: action.payload.syncRunId ?? project.analysis.syncRunId,
          processingStatus:
            action.payload.phase === "succeeded" ? "COMPLETED" : "PARTIAL",
          percent: 100,
          currentMessage: `AI 성과 문장 ${generatedCount}/${action.payload.proposals.length}건 생성이 완료되었습니다.`,
          finishedAt: now,
          logs: action.payload.logs ?? project.analysis.logs,
          prAssociationUnknownCount:
            action.payload.prAssociationUnknownCount ??
            project.analysis.prAssociationUnknownCount,
          importedEventCount: Math.max(
            project.workEvents.length,
            action.payload.proposals.length
          ),
          generatedProposalCount: generatedCount,
          errorCode: null,
          errorMessage: null,
          retryable: false,
        },
        proposals: action.payload.proposals,
        selectedProposalIds: [],
        updatedAt: now,
      }));
      if (action.payload.warningMessage) {
        return {
          ...base,
          bannerNotice: {
            tone: "warning",
            message: action.payload.warningMessage,
          },
        };
      }
      return base;
    }

    case "FAIL_ANALYSIS": {
      const now = action.payload.nowIso ?? new Date().toISOString();
      return updateProjectById(state, action.projectId, (project) => {
        const failStep: PipelineStepId =
          project.analysis.stageMode === "generate" && project.workEvents.length > 0
            ? 2
            : 1;
        const nextCurrentStep = (
          project.currentStep > failStep && project.proposals.length > 0
            ? project.currentStep
            : failStep
        ) as PipelineStepId;
        return {
          ...project,
          currentStep: nextCurrentStep,
          viewingStep: failStep,
          analysis: {
            ...project.analysis,
            phase: action.payload.phase,
            processingStatus: "FAILED",
            finishedAt: now,
            logs: action.payload.logs ?? project.analysis.logs,
            errorCode: action.payload.errorCode,
            errorMessage: action.payload.errorMessage,
            retryable: action.payload.retryable,
          },
          updatedAt: now,
        };
      });
    }

    case "CANCEL_ANALYSIS": {
      return updateActiveProject(state, (project) => {
        if (
          project.analysis.stageMode === "generate" &&
          project.workEvents.length > 0
        ) {
          return {
            ...project,
            viewingStep: Math.max(project.currentStep, 2) as PipelineStepId,
            analysis: {
              ...project.analysis,
              stageMode: "import",
              phase: "succeeded",
              processingStatus: "COMPLETED",
              percent: 100,
              currentMessage: `${project.workEvents.length}건의 작업 단위(Work Event) 수집이 완료되었습니다.`,
              importedEventCount: project.workEvents.length,
              generatedProposalCount:
                project.proposals.filter(isProposalGenerated).length,
              errorCode: null,
              errorMessage: null,
              retryable: false,
            },
          };
        }
        return {
          ...project,
          analysis: createIdleAnalysisState(),
        };
      });
    }

    case "REQUEST_ROLLBACK": {
      const active = getActiveProject(state);
      if (!active) return state;
      const req = buildRollbackRequest(
        active,
        action.targetStep,
        Boolean(action.autoStartReanalysis)
      );
      if (!req) return state;
      return {
        ...state,
        pendingRollback: req,
      };
    }

    case "CANCEL_ROLLBACK":
      return {
        ...state,
        pendingRollback: null,
      };

    case "CONFIRM_ROLLBACK": {
      if (!state.pendingRollback) return state;
      const { targetStep } = state.pendingRollback;
      const now = action.nowIso ?? new Date().toISOString();
      const lockedName = getActiveProject(state)?.lockedRepository?.fullName;

      return {
        ...updateActiveProject(state, (project) => {
          const defaultHeadline = project.lockedRepository
            ? `${project.lockedRepository.fullName} 주요 기술 성과`
            : "";
          const defaultSummary = project.lockedRepository
            ? `${project.lockedRepository.fullName} 공개 저장소 활동을 근거 기반으로 정리한 Career Memory입니다.`
            : "";

          if (targetStep === 1) {
            // Wipe Step 2 events, Step 3 proposals & Step 4 exports while STRICTLY preserving lockedRepository
            return {
              ...project,
              currentStep: 1,
              viewingStep: 1,
              highestCompletedStep: 0,
              lockedRepository: project.lockedRepository,
              analysis: createIdleAnalysisState(),
              workEvents: [],
              selectedWorkEventIds: [],
              proposals: [],
              selectedProposalIds: [],
              finalizedAt: null,
              finalHeadline: defaultHeadline,
              finalSummary: defaultSummary,
              exportReceipts: [],
              updatedAt: now,
            };
          }

          if (targetStep === 2) {
            // Rollback to Step 2: wipe Step 3 proposals & Step 4 exports, keep Step 2 workEvents for re-curation/merge/split
            return {
              ...project,
              currentStep: 2,
              viewingStep: 2,
              highestCompletedStep: 1,
              analysis: {
                ...project.analysis,
                stageMode: "import",
                phase: project.workEvents.length > 0 ? "succeeded" : "idle",
                processingStatus:
                  project.workEvents.length > 0 ? "COMPLETED" : "PENDING",
                percent: project.workEvents.length > 0 ? 100 : 0,
                currentMessage:
                  project.workEvents.length > 0
                    ? `${project.workEvents.length}건의 작업 단위(Work Event) 수집이 완료되었습니다.`
                    : "레포지토리를 선택하고 수집을 시작해 주세요.",
                logs: createDefaultImportLogs().map((l) =>
                  project.workEvents.length > 0
                    ? { ...l, status: "completed" as const }
                    : l
                ),
                importedEventCount: project.workEvents.length,
                generatedProposalCount: 0,
                errorCode: null,
                errorMessage: null,
                retryable: false,
              },
              proposals: [],
              selectedProposalIds: [],
              finalizedAt: null,
              finalHeadline: defaultHeadline,
              finalSummary: defaultSummary,
              exportReceipts: [],
              updatedAt: now,
            };
          }

          // Rollback to Step 3: wipe Step 4 finalization, custom headline/summary & exports, keep Step 3 proposals for revision
          return {
            ...project,
            currentStep: 3,
            viewingStep: 3,
            highestCompletedStep: 2,
            selectedProposalIds: [],
            finalizedAt: null,
            finalHeadline: defaultHeadline,
            finalSummary: defaultSummary,
            exportReceipts: [],
            updatedAt: now,
          };
        }),
        pendingRollback: null,
        bannerNotice: {
          tone: "info",
          message:
            targetStep === 1
              ? `이후 단계 작업 내용이 초기화되었습니다.${
                  lockedName
                    ? ` 고정된 레포지토리(${lockedName})로 다시 수집할 수 있습니다.`
                    : ""
                }`
              : targetStep === 2
                ? "AI 제안·최종 결과물 상태가 초기화되어 작업 단위 정리(Step 2) 단계로 돌아갔습니다."
                : "최종 결과물 확정 상태가 초기화되어 AI 제안 검토(Step 3) 단계로 돌아갔습니다.",
        },
      };
    }

    case "TOGGLE_PROPOSAL_SELECTION": {
      return updateActiveProject(state, (project) => {
        const exists = project.selectedProposalIds.includes(action.proposalId);
        return {
          ...project,
          selectedProposalIds: exists
            ? project.selectedProposalIds.filter((id) => id !== action.proposalId)
            : [...project.selectedProposalIds, action.proposalId],
        };
      });
    }

    case "SELECT_ALL_PROPOSALS": {
      return updateActiveProject(state, (project) => ({
        ...project,
        selectedProposalIds: [...action.proposalIds],
      }));
    }

    case "CLEAR_PROPOSAL_SELECTION": {
      return updateActiveProject(state, (project) => ({
        ...project,
        selectedProposalIds: [],
      }));
    }

    case "CONFIRM_PROPOSAL": {
      const active = getActiveProject(state);
      const target = active?.proposals.find((p) => p.id === action.proposalId);
      if (!active || !target) return state;

      if (!isProposalGenerated(target)) {
        return {
          ...state,
          bannerNotice: {
            tone: "warning",
            code: "CLAIM_NOT_GENERATED",
            message:
              "아직 AI 성과 문장이 생성되지 않은 항목입니다. 'AI 문장 생성'을 먼저 실행해 주세요.",
          },
        };
      }

      if (hasStaleAtoms(target)) {
        return {
          ...state,
          bannerNotice: {
            tone: "warning",
            code: "STALE_CLAIM_BLOCKED",
            message:
              "연결된 사실(Fact) 또는 작업 범위가 변경되어 만료(STALE)된 항목입니다. 'AI 재생성' 또는 문구 수정 후 다시 컨펌해 주세요.",
          },
        };
      }

      if (!isProposalConfirmable(target)) {
        return {
          ...state,
          bannerNotice: {
            tone: "warning",
            code: "UNSUPPORTED_ATOM_BLOCKED",
            message:
              "근거가 확인되지 않은(UNSUPPORTED/UNVERIFIED) 주장이 포함되어 있어 바로 컨펌할 수 없습니다. 문구를 수정하거나 AI 재생성으로 다듬어 주세요.",
          },
        };
      }

      const now = new Date().toISOString();
      return {
        ...updateActiveProject(state, (project) => ({
          ...project,
          proposals: project.proposals.map((p) =>
            p.id === action.proposalId ? { ...p, status: "confirmed" } : p
          ),
          selectedProposalIds: project.selectedProposalIds.filter(
            (id) => id !== action.proposalId
          ),
          updatedAt: now,
        })),
        bannerNotice: null,
      };
    }

    case "CONFIRM_ALL_VERIFIED_PROPOSALS": {
      const active = getActiveProject(state);
      if (!active) return state;
      let confirmedCount = 0;
      let skippedBlocked = 0;
      let skippedUserConfirmed = 0;
      let skippedUngenerated = 0;

      const nextProposals = active.proposals.map((p) => {
        if (p.status !== "pending") return p;
        if (!isProposalGenerated(p)) {
          skippedUngenerated += 1;
          return p;
        }
        if (!isProposalConfirmable(p)) {
          skippedBlocked += 1;
          return p;
        }
        // CLAIM-09: 1-click "원문 검증됨 모두 컨펌" strictly approves SOURCE_VERIFIED claims only;
        // USER_CONFIRMED / MIXED claims require explicit individual/bulk acknowledgment.
        if (p.verification !== "SOURCE_VERIFIED") {
          skippedUserConfirmed += 1;
          return p;
        }
        confirmedCount += 1;
        return { ...p, status: "confirmed" as const };
      });

      if (confirmedCount === 0) {
        return {
          ...state,
          bannerNotice: {
            tone: "info",
            message:
              skippedUngenerated > 0
                ? `AI 미생성 항목 ${skippedUngenerated}건은 먼저 '미생성 항목 AI 생성'을 실행해 주세요.`
                : skippedUserConfirmed > 0
                  ? `사용자 확인(USER_CONFIRMED) 항목 ${skippedUserConfirmed}건은 개별 확인 후 승인해 주세요.`
                  : skippedBlocked > 0
                    ? `근거 미확인·재검증 필요 항목 ${skippedBlocked}건은 문구 수정 또는 AI 재생성 후 컨펌할 수 있습니다.`
                    : "이미 모든 원문 검증 항목이 컨펌되었습니다.",
          },
        };
      }

      const now = new Date().toISOString();
      const skipNotes: string[] = [];
      if (skippedUngenerated > 0) skipNotes.push(`AI 미생성 ${skippedUngenerated}건 제외`);
      if (skippedUserConfirmed > 0) {
        skipNotes.push(`사용자 확인 필요 ${skippedUserConfirmed}건 별도 승인 필요`);
      }
      if (skippedBlocked > 0) {
        skipNotes.push(`근거 미확인·만료 ${skippedBlocked}건 확인 필요`);
      }
      return {
        ...updateActiveProject(state, (project) => ({
          ...project,
          proposals: nextProposals,
          selectedProposalIds: [],
          updatedAt: now,
        })),
        bannerNotice: {
          tone: skipNotes.length > 0 ? "warning" : "success",
          message:
            skipNotes.length > 0
              ? `원문 검증 ${confirmedCount}건 일괄 컨펌 완료 · ${skipNotes.join(", ")}.`
              : `원문 검증된 ${confirmedCount}건을 한 번에 컨펌했습니다.`,
        },
      };
    }

    case "BULK_CONFIRM_SELECTED": {
      const active = getActiveProject(state);
      if (!active || active.selectedProposalIds.length === 0) return state;

      const selectedSet = new Set(active.selectedProposalIds);
      let confirmedCount = 0;
      let blockedCount = 0;

      const nextProposals = active.proposals.map((p) => {
        if (!selectedSet.has(p.id)) return p;
        if (p.status === "confirmed" || p.status === "excluded") return p;
        if (!isProposalConfirmable(p)) {
          blockedCount += 1;
          return p;
        }
        confirmedCount += 1;
        return { ...p, status: "confirmed" as const };
      });

      const now = new Date().toISOString();
      const notice: WorkspaceBannerNotice =
        confirmedCount === 0 && blockedCount > 0
          ? {
              tone: "warning",
              code: "BULK_CONFIRM_PARTIAL_BLOCKED",
              message: `선택한 항목 중 AI 미생성·근거 미확인·재검증 필요 항목 ${blockedCount}건은 과장 방지 정책에 따라 컨펌할 수 없습니다.`,
            }
          : confirmedCount === 0
            ? {
                tone: "info",
                message: "새로 컨펌할 대기 항목이 없습니다.",
              }
            : blockedCount > 0
              ? {
                  tone: "warning",
                  code: "BULK_CONFIRM_PARTIAL_BLOCKED",
                  message: `${confirmedCount}건 일괄 컨펌 완료 · AI 미생성·근거 미확인 항목 ${blockedCount}건은 과장 방지 정책에 따라 제외되었습니다.`,
                }
              : {
                  tone: "success",
                  message: `선택한 ${confirmedCount}건의 AI 제안을 일괄 컨펌했습니다.`,
                };

      return {
        ...updateActiveProject(state, (project) => ({
          ...project,
          proposals: nextProposals,
          selectedProposalIds: [],
          updatedAt: now,
        })),
        bannerNotice: notice,
      };
    }

    case "EXCLUDE_PROPOSAL": {
      const now = new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        proposals: project.proposals.map((p) =>
          p.id === action.proposalId ? { ...p, status: "excluded" } : p
        ),
        selectedProposalIds: project.selectedProposalIds.filter(
          (id) => id !== action.proposalId
        ),
        updatedAt: now,
      }));
    }

    case "BULK_EXCLUDE_SELECTED": {
      const active = getActiveProject(state);
      if (!active || active.selectedProposalIds.length === 0) return state;
      const selectedSet = new Set(active.selectedProposalIds);
      const count = active.selectedProposalIds.length;
      const now = new Date().toISOString();

      return {
        ...updateActiveProject(state, (project) => ({
          ...project,
          proposals: project.proposals.map((p) =>
            selectedSet.has(p.id) ? { ...p, status: "excluded" } : p
          ),
          selectedProposalIds: [],
          updatedAt: now,
        })),
        bannerNotice: {
          tone: "info",
          message: `선택한 ${count}건을 제외 상태로 전환했습니다. (원본은 보존되며 언제든 복원할 수 있습니다.)`,
        },
      };
    }

    case "RESTORE_PROPOSAL": {
      const now = new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        proposals: project.proposals.map((p) =>
          p.id === action.proposalId ? { ...p, status: "pending" } : p
        ),
        updatedAt: now,
      }));
    }

    case "EDIT_PROPOSAL_TEXT": {
      const trimmed = action.claimText.trim();
      if (!trimmed) return state;
      const now = action.nowIso ?? new Date().toISOString();

      return updateActiveProject(state, (project) => ({
        ...project,
        proposals: project.proposals.map((p) => {
          if (p.id !== action.proposalId) return p;
          const textUnchanged = p.claimText === trimmed;
          const serverMetadataChanged =
            (action.claimId !== undefined && action.claimId !== p.claimId) ||
            (action.claimVersion !== undefined &&
              action.claimVersion !== p.claimVersion) ||
            (action.supportGraphEpoch !== undefined &&
              action.supportGraphEpoch !== p.supportGraphEpoch) ||
            action.atoms !== undefined ||
            action.approvable !== undefined;
          if (textUnchanged && !serverMetadataChanged) return p;

          const serverMarkedUnverified =
            action.verification === "UNVERIFIED" || action.approvable === false;
          const resolvedAtoms =
            action.atoms !== undefined
              ? action.atoms
              : serverMarkedUnverified
                ? p.atoms
                : p.atoms.map((a) =>
                    a.status === "UNSUPPORTED"
                      ? {
                          ...a,
                          status: "USER_CONFIRMED" as const,
                          blockReason: null,
                        }
                      : a
                  );
          const resolvedVerification: ProposalVerificationLevel =
            action.verification ??
            (p.verification === "UNVERIFIED"
              ? "USER_CONFIRMED"
              : p.verification === "SOURCE_VERIFIED"
                ? "MIXED"
                : p.verification);

          const nextEditHistory =
            !textUnchanged && p.claimText.trim().length > 0
              ? [
                  ...p.editHistory,
                  {
                    text: p.claimText,
                    verification: p.verification,
                    atoms: p.atoms,
                    approvable: p.approvable,
                    editedAt: now,
                    reason: action.reason,
                  },
                ].slice(-10)
              : p.editHistory;

          return {
            ...p,
            claimId: action.claimId !== undefined ? action.claimId : p.claimId,
            claimText: trimmed,
            claimGenerationState: "generated",
            generationError: null,
            claimVersion: action.claimVersion ?? p.claimVersion + 1,
            supportGraphEpoch:
              action.supportGraphEpoch !== undefined
                ? action.supportGraphEpoch
                : p.supportGraphEpoch,
            userEdited: true,
            verification: resolvedVerification,
            atoms: resolvedAtoms,
            approvable:
              action.approvable !== undefined
                ? action.approvable
                : resolvedVerification !== "UNVERIFIED" &&
                  !resolvedAtoms.some(
                    (a) => a.status === "UNSUPPORTED" || a.status === "STALE"
                  ),
            editHistory: nextEditHistory,
          };
        }),
        updatedAt: now,
      }));
    }

    case "UNDO_PROPOSAL_EDIT": {
      const now = new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        proposals: project.proposals.map((p) => {
          if (p.id !== action.proposalId || p.editHistory.length === 0) {
            return p;
          }
          const lastSnapshot = p.editHistory[p.editHistory.length - 1];
          const remainingHistory = p.editHistory.slice(0, -1);
          const restoredAtoms =
            action.atoms !== undefined
              ? action.atoms
              : lastSnapshot.atoms !== undefined
                ? lastSnapshot.atoms
                : p.atoms;
          const restoredVerification =
            action.verification ?? lastSnapshot.verification;
          return {
            ...p,
            claimId: action.claimId !== undefined ? action.claimId : p.claimId,
            claimVersion:
              action.claimVersion !== undefined
                ? action.claimVersion
                : p.claimVersion,
            supportGraphEpoch:
              action.supportGraphEpoch !== undefined
                ? action.supportGraphEpoch
                : p.supportGraphEpoch,
            atoms: restoredAtoms,
            claimText: lastSnapshot.text,
            verification: restoredVerification,
            approvable:
              action.approvable !== undefined
                ? action.approvable
                : lastSnapshot.approvable !== undefined
                  ? lastSnapshot.approvable
                  : restoredVerification !== "UNVERIFIED" &&
                    !restoredAtoms.some(
                      (a) => a.status === "UNSUPPORTED" || a.status === "STALE"
                    ),
            editHistory: remainingHistory,
            userEdited:
              remainingHistory.length > 0 ||
              lastSnapshot.text !== p.originalClaimText,
          };
        }),
        updatedAt: now,
      }));
    }

    case "APPLY_SERVER_PROPOSAL_UPDATES": {
      const now = action.nowIso ?? new Date().toISOString();
      const updateMap = new Map(
        action.updates.map((u) => [u.proposalId, u])
      );
      const clearSet = new Set(action.clearSelectionIds ?? []);
      const base = updateProjectById(state, action.projectId, (project) => ({
        ...project,
        proposals: project.proposals.map((p) => {
          const patch = updateMap.get(p.id);
          if (!patch) return p;
          return {
            ...p,
            claimId: patch.claimId !== undefined ? patch.claimId : p.claimId,
            claimVersion:
              patch.claimVersion !== undefined
                ? patch.claimVersion
                : p.claimVersion,
            supportGraphEpoch:
              patch.supportGraphEpoch !== undefined
                ? patch.supportGraphEpoch
                : p.supportGraphEpoch,
            verification:
              patch.verification !== undefined
                ? patch.verification
                : p.verification,
            atoms: patch.atoms !== undefined ? patch.atoms : p.atoms,
            status: patch.status !== undefined ? patch.status : p.status,
            approvable:
              patch.approvable !== undefined ? patch.approvable : p.approvable,
          };
        }),
        selectedProposalIds:
          clearSet.size > 0
            ? project.selectedProposalIds.filter((id) => !clearSet.has(id))
            : project.selectedProposalIds,
        updatedAt: now,
      }));
      return action.bannerNotice !== undefined
        ? { ...base, bannerNotice: action.bannerNotice }
        : base;
    }

    case "SET_PROPOSAL_REGENERATING": {
      return updateProjectById(state, action.projectId, (project) => ({
        ...project,
        proposals: project.proposals.map((p) =>
          p.id === action.proposalId
            ? { ...p, regenerating: action.regenerating }
            : p
        ),
      }));
    }

    case "APPLY_REGENERATED_PROPOSAL": {
      const now = action.nowIso ?? new Date().toISOString();
      return updateProjectById(state, action.projectId, (project) => ({
        ...project,
        proposals: project.proposals.map((p) => {
          if (p.id !== action.proposalId) return p;
          const prevHistory = p.claimText.trim()
            ? [
                ...p.editHistory,
                {
                  text: p.claimText,
                  verification: p.verification,
                  atoms: p.atoms,
                  approvable: p.approvable,
                  editedAt: now,
                  reason: "AI 재생성 이전 버전",
                },
              ].slice(-10)
            : p.editHistory;
          return {
            ...p,
            ...action.updated,
            userEdited: false,
            claimGenerationState: "generated",
            generationError: null,
            regenerating: false,
            editHistory: prevHistory,
          };
        }),
        updatedAt: now,
      }));
    }

    case "ADVANCE_TO_FINAL": {
      const active = getActiveProject(state);
      if (!active) return state;
      const confirmed = active.proposals.filter((p) => p.status === "confirmed");
      if (confirmed.length === 0) {
        return {
          ...state,
          bannerNotice: {
            tone: "warning",
            code: "NO_CONFIRMED_PROPOSALS",
            message:
              "최종 결과물을 생성하려면 최소 1개 이상의 AI 제안을 컨펌해 주세요.",
          },
        };
      }
      const now = action.nowIso ?? new Date().toISOString();
      return {
        ...updateActiveProject(state, (project) => ({
          ...project,
          currentStep: 4,
          viewingStep: 4,
          highestCompletedStep: 4,
          selectedProposalIds: [],
          finalizedAt: now,
          updatedAt: now,
        })),
        bannerNotice: {
          tone: "success",
          message: `컨펌된 ${confirmed.length}개의 성과 항목으로 최종 Career Memory가 완성되었습니다.`,
        },
      };
    }

    case "UPDATE_FINAL_DOCUMENT": {
      const now = action.nowIso ?? new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        ...action.payload,
        updatedAt: now,
      }));
    }

    case "ADD_EXPORT_RECEIPT": {
      const now = action.nowIso ?? new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        exportReceipts: [action.receipt, ...project.exportReceipts].slice(0, 10),
        updatedAt: now,
      }));
    }

    case "CACHE_EXPORT_CONTENT": {
      return updateActiveProject(state, (project) => ({
        ...project,
        exportReceipts: project.exportReceipts.map((r) =>
          r.exportId === action.exportId
            ? { ...r, renderedContent: action.renderedContent }
            : r
        ),
      }));
    }

    case "REMOVE_EXPORT_RECEIPT": {
      const now = action.nowIso ?? new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        exportReceipts: project.exportReceipts.filter(
          (r) => r.exportId !== action.exportId
        ),
        updatedAt: now,
      }));
    }

    default:
      return state;
  }
}

// =============================================================================
// Zero-Secret Local Persistence (Demo Mode ONLY — NEVER called in Hosted Mode)
// =============================================================================

export interface PersistedLocalWorkspace {
  schemaVersion: number;
  savedAt: string;
  activeProjectId: string | null;
  demoSignedIn: boolean;
  demoLlmConfigured: boolean;
  demoLlmProvider: LlmConnectionConfig["provider"];
  demoLlmModel: string | null;
  demoLlmKeyHint: string | null;
  projects: PipelineProject[];
}

export function serializeLocalWorkspace(
  state: PipelineWorkspaceState
): string {
  const payload: PersistedLocalWorkspace = {
    schemaVersion: LOCAL_PERSISTENCE_SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    activeProjectId: state.activeProjectId,
    demoSignedIn: state.authStatus === "authenticated",
    demoLlmConfigured: state.llm.configured,
    demoLlmProvider: state.llm.provider,
    demoLlmModel: state.llm.model,
    demoLlmKeyHint: state.llm.keyHint,
    projects: state.projects.map((p) => ({
      ...p,
      viewingStep: p.currentStep,
      analysis:
        p.analysis.phase === "running"
          ? createIdleAnalysisState()
          : p.analysis,
      proposals: p.proposals.map((prop) => ({
        ...prop,
        regenerating: false,
      })),
      exportReceipts: p.exportReceipts.map((r) => ({
        ...r,
        renderedContent: "",
      })),
    })),
  };
  return JSON.stringify(payload);
}

export function deserializeLocalWorkspace(
  raw: string | null
): PersistedLocalWorkspace | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedLocalWorkspace>;
    if (
      parsed.schemaVersion !== LOCAL_PERSISTENCE_SCHEMA_VERSION ||
      !Array.isArray(parsed.projects)
    ) {
      return null;
    }
    return {
      schemaVersion: LOCAL_PERSISTENCE_SCHEMA_VERSION,
      savedAt:
        typeof parsed.savedAt === "string"
          ? parsed.savedAt
          : new Date().toISOString(),
      activeProjectId:
        typeof parsed.activeProjectId === "string"
          ? parsed.activeProjectId
          : null,
      demoSignedIn: Boolean(parsed.demoSignedIn),
      demoLlmConfigured: Boolean(parsed.demoLlmConfigured),
      demoLlmProvider: parsed.demoLlmProvider ?? null,
      demoLlmModel:
        typeof parsed.demoLlmModel === "string" ? parsed.demoLlmModel : null,
      demoLlmKeyHint:
        typeof parsed.demoLlmKeyHint === "string" ? parsed.demoLlmKeyHint : null,
      projects: parsed.projects.map((p) => ({
        ...p,
        workEvents: Array.isArray(p.workEvents) ? p.workEvents : [],
        selectedWorkEventIds: Array.isArray(p.selectedWorkEventIds)
          ? p.selectedWorkEventIds
          : [],
        viewingStep: p.currentStep,
      })),
    };
  } catch {
    return null;
  }
}

export function renderCareerMemoryMarkdown(project: PipelineProject): string {
  const confirmed = project.proposals.filter((p) => p.status === "confirmed");
  const repoLabel = project.lockedRepository?.fullName ?? project.title;
  const policy = computeExportPolicyForProposals(project.proposals);

  const lines: string[] = [
    `# ${project.finalHeadline || `${repoLabel} — Career Memory`}`,
    "",
    project.finalSummary ||
      `${repoLabel} 공개 저장소 활동을 근거 기반으로 정리한 기술 성과 요약입니다.`,
    "",
    `- **Repository**: \`${repoLabel}\``,
    `- **Verification Policy**: \`${policy}\``,
    `- **Raw Code Quotes Included**: \`false\` (Plan C Zero-Raw Retention)`,
    "",
    "## 검증된 핵심 성과",
    "",
  ];

  confirmed.forEach((item, idx) => {
    lines.push(`${idx + 1}. **${item.title}** (\`${item.verification}\`)`);
    lines.push(`   - ${item.claimText}`);
    if (project.showCitations) {
      const refUrl = item.sourceUrl ? ` — ${item.sourceUrl}` : "";
      lines.push(
        `   - 근거: \`${item.anchorType}\` ${item.anchorRef} · ${item.periodLabel}${refUrl}`
      );
    }
    lines.push("");
  });

  return lines.join("\n").trimEnd() + "\n";
}

export function renderCareerMemoryJson(project: PipelineProject): string {
  const confirmed = project.proposals.filter((p) => p.status === "confirmed");
  const policy = computeExportPolicyForProposals(project.proposals);

  const doc = {
    schema: "career-memory-export-v2",
    contains_raw_quotes: false,
    export_policy: policy,
    generated_at: project.finalizedAt ?? project.updatedAt,
    repository: project.lockedRepository
      ? {
          full_name: project.lockedRepository.fullName,
          default_branch: project.lockedRepository.defaultBranch,
          canonical_url: project.lockedRepository.canonicalUrl,
        }
      : null,
    headline: project.finalHeadline,
    summary: project.finalSummary,
    claims: confirmed.map((item) => ({
      claim_id: item.claimId ?? item.id,
      event_id: item.eventId,
      title: item.title,
      anchor_type: item.anchorType,
      anchor_ref: item.anchorRef,
      period: item.periodLabel,
      claim_text: item.claimText,
      computed_verification: item.verification,
      user_edited: item.userEdited,
      source_url: project.showCitations ? item.sourceUrl : null,
      atoms: item.atoms.map((a) => ({
        atom_id: a.atomId,
        type: a.atomType,
        text: a.text,
        status: a.status,
      })),
    })),
  };

  return JSON.stringify(doc, null, 2);
}
