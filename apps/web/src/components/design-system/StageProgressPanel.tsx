"use client";

import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Loader2,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { Badge, Button, Card, CardContent, Progress, Skeleton } from "@/components/ui";
import type { AnalysisRunState, LockedRepository } from "@/features/pipeline/types";

export interface StageProgressPanelProps {
  repository: LockedRepository;
  analysis: AnalysisRunState;
  llmModelLabel: string;
  onRetry: () => void;
  onCancel?: () => void;
}

export function StageProgressPanel({
  repository,
  analysis,
  llmModelLabel,
  onRetry,
  onCancel,
}: StageProgressPanelProps) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (analysis.phase !== "running" || !analysis.startedAt) {
      return;
    }
    const startMs = Date.parse(analysis.startedAt) || Date.now();
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [analysis.phase, analysis.startedAt]);

  const isError =
    analysis.phase === "failed" || analysis.phase === "rate_limited";
  const isRunning = analysis.phase === "running";
  const isPartial =
    analysis.phase === "partial" || analysis.phase === "partial_with_limit";
  const isImportStage = analysis.stageMode === "import";
  const displayPercent = Math.max(
    0,
    Math.min(
      100,
      Math.round(Number.isFinite(analysis.percent) ? analysis.percent : 0)
    )
  );

  const progressTone = isError
    ? "danger"
    : isPartial
      ? "warning"
      : displayPercent >= 100
        ? "success"
        : "default";

  return (
    <div className="cm-progress-stage" data-testid="analysis-progress-panel">
      <Card>
        <CardContent>
          <div className="cm-progress-stage__header">
            <div className="cm-progress-stage__title-group">
              <div className="cm-progress-stage__badges">
                <Badge
                  tone={
                    isError
                      ? "danger"
                      : isRunning
                        ? "info"
                        : isPartial
                          ? "warning"
                          : "success"
                  }
                >
                  {isRunning
                    ? isImportStage
                      ? "수집 진행 중"
                      : "AI 생성 중"
                    : analysis.phase === "rate_limited"
                      ? "RATE_LIMITED"
                      : analysis.phase === "failed"
                        ? "실패"
                        : isPartial
                          ? "부분 완료"
                          : "완료"}
                </Badge>
                <Badge tone="neutral">
                  후속 처리: {analysis.processingStatus}
                </Badge>
                <span className="cm-progress-stage__meta mono">
                  {repository.fullName}
                  {isImportStage ? " · GitHub Snapshot" : ` · ${llmModelLabel}`}
                </span>
              </div>
              <h2 className="cm-progress-stage__title">
                {isError
                  ? isImportStage
                    ? "레포지토리 스냅샷 수집이 중단되었습니다"
                    : "AI 성과 문장 생성이 중단되었습니다"
                  : isRunning
                    ? isImportStage
                      ? "GitHub 공개 활동 수집 및 작업 단위(Work Event) 구성 중"
                      : "확정된 작업 단위에서 사실(Fact) 추출 및 AI 성과 초안 생성 중"
                    : isImportStage
                      ? "GitHub 공개 활동 수집이 완료되었습니다"
                      : "AI 성과 초안 생성이 완료되었습니다"}
              </h2>
              <p
                className="cm-progress-stage__status-text"
                aria-live="polite"
                data-testid="analysis-status-message"
              >
                {analysis.currentMessage}
              </p>
            </div>

            <div className="cm-progress-stage__metrics">
              <span
                className="cm-progress-stage__percent mono"
                data-testid="analysis-percent"
              >
                {displayPercent}%
              </span>
              {isRunning ? (
                <span className="cm-progress-stage__elapsed mono">
                  경과 {elapsedSec}초
                </span>
              ) : null}
              {isRunning && onCancel ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onCancel}
                  data-testid="analysis-cancel-btn"
                >
                  중단
                </Button>
              ) : null}
            </div>
          </div>

          <Progress
            value={displayPercent}
            tone={progressTone}
            aria-label="레포지토리 분석 및 AI 초안 생성 진행률"
          />

          <ol className="cm-log-list" data-testid="analysis-stage-logs">
            {analysis.logs.map((log) => (
              <li
                key={log.id}
                className={`cm-log-item cm-log-item--${log.status}`}
              >
                <span className="cm-log-item__icon" aria-hidden="true">
                  {log.status === "completed" ? (
                    <CheckCircle2 className="ui-icon-sm" />
                  ) : log.status === "running" ? (
                    <Loader2 className="ui-icon-sm ui-spin" />
                  ) : log.status === "warning" ? (
                    <AlertTriangle className="ui-icon-sm" />
                  ) : log.status === "failed" ? (
                    <XCircle className="ui-icon-sm" />
                  ) : (
                    <Circle className="ui-icon-sm" />
                  )}
                </span>
                <div className="cm-log-item__body">
                  <div className="cm-log-item__top">
                    <span className="cm-log-item__label">{log.label}</span>
                    {log.timestamp ? (
                      <span className="cm-log-item__time mono">
                        {new Date(log.timestamp).toLocaleTimeString("ko-KR", {
                          hour: "2-digit",
                          minute: "2-digit",
                          second: "2-digit",
                        })}
                      </span>
                    ) : null}
                  </div>
                  <p className="cm-log-item__detail">{log.detail}</p>
                </div>
              </li>
            ))}
          </ol>

          {isError ? (
            <div
              className="cm-error-callout"
              role="alert"
              data-testid="analysis-error-callout"
            >
              <ShieldAlert className="ui-icon-sm" aria-hidden="true" />
              <div className="cm-error-callout__body">
                <p className="cm-error-callout__title">
                  {analysis.errorCode ?? "ANALYSIS_ERROR"}
                </p>
                <p className="cm-error-callout__msg">
                  {analysis.errorMessage ??
                    "일시적인 오류로 분석이 완료되지 않았습니다. 안전하게 다시 시도할 수 있습니다."}
                </p>
              </div>
              <div className="cm-error-callout__actions">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={onRetry}
                  data-testid="analysis-retry-btn"
                >
                  <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                  다시 시도
                </Button>
                {onCancel ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onCancel}
                  >
                    취소
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {isRunning ? (
            <div
              className="cm-skeleton-preview"
              aria-hidden="true"
              data-testid="analysis-skeleton-preview"
            >
              <p className="cm-skeleton-preview__label">
                {isImportStage
                  ? "수집된 PR · 직접 커밋 기반 작업 단위 목록 구성 중"
                  : "확정된 작업 단위별 AI 성과 제안 생성 중 (공급자 요청 한도 준수)"}
              </p>
              <div className="cm-skeleton-preview__grid">
                {[0, 1].map((idx) => (
                  <div key={idx} className="cm-skeleton-card">
                    <div className="cm-skeleton-card__top">
                      <Skeleton width="84px" height="20px" />
                      <Skeleton width="120px" height="20px" />
                    </div>
                    <Skeleton width="72%" height="16px" />
                    <Skeleton width="100%" height="14px" />
                    <Skeleton width="88%" height="14px" />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
