"use client";

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FolderKanban,
  Info,
  KeyRound,
  LogOut,
  Plus,
  X,
} from "lucide-react";
import {
  EvidenceDrawer,
  PipelineStepper,
  RepoLockBadge,
  RollbackConfirmModal,
  StageProgressPanel,
} from "@/components/design-system";
import { Badge, Button, WorkspaceLoadingSkeleton } from "@/components/ui";
import { BrandMark } from "@/components/ui/brand-mark";
import type { AiProviderId } from "@/domain/ai-connection-models";
import { DemoPipelineAdapter } from "./adapters/demo-pipeline-adapter";
import { HostedPipelineAdapter } from "./adapters/hosted-pipeline-adapter";
import type { PipelineAdapter } from "./adapters/pipeline-adapter";
import {
  computeExportPolicyForProposals,
  createInitialWorkspaceState,
  getActiveProject,
  pipelineReducer,
} from "./engine";
import { ProjectHubView } from "./steps/ProjectHubView";
import { Step1AuthGitHub } from "./steps/Step1AuthGitHub";
import { Step2LlmSetup } from "./steps/Step2LlmSetup";
import { Step3RepoSelect } from "./steps/Step3RepoSelect";
import { Step4ProposalReview } from "./steps/Step4ProposalReview";
import { Step5FinalResult } from "./steps/Step5FinalResult";
import {
  mapAiStatusToLlmConfig,
  type EphemeralEvidenceView,
  type ExportFileFormat,
  type PipelineRuntimeMode,
  type ProposalItem,
  type RepositoryCandidate,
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

  const analysisAbortRef = useRef<AbortController | null>(null);
  const hasMutatedRef = useRef(false);

  const activeProject = getActiveProject(state);

  // Hydrate runtime state (Auto-Resume from server in hosted/live, or non-secret local state in demo)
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
        },
      });
    } finally {
      setHydrated(true);
      setBusyAction(false);
    }
  }, [adapter]);

  useEffect(() => {
    void runHydrate();
    return () => {
      analysisAbortRef.current?.abort();
    };
  }, [runHydrate]);

  // Persist non-secret Demo workspace state ONLY after user interaction & ONLY in Demo mode.
  // Hosted mode NEVER calls localStorage/sessionStorage (N-10 invariant).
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
  // Step 1 Actions
  // =========================================================================
  const handleDemoSignIn = async () => {
    markMutated();
    setBusyAction(true);
    try {
      const res = await adapter.signInAndConnectGitHub();
      dispatch({
        type: "COMPLETE_STEP1_AUTH",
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
    setBusyAction(true);
    try {
      await adapter.signOut(state.csrfToken);
      dispatch({ type: "SIGN_OUT" });
    } finally {
      setBusyAction(false);
    }
  };

  // =========================================================================
  // Step 2 Actions
  // =========================================================================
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
        advanceStep: true,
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
      advanceStep: false,
    });
  };

  // =========================================================================
  // Step 3 & Step 3->4 Analysis Actions (Strict Repository Lock!)
  // =========================================================================
  const executeAnalysis = useCallback(
    async (
      lockedRepo: NonNullable<typeof activeProject>["lockedRepository"],
      options?: { simulateRateLimit?: boolean }
    ) => {
      if (!lockedRepo) return;
      analysisAbortRef.current?.abort();
      const controller = new AbortController();
      analysisAbortRef.current = controller;

      dispatch({ type: "START_ANALYSIS" });

      const result = await adapter.runRepositoryAnalysis({
        repository: lockedRepo,
        llm: state.llm,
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
            errorCode: result.errorCode ?? "ANALYSIS_FAILED",
            errorMessage:
              result.errorMessage ??
              "분석 중 오류가 발생했습니다. 다시 시도해 주세요.",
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
    await executeAnalysis(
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
    await executeAnalysis(activeProject.lockedRepository, options);
  };

  // =========================================================================
  // Step 4 Actions
  // =========================================================================
  const handleConfirmProposal = async (proposalId: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target) return;
    dispatch({ type: "CONFIRM_PROPOSAL", proposalId });
    await adapter.confirmProposals([target]);
  };

  const handleBulkConfirm = async () => {
    markMutated();
    if (!activeProject) return;
    const selectedSet = new Set(activeProject.selectedProposalIds);
    const targets = activeProject.proposals.filter((p) =>
      selectedSet.has(p.id)
    );
    dispatch({ type: "BULK_CONFIRM_SELECTED" });
    await adapter.confirmProposals(targets);
  };

  const handleExcludeProposal = async (proposalId: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    dispatch({ type: "EXCLUDE_PROPOSAL", proposalId });
    if (target) await adapter.excludeProposals([target]);
  };

  const handleBulkExclude = async () => {
    markMutated();
    if (!activeProject) return;
    const selectedSet = new Set(activeProject.selectedProposalIds);
    const targets = activeProject.proposals.filter((p) =>
      selectedSet.has(p.id)
    );
    dispatch({ type: "BULK_EXCLUDE_SELECTED" });
    await adapter.excludeProposals(targets);
  };

  const handleEditProposal = async (proposalId: string, nextText: string) => {
    markMutated();
    const target = activeProject?.proposals.find((p) => p.id === proposalId);
    if (!target) return;
    const res = await adapter.editProposal(target, nextText);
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
      claimVersion: res.claimVersion,
      verification: res.verification,
    });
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
  // Step 5 Export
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
  // Loading Skeleton (Hosted initial session check)
  // =========================================================================
  if (!hydrated && state.authStatus === "loading") {
    return (
      <WorkspaceLoadingSkeleton
        statusMessage="Career Memory 워크스페이스 세션을 확인하고 있습니다..."
      />
    );
  }

  const showProgressView =
    activeProject !== null &&
    activeProject.currentStep === 3 &&
    activeProject.lockedRepository !== null &&
    (activeProject.analysis.phase === "running" ||
      activeProject.analysis.phase === "failed" ||
      activeProject.analysis.phase === "rate_limited");

  return (
    <div className="cm-app-shell" data-testid="career-memory-workspace">
      <a href="#cm-main-canvas" className="skip-link">
        본문으로 건너뛰기
      </a>

      {/* Persistent Global Workspace Header */}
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

          {mode === "demo" ? (
            <Badge tone="neutral">Demo</Badge>
          ) : (
            <Badge tone="info">Live</Badge>
          )}

          {activeProject?.lockedRepository ? (
            <>
              <span className="cm-topbar__divider" aria-hidden="true" />
              <RepoLockBadge repository={activeProject.lockedRepository} />
            </>
          ) : null}
        </div>

        <div className="cm-topbar__right">
          {state.authStatus === "authenticated" ? (
            <>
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

              {state.llm.configured && state.llm.model ? (
                <span
                  className="cm-topbar__ai-pill mono"
                  data-testid="topbar-llm-status"
                >
                  <KeyRound className="ui-icon-xs" aria-hidden="true" />
                  {state.llm.model}
                </span>
              ) : null}

              {state.account ? (
                <span className="cm-topbar__user">
                  <span className="cm-avatar" aria-hidden="true">
                    {state.account.avatarInitials}
                  </span>
                  <span className="cm-topbar__user-name">
                    {state.account.displayName}
                  </span>
                </span>
              ) : null}

              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleSignOut}
                disabled={busyAction}
                aria-label="로그아웃"
                data-testid="topbar-signout-btn"
              >
                <LogOut className="ui-icon-xs" aria-hidden="true" />
                로그아웃
              </Button>
            </>
          ) : null}
        </div>
      </header>

      {/* Main Layout: Persistent Left Stepper Rail + Single-Focus Canvas */}
      <div
        className={`cm-workspace-body ${
          state.view === "hub" ? "cm-workspace-body--single" : ""
        }`}
      >
        {state.view === "pipeline" && activeProject ? (
          <PipelineStepper
            project={activeProject}
            onSelectPreviousStep={(targetStep) =>
              dispatch({ type: "REQUEST_ROLLBACK", targetStep })
            }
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
          ) : !activeProject ? null : activeProject.currentStep === 1 ? (
            <Step1AuthGitHub
              mode={mode}
              routePath={routePath}
              authStatus={state.authStatus}
              authError={state.authError}
              account={state.account}
              github={state.github}
              busy={busyAction}
              onDemoSignIn={handleDemoSignIn}
              onRetrySessionCheck={runHydrate}
              onContinueNext={() => {
                markMutated();
                if (state.account) {
                  dispatch({
                    type: "COMPLETE_STEP1_AUTH",
                    payload: {
                      account: state.account,
                      github: state.github,
                      repositories: state.repositories,
                    },
                  });
                }
              }}
            />
          ) : activeProject.currentStep === 2 ? (
            <Step2LlmSetup
              llm={state.llm}
              lockedRepoFullName={
                activeProject.lockedRepository?.fullName ?? null
              }
              onSaveLlm={handleSaveLlm}
              onDisconnectLlm={handleDisconnectLlm}
              onContinueNext={() => {
                markMutated();
                dispatch({
                  type: "SET_LLM_CONFIG",
                  llm: state.llm,
                  advanceStep: true,
                });
              }}
            />
          ) : showProgressView && activeProject.lockedRepository ? (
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
          ) : activeProject.currentStep === 3 ? (
            <Step3RepoSelect
              mode={mode}
              repositories={state.repositories}
              lockedRepository={activeProject.lockedRepository}
              onConfirmAndAnalyze={handleConfirmAndLockRepo}
              onReanalyzeLockedRepo={handleReanalyzeLockedRepo}
              onCreateNewProject={() => {
                markMutated();
                dispatch({ type: "CREATE_NEW_PROJECT" });
              }}
              onRefreshRepos={async () => {
                const repos = await adapter.refreshRepositories();
                dispatch({ type: "SET_REPOSITORIES", repositories: repos });
              }}
            />
          ) : activeProject.currentStep === 4 ? (
            <Step4ProposalReview
              proposals={activeProject.proposals}
              selectedProposalIds={activeProject.selectedProposalIds}
              analysis={activeProject.analysis}
              busy={busyAction}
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
              onBulkConfirm={handleBulkConfirm}
              onExcludeProposal={handleExcludeProposal}
              onBulkExclude={handleBulkExclude}
              onRestoreProposal={(proposalId) => {
                markMutated();
                dispatch({ type: "RESTORE_PROPOSAL", proposalId });
              }}
              onEditProposal={handleEditProposal}
              onUndoProposalEdit={(proposalId) => {
                markMutated();
                dispatch({ type: "UNDO_PROPOSAL_EDIT", proposalId });
              }}
              onRegenerateProposal={handleRegenerateProposal}
              onOpenEvidence={handleOpenEvidence}
              onAdvanceToStep5={() => {
                markMutated();
                dispatch({ type: "ADVANCE_TO_STEP5" });
              }}
            />
          ) : (
            <Step5FinalResult
              project={activeProject}
              busy={busyAction}
              onEditProposal={handleEditProposal}
              onUndoProposalEdit={(proposalId) => {
                markMutated();
                dispatch({ type: "UNDO_PROPOSAL_EDIT", proposalId });
              }}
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

      {/* Destructive Rollback Confirmation Modal */}
      <RollbackConfirmModal
        request={state.pendingRollback}
        onCancel={() => dispatch({ type: "CANCEL_ROLLBACK" })}
        onConfirm={() => {
          markMutated();
          dispatch({ type: "CONFIRM_ROLLBACK" });
        }}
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
    </div>
  );
}
