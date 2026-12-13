import { DEFAULT_AI_PROVIDER_PRESETS } from "@/domain/ai-connection-models";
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
 * Pure deterministic state machine for the Career Memory v2 5-step pipeline.
 *
 * Enforced architectural invariants:
 * 1. Repository Lock immutability: once `project.lockedRepository` is set in Step 3,
 *    no action (including rollback + re-entering Step 3) can swap it to another repo.
 * 2. Destructive Rollback safety: navigating to an earlier completed step requires
 *    explicit confirmation (`REQUEST_ROLLBACK` -> `CONFIRM_ROLLBACK`) and wipes all
 *    downstream analysis/proposal/finalization state while preserving `lockedRepository`.
 * 3. Auto-Resume: hydrating persisted projects restores the most recent active project
 *    at its exact `currentStep`.
 * 4. Exaggeration/Unsupported-Atom Guard (N-05): proposals with >= 1 UNSUPPORTED atom
 *    cannot be confirmed individually or via bulk confirm until fixed.
 * 5. Zero-Secret Serialization: persisted JSON never contains API keys, OAuth tokens,
 *    or ephemeral Plan C raw code quotes.
 */

export const LOCAL_PERSISTENCE_KEY = "career_memory_v2_pipeline_projects";
export const LOCAL_PERSISTENCE_SCHEMA_VERSION = 2;

export function createIdleAnalysisState(): AnalysisRunState {
  return {
    phase: "idle",
    syncRunId: null,
    processingStatus: "PENDING",
    percent: 0,
    currentMessage: "분석 시작 대기 중입니다.",
    startedAt: null,
    finishedAt: null,
    logs: createDefaultAnalysisLogs(),
    prAssociationUnknownCount: 0,
    importedEventCount: 0,
    generatedProposalCount: 0,
    errorCode: null,
    errorMessage: null,
    retryable: false,
  };
}

export function createDefaultAnalysisLogs(): AnalysisStageLog[] {
  return [
    {
      id: "stage_snapshot",
      label: "12개월 공개 커밋 · PR 스냅샷 수집",
      detail: "기본 브랜치 머지 PR과 직접 커밋 메타데이터를 수집합니다.",
      status: "pending",
      timestamp: null,
    },
    {
      id: "stage_events",
      label: "작업 단위(Work Event) 경계 구성",
      detail: "PR 앵커와 연속 커밋을 의미 있는 업무 이벤트로 묶습니다.",
      status: "pending",
      timestamp: null,
    },
    {
      id: "stage_facts",
      label: "핵심 기여 사실(Fact) 추출 · 해시 고정",
      detail: "원문을 저장하지 않고 리비전 해시와 스팬 위치만 고정합니다.",
      status: "pending",
      timestamp: null,
    },
    {
      id: "stage_claims",
      label: "LLM 기반 성과 문장 초안 생성",
      detail: "연결된 LLM 모델로 근거 기반 성과 문장 후보를 작성합니다.",
      status: "pending",
      timestamp: null,
    },
    {
      id: "stage_verify",
      label: "원자(Atom) 근거 대조 · 과장 검증",
      detail: "수치·역할·기술 주장의 근거 매칭 등급을 자동 판정합니다.",
      status: "pending",
      timestamp: null,
    },
  ];
}

export function createNewPipelineProject(options?: {
  id?: string;
  nowIso?: string;
  initialStep?: PipelineStepId;
  highestCompletedStep?: 0 | 1 | 2 | 3 | 4 | 5;
}): PipelineProject {
  const now = options?.nowIso ?? new Date().toISOString();
  const id =
    options?.id ??
    `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const initialStep = options?.initialStep ?? 1;
  const highestCompletedStep =
    options?.highestCompletedStep ??
    ((initialStep > 1 ? initialStep - 1 : 0) as 0 | 1 | 2 | 3 | 4 | 5);

  return {
    id,
    title: "새 Career Memory 프로젝트",
    createdAt: now,
    updatedAt: now,
    currentStep: initialStep,
    highestCompletedStep,
    lockedRepository: null,
    analysis: createIdleAnalysisState(),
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
  if (project.currentStep === 5) return 100;
  if (project.currentStep === 4) {
    const active = project.proposals.filter((p) => p.status !== "excluded");
    if (active.length === 0) return 75;
    const confirmedCount = active.filter((p) => p.status === "confirmed").length;
    return Math.min(95, 75 + Math.round((confirmedCount / active.length) * 20));
  }
  if (project.currentStep === 3) {
    if (project.analysis.phase === "running") {
      return Math.min(72, 50 + Math.round(project.analysis.percent * 0.22));
    }
    return project.lockedRepository ? 55 : 45;
  }
  if (project.currentStep === 2) return 25;
  return 10;
}

export function computeStepStatus(
  project: PipelineProject,
  stepId: PipelineStepId
): PipelineStepStatus {
  if (stepId === project.currentStep) {
    if (
      stepId === 3 &&
      (project.analysis.phase === "failed" ||
        project.analysis.phase === "rate_limited")
    ) {
      return "error";
    }
    return "active";
  }
  if (stepId < project.currentStep) {
    if (stepId === 3 && project.lockedRepository) {
      return "locked";
    }
    return "completed";
  }
  return "pending";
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
  targetStep: PipelineStepId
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
  };
}

export function resolveInitialStepFromConnections(
  authStatus: AuthStatus,
  github: GitHubConnectionState,
  llm: LlmConnectionConfig
): PipelineStepId {
  if (authStatus !== "authenticated" || github.status !== "connected") {
    return 1;
  }
  if (!llm.configured) {
    return 2;
  }
  return 3;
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
        view?: "hub" | "pipeline";
      };
    }
  | {
      type: "SET_VIEW";
      view: "hub" | "pipeline";
    }
  | {
      type: "SET_BANNER";
      notice: WorkspaceBannerNotice | null;
    }
  | {
      type: "COMPLETE_STEP1_AUTH";
      payload: {
        account: AuthAccount;
        github: GitHubConnectionState;
        repositories: RepositoryCandidate[];
        csrfToken?: string | null;
      };
    }
  | {
      type: "SIGN_OUT";
    }
  | {
      type: "SET_LLM_CONFIG";
      llm: LlmConnectionConfig;
      advanceStep?: boolean;
    }
  | {
      type: "SET_REPOSITORIES";
      repositories: RepositoryCandidate[];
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
      type: "START_ANALYSIS";
      syncRunId?: string | null;
      nowIso?: string;
    }
  | {
      type: "UPDATE_ANALYSIS_PROGRESS";
      patch: Partial<AnalysisRunState>;
    }
  | {
      type: "COMPLETE_ANALYSIS";
      payload: {
        phase: "succeeded" | "partial" | "partial_with_limit";
        syncRunId: string | null;
        proposals: ProposalItem[];
        prAssociationUnknownCount?: number;
        logs?: AnalysisStageLog[];
        nowIso?: string;
      };
    }
  | {
      type: "FAIL_ANALYSIS";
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
      verification?: ProposalVerificationLevel;
      claimVersion?: number;
      nowIso?: string;
      reason?: string;
    }
  | {
      type: "UNDO_PROPOSAL_EDIT";
      proposalId: string;
    }
  | {
      type: "SET_PROPOSAL_REGENERATING";
      proposalId: string;
      regenerating: boolean;
    }
  | {
      type: "APPLY_REGENERATED_PROPOSAL";
      proposalId: string;
      updated: Partial<ProposalItem> & { claimText: string };
      nowIso?: string;
    }
  | {
      type: "ADVANCE_TO_STEP5";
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
      } = action.payload;

      let resolvedProjects = projects;
      let resolvedActiveId = activeProjectId;

      if (resolvedProjects.length === 0) {
        const startStep = resolveInitialStepFromConnections(authStatus, github, llm);
        const created = createNewPipelineProject({
          id: "proj_primary",
          initialStep: startStep,
        });
        resolvedProjects = [created];
        resolvedActiveId = created.id;
      } else if (
        !resolvedActiveId ||
        !resolvedProjects.some((p) => p.id === resolvedActiveId)
      ) {
        resolvedActiveId = resolvedProjects[0].id;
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

    case "SET_BANNER":
      return {
        ...state,
        bannerNotice: action.notice,
      };

    case "COMPLETE_STEP1_AUTH": {
      const now = new Date().toISOString();
      const nextStep: PipelineStepId = state.llm.configured ? 3 : 2;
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
          message: `${action.payload.account.displayName} 계정 및 GitHub(${action.payload.github.accountHandle ?? "연결됨"}) 인증이 완료되었습니다.`,
        },
      };

      if (baseState.projects.length === 0) {
        const proj = createNewPipelineProject({
          id: "proj_primary",
          nowIso: now,
          initialStep: nextStep,
        });
        return {
          ...baseState,
          projects: [proj],
          activeProjectId: proj.id,
          view: "pipeline",
        };
      }

      return updateActiveProject(baseState, (project) => {
        if (project.currentStep !== 1) return project;
        return {
          ...project,
          currentStep: nextStep,
          highestCompletedStep: Math.max(
            project.highestCompletedStep,
            state.llm.configured ? 2 : 1
          ) as 0 | 1 | 2 | 3 | 4 | 5,
          updatedAt: now,
        };
      });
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
        bannerNotice: {
          tone: "info",
          message: "로그아웃되었습니다. 다시 시작하려면 로그인해 주세요.",
        },
      };
    }

    case "SET_LLM_CONFIG": {
      const now = new Date().toISOString();
      const nextState: PipelineWorkspaceState = {
        ...state,
        llm: action.llm,
      };
      if (!action.advanceStep || !action.llm.configured) {
        return nextState;
      }
      return updateActiveProject(nextState, (project) => {
        if (project.currentStep > 2) return project;
        return {
          ...project,
          currentStep: 3,
          highestCompletedStep: Math.max(project.highestCompletedStep, 2) as
            | 0
            | 1
            | 2
            | 3
            | 4
            | 5,
          updatedAt: now,
        };
      });
    }

    case "SET_REPOSITORIES":
      return {
        ...state,
        repositories: action.repositories,
      };

    case "CREATE_NEW_PROJECT": {
      const startStep = resolveInitialStepFromConnections(
        state.authStatus,
        state.github,
        state.llm
      );
      const created =
        action.project ??
        createNewPipelineProject({
          initialStep: startStep,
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
        activeProjectId: found.id,
        view: "pipeline",
        pendingRollback: null,
        bannerNotice: null,
      };
    }

    case "DELETE_PROJECT": {
      const remaining = state.projects.filter((p) => p.id !== action.projectId);
      if (remaining.length === 0) {
        const startStep = resolveInitialStepFromConnections(
          state.authStatus,
          state.github,
          state.llm
        );
        const fresh = createNewPipelineProject({ initialStep: startStep });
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

      // N-03: Public repository policy guard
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

      // STRICT REPOSITORY LOCK IMMUTABILITY:
      // Once locked on a project, switching to any other repo is impossible.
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
          highestCompletedStep: Math.max(project.highestCompletedStep, 3) as
            | 0
            | 1
            | 2
            | 3
            | 4
            | 5,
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
            currentStep: 3,
            analysis: {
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
      return updateActiveProject(state, (project) => ({
        ...project,
        analysis: {
          ...project.analysis,
          ...action.patch,
        },
      }));
    }

    case "COMPLETE_ANALYSIS": {
      const now = action.payload.nowIso ?? new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        currentStep: 4,
        highestCompletedStep: Math.max(project.highestCompletedStep, 3) as
          | 0
          | 1
          | 2
          | 3
          | 4
          | 5,
        analysis: {
          ...project.analysis,
          phase: action.payload.phase,
          syncRunId: action.payload.syncRunId,
          processingStatus:
            action.payload.phase === "succeeded" ? "COMPLETED" : "PARTIAL",
          percent: 100,
          currentMessage: "분석과 AI 성과 문장 초안 생성이 완료되었습니다.",
          finishedAt: now,
          logs: action.payload.logs ?? project.analysis.logs,
          prAssociationUnknownCount:
            action.payload.prAssociationUnknownCount ?? 0,
          importedEventCount: action.payload.proposals.length,
          generatedProposalCount: action.payload.proposals.length,
          errorCode: null,
          errorMessage: null,
          retryable: false,
        },
        proposals: action.payload.proposals,
        selectedProposalIds: [],
        updatedAt: now,
      }));
    }

    case "FAIL_ANALYSIS": {
      const now = action.payload.nowIso ?? new Date().toISOString();
      return updateActiveProject(state, (project) => ({
        ...project,
        currentStep: 3,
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
      }));
    }

    case "CANCEL_ANALYSIS": {
      return updateActiveProject(state, (project) => ({
        ...project,
        analysis: createIdleAnalysisState(),
      }));
    }

    case "REQUEST_ROLLBACK": {
      const active = getActiveProject(state);
      if (!active) return state;
      const req = buildRollbackRequest(active, action.targetStep);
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

      return {
        ...updateActiveProject(state, (project) => {
          const nextHighest = Math.max(0, targetStep - 1) as
            | 0
            | 1
            | 2
            | 3
            | 4
            | 5;

          if (targetStep <= 3) {
            // Wipe ALL downstream Step 3 analysis / Step 4 proposals / Step 5 final artifacts,
            // while STRICTLY PRESERVING `project.lockedRepository`!
            return {
              ...project,
              currentStep: targetStep,
              highestCompletedStep: nextHighest,
              lockedRepository: project.lockedRepository,
              analysis: createIdleAnalysisState(),
              proposals: [],
              selectedProposalIds: [],
              finalizedAt: null,
              exportReceipts: [],
              updatedAt: now,
            };
          }

          // Rollback from Step 5 -> Step 4: reset Step 5 finalization & exports, keep Step 4 proposals for editing
          return {
            ...project,
            currentStep: 4,
            highestCompletedStep: 3,
            finalizedAt: null,
            exportReceipts: [],
            updatedAt: now,
          };
        }),
        pendingRollback: null,
        bannerNotice: {
          tone: "info",
          message:
            targetStep <= 3
              ? `Step ${targetStep} 단계로 돌아갔으며 이후 단계 작업 내용이 초기화되었습니다.${
                  getActiveProject(state)?.lockedRepository
                    ? ` (고정된 레포지토리 ${getActiveProject(state)?.lockedRepository?.fullName} 잠금은 유지됩니다.)`
                    : ""
                }`
              : "Step 4(AI 제안 검토) 단계로 돌아갔습니다. 수정·컨펌 후 최종 결과물을 다시 생성할 수 있습니다.",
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

      if (hasUnsupportedAtoms(target)) {
        return {
          ...state,
          bannerNotice: {
            tone: "warning",
            code: "UNSUPPORTED_ATOM_BLOCKED",
            message:
              "근거가 확인되지 않은(UNSUPPORTED) 주장이 포함되어 있어 바로 컨펌할 수 없습니다. 문구를 수정하거나 과장 표현을 제거한 뒤 컨펌해 주세요.",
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

    case "BULK_CONFIRM_SELECTED": {
      const active = getActiveProject(state);
      if (!active || active.selectedProposalIds.length === 0) return state;

      const selectedSet = new Set(active.selectedProposalIds);
      let confirmedCount = 0;
      let blockedCount = 0;

      const nextProposals = active.proposals.map((p) => {
        if (!selectedSet.has(p.id)) return p;
        if (hasUnsupportedAtoms(p)) {
          blockedCount += 1;
          return p;
        }
        confirmedCount += 1;
        return { ...p, status: "confirmed" as const };
      });

      const now = new Date().toISOString();
      const notice: WorkspaceBannerNotice =
        blockedCount > 0
          ? {
              tone: "warning",
              code: "BULK_CONFIRM_PARTIAL_BLOCKED",
              message: `${confirmedCount}건 일괄 컨펌 완료 · 근거 미확인(UNSUPPORTED) 항목 ${blockedCount}건은 과장 방지 정책에 따라 제외되었습니다.`,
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
          message: `선택한 ${count}건을 제외 상태로 전환했습니다. (원본 데이터는 삭제되지 않으며 언제든 복원할 수 있습니다.)`,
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
          if (p.claimText === trimmed) return p;

          // If the user explicitly edits a proposal that previously had an UNSUPPORTED atom,
          // mark unresolved atoms as USER_CONFIRMED once the user edits/curates the claim text
          // (in hosted mode, server revalidation supplies exact updated status).
          const resolvedAtoms = p.atoms.map((a) =>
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

          return {
            ...p,
            claimText: trimmed,
            claimVersion: action.claimVersion ?? p.claimVersion + 1,
            userEdited: true,
            verification: resolvedVerification,
            atoms: resolvedAtoms,
            editHistory: [
              ...p.editHistory,
              {
                text: p.claimText,
                verification: p.verification,
                editedAt: now,
                reason: action.reason,
              },
            ],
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
          return {
            ...p,
            claimText: lastSnapshot.text,
            verification: lastSnapshot.verification,
            editHistory: remainingHistory,
            userEdited: remainingHistory.length > 0 || lastSnapshot.text !== p.originalClaimText,
          };
        }),
        updatedAt: now,
      }));
    }

    case "SET_PROPOSAL_REGENERATING": {
      return updateActiveProject(state, (project) => ({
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
      return updateActiveProject(state, (project) => ({
        ...project,
        proposals: project.proposals.map((p) => {
          if (p.id !== action.proposalId) return p;
          return {
            ...p,
            ...action.updated,
            regenerating: false,
            editHistory: [
              ...p.editHistory,
              {
                text: p.claimText,
                verification: p.verification,
                editedAt: now,
                reason: "AI 재생성 이전 버전",
              },
            ],
          };
        }),
        updatedAt: now,
      }));
    }

    case "ADVANCE_TO_STEP5": {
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
          currentStep: 5,
          highestCompletedStep: 5,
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
    // Only masked hint (e.g. "demo...7x9k") — NEVER raw key
    demoLlmKeyHint: state.llm.keyHint,
    projects: state.projects.map((p) => ({
      ...p,
      // Running phase should recover cleanly to idle on hard reload in demo mode
      analysis:
        p.analysis.phase === "running"
          ? createIdleAnalysisState()
          : p.analysis,
      proposals: p.proposals.map((prop) => ({
        ...prop,
        regenerating: false,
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
      projects: parsed.projects,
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
