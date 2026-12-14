"use client";

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  FolderKanban,
  Info,
  KeyRound,
  Plus,
  Search,
  X,
} from "lucide-react";
import {
  EvidenceDrawer,
  PipelineStepper,
  RepoLockBadge,
  RollbackConfirmModal,
  StageProgressPanel,
  WorkspaceLoadingView,
} from "@/components/design-system";
import { Button } from "@/components/ui";
import { BrandMark } from "@/components/ui/brand-mark";
import type { AiProviderId } from "@/domain/ai-connection-models";
import type { FactSummaryItem } from "@/domain/claim-review-models";
import type {
  SplitPartitionInput,
  WorkEventSummaryItem,
} from "@/domain/event-review-models";
import { DemoPipelineAdapter } from "./adapters/demo-pipeline-adapter";
import { HostedPipelineAdapter } from "./adapters/hosted-pipeline-adapter";
import type { PipelineAdapter } from "./adapters/pipeline-adapter";
import { FactReviewDrawer } from "./components/FactReviewDrawer";
import { ProfileSettingsModal } from "./components/ProfileSettingsModal";
import {
  computeExportPolicyForProposals,
  createInitialWorkspaceState,
  getActiveProject,
  hasUnsupportedAtoms,
  isProposalConfirmable,
  isProposalGenerated,
  pipelineReducer,
} from "./engine";
import { AuthGateView } from "./steps/AuthGateView";
import { MemoryOpsView } from "./steps/MemoryOpsView";
import { ProjectHubView } from "./steps/ProjectHubView";
import { Step1RepoSelect } from "./steps/Step1RepoSelect";
import { Step2EventCuration } from "./steps/Step2EventCuration";
import { Step2ProposalReview } from "./steps/Step2ProposalReview";
import { Step3FinalResult } from "./steps/Step3FinalResult";
import {
  mapAiStatusToLlmConfig,
  type EphemeralEvidenceView,
  type ExportFileFormat,
  type PipelineRuntimeMode,
  type ProposalItem,
  type RepositoryCandidate,
  type SettingsTabId,
} from "./types";

export interface CareerMemoryWorkspaceProps {
  routePath?: string;
  modeOverride?: PipelineRuntimeMode;
  adapter?: PipelineAdapter;
}

function resolveRuntimeMode(override?: PipelineRuntimeMode): PipelineRuntimeMode {
  if (override) return override;
  const envMode = process.env.NEXT_PUBLIC_API_MODE;
  if (envMode === "hosted") return "hosted";
  if (envMode === "live") return "live";
  return "demo";
}

function triggerFileDownload(filename: string, content: string, mime: string) {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch {
    // Graceful no-op in jsdom
  }
}

export function CareerMemoryWorkspace({
  routePath = "/",
  modeOverride,
  adapter: providedAdapter,
}: CareerMemoryWorkspaceProps) {
  const mode = resolveRuntimeMode(modeOverride);

  const adapter = useMemo<PipelineAdapter>(() => {
    if (providedAdapter) return providedAdapter;
    if (mode === "hosted" || mode === "live") {
      return new HostedPipelineAdapter({ mode });
    }
    return new DemoPipelineAdapter();
  }, [providedAdapter, mode]);

  const [state, dispatch] = useReducer(
    pipelineReducer,
    { mode, routePath },
    createInitialWorkspaceState
  );

  const [hydrated, setHydrated] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    tab: SettingsTabId;
  }>({ open: false, tab: "profile" });

  const [evidenceModal, setEvidenceModal] = useState<{
    open: boolean;
    proposal: ProposalItem | null;
    evidence: EphemeralEvidenceView | null;
    loading: boolean;
  }>({
    open: false,
    proposal: null,
    evidence: null,
    loading: false,
  });

  const [factDrawer, setFactDrawer] = useState<{
    open: boolean;
    proposal: ProposalItem | null;
    facts: FactSummaryItem[];
    loading: boolean;
    error: string | null;
  }>({
    open: false,
    proposal: null,
    facts: [],
    loading: false,
    error: null,
  });

  const [generatingMissing, setGeneratingMissing] = useState(false);

  const analysisAbortRef = useRef<AbortController | null>(null);
  const lastGenerationEventsRef = useRef<WorkEventSummaryItem[]>([]);
  const hasMutatedRef = useRef(false);

  const memoryOpsAdapter = useMemo(
    () => adapter.getMemoryOpsAdapter(),
    [adapter, hydrated, state.authStatus, state.csrfToken]
  );

  const activeProject = getActiveProject(state);

  const runHydrate = useCallback(async () => {
    setBusyAction(true);
    try {
      const result = await adapter.hydrate();
      dispatch({
        type: "HYDRATE_RUNTIME",
        payload: {
          authStatus: result.authStatus,
          authError: result.authError,
          csrfToken: result.csrfToken,
          account: result.account,
          github: result.github,
          llm: result.llm,
          repositories: result.repositories,
          projects: result.projects,
          activeProjectId: result.activeProjectId,
          view: routePath === "/search" ? "memory-ops" : "pipeline",
        },
      });
    } finally {
      setHydrated(true);
      setBusyAction(false);
    }
  }, [adapter, routePath]);

  useEffect(() => {
    void runHydrate();
    return () => {
      analysisAbortRef.current?.abort();
    };
  }, [runHydrate]);

  // Persist non-secret Demo workspace state ONLY after user interaction & ONLY in Demo mode.
  // Hosted mode strictly writes ZERO Web Storage keys (N-10).
  useEffect(() => {
    if (!hydrated || !hasMutatedRef.current) return;
    if (mode !== "demo" || !adapter.persistWorkspace) return;
    adapter.persistWorkspace({
      activeProjectId: state.activeProjectId,
      signedIn: state.authStatus === "authenticated",
      llm: state.llm,
      projects: state.projects,
    });
  }, [
    hydrated,
    mode,
    adapter,
    state.activeProjectId,
    state.authStatus,
    state.llm,
    state.projects,
  ]);

  const markMutated = () => {
    hasMutatedRef.current = true;
  };

  // =========================================================================
  // Auth & Global Profile/LLM Settings Actions (Decoupled from Pipeline!)
  // =========================================================================
  const handleDemoSignIn = async () => {
    markMutated();
    setBusyAction(true);
    try {
      const res = await adapter.signInAndConnectGitHub();
      dispatch({
        type: "COMPLETE_AUTH",
        payload: {
          account: res.account,
          github: res.github,
          repositories: res.repositories,
          csrfToken: res.csrfToken,
        },
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleSignOut = async () => {
    markMutated();
    analysisAbortRef.current?.abort();
    setSettingsModal({ open: false, tab: "profile" });
    setBusyAction(true);
    try {
      await adapter.signOut(state.csrfToken);
      dispatch({ type: "SIGN_OUT" });
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveLlm = async (input: {
    provider: AiProviderId;
    model: string;
    apiKey: string;
  }) => {
    markMutated();
    const res = await adapter.saveLlmConfig({
      ...input,
      csrfToken: state.csrfToken,
    });
    if (res.ok) {
      dispatch({
        type: "SET_LLM_CONFIG",
        llm: mapAiStatusToLlmConfig(res, res.latency_ms ?? null),
      });
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "success",
          message: `${res.provider?.toUpperCase()} (${res.model}) API 연결이 검증되었습니다.`,
        },
      });
    }
    return res;
  };

  const handleDisconnectLlm = async () => {
    markMutated();
    const nextLlm = await adapter.disconnectLlmConfig(state.csrfToken);
    dispatch({
      type: "SET_LLM_CONFIG",
      llm: nextLlm,
    });
  };

  // =========================================================================
  // Step 1: Repository Snapshot Import -> Step 2 (Work Event Curation)
  // =========================================================================
  const executeImport = useCallback(
    async (
      lockedRepo: NonNullable<typeof activeProject>["lockedRepository"],
      options?: { simulateRateLimit?: boolean }
    ) => {
      if (!lockedRepo) return;
      analysisAbortRef.current?.abort();
      const controller = new AbortController();
      analysisAbortRef.current = controller;

      dispatch({ type: "START_IMPORT" });

      const result = await adapter.runRepositoryImport({
        repository: lockedRepo,
        simulateError: options?.simulateRateLimit ? "rate_limit" : null,
        signal: controller.signal,
        onProgress: (patch) => {
          dispatch({ type: "UPDATE_ANALYSIS_PROGRESS", patch });
        },
      });

      if (controller.signal.aborted) return;

      if (!result.ok) {
        dispatch({
          type: "FAIL_ANALYSIS",
          payload: {
            phase:
              result.phase === "rate_limited" ? "rate_limited" : "failed",
            errorCode: result.errorCode ?? "IMPORT_FAILED",
            errorMessage:
              result.errorMessage ??
              "저장소 수집 중 오류가 발생했습니다. 다시 시도해 주세요.",
            retryable: result.retryable ?? true,
            logs: result.logs,
          },
        });
        return;
      }

      dispatch({
        type: "COMPLETE_IMPORT",
        payload: {
          phase:
            result.phase === "partial" || result.phase === "partial_with_limit"
              ? result.phase
              : "succeeded",
          syncRunId: result.syncRunId,
          workEvents: result.workEvents,
          prAssociationUnknownCount: result.prAssociationUnknownCount,
          logs: result.logs,
          warningMessage: result.warningMessage,
        },
      });
    },
    [adapter]
  );

  // =========================================================================
  // Step 2 -> Step 3: Paced BYOK Fact & Claim Generation (Confirmed Events Only)
  // =========================================================================
  const executeClaimGeneration = useCallback(
    async (
      lockedRepo: NonNullable<typeof activeProject>["lockedRepository"],
      events: WorkEventSummaryItem[],
      options?: { forceRegenerate?: boolean }
    ) => {
      if (!lockedRepo || events.length === 0) return;
      lastGenerationEventsRef.current = events;
      analysisAbortRef.current?.abort();
      const controller = new AbortController();
      analysisAbortRef.current = controller;

      dispatch({
        type: "START_CLAIM_GENERATION",
        targetCount: events.length,
      });

      const result = await adapter.generateClaimsForEvents({
        repository: lockedRepo,
        events,
        llm: state.llm,
        forceRegenerate: options?.forceRegenerate,
        signal: controller.signal,
        onProgress: (patch) => {
          dispatch({ type: "UPDATE_ANALYSIS_PROGRESS", patch });
        },
      });

      if (controller.signal.aborted) return;

      if (!result.ok) {
        dispatch({
          type: "FAIL_ANALYSIS",
          payload: {
            phase:
              result.phase === "rate_limited" ? "rate_limited" : "failed",
            errorCode: result.errorCode ?? "CLAIM_GENERATION_FAILED",
            errorMessage:
              result.errorMessage ??
              "AI 성과 문장 생성 중 오류가 발생했습니다. 다시 시도해 주세요.",
            retryable: result.retryable ?? true,
            logs: result.logs,
          },
        });
        return;
      }

      dispatch({
        type: "COMPLETE_ANALYSIS",
        payload: {
          phase:
            result.phase === "partial" || result.phase === "partial_with_limit"
              ? result.phase
              : "succeeded",
          syncRunId: result.syncRunId,
          proposals: result.proposals,
          prAssociationUnknownCount: result.prAssociationUnknownCount,
          logs: result.logs,
          warningMessage: result.warningMessage,
        },
      });
    },
    [adapter, state.llm]
  );

  const handleConfirmAndLockRepo = async (
    repo: RepositoryCandidate,
    options?: { simulateRateLimit?: boolean }
  ) => {
    markMutated();
    if (
      activeProject?.lockedRepository &&
      activeProject.lockedRepository.repoId !== repo.repoId
    ) {
      dispatch({ type: "LOCK_REPOSITORY", repository: repo });
      return;
    }
    const now = new Date().toISOString();
    dispatch({ type: "LOCK_REPOSITORY", repository: repo, nowIso: now });
    await executeImport(
      activeProject?.lockedRepository ?? {
        repoId: repo.repoId,
        fullName: repo.fullName,
        owner: repo.owner,
        name: repo.name,
        defaultBranch: repo.defaultBranch,
        primaryLanguage: repo.primaryLanguage,
        canonicalUrl: repo.canonicalUrl,
        lockedAt: now,
      },
      options
    );
  };

  const handleReanalyzeLockedRepo = async (options?: {
    simulateRateLimit?: boolean;
  }) => {
    markMutated();
    if (!activeProject?.lockedRepository) return;
    if (
      activeProject.analysis.stageMode === "generate" &&
      lastGenerationEventsRef.current.length > 0
    ) {
      await executeClaimGeneration(
        activeProject.lockedRepository,
        lastGenerationEventsRef.current
      );
      return;
    }
    await executeImport(activeProject.lockedRepository, options);
  };

  const handleConfirmRollback = async () => {
    markMutated();
    const targetStep = state.pendingRollback?.targetStep;
    const shouldAutoAnalyze = Boolean(state.pendingRollback?.autoStartReanalysis);
    const locked = activeProject?.lockedRepository ?? null;
    dispatch({ type: "CONFIRM_ROLLBACK" });
    if (targetStep === 1 && shouldAutoAnalyze && locked) {
      await executeImport(locked);
    }
  };

  // =========================================================================
  // Step 2: Work Event Curation (Notion Event Inbox: Keep/Edit/Split/Merge/Dissolve/Exclude)
  // =========================================================================
  const handleConfirmWorkEvents = async (events: WorkEventSummaryItem[]) => {
    markMutated();
    if (events.length === 0) return;
    setBusyAction(true);
    try {
      const res = await adapter.confirmWorkEvents(events);
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: res.ok
            ? {
                tone: "success",
                message: `${events.length}건의 작업 단위를 확정했습니다.`,
              }
            : {
                tone: "warning",
                message: res.error ?? "일부 작업 단위 확정에 실패했습니다.",
              },
        });
      } else if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "작업 단위 확정에 실패했습니다.",
          },
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleExcludeWorkEvents = async (events: WorkEventSummaryItem[]) => {
    markMutated();
    if (events.length === 0) return;
    setBusyAction(true);
    try {
      const res = await adapter.excludeWorkEvents(events);
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: res.ok
            ? {
                tone: "info",
                message: `${events.length}건의 작업 단위를 제외했습니다.`,
              }
            : {
                tone: "warning",
                message: res.error ?? "일부 작업 단위 제외에 실패했습니다.",
              },
        });
      } else if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "작업 단위 제외에 실패했습니다.",
          },
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleEditWorkEvent = async (input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }) => {
    markMutated();
    setBusyAction(true);
    try {
      const res = await adapter.editWorkEvent(input);
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          workEvents: res.workEvents,
          bannerNotice: {
            tone: "success",
            message: "작업 단위 제목 및 요약을 수정했습니다.",
          },
        });
      } else if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "작업 단위 수정에 실패했습니다.",
          },
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleMergeWorkEvents = async (input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
  }): Promise<boolean> => {
    markMutated();
    setBusyAction(true);
    try {
      const res = await adapter.mergeWorkEvents(input);
      if (res.ok && res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: {
            tone: "success",
            message: `${input.members.length}개의 작업을 '${input.title}' 통합 작업(USER_COMPOSITE)으로 병합했습니다. 구성 PR/커밋 근거가 모두 보존됩니다.`,
          },
        });
        return true;
      }
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message: res.error ?? "작업 병합(USER_COMPOSITE)에 실패했습니다.",
        },
      });
      return false;
    } finally {
      setBusyAction(false);
    }
  };

  const handleDissolveWorkEvent = async (event: WorkEventSummaryItem) => {
    markMutated();
    setBusyAction(true);
    try {
      const res = await adapter.dissolveWorkEvent({ event });
      if (res.ok && res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: {
            tone: "info",
            message:
              "통합 작업(USER_COMPOSITE)을 해체하고 구성 PR/커밋을 원래 개별 작업 단위로 복원했습니다.",
          },
        });
      } else {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "통합 작업 해체에 실패했습니다.",
          },
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleSplitWorkEvent = async (input: {
    event: WorkEventSummaryItem;
    partitions: SplitPartitionInput[];
    reason?: string;
  }): Promise<boolean> => {
    markMutated();
    setBusyAction(true);
    try {
      const res = await adapter.splitWorkEvent(input);
      if (res.ok && res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: {
            tone: "success",
            message: `작업 단위를 ${input.partitions.length}개 세그먼트(PR_SEGMENT)로 분할했습니다.`,
          },
        });
        return true;
      }
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message: res.error ?? "작업 분할에 실패했습니다.",
        },
      });
      return false;
    } finally {
      setBusyAction(false);
    }
  };

  const handleRefreshWorkEvents = async () => {
    if (!activeProject?.lockedRepository) return;
    setBusyAction(true);
    try {
      const workEvents = await adapter.refreshWorkEvents(
        activeProject.lockedRepository.repoId
      );
      dispatch({
        type: "SET_WORK_EVENTS",
        workEvents,
        bannerNotice: {
          tone: "info",
          message: `작업 단위 ${workEvents.length}건을 최신 상태로 불러왔습니다.`,
        },
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleProceedToClaimGeneration = async (
    confirmedEvents: WorkEventSummaryItem[]
  ) => {
    markMutated();
    if (!activeProject?.lockedRepository || confirmedEvents.length === 0) return;
    await executeClaimGeneration(
      activeProject.lockedRepository,
      confirmedEvents
    );
  };

  // =========================================================================
  // Step 3: Fact Review Drawer & Batch Ungenerated Claim Generation
  // =========================================================================
  const handleGenerateMissingProposals = async (
    ungenerated: ProposalItem[]
  ) => {
    markMutated();
    if (!activeProject?.lockedRepository || ungenerated.length === 0) return;
    const eventById = new Map(
      activeProject.workEvents.map((e) => [e.event_id, e])
    );
    const targetEvents: WorkEventSummaryItem[] = ungenerated.map((p) => {
      const existing = eventById.get(p.eventId);
      if (existing) return existing;
      return {
        event_id: p.eventId,
        workspace_id: state.account?.workspaceId ?? "",
        source_resource_id: activeProject.lockedRepository!.repoId,
        anchor_mode: p.anchorType,
        status: "CONFIRMED",
        version: p.eventVersion,
        etag: `"${p.eventId}-v${p.eventVersion}"`,
        is_active_top_level: true,
        title: p.title,
        problem: null,
        action: null,
        outcome: null,
        created_by: p.anchorType === "USER_COMPOSITE" ? "USER" : "RULE",
        occurred_start_at: activeProject.updatedAt,
        occurred_end_at: activeProject.updatedAt,
        reviewed_at: activeProject.updatedAt,
        updated_at: activeProject.updatedAt,
        review_flags: [],
        allowed_actions: ["CONFIRM", "EDIT", "REJECT"],
        evidence_count: 1,
        context_count: p.contextRefs.length,
        direct_commit_badge: null,
        composite_summary:
          p.anchorType === "USER_COMPOSITE"
            ? {
                member_count: p.compositeMemberCount ?? 2,
                badge_label: "통합 작업",
              }
            : null,
        activity_summary: { summary_line: p.summaryLine },
        policy_state: { status: "ACTIVE" },
      };
    });

    setGeneratingMissing(true);
    try {
      const res = await adapter.generateClaimsForEvents({
        repository: activeProject.lockedRepository,
        events: targetEvents,
        llm: state.llm,
        forceRegenerate: true,
        onProgress: () => {},
      });
      if (res.proposals.length > 0) {
        dispatch({
          type: "MERGE_GENERATED_PROPOSALS",
          proposals: res.proposals,
          warningMessage: res.warningMessage,
        });
      } else if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.errorMessage ?? "미생성 항목의 AI 문장 생성에 실패했습니다.",
          },
        });
      }
    } finally {
      setGeneratingMissing(false);
    }
  };

  const handleOpenFacts = async (proposal: ProposalItem) => {
    setFactDrawer({
      open: true,
      proposal,
      facts: [],
      loading: true,
      error: null,
    });
    const res = await adapter.listEventFacts(proposal.eventId);
    setFactDrawer({
      open: true,
      proposal,
      facts: res.facts,
      loading: false,
      error: res.ok ? null : (res.error ?? "사실 목록을 불러오지 못했습니다."),
    });
  };

  const handleExtractFacts = async (eventId: string) => {
    setFactDrawer((prev) => ({ ...prev, loading: true, error: null }));
    const res = await adapter.extractEventFacts(eventId);
    setFactDrawer((prev) => ({
      ...prev,
      facts: res.ok ? res.facts : prev.facts,
      loading: false,
      error: res.ok ? null : (res.error ?? "사실 추출에 실패했습니다."),
    }));
    if (res.ok) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "success",
          message: `핵심 사실(Fact) ${res.facts.length}건을 추출했습니다.`,
        },
      });
    }
  };

  const handleApproveFact = async (fact: FactSummaryItem) => {
    const res = await adapter.approveFact({ fact });
    if (res.ok && res.fact) {
      setFactDrawer((prev) => ({
        ...prev,
        facts: prev.facts.map((f) =>
          f.fact_id === res.fact!.fact_id ? res.fact! : f
        ),
        error: null,
      }));
    } else {
      setFactDrawer((prev) => ({
        ...prev,
        error: res.error ?? "사실 승인에 실패했습니다.",
      }));
    }
  };

  const handleEditFact = async (input: {
    fact: FactSummaryItem;
    predicate: string;
    objectText: string;
  }) => {
    const res = await adapter.editFact(input);
    if (res.ok && res.fact) {
      setFactDrawer((prev) => ({
        ...prev,
        facts: prev.facts.map((f) =>
          f.fact_id === res.fact!.fact_id ? res.fact! : f
        ),
        error: null,
      }));
    } else {
      setFactDrawer((prev) => ({
        ...prev,
        error: res.error ?? "사실 수정에 실패했습니다.",
      }));
    }
  };

  const handleRejectFact = async (fact: FactSummaryItem, reason: string) => {
    const res = await adapter.rejectFact({ fact, reason });
    if (res.ok && res.fact) {
      setFactDrawer((prev) => ({
        ...prev,
        facts: prev.facts.map((f) =>
          f.fact_id === res.fact!.fact_id ? res.fact! : f
        ),
        error: null,
      }));
    } else {
      setFactDrawer((prev) => ({
        ...prev,
        error: res.error ?? "사실 거절에 실패했습니다.",
      }));
    }
  };

  // =========================================================================
  // Step 2 Proposal Actions (Authoritative Server Sync on Hosted/Live)
  // =========================================================================
  const handleConfirmProposal = async (proposalId: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target) return;

    if (!isProposalConfirmable(target)) {
      dispatch({ type: "CONFIRM_PROPOSAL", proposalId });
      return;
    }

    if (mode === "demo") {
      dispatch({ type: "CONFIRM_PROPOSAL", proposalId });
      await adapter.confirmProposals([target]);
      return;
    }

    setBusyAction(true);
    try {
      const res = await adapter.confirmProposals([target]);
      const updated = res.updatedItems ?? [];
      if (updated.length > 0) {
        dispatch({
          type: "APPLY_SERVER_PROPOSAL_UPDATES",
          updates: updated,
          clearSelectionIds: [proposalId],
          bannerNotice: null,
        });
      }
      if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "항목 컨펌에 실패했습니다.",
          },
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmAllVerified = async () => {
    markMutated();
    if (!activeProject) return;
    const eligible = activeProject.proposals.filter(
      (p) => p.status === "pending" && isProposalConfirmable(p)
    );
    const skippedUnsupported = activeProject.proposals.filter(
      (p) => p.status === "pending" && hasUnsupportedAtoms(p)
    ).length;
    const skippedUngenerated = activeProject.proposals.filter(
      (p) => p.status === "pending" && !isProposalGenerated(p)
    ).length;

    if (mode === "demo") {
      dispatch({ type: "CONFIRM_ALL_VERIFIED_PROPOSALS" });
      if (eligible.length > 0) {
        await adapter.confirmProposals(eligible);
      }
      return;
    }

    if (eligible.length === 0) {
      dispatch({ type: "CONFIRM_ALL_VERIFIED_PROPOSALS" });
      return;
    }

    setBusyAction(true);
    try {
      const res = await adapter.confirmProposals(eligible);
      const updated = res.updatedItems ?? [];
      const failedCount = res.failedItems?.length ?? 0;
      const notice =
        failedCount > 0
          ? {
              tone: (updated.length > 0 ? "warning" : "danger") as
                | "warning"
                | "danger",
              message:
                updated.length > 0
                  ? `${updated.length}건 컨펌 완료 · ${failedCount}건 실패 (${res.error ?? "서버 확인 필요"})`
                  : res.error ?? "일괄 컨펌에 실패했습니다.",
            }
          : {
              tone: (skippedUnsupported > 0 || skippedUngenerated > 0
                ? "warning"
                : "success") as "warning" | "success",
              message:
                skippedUnsupported > 0 || skippedUngenerated > 0
                  ? `검증된 ${updated.length}건 일괄 컨펌 완료${skippedUngenerated > 0 ? ` · AI 미생성 ${skippedUngenerated}건 제외` : ""}${skippedUnsupported > 0 ? ` · 근거 미확인 ${skippedUnsupported}건 확인 필요` : ""}.`
                  : `검증된 ${updated.length}건을 한 번에 컨펌했습니다.`,
            };

      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        updates: updated,
        clearSelectionIds: updated.map((u) => u.proposalId),
        bannerNotice: notice,
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleBulkConfirm = async () => {
    markMutated();
    if (!activeProject) return;
    const selectedSet = new Set(activeProject.selectedProposalIds);
    const selectedTargets = activeProject.proposals.filter((p) =>
      selectedSet.has(p.id)
    );
    const eligibleTargets = selectedTargets.filter(
      (p) => p.status !== "confirmed" && isProposalConfirmable(p)
    );
    const blockedCount = selectedTargets.filter(
      (p) => p.status !== "confirmed" && !isProposalConfirmable(p)
    ).length;

    if (mode === "demo") {
      dispatch({ type: "BULK_CONFIRM_SELECTED" });
      if (eligibleTargets.length > 0) {
        await adapter.confirmProposals(eligibleTargets);
      }
      return;
    }

    if (eligibleTargets.length === 0) {
      dispatch({ type: "BULK_CONFIRM_SELECTED" });
      return;
    }

    setBusyAction(true);
    try {
      const res = await adapter.confirmProposals(eligibleTargets);
      const updated = res.updatedItems ?? [];
      const failedCount = res.failedItems?.length ?? 0;
      const notice =
        failedCount > 0
          ? {
              tone: (updated.length > 0 ? "warning" : "danger") as
                | "warning"
                | "danger",
              message:
                updated.length > 0
                  ? `${updated.length}건 일괄 컨펌 완료 · ${failedCount}건 실패 (${res.error ?? "서버 오류"})`
                  : res.error ?? "선택 항목 일괄 컨펌에 실패했습니다.",
            }
          : blockedCount > 0
            ? {
                tone: "warning" as const,
                code: "BULK_CONFIRM_PARTIAL_BLOCKED",
                message: `${updated.length}건 일괄 컨펌 완료 · 근거 미확인(UNSUPPORTED) 항목 ${blockedCount}건은 과장 방지 정책에 따라 제외되었습니다.`,
              }
            : {
                tone: "success" as const,
                message: `선택한 ${updated.length}건의 AI 제안을 일괄 컨펌했습니다.`,
              };

      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        updates: updated,
        clearSelectionIds: activeProject.selectedProposalIds,
        bannerNotice: notice,
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleExcludeProposal = async (proposalId: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target) return;

    if (mode === "demo") {
      dispatch({ type: "EXCLUDE_PROPOSAL", proposalId });
      await adapter.excludeProposals([target]);
      return;
    }

    setBusyAction(true);
    try {
      const res = await adapter.excludeProposals([target]);
      const updated = res.updatedItems ?? [];
      if (updated.length > 0) {
        dispatch({
          type: "APPLY_SERVER_PROPOSAL_UPDATES",
          updates: updated,
          clearSelectionIds: [proposalId],
          bannerNotice: null,
        });
      }
      if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "항목 제외 처리에 실패했습니다.",
          },
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleBulkExclude = async () => {
    markMutated();
    if (!activeProject) return;
    const selectedSet = new Set(activeProject.selectedProposalIds);
    const targets = activeProject.proposals.filter((p) =>
      selectedSet.has(p.id)
    );

    if (mode === "demo") {
      dispatch({ type: "BULK_EXCLUDE_SELECTED" });
      await adapter.excludeProposals(targets);
      return;
    }

    setBusyAction(true);
    try {
      const res = await adapter.excludeProposals(targets);
      const updated = res.updatedItems ?? [];
      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        updates: updated,
        clearSelectionIds: activeProject.selectedProposalIds,
        bannerNotice: res.ok
          ? {
              tone: "info",
              message: `선택한 ${updated.length}건을 제외 상태로 전환했습니다. (원본은 보존되며 언제든 복원할 수 있습니다.)`,
            }
          : {
              tone: "danger",
              message: res.error ?? "일괄 제외 처리에 실패했습니다.",
            },
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleRestoreProposal = async (proposalId: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target) return;

    if (mode === "demo" || !adapter.restoreProposal) {
      dispatch({ type: "RESTORE_PROPOSAL", proposalId });
      return;
    }

    setBusyAction(true);
    try {
      const res = await adapter.restoreProposal(target);
      if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "제외 복원에 실패했습니다.",
          },
        });
        return;
      }
      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        updates: [
          {
            proposalId,
            claimId: res.updated?.claimId,
            claimVersion: res.updated?.claimVersion,
            supportGraphEpoch: res.updated?.supportGraphEpoch,
            verification: res.updated?.verification,
            atoms: res.updated?.atoms,
            status: "pending",
          },
        ],
        bannerNotice: {
          tone: "info",
          message: "제외되었던 항목을 검토 대기 상태로 복원했습니다.",
        },
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleEditProposal = async (proposalId: string, nextText: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target) return;
    const shouldReApprove = target.status === "confirmed";
    setBusyAction(true);
    try {
      const res = await adapter.editProposal(target, nextText, {
        reApproveIfConfirmed: shouldReApprove,
      });
      if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "문장 수정에 실패했습니다.",
          },
        });
        return;
      }
      dispatch({
        type: "EDIT_PROPOSAL_TEXT",
        proposalId,
        claimText: nextText,
        claimId: res.claimId,
        claimVersion: res.claimVersion,
        supportGraphEpoch: res.supportGraphEpoch,
        verification: res.verification,
        atoms: res.atoms,
      });
      if (res.reApproved) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "success",
            message: "수정한 문장이 근거 재검증 및 재승인되어 바로 내보낼 수 있습니다.",
          },
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleUndoProposalEdit = async (proposalId: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target || target.editHistory.length === 0) return;

    if (mode === "demo") {
      dispatch({ type: "UNDO_PROPOSAL_EDIT", proposalId });
      return;
    }

    const lastSnapshot = target.editHistory[target.editHistory.length - 1];
    const shouldReApprove = target.status === "confirmed";
    setBusyAction(true);
    try {
      const res = await adapter.editProposal(target, lastSnapshot.text, {
        reApproveIfConfirmed: shouldReApprove,
      });
      if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "이전 문장으로 되돌리기에 실패했습니다.",
          },
        });
        return;
      }
      dispatch({
        type: "UNDO_PROPOSAL_EDIT",
        proposalId,
        claimId: res.claimId,
        claimVersion: res.claimVersion,
        supportGraphEpoch: res.supportGraphEpoch,
        verification: res.verification,
        atoms: res.atoms,
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleRegenerateProposal = async (proposalId: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    const locked = activeProject?.lockedRepository;
    if (!target || !locked) return;

    dispatch({
      type: "SET_PROPOSAL_REGENERATING",
      proposalId,
      regenerating: true,
    });
    const res = await adapter.regenerateProposal(target, locked);
    if (!res.ok || !res.updated) {
      dispatch({
        type: "SET_PROPOSAL_REGENERATING",
        proposalId,
        regenerating: false,
      });
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message: res.error ?? "AI 재생성에 실패했습니다.",
        },
      });
      return;
    }
    dispatch({
      type: "APPLY_REGENERATED_PROPOSAL",
      proposalId,
      updated: res.updated,
    });
  };

  const handleOpenEvidence = async (proposal: ProposalItem) => {
    setEvidenceModal({
      open: true,
      proposal,
      evidence: null,
      loading: true,
    });
    const ev = await adapter.fetchEphemeralEvidence(proposal);
    setEvidenceModal({
      open: true,
      proposal,
      evidence: ev,
      loading: false,
    });
  };

  // =========================================================================
  // Step 3 Export
  // =========================================================================
  const handleExportFile = async (format: ExportFileFormat) => {
    markMutated();
    if (!activeProject) return;
    const policy = computeExportPolicyForProposals(activeProject.proposals);
    const res = await adapter.createExport({
      project: activeProject,
      format,
      policy,
    });
    if (!res.ok || !res.receipt) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message: res.error ?? "내보내기 생성에 실패했습니다.",
        },
      });
      return;
    }
    dispatch({ type: "ADD_EXPORT_RECEIPT", receipt: res.receipt });
    const repoSlug = (activeProject.lockedRepository?.name ?? "career-memory")
      .replace(/[^a-zA-Z0-9_-]/g, "-");
    triggerFileDownload(
      `${repoSlug}-career-memory.${format === "JSON" ? "json" : "md"}`,
      res.receipt.renderedContent,
      format === "JSON"
        ? "application/json;charset=utf-8"
        : "text/markdown;charset=utf-8"
    );
    dispatch({
      type: "SET_BANNER",
      notice: {
        tone: "success",
        message: `${format} Zero-Quote 내보내기가 완료되었습니다 (${res.receipt.claimCount}건 포함).`,
      },
    });
  };

  // =========================================================================
  // 1. Calm v2 Loading Shell (No awkward full-width legacy skeleton)
  // =========================================================================
  if (!hydrated && state.authStatus === "loading") {
    return (
      <WorkspaceLoadingView
        message="워크스페이스를 불러오고 있습니다"
        onRetry={runHydrate}
      />
    );
  }

  // =========================================================================
  // 2. Unauthenticated Gate (Centered, no empty left stepper!)
  // =========================================================================
  if (state.authStatus !== "authenticated") {
    return (
      <div className="cm-app-shell" data-testid="career-memory-workspace">
        <AuthGateView
          mode={mode}
          routePath={routePath}
          authStatus={state.authStatus}
          authError={state.authError}
          busy={busyAction}
          onDemoSignIn={handleDemoSignIn}
          onRetrySessionCheck={runHydrate}
        />
      </div>
    );
  }

  const showProgressView =
    activeProject !== null &&
    activeProject.lockedRepository !== null &&
    ((activeProject.viewingStep === 1 &&
      activeProject.analysis.stageMode !== "generate") ||
      (activeProject.viewingStep === 2 &&
        activeProject.analysis.stageMode === "generate")) &&
    (activeProject.analysis.phase === "running" ||
      activeProject.analysis.phase === "failed" ||
      activeProject.analysis.phase === "rate_limited");

  return (
    <div className="cm-app-shell" data-testid="career-memory-workspace">
      <a href="#cm-main-canvas" className="skip-link">
        본문으로 건너뛰기
      </a>

      {/* Streamlined Global Topbar */}
      <header className="cm-topbar">
        <div className="cm-topbar__left">
          <button
            type="button"
            className="cm-brand-btn"
            onClick={() => dispatch({ type: "SET_VIEW", view: "pipeline" })}
          >
            <BrandMark size={20} />
            <span>Career Memory</span>
          </button>

          {activeProject?.lockedRepository ? (
            <>
              <span className="cm-topbar__divider" aria-hidden="true" />
              <RepoLockBadge repository={activeProject.lockedRepository} />
            </>
          ) : null}
        </div>

        <div className="cm-topbar__right">
          <Button
            type="button"
            variant={state.view === "memory-ops" ? "secondary" : "ghost"}
            size="sm"
            onClick={() =>
              dispatch({
                type: "SET_VIEW",
                view: state.view === "memory-ops" ? "pipeline" : "memory-ops",
              })
            }
            data-testid="topbar-memory-ops-btn"
          >
            <Search className="ui-icon-xs" aria-hidden="true" />
            검색 · 삭제 관리
          </Button>

          <Button
            type="button"
            variant={state.view === "hub" ? "secondary" : "ghost"}
            size="sm"
            onClick={() =>
              dispatch({
                type: "SET_VIEW",
                view: state.view === "hub" ? "pipeline" : "hub",
              })
            }
            data-testid="topbar-projects-btn"
          >
            <FolderKanban className="ui-icon-xs" aria-hidden="true" />
            내 프로젝트 ({state.projects.length})
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              markMutated();
              dispatch({ type: "CREATE_NEW_PROJECT" });
            }}
            data-testid="topbar-new-project-btn"
          >
            <Plus className="ui-icon-xs" aria-hidden="true" />
            새 프로젝트
          </Button>

          <span className="cm-topbar__divider" aria-hidden="true" />

          {/* LLM Status Pill -> Opens Global Settings Modal on LLM Tab */}
          <button
            type="button"
            className={`cm-topbar__ai-btn mono ${
              state.llm.configured
                ? "cm-topbar__ai-btn--ok"
                : "cm-topbar__ai-btn--warn"
            }`}
            onClick={() => setSettingsModal({ open: true, tab: "llm" })}
            data-testid="topbar-llm-trigger"
            title="LLM API 키 및 모델 설정 열기"
          >
            <KeyRound className="ui-icon-xs" aria-hidden="true" />
            <span>
              {state.llm.configured && state.llm.model
                ? state.llm.model
                : "AI 키 연결"}
            </span>
          </button>

          {/* Profile Trigger -> Opens Global Profile & Integrations Modal */}
          {state.account ? (
            <button
              type="button"
              className="cm-profile-btn"
              onClick={() => setSettingsModal({ open: true, tab: "profile" })}
              data-testid="topbar-profile-trigger"
              aria-label="프로필 및 연동 설정 열기"
            >
              <span className="cm-avatar" aria-hidden="true">
                {state.account.avatarInitials}
              </span>
              <span className="cm-topbar__user-name">
                {state.account.displayName}
              </span>
              <ChevronDown className="ui-icon-xs" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>

      {/* Main Layout: 4-Step Left Stepper Rail + Focused Canvas */}
      <div
        className={`cm-workspace-body ${
          state.view === "hub" || state.view === "memory-ops"
            ? "cm-workspace-body--single"
            : ""
        }`}
      >
        {state.view === "pipeline" && activeProject ? (
          <PipelineStepper
            project={activeProject}
            onInspectStep={(stepId) => dispatch({ type: "VIEW_STEP", stepId })}
          />
        ) : null}

        <main id="cm-main-canvas" className="cm-canvas-wrap">
          {state.bannerNotice ? (
            <div
              className={`cm-banner cm-banner--${state.bannerNotice.tone}`}
              role="status"
              data-testid="workspace-banner"
            >
              <div className="cm-banner__left">
                {state.bannerNotice.tone === "success" ? (
                  <CheckCircle2 className="ui-icon-sm" aria-hidden="true" />
                ) : state.bannerNotice.tone === "danger" ||
                  state.bannerNotice.tone === "warning" ? (
                  <AlertCircle className="ui-icon-sm" aria-hidden="true" />
                ) : (
                  <Info className="ui-icon-sm" aria-hidden="true" />
                )}
                <span>{state.bannerNotice.message}</span>
              </div>
              <button
                type="button"
                className="cm-banner__close"
                aria-label="알림 닫기"
                onClick={() => dispatch({ type: "SET_BANNER", notice: null })}
              >
                <X className="ui-icon-xs" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {state.view === "hub" ? (
            <ProjectHubView
              projects={state.projects}
              activeProjectId={state.activeProjectId}
              onResumeProject={(projectId) => {
                markMutated();
                dispatch({ type: "OPEN_PROJECT", projectId });
              }}
              onCreateNewProject={() => {
                markMutated();
                dispatch({ type: "CREATE_NEW_PROJECT" });
              }}
              onDeleteProject={(projectId) => {
                markMutated();
                dispatch({ type: "DELETE_PROJECT", projectId });
              }}
            />
          ) : state.view === "memory-ops" ? (
            <MemoryOpsView
              adapter={memoryOpsAdapter}
              repositories={state.repositories}
              onBackToPipeline={() =>
                dispatch({ type: "SET_VIEW", view: "pipeline" })
              }
            />
          ) : !activeProject ? null : showProgressView &&
            activeProject.lockedRepository ? (
            <StageProgressPanel
              repository={activeProject.lockedRepository}
              analysis={activeProject.analysis}
              llmModelLabel={state.llm.model ?? "LLM"}
              onRetry={() => handleReanalyzeLockedRepo()}
              onCancel={() => {
                analysisAbortRef.current?.abort();
                dispatch({ type: "CANCEL_ANALYSIS" });
              }}
            />
          ) : activeProject.viewingStep === 1 ? (
            <Step1RepoSelect
              mode={mode}
              repositories={state.repositories}
              lockedRepository={activeProject.lockedRepository}
              currentStep={activeProject.currentStep}
              analysis={activeProject.analysis}
              workEventCount={activeProject.workEvents.length}
              proposalCount={activeProject.proposals.length}
              llm={state.llm}
              onOpenLlmSettings={() =>
                setSettingsModal({ open: true, tab: "llm" })
              }
              onConfirmAndAnalyze={handleConfirmAndLockRepo}
              onReanalyzeLockedRepo={handleReanalyzeLockedRepo}
              onRequestRerunFromStep1={() =>
                dispatch({
                  type: "REQUEST_ROLLBACK",
                  targetStep: 1,
                  autoStartReanalysis: true,
                })
              }
              onReturnToCurrentStep={() =>
                dispatch({ type: "VIEW_STEP", stepId: activeProject.currentStep })
              }
              onCreateNewProject={() => {
                markMutated();
                dispatch({ type: "CREATE_NEW_PROJECT" });
              }}
              onRefreshRepos={async () => {
                const repos = await adapter.refreshRepositories();
                dispatch({ type: "SET_REPOSITORIES", repositories: repos });
              }}
            />
          ) : activeProject.viewingStep === 2 ? (
            <Step2EventCuration
              workEvents={activeProject.workEvents}
              selectedEventIds={activeProject.selectedWorkEventIds}
              currentStep={activeProject.currentStep}
              llm={state.llm}
              mode={mode}
              busy={busyAction}
              onToggleSelect={(eventId) => {
                markMutated();
                dispatch({ type: "TOGGLE_WORK_EVENT_SELECTION", eventId });
              }}
              onSelectAll={(eventIds) => {
                markMutated();
                dispatch({ type: "SELECT_ALL_WORK_EVENTS", eventIds });
              }}
              onClearSelection={() =>
                dispatch({ type: "CLEAR_WORK_EVENT_SELECTION" })
              }
              onConfirmEvents={handleConfirmWorkEvents}
              onExcludeEvents={handleExcludeWorkEvents}
              onEditEvent={handleEditWorkEvent}
              onMergeEvents={handleMergeWorkEvents}
              onDissolveEvent={handleDissolveWorkEvent}
              onSplitEvent={handleSplitWorkEvent}
              onLoadEventDetail={(eventId) => adapter.getWorkEventDetail(eventId)}
              onRefreshEvents={handleRefreshWorkEvents}
              onProceedToClaimGeneration={handleProceedToClaimGeneration}
              onOpenLlmSettings={() =>
                setSettingsModal({ open: true, tab: "llm" })
              }
              onRequestRerunFromStep2={() =>
                dispatch({ type: "REQUEST_ROLLBACK", targetStep: 2 })
              }
              onReturnToCurrentStep={() =>
                dispatch({ type: "VIEW_STEP", stepId: activeProject.currentStep })
              }
            />
          ) : activeProject.viewingStep === 3 ? (
            <Step2ProposalReview
              proposals={activeProject.proposals}
              selectedProposalIds={activeProject.selectedProposalIds}
              currentStep={activeProject.currentStep}
              analysis={activeProject.analysis}
              busy={busyAction}
              generatingMissing={generatingMissing}
              onToggleSelect={(proposalId) => {
                markMutated();
                dispatch({ type: "TOGGLE_PROPOSAL_SELECTION", proposalId });
              }}
              onSelectAll={(proposalIds) => {
                markMutated();
                dispatch({ type: "SELECT_ALL_PROPOSALS", proposalIds });
              }}
              onClearSelection={() =>
                dispatch({ type: "CLEAR_PROPOSAL_SELECTION" })
              }
              onConfirmProposal={handleConfirmProposal}
              onConfirmAllVerified={handleConfirmAllVerified}
              onBulkConfirm={handleBulkConfirm}
              onExcludeProposal={handleExcludeProposal}
              onBulkExclude={handleBulkExclude}
              onRestoreProposal={handleRestoreProposal}
              onEditProposal={handleEditProposal}
              onUndoProposalEdit={handleUndoProposalEdit}
              onRegenerateProposal={handleRegenerateProposal}
              onGenerateMissingProposals={handleGenerateMissingProposals}
              onOpenEvidence={handleOpenEvidence}
              onOpenFacts={handleOpenFacts}
              onAdvanceToFinal={() => {
                markMutated();
                dispatch({ type: "ADVANCE_TO_FINAL" });
              }}
              onRequestRerunFromStep2={() =>
                dispatch({ type: "REQUEST_ROLLBACK", targetStep: 3 })
              }
              onReturnToCurrentStep={() =>
                dispatch({ type: "VIEW_STEP", stepId: activeProject.currentStep })
              }
            />
          ) : (
            <Step3FinalResult
              project={activeProject}
              busy={busyAction}
              onEditProposal={handleEditProposal}
              onUndoProposalEdit={handleUndoProposalEdit}
              onUpdateDocument={(payload) => {
                markMutated();
                dispatch({ type: "UPDATE_FINAL_DOCUMENT", payload });
              }}
              onExportFile={handleExportFile}
              onOpenProjectHub={() =>
                dispatch({ type: "SET_VIEW", view: "hub" })
              }
              onCreateNewProject={() => {
                markMutated();
                dispatch({ type: "CREATE_NEW_PROJECT" });
              }}
            />
          )}
        </main>
      </div>

      {/* Global Profile, GitHub & LLM Settings Modal (Decoupled from Pipeline) */}
      <ProfileSettingsModal
        open={settingsModal.open}
        activeTab={settingsModal.tab}
        onTabChange={(tab) => setSettingsModal((prev) => ({ ...prev, tab }))}
        onClose={() => setSettingsModal((prev) => ({ ...prev, open: false }))}
        account={state.account}
        github={state.github}
        llm={state.llm}
        busySignOut={busyAction}
        onSaveLlm={handleSaveLlm}
        onDisconnectLlm={handleDisconnectLlm}
        onSignOut={handleSignOut}
      />

      {/* Explicit Re-Run Confirmation Modal (Only on explicit "다시 실행" click) */}
      <RollbackConfirmModal
        request={state.pendingRollback}
        onCancel={() => dispatch({ type: "CANCEL_ROLLBACK" })}
        onConfirm={handleConfirmRollback}
      />

      {/* Plan C Zero-Raw Ephemeral Evidence Drawer */}
      <EvidenceDrawer
        open={evidenceModal.open}
        proposal={evidenceModal.proposal}
        evidence={evidenceModal.evidence}
        loading={evidenceModal.loading}
        onClose={() =>
          setEvidenceModal({
            open: false,
            proposal: null,
            evidence: null,
            loading: false,
          })
        }
        onRetryFetch={
          evidenceModal.proposal
            ? () => handleOpenEvidence(evidenceModal.proposal!)
            : undefined
        }
      />

      {/* Notion UC-04 Canonical Fact Review Drawer */}
      <FactReviewDrawer
        open={factDrawer.open}
        proposal={factDrawer.proposal}
        facts={factDrawer.facts}
        loading={factDrawer.loading}
        error={factDrawer.error}
        onClose={() =>
          setFactDrawer({
            open: false,
            proposal: null,
            facts: [],
            loading: false,
            error: null,
          })
        }
        onExtractFacts={handleExtractFacts}
        onApproveFact={handleApproveFact}
        onEditFact={handleEditFact}
        onRejectFact={handleRejectFact}
        onLoadSupports={(factId) => adapter.getFactSupports(factId)}
      />
    </div>
  );
}
