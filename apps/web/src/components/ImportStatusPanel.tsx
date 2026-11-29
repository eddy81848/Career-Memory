"use client";

import React, { useEffect, useState } from "react";
import {
  ArrowRight,
  Clock,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DisclosureAccordion,
  InfoTooltip,
  Progress,
  StageProgressStepper,
  type BadgeTone,
  type ProgressTone,
} from "@/components/ui";
import {
  buildDefaultPlanScope,
  computeImportProgress,
  describeFailureReason,
  formatElapsedTime,
  isPolicyOrSourceBlockedRun,
  resolveContractStatus,
} from "@/domain/import-status-presenter";
import {
  canExposeRetryAction,
  hasDerivedStageLag,
  isSelectedRepositoryImportSucceeded,
} from "@/domain/state-machine";
import type {
  ContractImportState,
  ImportJourneyState,
  ImportRunProgressSnapshot,
  ImportRunStatus,
} from "@/domain/view-models";

interface ImportStatusPanelProps {
  state: ImportJourneyState;
  serverProgress?: ImportRunProgressSnapshot | null;
  canOpenEventInbox?: boolean;
  onEnterEventInbox?: () => void;
  onManualRefresh: () => void;
  onRetryImport: () => void;
  onResendPendingRetry?: () => void;
  onReconcileAfterFault: () => void;
  onCheckRepositoryStatus?: () => void;
  onReconnectGitHub: () => void;
  onReAuthenticateService: () => void;
}

function getRunStatusBanner(
  status: ImportRunStatus,
  contractStatus: ContractImportState
): {
  badgeText: string;
  headline: string;
  tone: BadgeTone;
  progressTone: ProgressTone;
} {
  switch (status) {
    case "running":
      if (contractStatus === "PENDING") {
        return {
          badgeText: "대기 중",
          headline: "요청이 접수되어 분석 시작을 기다리고 있습니다",
          tone: "info",
          progressTone: "default",
        };
      }
      return {
        badgeText: "분석 중",
        headline: "GitHub 프로젝트 활동 내역을 불러오고 있습니다",
        tone: "info",
        progressTone: "default",
      };
    case "succeeded":
      return {
        badgeText: "불러오기 완료",
        headline: "프로젝트 활동 내역 불러오기가 완료되었습니다",
        tone: "success",
        progressTone: "success",
      };
    case "partial":
      return {
        badgeText: "일부만 불러옴",
        headline: "일부 활동 내역만 불러온 상태에서 중단되었습니다",
        tone: "warning",
        progressTone: "warning",
      };
    case "limit_reached":
      return {
        badgeText: "수집 한도 도달",
        headline: "분석 가능한 최대 항목 수에 도달해 중단되었습니다",
        tone: "warning",
        progressTone: "warning",
      };
    case "canceled":
      return {
        badgeText: "취소됨",
        headline: "프로젝트 불러오기가 취소되었습니다",
        tone: "neutral",
        progressTone: "default",
      };
    case "failed":
      return {
        badgeText: "불러오기 실패",
        headline: "프로젝트를 불러오는 중 문제가 발생했습니다",
        tone: "danger",
        progressTone: "danger",
      };
    case "permission_revoked":
      return {
        badgeText: "GitHub 연결 필요",
        headline: "GitHub 읽기 권한이 해제되어 중단되었습니다",
        tone: "danger",
        progressTone: "danger",
      };
  }
}

export function ImportStatusPanel({
  state,
  serverProgress = null,
  canOpenEventInbox = false,
  onEnterEventInbox,
  onManualRefresh,
  onRetryImport,
  onResendPendingRetry,
  onReconcileAfterFault,
  onCheckRepositoryStatus,
  onReconnectGitHub,
  onReAuthenticateService,
}: ImportStatusPanelProps) {
  const {
    phase,
    activeRun,
    pendingActionLabel,
    unconfirmedFault,
    recoveryNotice,
    pendingRetry,
    workspaceAccessRevoked,
  } = state;

  const isSubmittingOrRetrying =
    phase === "submitting_import" || phase === "retrying_import";
  const isBusy =
    phase === "bootstrapping" ||
    isSubmittingOrRetrying ||
    phase === "refreshing_status";

  const isRunning = activeRun?.status === "running";
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [submitStartedAtIso, setSubmitStartedAtIso] = useState<string | null>(
    null
  );

  useEffect(() => {
    if (isSubmittingOrRetrying) {
      setSubmitStartedAtIso((prev) => prev ?? new Date().toISOString());
    } else {
      setSubmitStartedAtIso(null);
    }
  }, [isSubmittingOrRetrying]);

  // Live 1-second timer while submitting or running
  useEffect(() => {
    if (!isSubmittingOrRetrying && !isRunning) {
      return;
    }
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, [isSubmittingOrRetrying, isRunning]);

  const showRetryButton = canExposeRetryAction(state);
  const showResendPendingRetryPanel = Boolean(
    pendingRetry &&
      onResendPendingRetry &&
      !workspaceAccessRevoked &&
      state.serviceAuth.status === "authenticated" &&
      state.githubConnection.status === "connected"
  );
  const derivedLag = hasDerivedStageLag(activeRun);
  const selectedRepoAlreadySucceeded = isSelectedRepositoryImportSucceeded(state);

  const submittingElapsed = isSubmittingOrRetrying
    ? formatElapsedTime(submitStartedAtIso, null, nowMs, true)
    : null;

  return (
    <section
      aria-labelledby="import-status-heading"
      aria-busy={isBusy}
      data-testid="import-status-panel"
    >
      <Card>
        <CardHeader>
          <div className="section-header__row">
            <div className="section-header__title-wrap">
              <CardTitle id="import-status-heading">진행 상태</CardTitle>
              <InfoTooltip
                testId="status-info-tooltip"
                label="진행 상태 구분 안내"
                content="활동 내역 불러오기 완료와 경력 이벤트 정리 단계는 별도로 추적됩니다. 새로고침 후에도 진행 상태와 경과 시간이 복원됩니다."
              />
            </div>
          </div>
        </CardHeader>

        <CardContent>
          {/* Reload recovery / 409 existing-run attachment polite announcement */}
          {recoveryNotice && (
            <div
              className="inline-alert inline-alert--info"
              role="status"
              aria-live="polite"
              data-testid="reload-recovery-notice"
            >
              <strong>
                {recoveryNotice.kind === "attached_existing_run"
                  ? activeRun?.status === "succeeded"
                    ? "기존 결과 안내:"
                    : activeRun?.status === "running"
                      ? "진행 중인 작업 연결:"
                      : "기존 실행 안내:"
                  : "상태 복구:"}
              </strong>{" "}
              {recoveryNotice.message}
            </div>
          )}

          {/* Immediate loading feedback while awaiting server confirmation (non-optimistic) */}
          {(phase === "bootstrapping" ||
            phase === "submitting_import" ||
            phase === "retrying_import" ||
            phase === "refreshing_status") && (
            <div
              className="status-banner status-banner--info"
              role="status"
              aria-live="polite"
              data-testid="pending-status-banner"
            >
              <div className="status-banner__top">
                <Badge tone="info">
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  {phase === "bootstrapping"
                    ? "상태 확인 중"
                    : isSubmittingOrRetrying
                      ? "요청 전송 중 — 서버 확인 대기"
                      : "최신 상태 확인 중"}
                </Badge>
                {submittingElapsed && (
                  <span
                    className="progress-overview__timer mono"
                    data-testid="import-elapsed-time"
                  >
                    <Clock className="ui-icon-xs" aria-hidden="true" />
                    {submittingElapsed.label}
                  </span>
                )}
              </div>
              {isSubmittingOrRetrying && (
                <Progress
                  value={5}
                  tone="default"
                  data-testid="import-overall-progress"
                  aria-label="요청 전송 중 5%"
                />
              )}
              <p className="status-banner__headline">
                {pendingActionLabel ??
                  "서버 응답을 기다리고 있습니다. 응답이 도착하기 전에는 시작이 확정되지 않습니다."}
              </p>
              {isSubmittingOrRetrying && (
                <p className="status-banner__detail">
                  중복 실행을 방지하기 위해 서버 응답이 도착할 때까지 추가 요청이
                  잠깁니다.
                </p>
              )}
            </div>
          )}

          {/* Unconfirmed fault banner with clear cause and immediate recovery action */}
          {unconfirmedFault && (
            <div
              className={`status-banner ${
                unconfirmedFault.kind === "uncertain_outcome" ||
                unconfirmedFault.kind === "network_error" ||
                unconfirmedFault.kind === "version_conflict" ||
                unconfirmedFault.kind === "auth_verification_unavailable" ||
                unconfirmedFault.kind === "resource_not_found"
                  ? "status-banner--warning"
                  : "status-banner--danger"
              }`}
              role="alert"
              aria-live="assertive"
              data-testid="unconfirmed-fault-banner"
              data-fault-kind={unconfirmedFault.kind}
              data-error-code={unconfirmedFault.errorCode ?? ""}
            >
              <div className="status-banner__top">
                <Badge
                  tone={
                    unconfirmedFault.kind === "uncertain_outcome" ||
                    unconfirmedFault.kind === "network_error" ||
                    unconfirmedFault.kind === "version_conflict" ||
                    unconfirmedFault.kind === "auth_verification_unavailable" ||
                    unconfirmedFault.kind === "resource_not_found"
                      ? "warning"
                      : "danger"
                  }
                >
                  {unconfirmedFault.kind === "session_expired"
                    ? "세션 만료 — 요청 미확정"
                    : unconfirmedFault.kind === "workspace_scope_violation"
                      ? "Workspace 접근 권한 없음 (로그인 유지)"
                      : unconfirmedFault.kind === "resource_not_found"
                        ? "대상 확인 불가 (HTTP 404)"
                        : unconfirmedFault.kind === "auth_verification_unavailable"
                          ? "인증 확인 일시 지연 (HTTP 503 · 로그인 유지)"
                          : unconfirmedFault.kind === "version_conflict"
                            ? "실행 상태 변경 충돌 (HTTP 409)"
                            : unconfirmedFault.kind === "network_error"
                              ? "네트워크 오류 — 처리 미확정"
                              : unconfirmedFault.kind === "uncertain_outcome"
                                ? `처리 여부 미확정${unconfirmedFault.httpStatus ? ` (HTTP ${unconfirmedFault.httpStatus})` : ""}`
                                : unconfirmedFault.kind === "request_rejected"
                                  ? `요청 처리 불가${unconfirmedFault.httpStatus ? ` (HTTP ${unconfirmedFault.httpStatus})` : ""}`
                                  : "중복 충돌 — 요청 거절"}
                </Badge>
              </div>
              <p className="status-banner__headline">{unconfirmedFault.title}</p>
              <p className="status-banner__detail">{unconfirmedFault.message}</p>
              <p className="status-banner__guidance">
                <strong>다음 조치:</strong> {unconfirmedFault.actionGuidance}
              </p>

              <div className="action-row">
                {unconfirmedFault.kind === "session_expired" && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={onReAuthenticateService}
                    disabled={isBusy}
                  >
                    서비스 다시 로그인
                  </Button>
                )}
                {!workspaceAccessRevoked &&
                  (unconfirmedFault.kind === "network_error" ||
                    unconfirmedFault.kind === "uncertain_outcome" ||
                    unconfirmedFault.kind === "version_conflict" ||
                    unconfirmedFault.kind === "auth_verification_unavailable" ||
                    unconfirmedFault.kind === "resource_not_found" ||
                    unconfirmedFault.kind === "duplicate_conflict" ||
                    unconfirmedFault.kind === "request_rejected") && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={onReconcileAfterFault}
                      disabled={isBusy}
                    >
                      <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                      서버 상태 다시 확인
                    </Button>
                  )}
              </div>
            </div>
          )}

          {/* Explicit resend panel for a previous unconfirmed retry */}
          {showResendPendingRetryPanel && pendingRetry && (
            <div
              className="status-banner status-banner--warning"
              role="region"
              aria-label="이전 미확정 재시도 재전송"
              data-testid="pending-retry-resend-panel"
            >
              <div className="status-banner__top">
                <Badge tone="warning">이전 미확정 재시도 재전송</Badge>
                <span className="mono run-id-chip">
                  {pendingRetry.runId} · v{pendingRetry.expectedRunVersion}
                </span>
              </div>
              <p className="status-banner__headline">
                이전 미확정 재시도 요청을 원래 요청 키 그대로 다시 보낼 수 있습니다
              </p>
              <p className="status-banner__detail">
                동일한 요청 키와 버전(v{pendingRetry.expectedRunVersion})으로 다시
                전송합니다. 서버가 이미 접수했다면 기존 응답만 복구하고, 미접수
                상태였다면 새 작업의 최초 접수가 될 수 있습니다.
              </p>
              <div className="action-row">
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="resend-pending-retry-button"
                  onClick={onResendPendingRetry}
                  disabled={isBusy}
                >
                  이전 미확정 재시도 그대로 재전송 (v{pendingRetry.expectedRunVersion})
                </Button>
              </div>
            </div>
          )}

          {/* Idle state */}
          {!activeRun && !isBusy && !unconfirmedFault && (
            <div className="empty-state" role="status" data-testid="import-idle-state">
              <p className="empty-state__title">
                {selectedRepoAlreadySucceeded
                  ? "선택한 저장소의 활동 내역을 이미 불러왔습니다"
                  : "아직 불러오기 기록이 없습니다"}
              </p>
              <p className="empty-state__body">
                {selectedRepoAlreadySucceeded
                  ? "최신 처리 상태를 확인하려면 아래 버튼을 누르거나 다른 공개 저장소를 선택해 주세요."
                  : "위에서 공개 저장소를 선택하고 'GitHub 프로젝트 불러오기'를 누르면 실시간 진행률이 여기에 표시됩니다."}
              </p>
              {onCheckRepositoryStatus &&
                !workspaceAccessRevoked &&
                state.serviceAuth.status === "authenticated" &&
                state.githubConnection.status === "connected" &&
                state.selectedRepoId && (
                  <div className="action-row">
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="check-repository-status-button"
                      onClick={onCheckRepositoryStatus}
                      disabled={isBusy}
                    >
                      <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                      서버 상태 확인
                    </Button>
                  </div>
                )}
            </div>
          )}

          {/* Active / Terminal Server-Reported Run */}
          {activeRun &&
            state.serviceAuth.status === "authenticated" &&
            !workspaceAccessRevoked &&
            (() => {
              const contractStatus = resolveContractStatus(activeRun);
              const banner = getRunStatusBanner(activeRun.status, contractStatus);
              const planScope =
                activeRun.planScope ??
                buildDefaultPlanScope(
                  state.repositories.find(
                    (repo) => repo.repoId === activeRun.repositoryId
                  ) ?? null,
                  activeRun.observedAt ?? activeRun.updatedAt
                );
              const policyOrSourceBlocked = isPolicyOrSourceBlockedRun(activeRun);
              const failureReasonInfo = describeFailureReason(
                activeRun.failureReason ?? activeRun.error?.code ?? null,
                activeRun.sourceDrift
              );
              const isTerminalRun = activeRun.status !== "running";
              const isNonResumableTerminal =
                !activeRun.retryPolicy.allowed &&
                (activeRun.status === "partial" ||
                  activeRun.status === "limit_reached" ||
                  activeRun.status === "failed" ||
                  activeRun.status === "canceled");
              const isAlert =
                activeRun.status === "failed" ||
                activeRun.status === "permission_revoked" ||
                activeRun.status === "partial" ||
                activeRun.status === "limit_reached";

              const progress = computeImportProgress(activeRun, serverProgress);
              const effectiveStartedAt =
                serverProgress?.startedAt ?? activeRun.startedAt;
              const elapsed = formatElapsedTime(
                effectiveStartedAt,
                activeRun.completedAt ?? activeRun.updatedAt,
                nowMs,
                !isTerminalRun
              );

              const stepperStages = progress.stages.map((stage) => ({
                id: stage.key,
                label: stage.label,
                status: stage.status,
                percent: stage.percent,
                statusLabel: stage.statusLabel,
                detail: stage.detail,
                testId:
                  stage.key === "event_normalization"
                    ? "derived-stage-event_normalization"
                    : stage.key === "search_indexing"
                      ? "derived-stage-timeline_indexing"
                      : `import-stage-${stage.key}`,
              }));

              return (
                <div className="run-container" data-testid="import-run-details">
                  {/* Overall Progress & Status Overview */}
                  <div
                    className={`status-banner status-banner--${banner.tone}`}
                    role={isAlert ? "alert" : "status"}
                    aria-live={isAlert ? "assertive" : "polite"}
                    data-testid="run-status-banner"
                    data-run-status={activeRun.status}
                    data-contract-status={contractStatus}
                    data-run-id={activeRun.runId}
                    data-run-version={activeRun.runVersion ?? ""}
                  >
                    <div className="status-banner__top">
                      <div className="status-banner__badges">
                        <Badge tone={banner.tone} data-testid="run-status-badge">
                          {!isTerminalRun && (
                            <Loader2
                              className="ui-icon-xs ui-spin"
                              aria-hidden="true"
                            />
                          )}
                          {banner.badgeText}
                        </Badge>
                        <span className="run-id-chip mono">
                          {activeRun.repositoryFullName}
                        </span>
                      </div>

                      <div className="progress-overview__metrics">
                        <span
                          className="progress-overview__percent mono"
                          data-testid="import-overall-percent"
                        >
                          {progress.overallPercent}%
                        </span>
                        <span
                          className="progress-overview__timer mono"
                          data-testid="import-elapsed-time"
                        >
                          <Clock className="ui-icon-xs" aria-hidden="true" />
                          {elapsed.label}
                        </span>
                      </div>
                    </div>

                    <Progress
                      value={progress.overallPercent}
                      tone={banner.progressTone}
                      data-testid="import-overall-progress"
                      aria-label={`전체 진행률 ${progress.overallPercent}%`}
                    />

                    <p className="status-banner__headline">{banner.headline}</p>
                    <p className="status-banner__detail">
                      {activeRun.progressMessage}
                    </p>
                  </div>

                  {/* Two-Layer Readiness Summary (Everyday Language) */}
                  <div className="readiness-grid" data-testid="readiness-breakdown">
                    <div className="subcard">
                      <div className="subcard__header">
                        <h3 className="subcard__title">활동 내역 수집</h3>
                        <Badge
                          tone={
                            activeRun.readiness.importReadyState === "ready"
                              ? "success"
                              : activeRun.readiness.importReadyState === "partial"
                                ? "warning"
                                : activeRun.readiness.importReadyState === "failed"
                                  ? "danger"
                                  : "info"
                          }
                          data-testid="import-ready-badge"
                        >
                          {activeRun.readiness.importReady
                            ? "활동 내역 불러오기 완료"
                            : activeRun.readiness.importReadyState === "partial"
                              ? "일부만 불러옴 (미완료)"
                              : !isTerminalRun
                                ? "불러오는 중"
                                : "불러오기 미완료"}
                        </Badge>
                      </div>
                      {activeRun.summary ? (
                        <p className="subcard__body">
                          커밋 <strong className="mono">{activeRun.summary.commitsCaptured}건</strong>{" "}
                          · Pull Request{" "}
                          <strong className="mono">
                            {activeRun.summary.pullRequestsCaptured}건
                          </strong>
                        </p>
                      ) : (
                        <p className="subcard__body">
                          {activeRun.readiness.importReady
                            ? "최근 12개월 활동 내역을 모두 불러왔습니다."
                            : !isTerminalRun
                              ? "최근 12개월 커밋과 Pull Request를 차례로 확인하고 있습니다."
                              : "활동 내역 불러오기가 완료되지 않았습니다."}
                        </p>
                      )}
                    </div>

                    <div className="subcard">
                      <div className="subcard__header">
                        <h3 className="subcard__title">경력 이벤트 정리</h3>
                        <Badge
                          tone={
                            activeRun.readiness.derivedAllReady
                              ? "success"
                              : activeRun.readiness.processingStatus ===
                                    "BLOCKED_POLICY" ||
                                  activeRun.readiness.processingStatus ===
                                    "BLOCKED_SOURCE"
                                ? "danger"
                                : "warning"
                          }
                          data-testid="derived-ready-badge"
                        >
                          {activeRun.readiness.derivedAllReady
                            ? "경력 이벤트 정리 완료"
                            : activeRun.readiness.processingStatus ===
                                "BLOCKED_POLICY"
                              ? "정책 확인 필요로 일시 차단"
                              : activeRun.readiness.processingStatus ===
                                  "BLOCKED_SOURCE"
                                ? "저장소 접근 제한으로 일시 차단"
                                : "경력 이벤트 정리 미완료"}
                        </Badge>
                      </div>
                      <p className="subcard__body">
                        {activeRun.readiness.derivedAllReady
                          ? "경력 이벤트 구성과 검색 색인이 모두 준비되었습니다."
                          : activeRun.readiness.processingStatus === "BLOCKED_POLICY" ||
                              activeRun.readiness.processingStatus === "BLOCKED_SOURCE"
                            ? "저장소 공개 상태 또는 권한을 다시 확인해야 후속 작업을 진행할 수 있습니다."
                            : "활동 내역 수집이 완료되면 경력 이벤트와 검색 색인을 정리합니다."}
                      </p>
                    </div>
                  </div>

                  {/* 5-Stage Real-time Granular Progress Stepper */}
                  <StageProgressStepper
                    stages={stepperStages}
                    testId="import-stage-stepper"
                  />

                  {/* Post-SUCCESS non-auto-sync notice in everyday Korean */}
                  {activeRun.status === "succeeded" && (
                    <div
                      className="inline-alert inline-alert--info"
                      role="status"
                      data-testid="snapshot-no-auto-sync-notice"
                    >
                      가져온 시점의 프로젝트 활동 내역입니다. 이후 GitHub에 추가된
                      커밋이나 PR은 자동으로 동기화되지 않으며, 코드 원문은 저장하지
                      않고 근거 검증 시에만 재조회합니다.
                    </div>
                  )}

                  {/* Separated historical success vs current policy/source block */}
                  {activeRun.readiness.processingBlockedMessage && (
                    <div
                      className="status-banner status-banner--warning"
                      role="alert"
                      aria-live="assertive"
                      data-testid="processing-blocked-notice"
                      data-processing-status={activeRun.readiness.processingStatus ?? ""}
                    >
                      <div className="status-banner__top">
                        <Badge
                          tone="warning"
                          data-testid="processing-status-badge"
                          data-processing-status={
                            activeRun.readiness.processingStatus ?? ""
                          }
                        >
                          <ShieldAlert className="ui-icon-xs" aria-hidden="true" />
                          {activeRun.readiness.processingStatus === "BLOCKED_POLICY"
                            ? "정책 확인 필요로 처리 차단"
                            : "저장소 접근 제한으로 처리 차단"}
                        </Badge>
                        <Badge tone="success">이전 불러오기 완료</Badge>
                      </div>
                      <p className="status-banner__headline">
                        저장소 공개 상태 또는 권한 확인 실패로 원문 열람 · 외부 AI
                        전송 · 내보내기가 즉시 차단되었습니다
                      </p>
                      <p className="status-banner__detail">
                        {activeRun.readiness.processingBlockedMessage}
                      </p>
                      <div
                        className="blocked-surfaces-row"
                        data-testid="blocked-surfaces-badges"
                      >
                        <Badge tone="danger">원문 열람 차단</Badge>
                        <Badge tone="danger">외부 AI 전송 차단</Badge>
                        <Badge tone="danger">내보내기 차단</Badge>
                        <Badge tone="neutral">원본 삭제 오판 방지</Badge>
                      </div>
                    </div>
                  )}

                  {/* Policy/source block notice for non-SUCCESS blocked runs */}
                  {policyOrSourceBlocked &&
                    !activeRun.readiness.processingBlockedMessage && (
                      <div
                        className="status-banner status-banner--danger"
                        role="alert"
                        aria-live="assertive"
                        data-testid="policy-export-block-notice"
                      >
                        <div className="status-banner__top">
                          <Badge tone="danger">
                            <ShieldAlert className="ui-icon-xs" aria-hidden="true" />
                            공개 상태 또는 권한 확인 필요
                          </Badge>
                        </div>
                        <p className="status-banner__headline">
                          저장소 공개 상태 또는 권한 확인 실패로 원문 열람 · 외부 AI
                          전송 · 내보내기가 즉시 차단되었습니다
                        </p>
                        <p className="status-banner__detail">
                          저장소가 비공개(Public → Private)로 전환되었거나 GitHub
                          연결 권한이 해제되었습니다. GitHub 원본이 삭제된 것으로
                          처리하지 않으며 재확인 또는 재연결이 필요합니다.
                        </p>
                        <div
                          className="blocked-surfaces-row"
                          data-testid="blocked-surfaces-badges"
                        >
                          <Badge tone="danger">원문 열람 차단</Badge>
                          <Badge tone="danger">외부 AI 전송 차단</Badge>
                          <Badge tone="danger">내보내기 차단</Badge>
                          <Badge tone="neutral">원본 삭제 오판 방지</Badge>
                        </div>
                      </div>
                    )}

                  {/* Derived lag notice */}
                  {derivedLag && !activeRun.readiness.processingBlockedMessage && (
                    <div
                      className="inline-alert inline-alert--warning"
                      role="status"
                      aria-live="polite"
                      data-testid="derived-lag-notice"
                    >
                      <strong>단계 안내:</strong> 활동 내역 불러오기는 완료되었으나,
                      경력 이벤트 정리 중 미완료 또는 실패한 단계가 있습니다.
                    </div>
                  )}

                  {/* Structured Failure Reason summary */}
                  {failureReasonInfo && (
                    <div
                      className={`detail-box ${
                        failureReasonInfo.isPolicyOrSourceBlock ||
                        activeRun.status === "failed"
                          ? "detail-box--danger"
                          : "detail-box--warning"
                      }`}
                      data-testid="failure-reason-summary"
                      data-failure-code={failureReasonInfo.code}
                    >
                      <h3 className="detail-box__title">
                        중단 사유: {failureReasonInfo.label}
                      </h3>
                      <p className="detail-box__body">
                        {failureReasonInfo.description}
                      </p>
                    </div>
                  )}

                  {/* Dedicated neutral CANCELED detail box */}
                  {activeRun.status === "canceled" && (
                    <div
                      className="detail-box detail-box--neutral"
                      data-testid="canceled-detail-box"
                    >
                      <h3 className="detail-box__title">
                        불러오기가 취소되어 종료되었습니다
                      </h3>
                      <p className="detail-box__body">
                        오류 실패와 달리 사용자 또는 시스템 취소로 중단되었습니다.
                        일부만 수집된 내용은 경력 이벤트에 반영되지 않습니다.
                      </p>
                    </div>
                  )}

                  {/* Partial Detail */}
                  {activeRun.partialDetail && (
                    <div
                      className="detail-box detail-box--warning"
                      data-testid="partial-detail-box"
                    >
                      <h3 className="detail-box__title">누락 항목 요약</h3>
                      <p className="detail-box__summary">
                        커밋 {activeRun.partialDetail.importedCommits}건 수집 /{" "}
                        <strong>
                          {activeRun.partialDetail.skippedCommits}건 누락
                        </strong>{" "}
                        · PR {activeRun.partialDetail.importedPullRequests}건 수집 /{" "}
                        <strong>
                          {activeRun.partialDetail.skippedPullRequests}건 누락
                        </strong>
                      </p>
                      <ul className="bullet-list">
                        {activeRun.partialDetail.omissionReasons.map((reason) => (
                          <li key={reason}>{reason}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Limit Detail */}
                  {activeRun.limitDetail && (
                    <div
                      className="detail-box detail-box--warning"
                      data-testid="limit-detail-box"
                    >
                      <h3 className="detail-box__title">
                        수집 한도 안내: {activeRun.limitDetail.limitLabel}
                      </h3>
                      <p className="detail-box__summary">
                        수집량{" "}
                        {activeRun.limitDetail.capturedCount.toLocaleString("en-US")}{" "}
                        / 기준 상한{" "}
                        {activeRun.limitDetail.capCount.toLocaleString("en-US")}
                        {activeRun.limitDetail.resetAt
                          ? ` · 예상 해제 시각: ${activeRun.limitDetail.resetAt}`
                          : ""}
                      </p>
                      <p className="detail-box__body">
                        {activeRun.limitDetail.explanation}
                      </p>
                    </div>
                  )}

                  {/* Error Detail */}
                  {activeRun.error && (
                    <div
                      className="detail-box detail-box--danger"
                      data-testid="error-detail-box"
                    >
                      <h3 className="detail-box__title">
                        오류 안내: {activeRun.error.title}
                      </h3>
                      <p className="detail-box__body">{activeRun.error.message}</p>
                      <p className="detail-box__guidance">
                        <strong>권장 조치:</strong> {activeRun.error.actionGuidance}
                      </p>
                    </div>
                  )}

                  {/* Server-Gated Actions */}
                  <div className="run-actions-panel" data-testid="run-actions-panel">
                    <div className="retry-policy-summary">
                      <span className="field-label">다음 작업</span>
                      <p className="field-help" data-testid="retry-policy-reason">
                        {activeRun.retryPolicy.allowed
                          ? `다시 시도 가능: ${activeRun.retryPolicy.reason}`
                          : activeRun.status === "succeeded"
                            ? canOpenEventInbox
                              ? "경력 이벤트 검토 화면에서 결과를 확인하고 확정할 수 있습니다."
                              : activeRun.retryPolicy.reason
                            : `재시도 불가: ${activeRun.retryPolicy.reason}`}
                      </p>
                      {isNonResumableTerminal && (
                        <p
                          className="field-help"
                          data-testid="non-resumable-plan-notice"
                        >
                          같은 실행에서 단순 재개할 수 없으며, 일부만 수집된 결과는
                          경력 이벤트나 성과 문장에 반영되지 않습니다.
                        </p>
                      )}
                    </div>

                    <div className="action-row">
                      {state.serviceAuth.status === "authenticated" &&
                        state.githubConnection.status === "connected" &&
                        activeRun.status !== "permission_revoked" && (
                          <Button
                            variant="outline"
                            size="sm"
                            data-testid="manual-refresh-status-button"
                            onClick={onManualRefresh}
                            disabled={isBusy}
                          >
                            <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                            상태 다시 확인
                          </Button>
                        )}

                      {showRetryButton && (
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid="retry-import-button"
                          onClick={onRetryImport}
                          disabled={isBusy}
                        >
                          <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                          {pendingRetry
                            ? `최신 상태로 다시 시도${
                                activeRun.runVersion !== undefined
                                  ? ` (v${activeRun.runVersion})`
                                  : ""
                              }`
                            : "중단된 지점에서 다시 시도"}
                        </Button>
                      )}

                      {activeRun.status === "permission_revoked" && (
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid="reconnect-github-from-run-button"
                          onClick={onReconnectGitHub}
                          disabled={
                            isBusy || state.serviceAuth.status !== "authenticated"
                          }
                        >
                          GitHub 다시 연결하기
                        </Button>
                      )}

                      {canOpenEventInbox && onEnterEventInbox && (
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid="enter-event-inbox-cta"
                          onClick={onEnterEventInbox}
                          disabled={isBusy}
                        >
                          경력 이벤트 검토하기
                          <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* Progressive Disclosure: Technical Status & Audit Details */}
                  <DisclosureAccordion
                    title="기술 상세 보기"
                    testId="technical-details-accordion"
                    triggerTestId="technical-details-trigger"
                  >
                    <div
                      className="status-banner__top"
                      data-testid="import-plan-observation-meta"
                    >
                      <div className="status-banner__badges">
                        <Badge
                          tone="neutral"
                          className="mono"
                          data-testid="contract-status-badge"
                        >
                          {contractStatus}
                        </Badge>
                        <Badge
                          tone={
                            policyOrSourceBlocked ||
                            activeRun.repositoryVisibility ===
                              "PRIVATE_OR_RESTRICTED"
                              ? "danger"
                              : "success"
                          }
                          data-testid="repo-visibility-badge"
                        >
                          {policyOrSourceBlocked ||
                          activeRun.repositoryVisibility ===
                            "PRIVATE_OR_RESTRICTED"
                            ? "POLICY_REVIEW_REQUIRED"
                            : "PUBLIC"}
                        </Badge>
                      </div>
                      <span className="mono run-id-chip" data-testid="run-id-meta">
                        {activeRun.runId}
                        {activeRun.runVersion !== undefined
                          ? ` · v${activeRun.runVersion}`
                          : ""}
                        {activeRun.planId ? ` · ${activeRun.planId}` : ""} · 시도 #
                        {activeRun.attemptNumber}
                      </span>
                    </div>

                    <dl className="plan-meta-grid">
                      <div data-testid="repo-visibility-policy">
                        <dt>공개 여부 및 보관 정책</dt>
                        <dd className="mono">
                          {policyOrSourceBlocked ||
                          activeRun.repositoryVisibility ===
                            "PRIVATE_OR_RESTRICTED"
                            ? "POLICY_REVIEW_REQUIRED"
                            : "PUBLIC 확인"}
                          {" · "}
                          {planScope.storageClass} · raw_storage_mode:{" "}
                          {planScope.rawStorageMode}
                        </dd>
                      </div>
                      <div data-testid="plan-window-and-limit">
                        <dt>고정 계획 기간 및 한도</dt>
                        <dd className="mono">
                          [{planScope.backfillFrom}, {planScope.cutoffAt}] ·
                          max_objects:{" "}
                          {planScope.maxObjects.toLocaleString("en-US")}건
                        </dd>
                      </div>
                      <div data-testid="observation-timestamps">
                        <dt>관찰 시각</dt>
                        <dd className="mono">
                          시작: {activeRun.startedAt} ·{" "}
                          {isTerminalRun
                            ? `종료 관찰: ${activeRun.completedAt ?? activeRun.updatedAt}`
                            : "종료 관찰: 진행 중"}
                        </dd>
                      </div>
                    </dl>

                    {(activeRun.processedRange || activeRun.remainingRange) && (
                      <dl className="meta-list meta-list--compact">
                        {activeRun.processedRange && (
                          <div data-testid="processed-range">
                            <dt>processed_range</dt>
                            <dd className="mono">{activeRun.processedRange}</dd>
                          </div>
                        )}
                        {activeRun.remainingRange && (
                          <div data-testid="remaining-range">
                            <dt>remaining_range</dt>
                            <dd className="mono">{activeRun.remainingRange}</dd>
                          </div>
                        )}
                      </dl>
                    )}

                    {activeRun.streams && activeRun.streams.length > 0 && (
                      <div className="stream-section">
                        <span className="field-label">스트림 체크포인트</span>
                        <ul
                          className="bullet-list"
                          data-testid="stream-progress-list"
                        >
                          {activeRun.streams.map((stream, index) => (
                            <li
                              key={`${stream.type}-${stream.status}-${index}`}
                              className="mono"
                            >
                              {stream.type}: {stream.status}
                              {stream.lastCommittedPage !== undefined
                                ? ` · last_committed_page=${stream.lastCommittedPage}`
                                : ""}
                              {stream.unresolvedFailures !== undefined
                                ? ` · unresolved_failures=${stream.unresolvedFailures}`
                                : ""}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {(failureReasonInfo || activeRun.error) && (
                      <p className="detail-box__meta mono" data-testid="technical-error-code">
                        code: {failureReasonInfo?.code ?? activeRun.error?.code}
                        {activeRun.sourceDrift ? " · source_drift: true" : ""}
                        {activeRun.readiness.processingStatus
                          ? ` · processing_status: ${activeRun.readiness.processingStatus}`
                          : ""}
                        {` · import_ready: ${String(activeRun.readiness.importReady)}`}
                      </p>
                    )}
                  </DisclosureAccordion>
                </div>
              );
            })()}
        </CardContent>
      </Card>
    </section>
  );
}
