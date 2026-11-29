"use client";

import React, { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type {
  EventReviewAdapter,
  EventReviewHarnessControls,
} from "@/adapters/event-review-adapter";
import type {
  ImportServiceAdapter,
  PrototypeHarnessControls,
} from "@/adapters/import-service-adapter";
import { MockFixtureImportAdapter } from "@/adapters/mock-fixture-adapter";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  WizardStepper,
  WorkspaceLoadingSkeleton,
  type WizardStepItem,
} from "@/components/ui";
import {
  canEnterEventInbox,
  canExposeRetryAction,
  canSubmitInitialImport,
  createInitialImportJourneyState,
  importJourneyReducer,
  isFullSuccessRun,
  isImportRequestLocked,
  isSelectedRepositoryImportSucceeded,
} from "@/domain/state-machine";
import type {
  ImportRunProgressSnapshot,
  PrototypeScenarioId,
} from "@/domain/view-models";
import { ConnectionStatusPanel } from "./ConnectionStatusPanel";
import { EventInboxApp } from "./event-review/EventInboxApp";
import { ImportStatusPanel } from "./ImportStatusPanel";
import { PrototypeScenarioBar } from "./PrototypeScenarioBar";
import { RepositorySelector } from "./RepositorySelector";
import { BrandMark } from "@/components/ui/brand-mark";

export interface ImportJourneyAppProps {
  /** Optional injected adapter for testing or future contract implementation. */
  adapter?: ImportServiceAdapter;
  /** Optional prototype-only controls; omitted when connected to a real backend. */
  harness?: PrototypeHarnessControls;
  /** Optional injected M3 Event Review adapter for Event Inbox tab testing. */
  eventReviewAdapter?: EventReviewAdapter;
  /** Optional Event Review prototype harness controls. */
  eventReviewHarness?: EventReviewHarnessControls;
  /** Polling interval while a run is actively running (ms). */
  pollIntervalMs?: number;
  /** True when rendered inside LiveFullstackShell so the top header is not duplicated. */
  embeddedInShell?: boolean;
  /** Optional test ID forwarded to the unified loading skeleton while bootstrapping. */
  loadingTestId?: string;
  /** Optional timestamp (ms) when shell loading started for continuous 8s delay detection. */
  loadingStartedAtMs?: number;
  /** Optional threshold (ms) before showing slow-loading guidance (defaults to 8000ms). */
  loadingSlowThresholdMs?: number;
  /** Optional shell-level retry callback when user retries from the loading skeleton. */
  onShellRetry?: () => void;
  /** Notifies parent shell once initial bootstrap settles so header and body appear together. */
  onBootstrapSettled?: () => void;
  /** Optional shell-controlled active repository ID kept in sync across routes. */
  controlledSelectedRepoId?: string | null;
  /** Notifies parent shell when the user picks a repository in the selector. */
  onSelectedRepoChange?: (repoId: string) => void;
}

export function ImportJourneyApp({
  adapter: injectedAdapter,
  harness: injectedHarness,
  eventReviewAdapter,
  eventReviewHarness,
  pollIntervalMs = 500,
  embeddedInShell = false,
  loadingTestId,
  loadingStartedAtMs,
  loadingSlowThresholdMs,
  onShellRetry,
  onBootstrapSettled,
  controlledSelectedRepoId,
  onSelectedRepoChange,
}: ImportJourneyAppProps) {
  const defaultAdapterRef = useRef<MockFixtureImportAdapter | null>(null);
  if (!injectedAdapter && !defaultAdapterRef.current) {
    defaultAdapterRef.current = new MockFixtureImportAdapter({
      latencyMs: 180,
    });
  }

  const adapter: ImportServiceAdapter =
    injectedAdapter ?? defaultAdapterRef.current!;
  const harness: PrototypeHarnessControls | undefined =
    injectedHarness ??
    (injectedAdapter ? undefined : defaultAdapterRef.current ?? undefined);

  const [state, dispatch] = useReducer(
    importJourneyReducer,
    undefined,
    createInitialImportJourneyState
  );

  // Monotonic poll tick incremented after each completed "running" poll so
  // the next poll is always scheduled even when runId/status/updatedAt are unchanged.
  const [pollCycle, setPollCycle] = useState(0);
  // Optional real-time progress snapshot returned by GET /v1/sync-runs/{id}/progress
  const [serverProgress, setServerProgress] =
    useState<ImportRunProgressSnapshot | null>(null);
  const [localLoadStartedAtMs, setLocalLoadStartedAtMs] = useState(() =>
    Date.now()
  );

  // Lifecycle, concurrency, and stale-response guards
  const isMountedRef = useRef(true);
  const hasSucceededBootstrapRef = useRef(false);
  const inFlightSubmitTokenRef = useRef<number | null>(null);
  const inFlightPollRef = useRef(false);
  const pollTimerRef = useRef<number | null>(null);
  const operationTokenRef = useRef(0);
  const activeRunIdRef = useRef<string | null>(null);
  const selectedRepoIdRef = useRef<string | null>(controlledSelectedRepoId ?? null);
  const isAuthScopeReadyRef = useRef(false);
  const onBootstrapSettledRef = useRef(onBootstrapSettled);
  onBootstrapSettledRef.current = onBootstrapSettled;
  const onSelectedRepoChangeRef = useRef(onSelectedRepoChange);
  onSelectedRepoChangeRef.current = onSelectedRepoChange;

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const invalidateInFlightOperations = useCallback((): number => {
    clearPollTimer();
    inFlightSubmitTokenRef.current = null;
    operationTokenRef.current += 1;
    return operationTokenRef.current;
  }, [clearPollTimer]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      operationTokenRef.current += 1;
      clearPollTimer();
    };
  }, [clearPollTimer]);

  const runBootstrap = useCallback(
    async (simulateReload = false) => {
      const token = invalidateInFlightOperations();
      const requestedRepoId = selectedRepoIdRef.current;
      setServerProgress(null);
      dispatch({ type: "BOOTSTRAP_START" });
      const result = await adapter.bootstrapSession({
        simulateReload,
        selectedRepoId: requestedRepoId,
      });
      if (!isMountedRef.current || token !== operationTokenRef.current) {
        return;
      }
      if (result.ok) {
        hasSucceededBootstrapRef.current = true;
        const isScopeReady =
          !result.data.workspaceAccessRevoked &&
          result.data.serviceAuth.status === "authenticated" &&
          result.data.githubConnection.status === "connected";
        isAuthScopeReadyRef.current = isScopeReady;
        const resolvedRepoId =
          result.data.latestRun?.repositoryId ??
          (result.data.selectedRepoId &&
          result.data.repositories.some(
            (repo) => repo.repoId === result.data.selectedRepoId
          )
            ? result.data.selectedRepoId
            : result.data.repositories[0]?.repoId ?? null);
        selectedRepoIdRef.current = isScopeReady ? resolvedRepoId : null;
        activeRunIdRef.current = isScopeReady
          ? result.data.latestRun?.runId ?? null
          : null;
        dispatch({ type: "BOOTSTRAP_SUCCESS", payload: result.data });
        onBootstrapSettledRef.current?.();
      } else {
        dispatch({ type: "BOOTSTRAP_NETWORK_ERROR", fault: result.fault });
        onBootstrapSettledRef.current?.();
      }
    },
    [adapter, invalidateInFlightOperations]
  );

  useEffect(() => {
    void runBootstrap(false);
  }, [runBootstrap]);

  const pollOnce = useCallback(
    async (runId: string, showRefreshingBanner: boolean) => {
      if (
        inFlightPollRef.current ||
        !isAuthScopeReadyRef.current ||
        activeRunIdRef.current !== runId
      ) {
        return;
      }
      clearPollTimer();
      inFlightPollRef.current = true;

      const token = operationTokenRef.current;
      const requestedRepoId = selectedRepoIdRef.current;
      if (showRefreshingBanner) {
        dispatch({
          type: "REFRESH_STATUS_START",
          label: "서버에서 최신 진행 상태를 확인하고 있습니다.",
        });
      }

      try {
        const progressPromise =
          adapter.getImportRunProgress
            ? adapter.getImportRunProgress(runId).catch(() => null)
            : Promise.resolve(null);
        const [result, progressSnapshot] = await Promise.all([
          adapter.pollImportRun(runId),
          progressPromise,
        ]);

        if (
          !isMountedRef.current ||
          token !== operationTokenRef.current ||
          activeRunIdRef.current !== runId ||
          (requestedRepoId !== null &&
            selectedRepoIdRef.current !== requestedRepoId)
        ) {
          return;
        }

        if (result.ok) {
          const updatedRun = result.data.run;
          const updatedGitHubStatus = result.data.githubConnection?.status;

          if (
            activeRunIdRef.current !== updatedRun.runId ||
            (selectedRepoIdRef.current !== null &&
              selectedRepoIdRef.current !== updatedRun.repositoryId)
          ) {
            return;
          }

          if (
            updatedGitHubStatus === "permission_revoked" ||
            updatedGitHubStatus === "disconnected"
          ) {
            isAuthScopeReadyRef.current = false;
          }

          selectedRepoIdRef.current = updatedRun.repositoryId;
          setServerProgress(progressSnapshot);
          dispatch({
            type: "RUN_UPDATED_FROM_SERVER",
            run: updatedRun,
            githubConnection: result.data.githubConnection,
            pendingRetry: result.data.pendingRetry,
          });

          if (
            updatedRun.status === "running" &&
            updatedGitHubStatus !== "permission_revoked" &&
            updatedGitHubStatus !== "disconnected"
          ) {
            setPollCycle((cycle) => cycle + 1);
          }
        } else {
          if (
            (result.serviceAuth &&
              result.serviceAuth.status !== "authenticated") ||
            result.workspaceAccessRevoked
          ) {
            isAuthScopeReadyRef.current = false;
            activeRunIdRef.current = null;
            selectedRepoIdRef.current = null;
            setServerProgress(null);
          } else if (result.clearActiveRun) {
            activeRunIdRef.current = null;
            setServerProgress(null);
          }
          dispatch({
            type: "UNCONFIRMED_FAULT",
            fault: result.fault,
            serviceAuth: result.serviceAuth,
            workspaceAccessRevoked: result.workspaceAccessRevoked,
            clearActiveRun: result.clearActiveRun,
            pendingRetry: result.pendingRetry,
          });
        }
      } finally {
        inFlightPollRef.current = false;
      }
    },
    [adapter, clearPollTimer]
  );

  // Schedule the next single-flight status poll while actively running.
  useEffect(() => {
    clearPollTimer();

    if (
      state.phase !== "ready" ||
      state.workspaceAccessRevoked ||
      state.serviceAuth.status !== "authenticated" ||
      state.githubConnection.status !== "connected" ||
      state.activeRun?.status !== "running" ||
      state.unconfirmedFault !== null
    ) {
      return;
    }

    const activeRunId = state.activeRun.runId;
    pollTimerRef.current = window.setTimeout(() => {
      pollTimerRef.current = null;
      void pollOnce(activeRunId, false);
    }, pollIntervalMs);

    return () => {
      clearPollTimer();
    };
  }, [
    state.phase,
    state.workspaceAccessRevoked,
    state.serviceAuth.status,
    state.githubConnection.status,
    state.activeRun?.runId,
    state.activeRun?.status,
    state.unconfirmedFault,
    pollCycle,
    pollIntervalMs,
    pollOnce,
    clearPollTimer,
  ]);

  const handleScenarioChange = (scenarioId: PrototypeScenarioId) => {
    harness?.setScenario(scenarioId);
    dispatch({ type: "SET_SCENARIO", scenarioId });
  };

  const loadKnownRepositoryRun = useCallback(
    async (repoId: string, token: number) => {
      if (!adapter.recoverRepositoryRun || !isAuthScopeReadyRef.current) {
        return;
      }
      dispatch({
        type: "REFRESH_STATUS_START",
        label: "선택한 저장소의 기존 불러오기 상태를 확인하고 있습니다.",
      });
      const result = await adapter.recoverRepositoryRun({
        repoId,
        knownRunId: null,
      });
      if (
        !isMountedRef.current ||
        token !== operationTokenRef.current ||
        !isAuthScopeReadyRef.current ||
        selectedRepoIdRef.current !== repoId
      ) {
        return;
      }
      if (result.ok) {
        const recoveredRun = result.data.run;
        activeRunIdRef.current = recoveredRun?.runId ?? null;
        if (recoveredRun) {
          selectedRepoIdRef.current = recoveredRun.repositoryId;
        } else {
          setServerProgress(null);
        }
        dispatch({
          type: "RECOVERY_LOOKUP_SYNCED",
          run: recoveredRun,
          githubConnection: result.data.githubConnection,
          recoveryNotice:
            recoveredRun?.status === "running"
              ? {
                  kind: "attached_existing_run",
                  message: `이미 진행 중인 가져오기 작업에 연결했습니다 (${recoveredRun.runId}).`,
                  restoredAt: result.data.checkedAt,
                }
              : null,
          pendingRetry: result.data.pendingRetry,
        });
      } else {
        if (
          (result.serviceAuth &&
            result.serviceAuth.status !== "authenticated") ||
          result.workspaceAccessRevoked
        ) {
          isAuthScopeReadyRef.current = false;
          activeRunIdRef.current = null;
          selectedRepoIdRef.current = null;
          setServerProgress(null);
        } else if (result.clearActiveRun) {
          activeRunIdRef.current = null;
          setServerProgress(null);
        }
        dispatch({
          type: "UNCONFIRMED_FAULT",
          fault: result.fault,
          serviceAuth: result.serviceAuth,
          workspaceAccessRevoked: result.workspaceAccessRevoked,
          clearActiveRun: result.clearActiveRun,
          pendingRetry: result.pendingRetry,
        });
      }
    },
    [adapter]
  );

  const handleSelectRepo = useCallback(
    (repoId: string, options?: { fromShell?: boolean }) => {
      if (isImportRequestLocked(state)) {
        dispatch({ type: "SELECT_REPO", repoId });
        return;
      }
      const switchedDifferentRepo = selectedRepoIdRef.current !== repoId;
      let token = operationTokenRef.current;
      if (switchedDifferentRepo) {
        token = invalidateInFlightOperations();
        selectedRepoIdRef.current = repoId;
        adapter.selectRepository?.(repoId);
        setServerProgress(null);
        if (state.activeRun && state.activeRun.repositoryId !== repoId) {
          activeRunIdRef.current = null;
        }
        if (!options?.fromShell) {
          onSelectedRepoChangeRef.current?.(repoId);
        }
      }
      dispatch({ type: "SELECT_REPO", repoId });

      if (switchedDifferentRepo && isAuthScopeReadyRef.current) {
        const targetRepo = state.repositories.find((r) => r.repoId === repoId);
        const hasServerKnownRun = Boolean(
          targetRepo?.latestImportReady ||
            targetRepo?.latestSyncRunStatus === "SUCCESS" ||
            targetRepo?.latestSyncRunStatus === "RUNNING" ||
            targetRepo?.latestSyncRunStatus === "PENDING" ||
            targetRepo?.latestSyncRunId
        );
        if (hasServerKnownRun && adapter.recoverRepositoryRun) {
          void loadKnownRepositoryRun(repoId, token);
        }
      }
    },
    [
      adapter,
      invalidateInFlightOperations,
      loadKnownRepositoryRun,
      state,
    ]
  );

  // Sync topbar repository selection -> ImportJourneyApp selection
  useEffect(() => {
    if (
      state.phase !== "ready" ||
      !controlledSelectedRepoId ||
      controlledSelectedRepoId === state.selectedRepoId
    ) {
      return;
    }
    if (!state.repositories.some((r) => r.repoId === controlledSelectedRepoId)) {
      return;
    }
    handleSelectRepo(controlledSelectedRepoId, { fromShell: true });
  }, [
    controlledSelectedRepoId,
    handleSelectRepo,
    state.phase,
    state.repositories,
    state.selectedRepoId,
  ]);

  const handleRecoverStatus = useCallback(async () => {
    if (
      !isAuthScopeReadyRef.current ||
      state.workspaceAccessRevoked ||
      state.serviceAuth.status !== "authenticated" ||
      state.githubConnection.status !== "connected"
    ) {
      return;
    }

    const targetRepoId = selectedRepoIdRef.current ?? state.selectedRepoId;
    if (!targetRepoId || !adapter.recoverRepositoryRun) {
      await runBootstrap(true);
      return;
    }

    const knownRunId =
      activeRunIdRef.current &&
      state.activeRun &&
      state.activeRun.runId === activeRunIdRef.current &&
      state.activeRun.repositoryId === targetRepoId
        ? state.activeRun.runId
        : null;

    const token = invalidateInFlightOperations();
    dispatch({
      type: "REFRESH_STATUS_START",
      label: knownRunId
        ? "서버에서 최신 진행 상태를 확인하고 있습니다."
        : "선택한 저장소의 최근 진행 상태를 확인하고 있습니다.",
    });

    const result = await adapter.recoverRepositoryRun({
      repoId: targetRepoId,
      knownRunId,
    });

    if (
      !isMountedRef.current ||
      token !== operationTokenRef.current ||
      !isAuthScopeReadyRef.current ||
      selectedRepoIdRef.current !== targetRepoId
    ) {
      return;
    }

    if (result.ok) {
      activeRunIdRef.current = result.data.run?.runId ?? null;
      if (result.data.run) {
        selectedRepoIdRef.current = result.data.run.repositoryId;
      } else {
        setServerProgress(null);
      }
      dispatch({
        type: "RECOVERY_LOOKUP_SYNCED",
        run: result.data.run,
        githubConnection: result.data.githubConnection,
        recoveryNotice: result.data.recoveryNotice,
        pendingRetry: result.data.pendingRetry,
      });
    } else {
      if (
        (result.serviceAuth &&
          result.serviceAuth.status !== "authenticated") ||
        result.workspaceAccessRevoked
      ) {
        isAuthScopeReadyRef.current = false;
        activeRunIdRef.current = null;
        selectedRepoIdRef.current = null;
        setServerProgress(null);
      } else if (result.clearActiveRun) {
        activeRunIdRef.current = null;
        setServerProgress(null);
      }
      dispatch({
        type: "UNCONFIRMED_FAULT",
        fault: result.fault,
        serviceAuth: result.serviceAuth,
        workspaceAccessRevoked: result.workspaceAccessRevoked,
        clearActiveRun: result.clearActiveRun,
        pendingRetry: result.pendingRetry,
      });
    }
  }, [
    adapter,
    invalidateInFlightOperations,
    runBootstrap,
    state.activeRun,
    state.githubConnection.status,
    state.selectedRepoId,
    state.serviceAuth.status,
    state.workspaceAccessRevoked,
  ]);

  const handleSignInService = async () => {
    const token = invalidateInFlightOperations();
    isAuthScopeReadyRef.current = false;
    activeRunIdRef.current = null;
    setServerProgress(null);
    dispatch({
      type: "MUTATION_START",
      label: "서비스 로그인을 확인하고 있습니다...",
    });
    const result = await adapter.signInService();
    if (!isMountedRef.current || token !== operationTokenRef.current) {
      return;
    }
    if (result.ok) {
      const isScopeReady =
        result.data.serviceAuth.status === "authenticated" &&
        result.data.githubConnection.status === "connected";
      isAuthScopeReadyRef.current = isScopeReady;
      const confirmedRun = isScopeReady ? result.data.latestRun ?? null : null;
      activeRunIdRef.current = confirmedRun?.runId ?? null;
      selectedRepoIdRef.current =
        confirmedRun?.repositoryId ??
        (selectedRepoIdRef.current &&
        result.data.repositories.some(
          (repo) => repo.repoId === selectedRepoIdRef.current
        )
          ? selectedRepoIdRef.current
          : result.data.repositories[0]?.repoId ?? null);
      dispatch({
        type: "AUTH_AND_CONNECTION_SYNCED",
        serviceAuth: result.data.serviceAuth,
        githubConnection: result.data.githubConnection,
        repositories: result.data.repositories,
        latestRun: confirmedRun,
        clearFault: true,
      });
    } else {
      if (
        result.serviceAuth &&
        result.serviceAuth.status !== "authenticated"
      ) {
        isAuthScopeReadyRef.current = false;
        activeRunIdRef.current = null;
        selectedRepoIdRef.current = null;
      }
      dispatch({
        type: "UNCONFIRMED_FAULT",
        fault: result.fault,
        serviceAuth: result.serviceAuth,
      });
    }
  };

  const handleSignOutService = async () => {
    const token = invalidateInFlightOperations();
    isAuthScopeReadyRef.current = false;
    activeRunIdRef.current = null;
    selectedRepoIdRef.current = null;
    setServerProgress(null);
    dispatch({
      type: "MUTATION_START",
      label: "로그아웃을 처리하고 있습니다...",
    });
    const result = await adapter.signOutService();
    if (!isMountedRef.current || token !== operationTokenRef.current) {
      return;
    }
    if (result.ok) {
      isAuthScopeReadyRef.current = false;
      activeRunIdRef.current = null;
      selectedRepoIdRef.current = null;
      dispatch({
        type: "AUTH_AND_CONNECTION_SYNCED",
        serviceAuth: result.data.serviceAuth,
        githubConnection: result.data.githubConnection,
        repositories: result.data.repositories,
        latestRun: null,
        clearFault: true,
      });
    } else {
      dispatch({ type: "UNCONFIRMED_FAULT", fault: result.fault });
    }
  };

  const handleSimulateSessionExpired = async () => {
    if (!harness) return;
    const token = invalidateInFlightOperations();
    isAuthScopeReadyRef.current = false;
    activeRunIdRef.current = null;
    selectedRepoIdRef.current = null;
    setServerProgress(null);
    dispatch({
      type: "MUTATION_START",
      label: "세션 만료 상태를 반영하고 있습니다...",
    });
    const result = await harness.simulateSessionExpired();
    if (!isMountedRef.current || token !== operationTokenRef.current) {
      return;
    }
    if (result.ok) {
      isAuthScopeReadyRef.current = false;
      activeRunIdRef.current = null;
      selectedRepoIdRef.current = null;
      dispatch({
        type: "AUTH_AND_CONNECTION_SYNCED",
        serviceAuth: result.data.serviceAuth,
        githubConnection: result.data.githubConnection,
        repositories: result.data.repositories,
        latestRun: result.data.latestRun,
      });
    }
  };

  const handleConnectGitHub = async () => {
    const token = invalidateInFlightOperations();
    isAuthScopeReadyRef.current = false;
    activeRunIdRef.current = null;
    setServerProgress(null);
    dispatch({
      type: "MUTATION_START",
      label: "GitHub 계정을 연결하고 있습니다...",
    });
    const result = await adapter.connectGitHub();
    if (!isMountedRef.current || token !== operationTokenRef.current) {
      return;
    }
    if (result.ok) {
      const isScopeReady =
        result.data.serviceAuth.status === "authenticated" &&
        result.data.githubConnection.status === "connected";
      isAuthScopeReadyRef.current = isScopeReady;
      const confirmedRun = isScopeReady ? result.data.latestRun ?? null : null;
      activeRunIdRef.current = confirmedRun?.runId ?? null;
      selectedRepoIdRef.current =
        confirmedRun?.repositoryId ??
        (selectedRepoIdRef.current &&
        result.data.repositories.some(
          (repo) => repo.repoId === selectedRepoIdRef.current
        )
          ? selectedRepoIdRef.current
          : result.data.repositories[0]?.repoId ?? null);
      dispatch({
        type: "AUTH_AND_CONNECTION_SYNCED",
        serviceAuth: result.data.serviceAuth,
        githubConnection: result.data.githubConnection,
        repositories: result.data.repositories,
        latestRun: confirmedRun,
        clearFault: true,
      });
    } else {
      if (
        result.serviceAuth &&
        result.serviceAuth.status !== "authenticated"
      ) {
        isAuthScopeReadyRef.current = false;
        activeRunIdRef.current = null;
        selectedRepoIdRef.current = null;
      }
      dispatch({
        type: "UNCONFIRMED_FAULT",
        fault: result.fault,
        serviceAuth: result.serviceAuth,
      });
    }
  };

  const handleDisconnectGitHub = async () => {
    const token = invalidateInFlightOperations();
    isAuthScopeReadyRef.current = false;
    activeRunIdRef.current = null;
    selectedRepoIdRef.current = null;
    setServerProgress(null);
    dispatch({
      type: "MUTATION_START",
      label: "GitHub 연결을 해제하고 있습니다...",
    });
    const result = await adapter.disconnectGitHub();
    if (!isMountedRef.current || token !== operationTokenRef.current) {
      return;
    }
    if (result.ok) {
      isAuthScopeReadyRef.current = false;
      activeRunIdRef.current = null;
      selectedRepoIdRef.current = null;
      dispatch({
        type: "AUTH_AND_CONNECTION_SYNCED",
        serviceAuth: result.data.serviceAuth,
        githubConnection: result.data.githubConnection,
        repositories: result.data.repositories,
        latestRun: result.data.latestRun,
      });
    }
  };

  const handleSimulateGitHubRevoked = async () => {
    if (!harness) return;
    const token = invalidateInFlightOperations();
    isAuthScopeReadyRef.current = false;
    activeRunIdRef.current = null;
    selectedRepoIdRef.current = null;
    setServerProgress(null);
    dispatch({
      type: "MUTATION_START",
      label: "GitHub 권한 해제 상태를 반영하고 있습니다...",
    });
    const result = await harness.simulateGitHubPermissionRevoked();
    if (!isMountedRef.current || token !== operationTokenRef.current) {
      return;
    }
    if (result.ok) {
      isAuthScopeReadyRef.current = false;
      const revokedRun =
        result.data.latestRun?.status === "permission_revoked"
          ? result.data.latestRun
          : null;
      activeRunIdRef.current = revokedRun?.runId ?? null;
      selectedRepoIdRef.current = null;
      dispatch({
        type: "AUTH_AND_CONNECTION_SYNCED",
        serviceAuth: result.data.serviceAuth,
        githubConnection: result.data.githubConnection,
        repositories: result.data.repositories,
        latestRun: revokedRun,
      });
    }
  };

  const handleSubmitImport = async () => {
    // Guard 1: Synchronous in-flight or active-run lock blocks duplicate calls!
    if (inFlightSubmitTokenRef.current !== null || isImportRequestLocked(state)) {
      dispatch({
        type: "DUPLICATE_ATTEMPT_BLOCKED",
        message:
          state.activeRun?.status === "running"
            ? "이미 프로젝트 불러오기가 실행 중입니다. 중복 실행을 방지했으며 추가 요청을 보내지 않았습니다."
            : "이미 프로젝트 불러오기 요청을 전송 중입니다. 서버 응답을 기다려 주세요. 중복 요청을 방지했습니다.",
      });
      return;
    }

    // Guard 2: Block duplicate import for an already succeeded repository
    if (isSelectedRepositoryImportSucceeded(state)) {
      const matchingSucceededRun =
        state.activeRun &&
        state.activeRun.repositoryId === state.selectedRepoId &&
        isFullSuccessRun(state.activeRun)
          ? state.activeRun
          : null;
      const selectedRepo = state.repositories.find(
        (repo) => repo.repoId === state.selectedRepoId
      );
      const repoLabel =
        matchingSucceededRun?.repositoryFullName ??
        selectedRepo?.fullName ??
        state.selectedRepoId ??
        "선택한 저장소";
      dispatch({
        type: "DUPLICATE_ATTEMPT_BLOCKED",
        message: `선택한 저장소(${repoLabel})의 활동 내역 불러오기가 이미 성공으로 확인되었습니다. 같은 저장소에 중복 요청을 보내지 않았습니다.`,
      });
      return;
    }

    if (
      !isAuthScopeReadyRef.current ||
      !canSubmitInitialImport(state) ||
      !state.selectedRepoId
    ) {
      return;
    }

    const token = invalidateInFlightOperations();
    inFlightSubmitTokenRef.current = token;
    setServerProgress(null);

    dispatch({
      type: "SUBMIT_IMPORT_START",
      label:
        "GitHub 프로젝트 불러오기 요청을 전송하고 있습니다. 서버 응답을 받기 전에는 시작이 확정되지 않습니다.",
    });

    try {
      const result = await adapter.startInitialImport({
        repoId: state.selectedRepoId,
      });

      if (!isMountedRef.current || token !== operationTokenRef.current) {
        return;
      }

      if (result.ok) {
        activeRunIdRef.current = result.data.run.runId;
        selectedRepoIdRef.current = result.data.run.repositoryId;
        dispatch({
          type: "RUN_UPDATED_FROM_SERVER",
          run: result.data.run,
          githubConnection: result.data.githubConnection,
          recoveryNotice: result.data.recoveryNotice ?? null,
          pendingRetry: result.data.pendingRetry,
        });
      } else {
        const isRecoverableConflict =
          result.fault.httpStatus === 409 &&
          result.fault.errorCode !== "IDEMPOTENCY_CONFLICT" &&
          result.fault.errorCode !== "IDEMPOTENCY_KEY_EXPIRED" &&
          result.fault.errorCode !== "RESOURCE_VERSION_CONFLICT";

        if (
          isRecoverableConflict &&
          adapter.recoverRepositoryRun &&
          isAuthScopeReadyRef.current &&
          state.selectedRepoId
        ) {
          const recovery = await adapter.recoverRepositoryRun({
            repoId: state.selectedRepoId,
            knownRunId: null,
          });
          if (!isMountedRef.current || token !== operationTokenRef.current) {
            return;
          }
          if (recovery.ok && recovery.data.run) {
            const recoveredRun = recovery.data.run;
            activeRunIdRef.current = recoveredRun.runId;
            selectedRepoIdRef.current = recoveredRun.repositoryId;
            const noticeMessage =
              recoveredRun.status === "succeeded"
                ? `이미 불러온 프로젝트라 기존 결과를 보여드려요 (${recoveredRun.runId}).`
                : recoveredRun.status === "running"
                  ? `이미 진행 중인 가져오기 작업에 연결했습니다 (${recoveredRun.runId}).`
                  : `이미 기록된 프로젝트 불러오기 결과를 불러왔습니다 (${recoveredRun.runId}).`;
            dispatch({
              type: "RUN_UPDATED_FROM_SERVER",
              run: recoveredRun,
              githubConnection: recovery.data.githubConnection,
              recoveryNotice: {
                kind: "attached_existing_run",
                message: noticeMessage,
                restoredAt: recovery.data.checkedAt,
              },
              pendingRetry: recovery.data.pendingRetry,
            });
            return;
          }
          if (
            !recovery.ok &&
            ((recovery.serviceAuth &&
              recovery.serviceAuth.status !== "authenticated") ||
              recovery.workspaceAccessRevoked)
          ) {
            isAuthScopeReadyRef.current = false;
            activeRunIdRef.current = null;
            selectedRepoIdRef.current = null;
            dispatch({
              type: "UNCONFIRMED_FAULT",
              fault: recovery.fault,
              serviceAuth: recovery.serviceAuth,
              workspaceAccessRevoked: recovery.workspaceAccessRevoked,
              clearActiveRun: recovery.clearActiveRun,
              pendingRetry: recovery.pendingRetry,
            });
            return;
          }
        }

        if (
          (result.serviceAuth &&
            result.serviceAuth.status !== "authenticated") ||
          result.workspaceAccessRevoked
        ) {
          isAuthScopeReadyRef.current = false;
          activeRunIdRef.current = null;
          selectedRepoIdRef.current = null;
        } else if (result.clearActiveRun) {
          activeRunIdRef.current = null;
        }
        dispatch({
          type: "UNCONFIRMED_FAULT",
          fault: result.fault,
          serviceAuth: result.serviceAuth,
          workspaceAccessRevoked: result.workspaceAccessRevoked,
          clearActiveRun: result.clearActiveRun,
          pendingRetry: result.pendingRetry,
        });
      }
    } finally {
      if (inFlightSubmitTokenRef.current === token) {
        inFlightSubmitTokenRef.current = null;
      }
    }
  };

  const handleRetryImport = async () => {
    if (
      inFlightSubmitTokenRef.current !== null ||
      !isAuthScopeReadyRef.current ||
      state.workspaceAccessRevoked ||
      !state.activeRun ||
      activeRunIdRef.current !== state.activeRun.runId
    ) {
      return;
    }
    if (!canExposeRetryAction(state)) {
      return;
    }

    const token = invalidateInFlightOperations();
    inFlightSubmitTokenRef.current = token;
    const targetRunId = state.activeRun.runId;
    const expectedRunVersion = state.activeRun.runVersion;
    setServerProgress(null);
    dispatch({
      type: "RETRY_IMPORT_START",
      label:
        "중단된 지점에서 다시 시도 요청을 전송하고 있습니다. 서버 응답을 받기 전에는 시작이 확정되지 않습니다.",
    });

    try {
      const result = await adapter.retryImportRun(targetRunId, {
        mode: "new_retry",
        expectedRunVersion,
      });
      if (!isMountedRef.current || token !== operationTokenRef.current) {
        return;
      }
      if (result.ok) {
        activeRunIdRef.current = result.data.run.runId;
        selectedRepoIdRef.current = result.data.run.repositoryId;
        dispatch({
          type: "RUN_UPDATED_FROM_SERVER",
          run: result.data.run,
          githubConnection: result.data.githubConnection,
          recoveryNotice: result.data.recoveryNotice ?? null,
          pendingRetry: result.data.pendingRetry,
        });
      } else {
        if (
          (result.serviceAuth &&
            result.serviceAuth.status !== "authenticated") ||
          result.workspaceAccessRevoked
        ) {
          isAuthScopeReadyRef.current = false;
          activeRunIdRef.current = null;
          selectedRepoIdRef.current = null;
        } else if (result.clearActiveRun) {
          activeRunIdRef.current = null;
        }
        dispatch({
          type: "UNCONFIRMED_FAULT",
          fault: result.fault,
          serviceAuth: result.serviceAuth,
          workspaceAccessRevoked: result.workspaceAccessRevoked,
          clearActiveRun: result.clearActiveRun,
          pendingRetry: result.pendingRetry,
        });
      }
    } finally {
      if (inFlightSubmitTokenRef.current === token) {
        inFlightSubmitTokenRef.current = null;
      }
    }
  };

  const handleResendPendingRetry = async () => {
    if (
      inFlightSubmitTokenRef.current !== null ||
      !isAuthScopeReadyRef.current ||
      state.workspaceAccessRevoked ||
      !state.pendingRetry
    ) {
      return;
    }

    const pending = state.pendingRetry;
    const token = invalidateInFlightOperations();
    inFlightSubmitTokenRef.current = token;
    setServerProgress(null);
    dispatch({
      type: "RETRY_IMPORT_START",
      label: `이전 미확정 재시도 요청(v${pending.expectedRunVersion})을 원래 요청 키 그대로 다시 전송하고 있습니다.`,
    });

    try {
      const result = await adapter.retryImportRun(pending.runId, {
        mode: "resend_pending",
      });
      if (!isMountedRef.current || token !== operationTokenRef.current) {
        return;
      }
      if (result.ok) {
        activeRunIdRef.current = result.data.run.runId;
        selectedRepoIdRef.current = result.data.run.repositoryId;
        dispatch({
          type: "RUN_UPDATED_FROM_SERVER",
          run: result.data.run,
          githubConnection: result.data.githubConnection,
          recoveryNotice: result.data.recoveryNotice ?? null,
          pendingRetry: result.data.pendingRetry,
        });
      } else {
        if (
          (result.serviceAuth &&
            result.serviceAuth.status !== "authenticated") ||
          result.workspaceAccessRevoked
        ) {
          isAuthScopeReadyRef.current = false;
          activeRunIdRef.current = null;
          selectedRepoIdRef.current = null;
        } else if (result.clearActiveRun) {
          activeRunIdRef.current = null;
        }
        dispatch({
          type: "UNCONFIRMED_FAULT",
          fault: result.fault,
          serviceAuth: result.serviceAuth,
          workspaceAccessRevoked: result.workspaceAccessRevoked,
          clearActiveRun: result.clearActiveRun,
          pendingRetry: result.pendingRetry,
        });
      }
    } finally {
      if (inFlightSubmitTokenRef.current === token) {
        inFlightSubmitTokenRef.current = null;
      }
    }
  };

  const handleResetActiveRun = async () => {
    if (inFlightSubmitTokenRef.current !== null || isImportRequestLocked(state)) {
      dispatch({
        type: "DUPLICATE_ATTEMPT_BLOCKED",
        message: "진행 중인 작업이 완료된 후 초기화할 수 있습니다.",
      });
      return;
    }
    const token = invalidateInFlightOperations();
    setServerProgress(null);
    dispatch({
      type: "MUTATION_START",
      label: "이전 진행 결과를 초기화하고 있습니다...",
    });
    const result = await adapter.resetActiveRun();
    if (!isMountedRef.current || token !== operationTokenRef.current) {
      return;
    }
    if (result.ok) {
      activeRunIdRef.current = null;
      dispatch({
        type: "AUTH_AND_CONNECTION_SYNCED",
        serviceAuth: result.data.serviceAuth,
        githubConnection: result.data.githubConnection,
        repositories: result.data.repositories,
        latestRun: null,
        clearFault: true,
      });
      dispatch({ type: "RESET_TO_IDLE_SELECTION" });
    }
  };

  const isBusyConnection =
    state.phase === "bootstrapping" || state.phase === "mutating_connection";
  const eventInboxEligible = canEnterEventInbox(state);
  const [activeWorkspaceTab, setActiveWorkspaceTab] = useState<
    "import" | "event_inbox"
  >("import");

  useEffect(() => {
    if (!eventInboxEligible && activeWorkspaceTab === "event_inbox") {
      setActiveWorkspaceTab("import");
    }
  }, [eventInboxEligible, activeWorkspaceTab]);

  const isAuthenticated = state.serviceAuth.status === "authenticated";
  const isGitHubConnected = state.githubConnection.status === "connected";
  const repoSucceeded = isSelectedRepositoryImportSucceeded(state);

  const wizardSteps: WizardStepItem[] = [
    {
      id: "service-login",
      label: "1. 서비스 로그인",
      status:
        state.serviceAuth.status === "session_expired"
          ? "error"
          : isAuthenticated
            ? "completed"
            : "current",
      hint: isAuthenticated ? "완료" : "계정 확인 필요",
    },
    {
      id: "github-connect",
      label: "2. GitHub 연결",
      status:
        state.githubConnection.status === "permission_revoked"
          ? "error"
          : isAuthenticated && isGitHubConnected
            ? "completed"
            : isAuthenticated
              ? "current"
              : "upcoming",
      hint:
        isAuthenticated && isGitHubConnected
          ? "읽기 전용 연결됨"
          : "공개 저장소 접근",
    },
    {
      id: "repo-select",
      label: "3. 저장소 선택",
      status: repoSucceeded
        ? "completed"
        : isAuthenticated && isGitHubConnected && !state.workspaceAccessRevoked
          ? "current"
          : "upcoming",
      hint: repoSucceeded ? "불러오기 완료" : "최근 12개월 분석",
    },
  ];

  const handleRetryBootstrapFromSkeleton = useCallback(() => {
    setLocalLoadStartedAtMs(Date.now());
    if (onShellRetry) {
      onShellRetry();
      return;
    }
    void runBootstrap(false);
  }, [onShellRetry, runBootstrap]);

  if (state.phase === "bootstrapping") {
    return (
      <WorkspaceLoadingSkeleton
        testId={loadingTestId ?? "import-journey-loading"}
        showHeader={!embeddedInShell}
        startedAtMs={loadingStartedAtMs ?? localLoadStartedAtMs}
        slowThresholdMs={loadingSlowThresholdMs}
        onRetry={handleRetryBootstrapFromSkeleton}
      />
    );
  }

  if (
    !hasSucceededBootstrapRef.current &&
    state.serviceAuth.status === "authenticating" &&
    state.unconfirmedFault
  ) {
    return (
      <div className="saas-state-card">
        <Card role="alert" data-testid="import-bootstrap-error">
          <CardHeader>
            <CardTitle>작업 공간을 불러오지 못했습니다</CardTitle>
            <CardDescription>{state.unconfirmedFault.message}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="action-row">
              <Button
                variant="outline"
                size="sm"
                data-testid="import-bootstrap-retry-button"
                onClick={handleRetryBootstrapFromSkeleton}
              >
                <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                다시 시도
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="page-shell">
      <a href="#main-content" className="skip-link">
        본문으로 건너뛰기
      </a>

      {!embeddedInShell && (
        <header className="page-header">
          <div
            className={`page-header__inner ${
              activeWorkspaceTab === "event_inbox"
                ? "page-header__inner--wide"
                : ""
            }`}
          >
            <div className="page-header__nav-row">
              <div className="brand-row">
                <BrandMark />
                <div>
                  <p className="brand-kicker">Career Memory</p>
                  <h1 className="page-title">GitHub 프로젝트 불러오기</h1>
                </div>
              </div>
              <div className="action-row">
                <Button asChild variant="outline" size="sm">
                  <a href="/search" data-testid="open-memory-ops-link">
                    검색 및 관리
                  </a>
                </Button>
              </div>
            </div>
            <p className="page-lead">
              계정과 GitHub을 연결한 뒤 공개 저장소 1곳을 선택해 최근 12개월
              활동을 정리합니다.
            </p>
          </div>
        </header>
      )}

      <main
        id="main-content"
        className={`main-content ${
          activeWorkspaceTab === "event_inbox" ? "main-content--wide" : ""
        }`}
        tabIndex={-1}
      >
        {embeddedInShell && activeWorkspaceTab !== "event_inbox" && (
          <div className="section-header">
            <h1 className="page-title">GitHub 프로젝트 불러오기</h1>
            <p className="section-subtitle">
              공개 저장소 1곳을 선택하면 최근 12개월 활동을 분석해 경력 이벤트로
              정리합니다.
            </p>
          </div>
        )}

        {eventInboxEligible && (
          <nav
            aria-label="작업 공간 단계 전환"
            className="workspace-tab-bar"
            data-testid="workspace-tab-bar"
          >
            <Button
              variant={activeWorkspaceTab === "import" ? "primary" : "outline"}
              size="sm"
              data-testid="tab-import-journey"
              onClick={() => setActiveWorkspaceTab("import")}
            >
              1. 프로젝트 불러오기
            </Button>
            <Button
              variant={
                activeWorkspaceTab === "event_inbox" ? "primary" : "outline"
              }
              size="sm"
              data-testid="tab-event-inbox"
              onClick={() => setActiveWorkspaceTab("event_inbox")}
            >
              2. 경력 이벤트 검토
            </Button>
            <Button asChild variant="ghost" size="sm">
              <a
                href="/event-review"
                data-testid="direct-event-review-route-link"
              >
                전체 화면에서 이벤트 검토
              </a>
            </Button>
          </nav>
        )}

        {activeWorkspaceTab === "event_inbox" && eventInboxEligible ? (
          <EventInboxApp
            embedded
            adapter={eventReviewAdapter}
            harness={eventReviewHarness}
            sourceResourceId={state.activeRun?.repositoryId}
            repositoryLabel={state.activeRun?.repositoryFullName}
            onBackToImport={() => setActiveWorkspaceTab("import")}
          />
        ) : (
          <>
            <WizardStepper
              steps={wizardSteps}
              testId="onboarding-wizard-stepper"
            />

            <ConnectionStatusPanel
              serviceAuth={state.serviceAuth}
              githubConnection={state.githubConnection}
              isBusy={isBusyConnection}
              onSignInService={() => void handleSignInService()}
              onSignOutService={() => void handleSignOutService()}
              onConnectGitHub={() => void handleConnectGitHub()}
              onDisconnectGitHub={() => void handleDisconnectGitHub()}
            />

            <RepositorySelector
              serviceAuth={state.serviceAuth}
              githubConnection={state.githubConnection}
              workspaceAccessRevoked={state.workspaceAccessRevoked}
              repositories={state.repositories}
              selectedRepoId={state.selectedRepoId}
              succeededRepoIds={state.succeededRepoIds}
              activeRun={state.activeRun}
              isSubmitting={
                state.phase === "submitting_import" ||
                state.phase === "retrying_import"
              }
              isRunActive={state.activeRun?.status === "running"}
              isSelectedRepoSucceeded={repoSucceeded}
              canOpenEventInbox={eventInboxEligible}
              canSubmit={canSubmitInitialImport(state)}
              duplicateGuardNotice={state.duplicateGuardNotice}
              onSelectRepo={handleSelectRepo}
              onSubmitImport={() => void handleSubmitImport()}
              onEnterEventInbox={() => setActiveWorkspaceTab("event_inbox")}
            />

            <ImportStatusPanel
              state={state}
              serverProgress={serverProgress}
              canOpenEventInbox={eventInboxEligible}
              onEnterEventInbox={() => setActiveWorkspaceTab("event_inbox")}
              onManualRefresh={() => {
                if (state.activeRun) {
                  void pollOnce(state.activeRun.runId, true);
                }
              }}
              onRetryImport={() => void handleRetryImport()}
              onResendPendingRetry={() => void handleResendPendingRetry()}
              onReconcileAfterFault={() => void handleRecoverStatus()}
              onCheckRepositoryStatus={() => void handleRecoverStatus()}
              onReconnectGitHub={() => void handleConnectGitHub()}
              onReAuthenticateService={() => void handleSignInService()}
            />

            {harness && (
              <PrototypeScenarioBar
                scenarioId={state.scenarioId}
                disabled={
                  state.phase === "submitting_import" ||
                  state.phase === "retrying_import"
                }
                isAuthenticated={isAuthenticated}
                isGitHubConnected={isGitHubConnected}
                onScenarioChange={handleScenarioChange}
                onSimulateReloadRecovery={() => void runBootstrap(true)}
                onSimulatePollNetworkError={() => {
                  harness.simulateNextPollNetworkFailure();
                  if (state.activeRun?.status === "running") {
                    void pollOnce(state.activeRun.runId, true);
                  }
                }}
                onSimulateSessionExpired={() =>
                  void handleSimulateSessionExpired()
                }
                onSimulateGitHubRevoked={() =>
                  void handleSimulateGitHubRevoked()
                }
                onResetPrototype={() => void handleResetActiveRun()}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}
