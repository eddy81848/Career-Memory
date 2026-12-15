"use client";

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  FolderKanban,
  Info,
  KeyRound,
  Loader2,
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
  CannotLinkConflictItem,
  SplitPartitionInput,
  WorkEventDetailResponse,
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
  type ExportPolicyMode,
  type ExportReceipt,
  type PendingMutationState,
  type PipelineProject,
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
  const [pendingMutation, setPendingMutation] =
    useState<PendingMutationState | null>(null);
  const busyAction = pendingMutation !== null;
  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    tab: SettingsTabId;
  }>({ open: false, tab: "profile" });

  const [evidenceModal, setEvidenceModal] = useState<{
    open: boolean;
    proposal: ProposalItem | null;
    eventEvidenceInput: {
      contentUnitId: string;
      contentUnitIds?: string[];
      title: string;
      anchorRef?: string | null;
      sourceUrl?: string | null;
    } | null;
    evidence: EphemeralEvidenceView | null;
    loading: boolean;
  }>({
    open: false,
    proposal: null,
    eventEvidenceInput: null,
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
  const [generatingMissingLabel, setGeneratingMissingLabel] = useState<string | null>(
    null
  );
  const [bulkRegenerateState, setBulkRegenerateState] = useState<{
    active: boolean;
    completed: number;
    total: number;
  } | null>(null);

  const analysisAbortRef = useRef<AbortController | null>(null);
  const hydrateAbortRef = useRef<AbortController | null>(null);
  const hydrateReqIdRef = useRef(0);
  const pipelineHydratedRef = useRef(false);
  const lastGenerationEventIdsByProjectRef = useRef<Map<string, string[]>>(
    new Map()
  );
  const forceRegenerateProjectsRef = useRef<Set<string>>(new Set());
  const evidenceReqIdRef = useRef(0);
  const factReqIdRef = useRef(0);
  const hasMutatedRef = useRef(false);

  const memoryOpsAdapter = useMemo(
    () => adapter.getMemoryOpsAdapter(),
    [adapter, hydrated, state.authStatus, state.csrfToken]
  );

  const activeProject = getActiveProject(state);

  const runHydrate = useCallback(
    async (overrideRoutePath?: string) => {
      const effectiveRoutePath =
        typeof overrideRoutePath === "string" ? overrideRoutePath : routePath;
      const reqId = ++hydrateReqIdRef.current;
      hydrateAbortRef.current?.abort();
      const controller = new AbortController();
      hydrateAbortRef.current = controller;

      setPendingMutation({
        kind: "auth:signin",
        label: "워크스페이스 세션을 확인하는 중...",
      });
      try {
        const result = await adapter.hydrate({
          routePath: effectiveRoutePath,
          signal: controller.signal,
        });
        if (controller.signal.aborted || hydrateReqIdRef.current !== reqId) {
          return;
        }
        if (
          effectiveRoutePath !== "/search" &&
          result.authStatus === "authenticated"
        ) {
          pipelineHydratedRef.current = true;
        }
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
            view: effectiveRoutePath === "/search" ? "memory-ops" : "pipeline",
            routePath: effectiveRoutePath,
          },
        });
      } catch (err) {
        if (controller.signal.aborted || hydrateReqIdRef.current !== reqId) {
          return;
        }
        dispatch({
          type: "HYDRATE_RUNTIME",
          payload: {
            authStatus: "auth_unavailable_503",
            authError:
              err instanceof Error
                ? err.message
                : "워크스페이스 세션을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.",
            csrfToken: null,
            account: null,
            github: {
              status: "disconnected",
              accountHandle: null,
              scopeSummary: "",
              connectedAt: null,
            },
            llm: state.llm,
            repositories: [],
            projects: state.projects,
            activeProjectId: state.activeProjectId,
            view: effectiveRoutePath === "/search" ? "memory-ops" : "pipeline",
            routePath: effectiveRoutePath,
          },
        });
      } finally {
        if (hydrateReqIdRef.current === reqId) {
          setHydrated(true);
          setPendingMutation(null);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [adapter, routePath]
  );

  useEffect(() => {
    void runHydrate();
    return () => {
      hydrateAbortRef.current?.abort();
      analysisAbortRef.current?.abort();
    };
  }, [runHydrate]);

  // Persist non-secret Demo workspace state ONLY after user interaction & ONLY in Demo mode.
  // Hosted mode strictly writes ZERO Web Storage keys (N-10).
  const latestDemoStateRef = useRef<{
    activeProjectId: string | null;
    signedIn: boolean;
    llm: typeof state.llm;
    projects: typeof state.projects;
  } | null>(null);

  useEffect(() => {
    if (!hydrated || !hasMutatedRef.current) return;
    if (mode !== "demo" || !adapter.persistWorkspace) return;
    const snapshot = {
      activeProjectId: state.activeProjectId,
      signedIn: state.authStatus === "authenticated",
      llm: state.llm,
      projects: state.projects,
    };
    latestDemoStateRef.current = snapshot;
    adapter.persistWorkspace(snapshot);
  }, [
    hydrated,
    mode,
    adapter,
    state.activeProjectId,
    state.authStatus,
    state.llm,
    state.projects,
  ]);

  useEffect(() => {
    if (mode !== "demo" || !adapter.persistWorkspace || typeof window === "undefined") {
      return;
    }
    const flushDemoState = () => {
      if (hasMutatedRef.current && latestDemoStateRef.current) {
        adapter.persistWorkspace?.(latestDemoStateRef.current);
      }
    };
    window.addEventListener("pagehide", flushDemoState);
    window.addEventListener("beforeunload", flushDemoState);
    return () => {
      window.removeEventListener("pagehide", flushDemoState);
      window.removeEventListener("beforeunload", flushDemoState);
    };
  }, [mode, adapter]);

  const markMutated = () => {
    hasMutatedRef.current = true;
  };

  // =========================================================================
  // Auth & Global Profile/LLM Settings Actions (Decoupled from Pipeline!)
  // =========================================================================
  const handleDemoSignIn = async () => {
    markMutated();
    setPendingMutation({
      kind: "auth:signin",
      label: "GitHub 계정 인증 중...",
    });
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
    } catch (err) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message:
            err instanceof Error
              ? err.message
              : "로그인 처리 중 오류가 발생했습니다.",
        },
      });
    } finally {
      setPendingMutation(null);
    }
  };

  const handleSignOut = async () => {
    markMutated();
    hydrateAbortRef.current?.abort();
    analysisAbortRef.current?.abort();
    pipelineHydratedRef.current = false;
    evidenceReqIdRef.current += 1;
    factReqIdRef.current += 1;
    setEvidenceModal({
      open: false,
      proposal: null,
      eventEvidenceInput: null,
      evidence: null,
      loading: false,
    });
    setFactDrawer({ open: false, proposal: null, facts: [], loading: false, error: null });
    setPendingMutation({
      kind: "auth:signout",
      label: "안전하게 로그아웃하는 중...",
    });
    try {
      await adapter.signOut(state.csrfToken);
      setSettingsModal({ open: false, tab: "profile" });
      dispatch({ type: "SIGN_OUT" });
    } catch (err) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message:
            err instanceof Error
              ? `로그아웃 처리 중 오류가 발생했습니다: ${err.message}`
              : "로그아웃 처리 중 오류가 발생했습니다.",
        },
      });
    } finally {
      setPendingMutation(null);
    }
  };

  const handleWithdrawAccount = async (): Promise<{
    ok: boolean;
    error?: string;
  }> => {
    if (!adapter.withdrawAccount) {
      return { ok: false, error: "회원 탈퇴 기능이 지원되지 않습니다." };
    }
    markMutated();
    hydrateAbortRef.current?.abort();
    analysisAbortRef.current?.abort();
    pipelineHydratedRef.current = false;
    evidenceReqIdRef.current += 1;
    factReqIdRef.current += 1;
    setEvidenceModal({
      open: false,
      proposal: null,
      eventEvidenceInput: null,
      evidence: null,
      loading: false,
    });
    setFactDrawer({
      open: false,
      proposal: null,
      facts: [],
      loading: false,
      error: null,
    });
    setPendingMutation({
      kind: "auth:withdraw",
      label: "회원 탈퇴 및 기록 삭제를 진행하는 중...",
    });
    try {
      const res = await adapter.withdrawAccount(state.csrfToken);
      if (!res.ok) {
        return {
          ok: false,
          error: res.error ?? "회원 탈퇴 처리에 실패했습니다.",
        };
      }
      setSettingsModal({ open: false, tab: "profile" });
      dispatch({
        type: "SIGN_OUT",
        bannerNotice: {
          tone: "success",
          message:
            "회원 탈퇴가 완료되었습니다. 다시 GitHub 로그인하면 처음부터 새로 시작할 수 있습니다.",
        },
      });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "회원 탈퇴 처리 중 오류가 발생했습니다.",
      };
    } finally {
      setPendingMutation(null);
    }
  };

  const handlePreviewDeleteProject = useCallback(
    async (repoId: string) => {
      if (!adapter.previewDeleteProjectRepository) {
        return { ok: false };
      }
      return adapter.previewDeleteProjectRepository(repoId);
    },
    [adapter]
  );

  const handleDeleteProject = async (
    project: PipelineProject
  ): Promise<{ ok: boolean; error?: string }> => {
    markMutated();
    const repo = project.lockedRepository;
    if (
      project.id === state.activeProjectId ||
      (repo && activeProject?.lockedRepository?.repoId === repo.repoId)
    ) {
      analysisAbortRef.current?.abort();
    }

    if (repo && adapter.deleteProjectRepository) {
      setPendingMutation({
        kind: "project:delete",
        targetId: project.id,
        label: `${repo.fullName} 프로젝트 및 기록을 삭제하는 중...`,
      });
      try {
        const res = await adapter.deleteProjectRepository(repo.repoId);
        if (!res.ok) {
          return {
            ok: false,
            error: res.error ?? "프로젝트 삭제에 실패했습니다.",
          };
        }
        dispatch({
          type: "REMOVE_REPOSITORY_AND_PROJECTS",
          repoId: repo.repoId,
          bannerNotice: {
            tone: "success",
            message: `${repo.fullName} 프로젝트가 삭제되었습니다. 필요하면 Step 1에서 언제든 공개 저장소를 다시 찾아 추가할 수 있습니다.`,
          },
        });
        return { ok: true };
      } finally {
        setPendingMutation(null);
      }
    }

    dispatch({ type: "DELETE_PROJECT", projectId: project.id });
    dispatch({
      type: "SET_BANNER",
      notice: {
        tone: "info",
        message: `${project.title} 프로젝트가 삭제되었습니다.`,
      },
    });
    return { ok: true };
  };

  const handleDiscoverPublicRepos = useCallback(
    async (options?: { owner?: string; query?: string }) => {
      if (!adapter.discoverPublicGitHubRepos) {
        return {
          ok: false,
          error: "GitHub 공개 저장소 조회 기능이 지원되지 않습니다.",
        };
      }
      return adapter.discoverPublicGitHubRepos(options);
    },
    [adapter]
  );

  const handleAddPublicRepo = async (repositoryFullName: string) => {
    if (!adapter.addPublicGitHubRepo) {
      return {
        ok: false,
        error: "공개 저장소 추가 기능이 지원되지 않습니다.",
      };
    }
    markMutated();
    setPendingMutation({
      kind: "repos:add",
      label: `${repositoryFullName.trim()} 공개 저장소를 확인·추가하는 중...`,
    });
    try {
      const res = await adapter.addPublicGitHubRepo(repositoryFullName);
      if (!res.ok || !res.repository) {
        return res;
      }
      const nextRepos =
        res.repositories ??
        (state.repositories.some((r) => r.repoId === res.repository!.repoId)
          ? state.repositories
          : [res.repository, ...state.repositories]);
      dispatch({ type: "SET_REPOSITORIES", repositories: nextRepos });
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "success",
          message: res.readdedAfterPurge
            ? `${res.repository.fullName} 공개 저장소를 새로 다시 추가했습니다. 아래에서 바로 분석을 시작할 수 있습니다.`
            : `${res.repository.fullName} 공개 저장소를 목록에 추가했습니다.`,
        },
      });
      return res;
    } finally {
      setPendingMutation(null);
    }
  };

  const handleSaveLlm = async (input: {
    provider: AiProviderId;
    model: string;
    apiKey?: string;
    useSavedKey?: boolean;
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

  const handleListAiModels = useCallback(
    async (input: {
      provider: AiProviderId;
      apiKey?: string;
      model?: string;
    }) => {
      if (adapter.listAvailableAiModels) {
        return adapter.listAvailableAiModels({
          ...input,
          csrfToken: state.csrfToken,
        });
      }
      const preset =
        state.llm.presets.find((p) => p.provider === input.provider) ??
        state.llm.presets[0];
      return {
        ok: true,
        provider: input.provider,
        models: [...preset.models],
        default_model: preset.default_model,
        deprecated_removed: [],
        current_model: input.model?.trim() || null,
        current_model_available: null,
        recommended_model: preset.default_model,
        source: "fallback" as const,
        latency_ms: 0,
        error_code: null,
        message: "기본 추천 모델 목록을 표시합니다.",
      };
    },
    [adapter, state.csrfToken, state.llm.presets]
  );

  const handleDisconnectLlm = async () => {
    markMutated();
    const res = await adapter.disconnectLlmConfig(state.csrfToken);
    if (res.ok && res.llm) {
      dispatch({
        type: "SET_LLM_CONFIG",
        llm: res.llm,
      });
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "info",
          message: "LLM API 연결을 해제했습니다.",
        },
      });
    } else {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message: res.error ?? "LLM 연결 해제에 실패했습니다.",
        },
      });
    }
    return res;
  };

  // =========================================================================
  // Step 1: Repository Snapshot Import -> Step 2 (Work Event Curation)
  // =========================================================================
  const executeImport = useCallback(
    async (
      lockedRepo: NonNullable<typeof activeProject>["lockedRepository"],
      options?: { simulateRateLimit?: boolean; projectId?: string }
    ) => {
      if (!lockedRepo) return;
      const targetProjectId = options?.projectId ?? activeProject?.id;
      analysisAbortRef.current?.abort();
      const controller = new AbortController();
      analysisAbortRef.current = controller;

      dispatch({ type: "START_IMPORT" });

      let result;
      try {
        result = await adapter.runRepositoryImport({
          repository: lockedRepo,
          simulateError: options?.simulateRateLimit ? "rate_limit" : null,
          signal: controller.signal,
          onProgress: (patch) => {
            if (controller.signal.aborted) return;
            dispatch({
              type: "UPDATE_ANALYSIS_PROGRESS",
              projectId: targetProjectId,
              patch,
            });
          },
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        dispatch({
          type: "FAIL_ANALYSIS",
          projectId: targetProjectId,
          payload: {
            phase: "failed",
            errorCode: "IMPORT_EXCEPTION",
            errorMessage:
              err instanceof Error
                ? err.message
                : "저장소 수집 중 예기치 않은 오류가 발생했습니다.",
            retryable: true,
          },
        });
        return;
      }

      if (controller.signal.aborted) return;

      if (!result.ok || result.workEvents.length === 0) {
        dispatch({
          type: "FAIL_ANALYSIS",
          projectId: targetProjectId,
          payload: {
            phase:
              result.phase === "rate_limited" ? "rate_limited" : "failed",
            errorCode:
              result.errorCode ??
              (result.workEvents.length === 0
                ? "NO_WORK_EVENTS_FOUND"
                : "IMPORT_FAILED"),
            errorMessage:
              result.errorMessage ??
              (result.workEvents.length === 0
                ? "식별된 작업 단위가 없어 다음 단계로 이동할 수 없습니다. 잠시 후 다시 시도해 주세요."
                : "저장소 수집 중 오류가 발생했습니다. 다시 시도해 주세요."),
            retryable: result.retryable ?? true,
            logs: result.logs,
          },
        });
        return;
      }

      dispatch({
        type: "COMPLETE_IMPORT",
        projectId: targetProjectId,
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
      void adapter.syncPipelineState?.({
        repoId: lockedRepo.repoId,
        step: 2,
        activeRepoId: lockedRepo.repoId,
        watermarkAction: "preserve",
      });
    },
    [adapter, activeProject?.id]
  );

  // =========================================================================
  // Step 2 -> Step 3: Paced BYOK Fact & Claim Generation (Confirmed Events Only)
  // =========================================================================
  const executeClaimGeneration = useCallback(
    async (
      lockedRepo: NonNullable<typeof activeProject>["lockedRepository"],
      events: WorkEventSummaryItem[],
      options?: { forceRegenerate?: boolean; projectId?: string }
    ) => {
      if (!lockedRepo || events.length === 0) return;
      const targetProjectId = options?.projectId ?? activeProject?.id;
      if (targetProjectId) {
        lastGenerationEventIdsByProjectRef.current.set(
          targetProjectId,
          events.map((e) => e.event_id)
        );
      }
      analysisAbortRef.current?.abort();
      const controller = new AbortController();
      analysisAbortRef.current = controller;

      dispatch({
        type: "START_CLAIM_GENERATION",
        targetCount: events.length,
      });

      let result;
      try {
        result = await adapter.generateClaimsForEvents({
          repository: lockedRepo,
          events,
          llm: state.llm,
          forceRegenerate: options?.forceRegenerate,
          signal: controller.signal,
          onProgress: (patch) => {
            if (controller.signal.aborted) return;
            dispatch({
              type: "UPDATE_ANALYSIS_PROGRESS",
              projectId: targetProjectId,
              patch,
            });
          },
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        dispatch({
          type: "FAIL_ANALYSIS",
          projectId: targetProjectId,
          payload: {
            phase: "failed",
            errorCode: "CLAIM_GENERATION_EXCEPTION",
            errorMessage:
              err instanceof Error
                ? err.message
                : "AI 성과 문장 생성 중 예기치 않은 오류가 발생했습니다.",
            retryable: true,
          },
        });
        return;
      }

      if (controller.signal.aborted) return;

      if (!result.ok) {
        dispatch({
          type: "FAIL_ANALYSIS",
          projectId: targetProjectId,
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

      if (targetProjectId) {
        forceRegenerateProjectsRef.current.delete(targetProjectId);
      }
      dispatch({
        type: "COMPLETE_ANALYSIS",
        projectId: targetProjectId,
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
      void adapter.syncPipelineState?.({
        repoId: lockedRepo.repoId,
        step: 3,
        forceRegenerate: false,
        activeRepoId: lockedRepo.repoId,
        watermarkAction: "preserve",
      });
    },
    [adapter, state.llm, activeProject?.id]
  );

  const handleConfirmAndLockRepo = async (
    repo: RepositoryCandidate,
    options?: { simulateRateLimit?: boolean }
  ) => {
    markMutated();
    if (repo.visibility !== "public") {
      dispatch({ type: "LOCK_REPOSITORY", repository: repo });
      return;
    }
    if (
      activeProject?.lockedRepository &&
      activeProject.lockedRepository.repoId !== repo.repoId
    ) {
      dispatch({ type: "LOCK_REPOSITORY", repository: repo });
      return;
    }
    const existingForRepo =
      activeProject?.lockedRepository === null
        ? state.projects.find(
            (p) =>
              p.id !== activeProject.id &&
              p.lockedRepository?.repoId === repo.repoId
          ) ?? null
        : null;
    const now = new Date().toISOString();
    dispatch({ type: "LOCK_REPOSITORY", repository: repo, nowIso: now });
    if (existingForRepo && existingForRepo.currentStep >= 2) {
      return;
    }
    const targetProjectId = existingForRepo?.id ?? activeProject?.id;
    await executeImport(
      existingForRepo?.lockedRepository ??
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
      { ...options, projectId: targetProjectId }
    );
  };

  const handleReanalyzeLockedRepo = async (options?: {
    simulateRateLimit?: boolean;
  }) => {
    markMutated();
    if (!activeProject?.lockedRepository) return;
    if (activeProject.analysis.stageMode === "generate") {
      const rememberedIds = lastGenerationEventIdsByProjectRef.current.get(
        activeProject.id
      );
      const rememberedSet = rememberedIds ? new Set(rememberedIds) : null;
      const fromRemembered = rememberedSet
        ? activeProject.workEvents.filter(
            (e) => e.status !== "REJECTED" && rememberedSet.has(e.event_id)
          )
        : [];
      const fallbackConfirmed = activeProject.workEvents.filter(
        (e) => e.status === "CONFIRMED"
      );
      const targets =
        fromRemembered.length > 0 ? fromRemembered : fallbackConfirmed;
      if (targets.length > 0) {
        await executeClaimGeneration(activeProject.lockedRepository, targets, {
          forceRegenerate: forceRegenerateProjectsRef.current.has(
            activeProject.id
          ),
          projectId: activeProject.id,
        });
        return;
      }
    }
    await executeImport(activeProject.lockedRepository, {
      ...options,
      projectId: activeProject.id,
    });
  };

  const handleConfirmRollback = async () => {
    markMutated();
    analysisAbortRef.current?.abort();
    const targetStep = state.pendingRollback?.targetStep;
    const shouldAutoAnalyze = Boolean(state.pendingRollback?.autoStartReanalysis);
    const locked = activeProject?.lockedRepository ?? null;
    const projectId = activeProject?.id;
    if (!targetStep || targetStep === 4) return;

    const rollbackProgressLabel =
      targetStep === 1
        ? "Step 1부터 다시 분석할 수 있도록 기존 Step 2~4 작업 내용을 초기화하는 중..."
        : targetStep === 2
          ? "Step 2부터 다시 정리할 수 있도록 기존 사실·AI 제안·내보내기를 초기화하는 중..."
          : "Step 3부터 다시 검토할 수 있도록 기존 최종 결과물·내보내기를 초기화하는 중...";

    let syncErr: string | undefined;
    let explicitWatermarkIso: string | null = null;
    if (locked) {
      setPendingMutation({
        kind: "rollback:confirm",
        label: rollbackProgressLabel,
      });
      try {
        if (adapter.rewindPipeline) {
          const rewindRes = await adapter.rewindPipeline({
            repoId: locked.repoId,
            targetStep,
            reason: `User rewound pipeline to Step ${targetStep}`,
          });
          if (!rewindRes.ok) {
            dispatch({ type: "CANCEL_ROLLBACK" });
            dispatch({
              type: "SET_BANNER",
              notice: {
                tone: "danger",
                message:
                  rewindRes.error ??
                  `Step ${targetStep}로 되돌리는 중 서버 초기화에 실패했습니다. 다시 시도해 주세요.`,
              },
            });
            return;
          }
          explicitWatermarkIso = rewindRes.rewindTimestamp ?? null;
        }

        if ((targetStep === 1 || targetStep === 2) && projectId) {
          forceRegenerateProjectsRef.current.add(projectId);
        }

        if (adapter.syncPipelineState) {
          const syncRes = await adapter.syncPipelineState({
            repoId: locked.repoId,
            step: targetStep,
            forceRegenerate: targetStep <= 2,
            watermarkAction:
              targetStep <= 2 ? "snapshot_all" : "snapshot_exports",
            explicitWatermarkIso,
            activeRepoId: locked.repoId,
          });
          if (!syncRes.ok) {
            syncErr = syncRes.error;
          }
        }

        dispatch({ type: "CONFIRM_ROLLBACK" });
        if (syncErr) {
          dispatch({
            type: "SET_BANNER",
            notice: {
              tone: "warning",
              message: `현재 화면은 Step ${targetStep}로 되돌렸으나 새로고침 복원 상태 저장에 실패했습니다 (${syncErr}).`,
            },
          });
        }

        // When rewinding to Step 2 in Hosted/Live mode, refresh WorkEvents from server so Step 3 exclusions/edits are in sync.
        if (targetStep === 2 && mode !== "demo" && adapter.refreshWorkEventsSafe) {
          setPendingMutation({
            kind: "rollback:confirm",
            label: "작업 단위 목록을 최신 서버 상태로 불러오는 중...",
          });
          const refRes = await adapter.refreshWorkEventsSafe(locked.repoId);
          if (refRes.ok && refRes.workEvents) {
            dispatch({
              type: "SET_WORK_EVENTS",
              projectId,
              workEvents: refRes.workEvents,
              clearSelection: true,
            });
          }
        }
      } finally {
        setPendingMutation(null);
      }
    } else {
      dispatch({ type: "CONFIRM_ROLLBACK" });
    }

    if (targetStep === 1 && shouldAutoAnalyze && locked) {
      await executeImport(locked, { projectId });
    }
  };

  // =========================================================================
  // Step 2: Work Event Curation (Notion Event Inbox: Keep/Edit/Split/Merge/Dissolve/Exclude)
  // =========================================================================
  const handleConfirmWorkEvents = async (
    events: WorkEventSummaryItem[],
    options?: { confirmAll?: boolean }
  ) => {
    markMutated();
    if (events.length === 0) return;
    const targetProjectId = activeProject?.id;
    const isSingle = events.length === 1 && !options?.confirmAll;
    const kind = options?.confirmAll ? "events:confirm-all" : "events:confirm";
    setPendingMutation({
      kind,
      targetId: isSingle ? events[0].event_id : undefined,
      label: isSingle
        ? "작업 단위를 확정하는 중..."
        : `작업 단위 ${events.length}건 확정 처리 중...`,
      completed: 0,
      total: events.length,
    });
    try {
      const res = await adapter.confirmWorkEvents(events, {
        onProgress: (completed, total) => {
          setPendingMutation((prev) =>
            prev
              ? {
                  ...prev,
                  completed,
                  total,
                  label:
                    total > 1
                      ? `작업 단위 ${total}건 확정 처리 중 (${completed}/${total})...`
                      : "작업 단위를 확정하는 중...",
                }
              : prev
          );
        },
      });
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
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
      setPendingMutation(null);
    }
  };

  const handleExcludeWorkEvents = async (events: WorkEventSummaryItem[]) => {
    markMutated();
    if (events.length === 0) return;
    const targetProjectId = activeProject?.id;
    const isSingle = events.length === 1;
    setPendingMutation({
      kind: "events:exclude",
      targetId: isSingle ? events[0].event_id : undefined,
      label: isSingle
        ? "작업 단위를 제외 처리하는 중..."
        : `작업 단위 ${events.length}건 제외 처리 중 (0/${events.length})...`,
      completed: 0,
      total: events.length,
    });
    try {
      const res = await adapter.excludeWorkEvents(events, {
        onProgress: (completed, total) => {
          setPendingMutation((prev) =>
            prev
              ? {
                  ...prev,
                  completed,
                  total,
                  label:
                    total > 1
                      ? `작업 단위 제외 처리 중 (${completed}/${total})...`
                      : "작업 단위를 제외 처리하는 중...",
                }
              : prev
          );
        },
      });
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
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
      setPendingMutation(null);
    }
  };

  const handleRestoreWorkEvents = async (events: WorkEventSummaryItem[]) => {
    markMutated();
    if (events.length === 0) return;
    const targetProjectId = activeProject?.id;
    const isSingle = events.length === 1;
    setPendingMutation({
      kind: "events:restore",
      targetId: isSingle ? events[0].event_id : undefined,
      label: isSingle
        ? "제외된 작업 단위를 복원하는 중..."
        : `작업 단위 ${events.length}건 복원 처리 중 (0/${events.length})...`,
      completed: 0,
      total: events.length,
    });
    try {
      const res = await adapter.restoreWorkEvents(events, {
        onProgress: (completed, total) => {
          setPendingMutation((prev) =>
            prev
              ? {
                  ...prev,
                  completed,
                  total,
                  label:
                    total > 1
                      ? `작업 단위 복원 처리 중 (${completed}/${total})...`
                      : "제외된 작업 단위를 복원하는 중...",
                }
              : prev
          );
        },
      });
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: res.ok
            ? {
                tone: "success",
                message: `제외되었던 작업 단위 ${events.length}건을 검토 대기 상태로 복원했습니다.`,
              }
            : {
                tone: "warning",
                message: res.error ?? "일부 작업 단위 복원에 실패했습니다.",
              },
        });
      } else if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "작업 단위 복원에 실패했습니다.",
          },
        });
      }
    } finally {
      setPendingMutation(null);
    }
  };

  const handleEditWorkEvent = async (input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }): Promise<{
    ok: boolean;
    detail?: WorkEventDetailResponse;
    error?: string;
  }> => {
    markMutated();
    const targetProjectId = activeProject?.id;
    setPendingMutation({
      kind: "events:edit",
      targetId: input.event.event_id,
      label: "작업 단위 수정 내용을 저장하는 중...",
    });
    try {
      const res = await adapter.editWorkEvent(input);
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          bannerNotice: res.ok
            ? {
                tone: "success",
                message: "작업 단위 제목 및 요약을 수정했습니다.",
              }
            : {
                tone: "danger",
                message: res.error ?? "작업 단위 수정에 실패했습니다.",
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
      return { ok: res.ok, detail: res.detail, error: res.error };
    } finally {
      setPendingMutation(null);
    }
  };

  const handleMergeWorkEvents = async (input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
    revokeCannotLinkConstraintIds?: string[];
  }): Promise<{
    ok: boolean;
    error?: string;
    cannotLinkConflicts?: CannotLinkConflictItem[];
  }> => {
    markMutated();
    const targetProjectId = activeProject?.id;
    setPendingMutation({
      kind: "events:merge",
      label: input.revokeCannotLinkConstraintIds?.length
        ? `분리 제약을 해제하고 ${input.members.length}개 작업을 병합하는 중...`
        : `${input.members.length}개 작업을 하나로 병합(USER_COMPOSITE)하는 중...`,
    });
    try {
      const res = await adapter.mergeWorkEvents(input);
      if (res.ok && res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: {
            tone: "success",
            message: input.revokeCannotLinkConstraintIds?.length
              ? `분리 제약(CANNOT_LINK)을 해제하고 ${input.members.length}개의 작업을 '${input.title}' 통합 작업(USER_COMPOSITE)으로 병합했습니다.`
              : `${input.members.length}개의 작업을 '${input.title}' 통합 작업(USER_COMPOSITE)으로 병합했습니다. 구성 PR/커밋 근거가 모두 보존됩니다.`,
          },
        });
        return { ok: true };
      }
      const errMsg = res.error ?? "작업 병합(USER_COMPOSITE)에 실패했습니다.";
      const hasCannotLinkConflicts = Boolean(
        res.cannotLinkConflicts && res.cannotLinkConflicts.length > 0
      );
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          bannerNotice: hasCannotLinkConflicts
            ? null
            : { tone: "danger", message: errMsg },
        });
      } else if (!hasCannotLinkConflicts) {
        dispatch({
          type: "SET_BANNER",
          notice: { tone: "danger", message: errMsg },
        });
      }
      return {
        ok: false,
        error: errMsg,
        cannotLinkConflicts: res.cannotLinkConflicts,
      };
    } finally {
      setPendingMutation(null);
    }
  };

  const handleDissolveWorkEvent = async (
    event: WorkEventSummaryItem
  ): Promise<{ ok: boolean; error?: string }> => {
    markMutated();
    const targetProjectId = activeProject?.id;
    setPendingMutation({
      kind: "events:dissolve",
      targetId: event.event_id,
      label: "병합된 작업을 해제하고 원래 작업 단위로 복원하는 중...",
    });
    try {
      const res = await adapter.dissolveWorkEvent({ event });
      if (res.ok && res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: {
            tone: "info",
            message:
              "통합 작업(USER_COMPOSITE)을 해체하고 구성 PR/커밋을 원래 개별 작업 단위로 복원했습니다.",
          },
        });
        return { ok: true };
      }
      const errMsg = res.error ?? "통합 작업 해체에 실패했습니다.";
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          bannerNotice: { tone: "danger", message: errMsg },
        });
      } else {
        dispatch({
          type: "SET_BANNER",
          notice: { tone: "danger", message: errMsg },
        });
      }
      return { ok: false, error: errMsg };
    } finally {
      setPendingMutation(null);
    }
  };

  const handleSplitWorkEvent = async (input: {
    event: WorkEventSummaryItem;
    partitions: SplitPartitionInput[];
    reason?: string;
  }): Promise<{ ok: boolean; error?: string }> => {
    markMutated();
    const targetProjectId = activeProject?.id;
    setPendingMutation({
      kind: "events:split",
      targetId: input.event.event_id,
      label: `작업 단위를 ${input.partitions.length}개 범위로 분할하는 중...`,
    });
    try {
      const res = await adapter.splitWorkEvent(input);
      if (res.ok && res.workEvents) {
        const segmentLabel =
          input.event.anchor_mode === "DIRECT_COMMIT"
            ? "커밋 범위"
            : "세그먼트(PR_SEGMENT)";
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: {
            tone: "success",
            message: `작업 단위를 ${input.partitions.length}개 ${segmentLabel}로 분할했습니다.`,
          },
        });
        return { ok: true };
      }
      const errMsg = res.error ?? "작업 분할에 실패했습니다.";
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          bannerNotice: { tone: "danger", message: errMsg },
        });
      } else {
        dispatch({
          type: "SET_BANNER",
          notice: { tone: "danger", message: errMsg },
        });
      }
      return { ok: false, error: errMsg };
    } finally {
      setPendingMutation(null);
    }
  };

  const handleUnsplitWorkEvent = async (
    event: WorkEventSummaryItem
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!adapter.unsplitWorkEvent) {
      return { ok: false, error: "분할 취소 기능이 지원되지 않습니다." };
    }
    markMutated();
    const targetProjectId = activeProject?.id;
    setPendingMutation({
      kind: "events:unsplit",
      targetId: event.event_id,
      label: "분할을 취소하고 원본 작업 단위로 복원하는 중...",
    });
    try {
      const res = await adapter.unsplitWorkEvent({ event });
      if (res.ok && res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          clearSelection: true,
          bannerNotice: {
            tone: "success",
            message:
              "분할을 취소하고 원본 작업 단위로 복원했습니다. 이제 원하는 기준으로 다시 분할하거나 그대로 확정할 수 있습니다.",
          },
        });
        return { ok: true };
      }
      const errMsg = res.error ?? "분할 취소에 실패했습니다.";
      if (res.workEvents) {
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          bannerNotice: { tone: "warning", message: errMsg },
        });
      } else {
        dispatch({
          type: "SET_BANNER",
          notice: { tone: "warning", message: errMsg },
        });
      }
      return { ok: false, error: errMsg };
    } finally {
      setPendingMutation(null);
    }
  };

  const handleRefreshWorkEvents = async () => {
    if (!activeProject?.lockedRepository) return;
    const targetProjectId = activeProject.id;
    setPendingMutation({
      kind: "events:refresh",
      label: "최신 작업 단위 목록을 서버에서 불러오는 중...",
    });
    try {
      if (adapter.refreshWorkEventsSafe) {
        const res = await adapter.refreshWorkEventsSafe(
          activeProject.lockedRepository.repoId
        );
        if (!res.ok || !res.workEvents) {
          dispatch({
            type: "SET_BANNER",
            notice: {
              tone: "danger",
              message: res.error ?? "작업 단위 목록을 새로고침하지 못했습니다.",
            },
          });
          return;
        }
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents: res.workEvents,
          bannerNotice: {
            tone: "info",
            message: `작업 단위 ${res.workEvents.length}건을 최신 상태로 불러왔습니다.`,
          },
        });
      } else {
        const workEvents = await adapter.refreshWorkEvents(
          activeProject.lockedRepository.repoId
        );
        dispatch({
          type: "SET_WORK_EVENTS",
          projectId: targetProjectId,
          workEvents,
          bannerNotice: {
            tone: "info",
            message: `작업 단위 ${workEvents.length}건을 최신 상태로 불러왔습니다.`,
          },
        });
      }
    } finally {
      setPendingMutation(null);
    }
  };

  const handleProceedToClaimGeneration = async (
    confirmedEvents: WorkEventSummaryItem[]
  ) => {
    markMutated();
    if (!activeProject?.lockedRepository || confirmedEvents.length === 0) return;
    const forceRegenerate = forceRegenerateProjectsRef.current.has(
      activeProject.id
    );
    await executeClaimGeneration(
      activeProject.lockedRepository,
      confirmedEvents,
      { forceRegenerate, projectId: activeProject.id }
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

    const targetProjectId = activeProject.id;
    analysisAbortRef.current?.abort();
    const controller = new AbortController();
    analysisAbortRef.current = controller;

    setGeneratingMissing(true);
    setGeneratingMissingLabel(
      `미생성 항목 ${targetEvents.length}건 AI 문장 생성 중...`
    );
    try {
      const res = await adapter.generateClaimsForEvents({
        repository: activeProject.lockedRepository,
        events: targetEvents,
        llm: state.llm,
        forceRegenerate: true,
        signal: controller.signal,
        onProgress: (patch) => {
          if (controller.signal.aborted) return;
          if (patch.currentMessage) {
            setGeneratingMissingLabel(patch.currentMessage);
          }
        },
      });
      if (controller.signal.aborted) return;
      if (res.proposals.length > 0) {
        dispatch({
          type: "MERGE_GENERATED_PROPOSALS",
          projectId: targetProjectId,
          proposals: res.proposals,
          phase:
            res.phase === "partial" || res.phase === "partial_with_limit"
              ? res.phase
              : "succeeded",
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
    } catch (err) {
      if (controller.signal.aborted) return;
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message:
            err instanceof Error
              ? err.message
              : "미생성 항목의 AI 문장 생성에 실패했습니다.",
        },
      });
    } finally {
      setGeneratingMissing(false);
      setGeneratingMissingLabel(null);
    }
  };

  const syncInvalidatedClaimForEvent = async (
    eventId: string,
    projectId: string | undefined
  ) => {
    if (!adapter.refreshProposalForEvent) return;
    const targetProposal = activeProject?.proposals.find(
      (p) => p.eventId === eventId && p.claimId
    );
    if (!targetProposal) return;
    const refreshed = await adapter.refreshProposalForEvent(targetProposal);
    if (refreshed.ok && refreshed.patch) {
      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        projectId,
        updates: [refreshed.patch],
        bannerNotice: {
          tone: "warning",
          message:
            "핵심 사실(Fact) 변경으로 연결된 성과 문장이 재검증 필요(STALE) 상태로 전환되었습니다. 문구를 수정하거나 'AI 재생성'으로 다시 검증해 주세요.",
        },
      });
    }
  };

  const handleOpenFacts = async (proposal: ProposalItem) => {
    const reqId = ++factReqIdRef.current;
    setFactDrawer({
      open: true,
      proposal,
      facts: [],
      loading: true,
      error: null,
    });
    try {
      const res = await adapter.listEventFacts(proposal.eventId);
      if (factReqIdRef.current !== reqId) return;
      setFactDrawer({
        open: true,
        proposal,
        facts: res.facts,
        loading: false,
        error: res.ok ? null : (res.error ?? "사실 목록을 불러오지 못했습니다."),
      });
    } catch (err) {
      if (factReqIdRef.current !== reqId) return;
      setFactDrawer({
        open: true,
        proposal,
        facts: [],
        loading: false,
        error:
          err instanceof Error
            ? err.message
            : "사실 목록을 불러오지 못했습니다.",
      });
    }
  };

  const handleExtractFacts = async (eventId: string) => {
    const reqId = ++factReqIdRef.current;
    const hadExistingFacts =
      factDrawer.proposal?.eventId === eventId && factDrawer.facts.length > 0;
    setFactDrawer((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const res = await adapter.extractEventFacts(eventId);
      if (factReqIdRef.current !== reqId) return;
      if (res.ok) {
        // When drawer was empty, use newly extracted facts directly (1 RTT);
        // otherwise re-fetch full list to preserve pre-existing user-edited/rejected facts.
        let authoritativeFacts = res.facts;
        if (hadExistingFacts || res.facts.length === 0) {
          const fullList = await adapter.listEventFacts(eventId);
          if (factReqIdRef.current !== reqId) return;
          authoritativeFacts = fullList.ok ? fullList.facts : res.facts;
        }
        setFactDrawer((prev) => ({
          ...prev,
          facts: authoritativeFacts,
          loading: false,
          error: null,
        }));
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "success",
            message: `핵심 사실(Fact) ${res.facts.length}건을 추출했습니다.`,
          },
        });
      } else {
        setFactDrawer((prev) => ({
          ...prev,
          loading: false,
          error: res.error ?? "사실 추출에 실패했습니다.",
        }));
      }
    } catch (err) {
      if (factReqIdRef.current !== reqId) return;
      setFactDrawer((prev) => ({
        ...prev,
        loading: false,
        error:
          err instanceof Error ? err.message : "사실 추출에 실패했습니다.",
      }));
    }
  };

  const handleApproveFact = async (fact: FactSummaryItem) => {
    const res = await adapter.approveFact({ fact });
    if (res.ok && res.fact) {
      setFactDrawer((prev) =>
        prev.proposal?.eventId === fact.event_id
          ? {
              ...prev,
              facts: prev.facts.map((f) =>
                f.fact_id === fact.fact_id ? res.fact! : f
              ),
              error: null,
            }
          : prev
      );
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
  }): Promise<{ ok: boolean; error?: string }> => {
    const targetProjectId = activeProject?.id;
    const res = await adapter.editFact(input);
    if (res.ok && res.fact) {
      setFactDrawer((prev) =>
        prev.proposal?.eventId === input.fact.event_id
          ? {
              ...prev,
              // ER-012 rotates fact_id on PATCH /v1/facts/{id}, so match against the edited source fact_id!
              facts: prev.facts.map((f) =>
                f.fact_id === input.fact.fact_id ? res.fact! : f
              ),
              error: null,
            }
          : prev
      );
      if (
        (res.invalidatedClaimsCount ?? 0) > 0 ||
        (res.invalidatedClaimAtomsCount ?? 0) > 0
      ) {
        await syncInvalidatedClaimForEvent(input.fact.event_id, targetProjectId);
      }
      return { ok: true };
    }
    const errMsg = res.error ?? "사실 수정에 실패했습니다.";
    setFactDrawer((prev) => ({
      ...prev,
      error: errMsg,
    }));
    return { ok: false, error: errMsg };
  };

  const handleRejectFact = async (fact: FactSummaryItem, reason: string) => {
    const targetProjectId = activeProject?.id;
    const res = await adapter.rejectFact({ fact, reason });
    if (res.ok && res.fact) {
      setFactDrawer((prev) =>
        prev.proposal?.eventId === fact.event_id
          ? {
              ...prev,
              facts: prev.facts.map((f) =>
                f.fact_id === fact.fact_id ? res.fact! : f
              ),
              error: null,
            }
          : prev
      );
      if (
        (res.invalidatedClaimsCount ?? 0) > 0 ||
        (res.invalidatedClaimAtomsCount ?? 0) > 0
      ) {
        await syncInvalidatedClaimForEvent(fact.event_id, targetProjectId);
      }
    } else {
      setFactDrawer((prev) => ({
        ...prev,
        error: res.error ?? "사실 거절에 실패했습니다.",
      }));
    }
  };

  const handleReopenFact = async (fact: FactSummaryItem) => {
    if (!adapter.reopenFact) {
      setFactDrawer((prev) => ({
        ...prev,
        error: "사실 복원 기능이 지원되지 않습니다.",
      }));
      return;
    }
    const res = await adapter.reopenFact({
      fact,
      reason: "USER_REOPENED_IN_FACT_REVIEW",
    });
    if (res.ok && res.fact) {
      setFactDrawer((prev) =>
        prev.proposal?.eventId === fact.event_id
          ? {
              ...prev,
              facts: prev.facts.map((f) =>
                f.fact_id === fact.fact_id ? res.fact! : f
              ),
              error: null,
            }
          : prev
      );
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "success",
          message:
            res.fact.status === "SUPPORTED"
              ? "거절되었던 사실을 원문 지지(SUPPORTED) 상태로 복원했습니다. 연결된 성과 문장은 '수정 → 저장' 또는 'AI 재생성'으로 다시 검증할 수 있습니다."
              : "거절되었던 사실을 복원했습니다. 필요 시 '확인' 후 성과 문장을 다시 검증해 주세요.",
        },
      });
    } else {
      setFactDrawer((prev) => ({
        ...prev,
        error: res.error ?? "거절된 사실 복원에 실패했습니다.",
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

    setPendingMutation({
      kind: "proposals:confirm",
      targetId: proposalId,
      label: "선택한 성과 문장을 컨펌하는 중...",
    });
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
      setPendingMutation(null);
    }
  };

  const handleConfirmAllVerified = async () => {
    markMutated();
    if (!activeProject) return;
    // CLAIM-09: 1-click "원문 검증됨 모두 컨펌" strictly approves SOURCE_VERIFIED items only;
    // USER_CONFIRMED / MIXED items require explicit acknowledgment via individual or checkbox confirm.
    const eligible = activeProject.proposals.filter(
      (p) =>
        p.status === "pending" &&
        isProposalConfirmable(p) &&
        p.verification === "SOURCE_VERIFIED"
    );
    const skippedUserConfirmed = activeProject.proposals.filter(
      (p) =>
        p.status === "pending" &&
        isProposalConfirmable(p) &&
        p.verification !== "SOURCE_VERIFIED"
    ).length;
    const skippedBlocked = activeProject.proposals.filter(
      (p) =>
        p.status === "pending" &&
        isProposalGenerated(p) &&
        !isProposalConfirmable(p)
    ).length;
    const skippedUngenerated = activeProject.proposals.filter(
      (p) => p.status === "pending" && !isProposalGenerated(p)
    ).length;

    if (mode === "demo") {
      dispatch({ type: "CONFIRM_ALL_VERIFIED_PROPOSALS" });
      if (eligible.length > 0) {
        await adapter.confirmProposals(eligible, { acknowledgeUserConfirmed: false });
      }
      return;
    }

    if (eligible.length === 0) {
      dispatch({ type: "CONFIRM_ALL_VERIFIED_PROPOSALS" });
      return;
    }

    setPendingMutation({
      kind: "proposals:confirm-all",
      label: `원문 검증 ${eligible.length}건 일괄 컨펌 중 (0/${eligible.length})...`,
      completed: 0,
      total: eligible.length,
    });
    try {
      const res = await adapter.confirmProposals(eligible, {
        acknowledgeUserConfirmed: false,
        onProgress: (completed, total) => {
          setPendingMutation((prev) =>
            prev
              ? {
                  ...prev,
                  completed,
                  total,
                  label: `원문 검증 ${total}건 일괄 컨펌 중 (${completed}/${total})...`,
                }
              : prev
          );
        },
      });
      const updated = res.updatedItems ?? [];
      const failedCount = res.failedItems?.length ?? 0;
      const hasError = !res.ok || failedCount > 0;
      const skipNotes: string[] = [];
      if (skippedUngenerated > 0) skipNotes.push(`AI 미생성 ${skippedUngenerated}건 제외`);
      if (skippedUserConfirmed > 0) {
        skipNotes.push(`사용자 확인(USER_CONFIRMED) ${skippedUserConfirmed}건 별도 승인 필요`);
      }
      if (skippedBlocked > 0) {
        skipNotes.push(`근거 미확인·만료 ${skippedBlocked}건 확인 필요`);
      }
      const notice = hasError
        ? {
            tone: (updated.length > 0 ? "warning" : "danger") as
              | "warning"
              | "danger",
            message:
              updated.length > 0
                ? `${updated.length}건 컨펌 완료 · ${failedCount || eligible.length - updated.length}건 실패 (${res.error ?? "서버 확인 필요"})`
                : res.error ?? "일괄 컨펌에 실패했습니다.",
          }
        : {
            tone: (skipNotes.length > 0 ? "warning" : "success") as
              | "warning"
              | "success",
            message:
              skipNotes.length > 0
                ? `원문 검증 ${updated.length}건 일괄 컨펌 완료 · ${skipNotes.join(", ")}.`
                : `원문 검증된 ${updated.length}건을 한 번에 컨펌했습니다.`,
          };

      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        updates: updated,
        clearSelectionIds: updated.map((u) => u.proposalId),
        bannerNotice: notice,
      });
    } finally {
      setPendingMutation(null);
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
      (p) => p.status === "pending" && isProposalConfirmable(p)
    );
    const blockedUnsupportedCount = selectedTargets.filter(
      (p) =>
        p.status === "pending" &&
        isProposalGenerated(p) &&
        !isProposalConfirmable(p)
    ).length;
    const blockedUngeneratedCount = selectedTargets.filter(
      (p) => p.status === "pending" && !isProposalGenerated(p)
    ).length;
    const blockedCount = blockedUnsupportedCount + blockedUngeneratedCount;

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

    setPendingMutation({
      kind: "proposals:confirm",
      label: `선택한 ${eligibleTargets.length}건 일괄 컨펌 중 (0/${eligibleTargets.length})...`,
      completed: 0,
      total: eligibleTargets.length,
    });
    try {
      const res = await adapter.confirmProposals(eligibleTargets, {
        onProgress: (completed, total) => {
          setPendingMutation((prev) =>
            prev
              ? {
                  ...prev,
                  completed,
                  total,
                  label: `선택한 ${total}건 일괄 컨펌 중 (${completed}/${total})...`,
                }
              : prev
          );
        },
      });
      const updated = res.updatedItems ?? [];
      const failedCount = res.failedItems?.length ?? 0;
      const hasError = !res.ok || failedCount > 0;
      const blockedDetail = [
        blockedUngeneratedCount > 0 ? `AI 미생성 ${blockedUngeneratedCount}건` : null,
        blockedUnsupportedCount > 0 ? `근거 미확인·재검증 필요 ${blockedUnsupportedCount}건` : null,
      ]
        .filter(Boolean)
        .join(", ");
      const notice = hasError
        ? {
            tone: (updated.length > 0 ? "warning" : "danger") as
              | "warning"
              | "danger",
            message:
              updated.length > 0
                ? `${updated.length}건 일괄 컨펌 완료 · ${failedCount || eligibleTargets.length - updated.length}건 실패 (${res.error ?? "서버 오류"})`
                : res.error ?? "선택 항목 일괄 컨펌에 실패했습니다.",
          }
        : blockedCount > 0
          ? {
              tone: "warning" as const,
              code: "BULK_CONFIRM_PARTIAL_BLOCKED",
              message: `${updated.length}건 일괄 컨펌 완료 · ${blockedDetail}은 과장 방지 정책에 따라 제외되었습니다.`,
            }
          : {
              tone: "success" as const,
              message: `선택한 ${updated.length}건의 AI 제안을 일괄 컨펌했습니다.`,
            };

      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        updates: updated,
        clearSelectionIds: hasError
          ? updated.map((u) => u.proposalId)
          : activeProject.selectedProposalIds,
        bannerNotice: notice,
      });
    } finally {
      setPendingMutation(null);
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

    setPendingMutation({
      kind: "proposals:exclude",
      targetId: proposalId,
      label: "성과 문장을 제외 처리하는 중...",
    });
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
      setPendingMutation(null);
    }
  };

  const handleBulkExclude = async () => {
    markMutated();
    if (!activeProject) return;
    const selectedSet = new Set(activeProject.selectedProposalIds);
    const targets = activeProject.proposals.filter(
      (p) => selectedSet.has(p.id) && p.status !== "excluded"
    );
    if (targets.length === 0) return;

    if (mode === "demo") {
      dispatch({ type: "BULK_EXCLUDE_SELECTED" });
      await adapter.excludeProposals(targets);
      return;
    }

    setPendingMutation({
      kind: "proposals:exclude",
      label: `선택한 ${targets.length}건 제외 처리 중 (0/${targets.length})...`,
      completed: 0,
      total: targets.length,
    });
    try {
      const res = await adapter.excludeProposals(targets, {
        onProgress: (completed, total) => {
          setPendingMutation((prev) =>
            prev
              ? {
                  ...prev,
                  completed,
                  total,
                  label: `선택한 ${total}건 제외 처리 중 (${completed}/${total})...`,
                }
              : prev
          );
        },
      });
      const updated = res.updatedItems ?? [];
      const failedCount = res.failedItems?.length ?? 0;
      const hasError = !res.ok || failedCount > 0;
      dispatch({
        type: "APPLY_SERVER_PROPOSAL_UPDATES",
        updates: updated,
        clearSelectionIds: hasError
          ? updated.map((u) => u.proposalId)
          : activeProject.selectedProposalIds,
        bannerNotice: !hasError
          ? {
              tone: "info",
              message: `선택한 ${updated.length}건을 제외 상태로 전환했습니다. (원본은 보존되며 언제든 복원할 수 있습니다.)`,
            }
          : {
              tone: updated.length > 0 ? "warning" : "danger",
              message:
                updated.length > 0
                  ? `${updated.length}건 제외 완료 · ${failedCount || targets.length - updated.length}건 실패 (${res.error ?? "서버 오류"})`
                  : res.error ?? "일괄 제외 처리에 실패했습니다.",
            },
      });
    } finally {
      setPendingMutation(null);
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

    setPendingMutation({
      kind: "proposals:restore",
      targetId: proposalId,
      label: "제외된 항목을 검토 대기 상태로 복원하는 중...",
    });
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
            approvable: res.updated?.approvable,
            status: "pending",
          },
        ],
        bannerNotice: {
          tone: "info",
          message: "제외되었던 항목을 검토 대기 상태로 복원했습니다.",
        },
      });
    } finally {
      setPendingMutation(null);
    }
  };

  const handleEditProposal = async (
    proposalId: string,
    nextText: string
  ): Promise<{ ok: boolean; error?: string }> => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target) return { ok: false, error: "대상 항목을 찾을 수 없습니다." };
    const trimmed = nextText.trim();
    if (!trimmed) return { ok: false, error: "수정할 문장이 비어 있습니다." };
    const wasConfirmable = isProposalConfirmable(target);
    const wasVerified = wasConfirmable && target.verification === "SOURCE_VERIFIED";
    // Avoid no-op PATCH /v1/claims/{id} on already-confirmable claims,
    // while allowing same-text save on blocked/stale claims to re-run validation in place.
    if (trimmed === target.claimText.trim() && target.claimId !== null && wasConfirmable) {
      return { ok: true };
    }
    const shouldReApprove = target.status === "confirmed";
    setPendingMutation({
      kind: "proposals:edit",
      targetId: proposalId,
      label: shouldReApprove
        ? "수정한 문장의 근거를 재검증하고 재승인하는 중..."
        : "수정한 문장을 저장하고 원문 근거를 재검증하는 중...",
    });
    try {
      const res = await adapter.editProposal(target, trimmed, {
        reApproveIfConfirmed: shouldReApprove,
      });
      if (!res.ok) {
        const errMsg = res.error ?? "문장 수정에 실패했습니다.";
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: errMsg,
          },
        });
        return { ok: false, error: errMsg };
      }
      dispatch({
        type: "EDIT_PROPOSAL_TEXT",
        proposalId,
        claimText: trimmed,
        claimId: res.claimId,
        claimVersion: res.claimVersion,
        supportGraphEpoch: res.supportGraphEpoch,
        verification: res.verification,
        atoms: res.atoms,
        approvable: res.approvable,
      });
      if (res.reApproved) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "success",
            message: "수정한 문장이 근거 재검증 및 재승인되어 바로 내보낼 수 있습니다.",
          },
        });
      } else if (res.approvable === false) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "warning",
            message:
              "수정된 문장에 아직 원문 근거로 확인되지 않는 표현이 남아 있습니다. 빨간 항목을 다듬거나 'AI 재생성'을 시도해 주세요.",
          },
        });
      } else if (!wasConfirmable) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "success",
            message:
              res.verification === "SOURCE_VERIFIED" && !wasVerified
                ? "수정된 문장이 원문 근거 검증을 통과해 '원문 검증' 탭으로 이동했습니다. 바로 컨펌할 수 있습니다."
                : "수정된 문장의 근거 재검증을 통과했습니다. 이제 컨펌할 수 있습니다.",
          },
        });
      }
      return { ok: true };
    } finally {
      setPendingMutation(null);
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
    if (!lastSnapshot.text.trim()) {
      dispatch({ type: "UNDO_PROPOSAL_EDIT", proposalId });
      return;
    }
    const shouldReApprove = target.status === "confirmed";
    setPendingMutation({
      kind: "proposals:undo",
      targetId: proposalId,
      label: "이전 성과 문장으로 되돌리고 근거를 재검증하는 중...",
    });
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
        approvable: res.approvable,
      });
    } finally {
      setPendingMutation(null);
    }
  };

  const handleRegenerateProposal = async (proposalId: string) => {
    markMutated();
    const targetProjectId = activeProject?.id;
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    const locked = activeProject?.lockedRepository;
    if (!target || !locked) return;

    if (mode === "hosted" && !state.llm.configured) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "warning",
          message:
            "LLM API 키가 연결되어 있지 않습니다. 우측 상단 'AI 키 연결'에서 키를 설정한 뒤 다시 시도해 주세요.",
        },
      });
      return;
    }

    dispatch({
      type: "SET_PROPOSAL_REGENERATING",
      projectId: targetProjectId,
      proposalId,
      regenerating: true,
    });
    try {
      const res = await adapter.regenerateProposal(target, locked);
      if (!res.ok || !res.updated) {
        dispatch({
          type: "SET_PROPOSAL_REGENERATING",
          projectId: targetProjectId,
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
        projectId: targetProjectId,
        proposalId,
        updated: res.updated,
      });
    } catch (err) {
      dispatch({
        type: "SET_PROPOSAL_REGENERATING",
        projectId: targetProjectId,
        proposalId,
        regenerating: false,
      });
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message:
            err instanceof Error
              ? err.message
              : "AI 재생성 중 오류가 발생했습니다.",
        },
      });
    }
  };

  const handleBulkRegenerateProposals = async (proposalIds: string[]) => {
    markMutated();
    const targetProjectId = activeProject?.id;
    const locked = activeProject?.lockedRepository;
    if (!activeProject || !locked || proposalIds.length === 0) return;

    if (mode === "hosted" && !state.llm.configured) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "warning",
          message:
            "LLM API 키가 연결되어 있지 않습니다. 우측 상단 'AI 키 연결'에서 키를 설정한 뒤 다시 시도해 주세요.",
        },
      });
      return;
    }

    const idSet = new Set(proposalIds);
    const targets = activeProject.proposals.filter(
      (p) => idSet.has(p.id) && p.status !== "excluded"
    );
    if (targets.length === 0) return;

    analysisAbortRef.current?.abort();
    const controller = new AbortController();
    analysisAbortRef.current = controller;

    const waitMs = (ms: number) =>
      new Promise<void>((resolve) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const timer = window.setTimeout(resolve, ms);
        controller.signal.addEventListener(
          "abort",
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });

    setBulkRegenerateState({ active: true, completed: 0, total: targets.length });
    let succeededCount = 0;
    let verifiedCount = 0;
    let stillNeedsReviewCount = 0;
    let failedCount = 0;
    let firstError: string | null = null;

    try {
      for (let idx = 0; idx < targets.length; idx += 1) {
        if (controller.signal.aborted) break;
        const target = targets[idx];
        if (mode === "hosted" && idx > 0) {
          await waitMs(350);
          if (controller.signal.aborted) break;
        }

        dispatch({
          type: "SET_PROPOSAL_REGENERATING",
          projectId: targetProjectId,
          proposalId: target.id,
          regenerating: true,
        });

        try {
          let res = await adapter.regenerateProposal(target, locked);
          const isRateLimited =
            !res.ok &&
            typeof res.error === "string" &&
            /(429|한도|RATE_LIMIT|QUOTA)/i.test(res.error);
          if (mode === "hosted" && isRateLimited && !controller.signal.aborted) {
            await waitMs(4000);
            if (!controller.signal.aborted) {
              res = await adapter.regenerateProposal(target, locked);
            }
          }

          if (controller.signal.aborted) {
            dispatch({
              type: "SET_PROPOSAL_REGENERATING",
              projectId: targetProjectId,
              proposalId: target.id,
              regenerating: false,
            });
            break;
          }

          if (res.ok && res.updated) {
            dispatch({
              type: "APPLY_REGENERATED_PROPOSAL",
              projectId: targetProjectId,
              proposalId: target.id,
              updated: res.updated,
            });
            succeededCount += 1;
            const nextVerif = res.updated.verification ?? target.verification;
            const nextApprovable = res.updated.approvable !== false;
            if (nextApprovable && nextVerif === "SOURCE_VERIFIED") {
              verifiedCount += 1;
            } else {
              stillNeedsReviewCount += 1;
            }
          } else {
            dispatch({
              type: "SET_PROPOSAL_REGENERATING",
              projectId: targetProjectId,
              proposalId: target.id,
              regenerating: false,
            });
            failedCount += 1;
            if (!firstError) {
              firstError = res.error ?? "AI 재생성에 실패했습니다.";
            }
          }
        } catch (err) {
          dispatch({
            type: "SET_PROPOSAL_REGENERATING",
            projectId: targetProjectId,
            proposalId: target.id,
            regenerating: false,
          });
          failedCount += 1;
          if (!firstError) {
            firstError =
              err instanceof Error
                ? err.message
                : "AI 재생성 중 오류가 발생했습니다.";
          }
        }

        setBulkRegenerateState({
          active: true,
          completed: idx + 1,
          total: targets.length,
        });
      }
    } finally {
      setBulkRegenerateState(null);
    }

    if (controller.signal.aborted) return;

    if (succeededCount > 0) {
      dispatch({ type: "CLEAR_PROPOSAL_SELECTION" });
    }

    if (failedCount === targets.length) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "danger",
          message: firstError ?? "선택한 항목의 AI 재생성에 실패했습니다.",
        },
      });
    } else if (failedCount === 0 && stillNeedsReviewCount === 0) {
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "success",
          message: `선택한 ${targets.length}건의 AI 재생성이 완료되었으며 모두 원문 검증을 통과했습니다.`,
        },
      });
    } else {
      const parts: string[] = [];
      if (verifiedCount > 0) parts.push(`원문 검증 통과 ${verifiedCount}건`);
      if (stillNeedsReviewCount > 0) {
        parts.push(`추가 확인 필요 ${stillNeedsReviewCount}건`);
      }
      if (failedCount > 0) parts.push(`실패 ${failedCount}건`);
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: failedCount > 0 ? "warning" : "info",
          message: `선택한 ${targets.length}건 일괄 AI 재생성 완료 (${parts.join(" · ")}).`,
        },
      });
    }
  };

  const handleOpenEvidence = async (proposal: ProposalItem) => {
    const reqId = ++evidenceReqIdRef.current;
    const targetProjectId = activeProject?.id;
    setEvidenceModal({
      open: true,
      proposal,
      eventEvidenceInput: null,
      evidence: null,
      loading: true,
    });
    try {
      const ev = await adapter.fetchEphemeralEvidence(proposal);
      if (evidenceReqIdRef.current !== reqId) return;
      setEvidenceModal({
        open: true,
        proposal,
        eventEvidenceInput: null,
        evidence: ev,
        loading: false,
      });
      if (
        ev.resolutionStatus === "REVISION_MISMATCH" ||
        ev.resolutionStatus === "DELETED" ||
        ev.resolutionStatus === "INVALID_LOCATOR"
      ) {
        await syncInvalidatedClaimForEvent(proposal.eventId, targetProjectId);
      }
    } catch (err) {
      if (evidenceReqIdRef.current !== reqId) return;
      setEvidenceModal({
        open: true,
        proposal,
        eventEvidenceInput: null,
        evidence: {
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
          checkedAt: new Date().toISOString(),
          excerptLines: [],
          notice:
            err instanceof Error
              ? err.message
              : "원문 근거를 조회하는 중 오류가 발생했습니다.",
          retryable: true,
        },
        loading: false,
      });
    }
  };

  const handleOpenEventEvidence = async (input: {
    contentUnitId: string;
    contentUnitIds?: string[];
    title: string;
    anchorRef?: string | null;
    sourceUrl?: string | null;
  }) => {
    const reqId = ++evidenceReqIdRef.current;
    setEvidenceModal({
      open: true,
      proposal: null,
      eventEvidenceInput: input,
      evidence: null,
      loading: true,
    });
    try {
      const ev = adapter.fetchContentUnitEvidence
        ? await adapter.fetchContentUnitEvidence(input)
        : {
            proposalId: `event_cu_${input.contentUnitId}`,
            proposalTitle: input.title,
            contentUnitId: input.contentUnitId,
            resolutionStatus: "UNAVAILABLE" as const,
            filePath: input.anchorRef ?? null,
            hunkHeader: null,
            lineRange: null,
            sourceUrl: input.sourceUrl ?? null,
            revisionHash: null,
            observedAt: null,
            checkedAt: new Date().toISOString(),
            excerptLines: [],
            notice:
              "현재 런타임에서 실시간 원문 조회가 지원되지 않습니다. GitHub 링크에서 직접 확인해 주세요.",
            retryable: false,
          };
      if (evidenceReqIdRef.current !== reqId) return;
      setEvidenceModal({
        open: true,
        proposal: null,
        eventEvidenceInput: input,
        evidence: ev,
        loading: false,
      });
    } catch (err) {
      if (evidenceReqIdRef.current !== reqId) return;
      setEvidenceModal({
        open: true,
        proposal: null,
        eventEvidenceInput: input,
        evidence: {
          proposalId: `event_cu_${input.contentUnitId}`,
          proposalTitle: input.title,
          contentUnitId: input.contentUnitId,
          resolutionStatus: "UNAVAILABLE",
          filePath: input.anchorRef ?? null,
          hunkHeader: null,
          lineRange: null,
          sourceUrl: input.sourceUrl ?? null,
          revisionHash: null,
          observedAt: null,
          checkedAt: new Date().toISOString(),
          excerptLines: [],
          notice:
            err instanceof Error
              ? err.message
              : "원문 근거를 조회하는 중 오류가 발생했습니다.",
          retryable: true,
        },
        loading: false,
      });
    }
  };

  // =========================================================================
  // Step 4 Export (Create, Live Re-download, Delete)
  // =========================================================================
  const handleExportFile = async (
    format: ExportFileFormat,
    requestedPolicy?: ExportPolicyMode
  ) => {
    markMutated();
    if (!activeProject) return;
    const policy =
      requestedPolicy ?? computeExportPolicyForProposals(activeProject.proposals);
    setPendingMutation({
      kind: "export:create",
      label: `${format} Zero-Quote 내보내기 파일을 생성하고 검증하는 중...`,
    });
    try {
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
    } finally {
      setPendingMutation(null);
    }
  };

  const handleDownloadExport = async (receipt: ExportReceipt) => {
    if (!activeProject) return;
    const repoSlug = (activeProject.lockedRepository?.name ?? "career-memory")
      .replace(/[^a-zA-Z0-9_-]/g, "-");
    if (receipt.renderedContent) {
      triggerFileDownload(
        `${repoSlug}-career-memory.${receipt.format === "JSON" ? "json" : "md"}`,
        receipt.renderedContent,
        receipt.format === "JSON"
          ? "application/json;charset=utf-8"
          : "text/markdown;charset=utf-8"
      );
      return;
    }
    if (!adapter.downloadExport) return;
    setPendingMutation({
      kind: "export:download",
      targetId: receipt.exportId,
      label: `내보내기 파일(${receipt.format})을 다시 내려받는 중...`,
    });
    try {
      const res = await adapter.downloadExport(receipt.exportId);
      if (!res.ok || !res.renderedContent) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message:
              res.error ?? "내보내기 산출물을 다시 다운로드하지 못했습니다.",
          },
        });
        return;
      }
      const fmt = res.format ?? receipt.format;
      dispatch({
        type: "CACHE_EXPORT_CONTENT",
        exportId: receipt.exportId,
        renderedContent: res.renderedContent,
      });
      triggerFileDownload(
        `${repoSlug}-career-memory.${fmt === "JSON" ? "json" : "md"}`,
        res.renderedContent,
        fmt === "JSON"
          ? "application/json;charset=utf-8"
          : "text/markdown;charset=utf-8"
      );
    } finally {
      setPendingMutation(null);
    }
  };

  const handleDeleteExport = async (exportId: string) => {
    markMutated();
    if (mode === "demo" || !adapter.deleteExport) {
      dispatch({ type: "REMOVE_EXPORT_RECEIPT", exportId });
      return;
    }
    setPendingMutation({
      kind: "export:delete",
      targetId: exportId,
      label: "내보내기 이력을 삭제하는 중...",
    });
    try {
      const res = await adapter.deleteExport(exportId);
      if (!res.ok) {
        dispatch({
          type: "SET_BANNER",
          notice: {
            tone: "danger",
            message: res.error ?? "내보내기 이력 삭제에 실패했습니다.",
          },
        });
        return;
      }
      dispatch({ type: "REMOVE_EXPORT_RECEIPT", exportId });
      dispatch({
        type: "SET_BANNER",
        notice: {
          tone: "info",
          message: "내보내기 산출물을 삭제했습니다.",
        },
      });
    } finally {
      setPendingMutation(null);
    }
  };

  const switchToPipelineView = () => {
    if (typeof window !== "undefined" && window.location.pathname === "/search") {
      window.history.replaceState(null, "", "/");
    }
    dispatch({ type: "SET_VIEW", view: "pipeline" });
    if (!pipelineHydratedRef.current && mode !== "demo") {
      void runHydrate("/");
    }
  };

  // =========================================================================
  // 1. Calm v2 Loading Shell (No awkward full-width legacy skeleton)
  // =========================================================================
  if (!hydrated && state.authStatus === "loading") {
    return (
      <WorkspaceLoadingView
        message="워크스페이스를 불러오고 있습니다"
        onRetry={() => void runHydrate()}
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
          notice={state.bannerNotice}
          busy={busyAction}
          onDemoSignIn={handleDemoSignIn}
          onRetrySessionCheck={() => void runHydrate()}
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
            onClick={switchToPipelineView}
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
            onClick={() => {
              if (state.view === "memory-ops") {
                switchToPipelineView();
              } else {
                dispatch({ type: "SET_VIEW", view: "memory-ops" });
              }
            }}
            data-testid="topbar-memory-ops-btn"
          >
            <Search className="ui-icon-xs" aria-hidden="true" />
            검색 · 삭제 관리
          </Button>

          <Button
            type="button"
            variant={state.view === "hub" ? "secondary" : "ghost"}
            size="sm"
            onClick={() => {
              if (state.view === "hub") {
                switchToPipelineView();
              } else {
                dispatch({ type: "SET_VIEW", view: "hub" });
                if (!pipelineHydratedRef.current && mode !== "demo") {
                  void runHydrate("/");
                }
              }
            }}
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
              analysisAbortRef.current?.abort();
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
          {(() => {
            const activeProgress: PendingMutationState | null =
              pendingMutation ??
              (bulkRegenerateState?.active
                ? {
                    kind: "proposals:regenerate-bulk",
                    label: `선택 항목 AI 재생성 중 (${bulkRegenerateState.completed}/${bulkRegenerateState.total})...`,
                    completed: bulkRegenerateState.completed,
                    total: bulkRegenerateState.total,
                  }
                : generatingMissing
                  ? {
                      kind: "proposals:generate-missing",
                      label:
                        generatingMissingLabel ??
                        "미생성 항목 AI 문장을 생성하는 중...",
                    }
                  : null);

            if (activeProgress) {
              const hasBar =
                typeof activeProgress.total === "number" &&
                activeProgress.total > 1 &&
                typeof activeProgress.completed === "number";
              const pct = hasBar
                ? Math.min(
                    100,
                    Math.max(
                      4,
                      Math.round(
                        ((activeProgress.completed ?? 0) /
                          (activeProgress.total ?? 1)) *
                          100
                      )
                    )
                  )
                : null;
              return (
                <div
                  className="cm-banner cm-banner--progress"
                  role="status"
                  aria-live="polite"
                  data-testid="workspace-mutation-progress"
                >
                  <div className="cm-banner__left">
                    <Loader2
                      className="ui-icon-sm ui-spin"
                      aria-hidden="true"
                    />
                    <span>{activeProgress.label}</span>
                  </div>
                  {hasBar && pct !== null ? (
                    <div className="cm-banner__progress-meta mono">
                      <span>
                        {activeProgress.completed}/{activeProgress.total}
                      </span>
                      <div
                        className="cm-banner__progress-track"
                        aria-hidden="true"
                      >
                        <div
                          className="cm-banner__progress-fill"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            }

            if (state.bannerNotice) {
              return (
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
              );
            }

            return null;
          })()}

          {state.view === "hub" ? (
            <ProjectHubView
              mode={mode}
              projects={state.projects}
              activeProjectId={state.activeProjectId}
              onResumeProject={(projectId) => {
                markMutated();
                if (projectId !== state.activeProjectId) {
                  analysisAbortRef.current?.abort();
                }
                const targetProj = state.projects.find((p) => p.id === projectId);
                if (targetProj?.lockedRepository) {
                  void adapter.syncPipelineState?.({
                    activeRepoId: targetProj.lockedRepository.repoId,
                  });
                }
                dispatch({ type: "OPEN_PROJECT", projectId });
              }}
              onCreateNewProject={() => {
                markMutated();
                analysisAbortRef.current?.abort();
                dispatch({ type: "CREATE_NEW_PROJECT" });
              }}
              onDeleteProject={handleDeleteProject}
              onPreviewDeleteProject={handlePreviewDeleteProject}
              onOpenMemoryOps={() =>
                dispatch({ type: "SET_VIEW", view: "memory-ops" })
              }
            />
          ) : state.view === "memory-ops" ? (
            <MemoryOpsView
              adapter={memoryOpsAdapter}
              repositories={state.repositories}
              onBackToPipeline={switchToPipelineView}
              onSourceDeleted={async (deletedRepoId) => {
                markMutated();
                if (mode !== "demo") {
                  await adapter.syncPipelineState?.({
                    deleteRepoId: deletedRepoId,
                  });
                }
                dispatch({
                  type: "REMOVE_REPOSITORY_AND_PROJECTS",
                  repoId: deletedRepoId,
                });
              }}
            />
          ) : !activeProject ? null : showProgressView &&
            activeProject.lockedRepository ? (
            <StageProgressPanel
              repository={activeProject.lockedRepository}
              analysis={activeProject.analysis}
              llmModelLabel={state.llm.model ?? "LLM"}
              onRetry={() => handleReanalyzeLockedRepo()}
              onCancel={() => {
                markMutated();
                analysisAbortRef.current?.abort();
                dispatch({ type: "CANCEL_ANALYSIS" });
              }}
            />
          ) : activeProject.viewingStep === 1 ? (
            <Step1RepoSelect
              key={activeProject.id}
              mode={mode}
              repositories={state.repositories}
              lockedRepository={activeProject.lockedRepository}
              currentStep={activeProject.currentStep}
              analysis={activeProject.analysis}
              workEventCount={activeProject.workEvents.length}
              proposalCount={activeProject.proposals.length}
              llm={state.llm}
              githubAccountHandle={state.github.accountHandle}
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
                analysisAbortRef.current?.abort();
                dispatch({ type: "CREATE_NEW_PROJECT" });
              }}
              onDiscoverPublicRepos={
                adapter.discoverPublicGitHubRepos
                  ? handleDiscoverPublicRepos
                  : undefined
              }
              onAddPublicRepo={
                adapter.addPublicGitHubRepo ? handleAddPublicRepo : undefined
              }
              onRefreshRepos={async () => {
                if (adapter.refreshRepositoriesSafe) {
                  const res = await adapter.refreshRepositoriesSafe();
                  if (!res.ok || !res.repositories) {
                    dispatch({
                      type: "SET_BANNER",
                      notice: {
                        tone: "danger",
                        message:
                          res.error ?? "저장소 목록을 새로고침하지 못했습니다.",
                      },
                    });
                    return;
                  }
                  dispatch({
                    type: "SET_REPOSITORIES",
                    repositories: res.repositories,
                  });
                } else {
                  const repos = await adapter.refreshRepositories();
                  dispatch({ type: "SET_REPOSITORIES", repositories: repos });
                }
              }}
            />
          ) : activeProject.viewingStep === 2 ? (
            <Step2EventCuration
              key={activeProject.id}
              workEvents={activeProject.workEvents}
              selectedEventIds={activeProject.selectedWorkEventIds}
              currentStep={activeProject.currentStep}
              llm={state.llm}
              mode={mode}
              busy={busyAction}
              pendingMutation={pendingMutation}
              onToggleSelect={(eventId) => {
                markMutated();
                dispatch({ type: "TOGGLE_WORK_EVENT_SELECTION", eventId });
              }}
              onSelectAll={(eventIds) => {
                markMutated();
                dispatch({ type: "SELECT_ALL_WORK_EVENTS", eventIds });
              }}
              onClearSelection={() => {
                markMutated();
                dispatch({ type: "CLEAR_WORK_EVENT_SELECTION" });
              }}
              onConfirmEvents={handleConfirmWorkEvents}
              onExcludeEvents={handleExcludeWorkEvents}
              onRestoreEvents={handleRestoreWorkEvents}
              onEditEvent={handleEditWorkEvent}
              onMergeEvents={handleMergeWorkEvents}
              onDissolveEvent={handleDissolveWorkEvent}
              onSplitEvent={handleSplitWorkEvent}
              onUnsplitEvent={handleUnsplitWorkEvent}
              onLoadEventDetail={(eventId) => adapter.getWorkEventDetail(eventId)}
              onOpenEventEvidence={handleOpenEventEvidence}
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
              key={activeProject.id}
              proposals={activeProject.proposals}
              selectedProposalIds={activeProject.selectedProposalIds}
              currentStep={activeProject.currentStep}
              analysis={activeProject.analysis}
              busy={busyAction}
              pendingMutation={pendingMutation}
              generatingMissing={generatingMissing}
              generatingMissingLabel={generatingMissingLabel}
              onToggleSelect={(proposalId) => {
                markMutated();
                dispatch({ type: "TOGGLE_PROPOSAL_SELECTION", proposalId });
              }}
              onSelectAll={(proposalIds) => {
                markMutated();
                dispatch({ type: "SELECT_ALL_PROPOSALS", proposalIds });
              }}
              onClearSelection={() => {
                markMutated();
                dispatch({ type: "CLEAR_PROPOSAL_SELECTION" });
              }}
              onConfirmProposal={handleConfirmProposal}
              onConfirmAllVerified={handleConfirmAllVerified}
              onBulkConfirm={handleBulkConfirm}
              onExcludeProposal={handleExcludeProposal}
              onBulkExclude={handleBulkExclude}
              onRestoreProposal={handleRestoreProposal}
              onEditProposal={handleEditProposal}
              onUndoProposalEdit={handleUndoProposalEdit}
              onRegenerateProposal={handleRegenerateProposal}
              onBulkRegenerate={handleBulkRegenerateProposals}
              bulkRegenerating={Boolean(bulkRegenerateState?.active)}
              bulkRegeneratingLabel={
                bulkRegenerateState?.active
                  ? `AI 재생성 중 (${bulkRegenerateState.completed}/${bulkRegenerateState.total})...`
                  : null
              }
              onGenerateMissingProposals={handleGenerateMissingProposals}
              onOpenEvidence={handleOpenEvidence}
              onOpenFacts={handleOpenFacts}
              onAdvanceToFinal={() => {
                markMutated();
                if (activeProject.lockedRepository) {
                  void adapter.syncPipelineState?.({
                    repoId: activeProject.lockedRepository.repoId,
                    step: 4,
                    forceRegenerate: false,
                    activeRepoId: activeProject.lockedRepository.repoId,
                    watermarkAction: "preserve",
                  });
                }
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
              key={activeProject.id}
              project={activeProject}
              busy={busyAction}
              pendingMutation={pendingMutation}
              onEditProposal={handleEditProposal}
              onUndoProposalEdit={handleUndoProposalEdit}
              onUpdateDocument={(payload) => {
                markMutated();
                dispatch({ type: "UPDATE_FINAL_DOCUMENT", payload });
              }}
              onExportFile={handleExportFile}
              onDownloadExport={handleDownloadExport}
              onDeleteExport={handleDeleteExport}
              onOpenProjectHub={() =>
                dispatch({ type: "SET_VIEW", view: "hub" })
              }
              onCreateNewProject={() => {
                markMutated();
                analysisAbortRef.current?.abort();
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
        onListAiModels={handleListAiModels}
        onDisconnectLlm={handleDisconnectLlm}
        onSignOut={handleSignOut}
        onWithdrawAccount={
          adapter.withdrawAccount ? handleWithdrawAccount : undefined
        }
      />

      {/* Explicit Re-Run Confirmation Modal (Only on explicit "다시 실행" click) */}
      <RollbackConfirmModal
        request={state.pendingRollback}
        mode={mode}
        busy={busyAction}
        onCancel={() => dispatch({ type: "CANCEL_ROLLBACK" })}
        onConfirm={handleConfirmRollback}
      />

      {/* Plan C Zero-Raw Ephemeral Evidence Drawer */}
      <EvidenceDrawer
        open={evidenceModal.open}
        proposal={evidenceModal.proposal}
        evidence={evidenceModal.evidence}
        loading={evidenceModal.loading}
        onClose={() => {
          evidenceReqIdRef.current += 1;
          setEvidenceModal({
            open: false,
            proposal: null,
            eventEvidenceInput: null,
            evidence: null,
            loading: false,
          });
        }}
        onRetryFetch={
          evidenceModal.proposal
            ? () => handleOpenEvidence(evidenceModal.proposal!)
            : evidenceModal.eventEvidenceInput
              ? () => handleOpenEventEvidence(evidenceModal.eventEvidenceInput!)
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
        readOnly={Boolean(activeProject && activeProject.currentStep > 3)}
        onDismissError={() =>
          setFactDrawer((prev) => ({ ...prev, error: null }))
        }
        onClose={() => {
          factReqIdRef.current += 1;
          setFactDrawer({
            open: false,
            proposal: null,
            facts: [],
            loading: false,
            error: null,
          });
        }}
        onExtractFacts={handleExtractFacts}
        onApproveFact={handleApproveFact}
        onEditFact={handleEditFact}
        onRejectFact={handleRejectFact}
        onReopenFact={handleReopenFact}
        onLoadSupports={(factId) => adapter.getFactSupports(factId)}
      />
    </div>
  );
}
