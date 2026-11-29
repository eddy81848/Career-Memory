"use client";

import React from "react";
import { ArrowRight, CheckCheck, RefreshCw } from "lucide-react";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DisclosureAccordion,
  Progress,
} from "@/components/ui";
import type { BulkConfirmOutcome } from "@/domain/event-review-models";
import { formatBulkConfirmOutcomeLabel } from "@/domain/event-review-presenter";
import styles from "./EventReview.module.css";

export interface BulkConfirmTarget {
  event_id: string;
  expected_version: number;
  title: string;
}

export interface BulkConfirmResultEntry {
  event_id: string;
  title: string;
  outcome: BulkConfirmOutcome;
  version: number | null;
  error_code: string | null;
}

export interface BulkConfirmRunSummary {
  totalCount: number;
  confirmedCount: number;
  skippedCount: number;
  failedCount: number;
  results: BulkConfirmResultEntry[];
  usedFallback: boolean;
}

export type BulkConfirmModalPhase = "confirm" | "running" | "completed";

export interface BulkConfirmModalProps {
  mode: "selected" | "all_candidates";
  phase: BulkConfirmModalPhase;
  targets: BulkConfirmTarget[];
  isLoadingTargets: boolean;
  processedCount: number;
  totalCount: number;
  currentChunkIndex: number;
  totalChunkCount: number;
  isSlow: boolean;
  summary: BulkConfirmRunSummary | null;
  onCancel: () => void;
  onStartConfirm: () => void;
  onRetryFailed: (failedEventIds: string[]) => void;
}

export function BulkConfirmModal({
  mode,
  phase,
  targets,
  isLoadingTargets,
  processedCount,
  totalCount,
  currentChunkIndex,
  totalChunkCount,
  isSlow,
  summary,
  onCancel,
  onStartConfirm,
  onRetryFailed,
}: BulkConfirmModalProps) {
  const isRunning = phase === "running";
  const progressPercent =
    phase === "completed"
      ? 100
      : totalCount > 0
        ? Math.round((processedCount / totalCount) * 100)
        : 0;

  const failedEntries = (summary?.results ?? []).filter(
    (entry) => entry.outcome === "CONFLICT" || entry.outcome === "FAILED"
  );

  const previewTargets = targets.slice(0, 5);
  const remainingPreviewCount = Math.max(0, targets.length - previewTargets.length);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isRunning) {
          onCancel();
        }
      }}
    >
      <DialogContent
        data-testid="bulk-confirm-modal"
        data-phase={phase}
        style={{ maxWidth: 620 }}
        onEscapeKeyDown={(event) => {
          if (isRunning) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (isRunning) event.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="status-banner__badges">
            <Badge tone={phase === "completed" ? "success" : "info"}>
              <CheckCheck className="ui-icon-xs" aria-hidden="true" />
              {phase === "confirm"
                ? "일괄 확정 확인"
                : phase === "running"
                  ? "일괄 확정 처리 중"
                  : "일괄 확정 완료"}
            </Badge>
          </div>
          <DialogTitle id="bulk-confirm-modal-title">
            {phase === "confirm"
              ? mode === "all_candidates"
                ? `검토 대기 활동 ${targets.length}건을 모두 확정할까요?`
                : `선택한 활동 ${targets.length}건을 일괄 확정할까요?`
              : phase === "running"
                ? `활동을 일괄 확정하고 있습니다`
                : "일괄 확정 처리가 완료되었습니다"}
          </DialogTitle>
          <DialogDescription>
            {phase === "confirm"
              ? "확정된 활동은 성과 문장 생성과 경력 검색에 반영됩니다. 서버 응답을 받은 항목만 상태가 갱신되며 50건 단위로 안전하게 처리됩니다."
              : phase === "running"
                ? "서버에서 확정 결과를 받은 항목만 상태가 갱신됩니다. 처리가 끝날 때까지 창을 닫지 마세요."
                : "목록과 활동 카운트를 서버 기준으로 최신화했습니다. 다음 단계에서 성과 문장을 검토할 수 있습니다."}
          </DialogDescription>
        </DialogHeader>

        {phase === "confirm" && (
          <div className="subcard" data-testid="bulk-confirm-target-summary">
            {isLoadingTargets ? (
              <p className="subcard__body">검토 대기 활동 목록을 확인하고 있습니다...</p>
            ) : targets.length === 0 ? (
              <p className="subcard__body">확정 가능한 활동이 없습니다.</p>
            ) : (
              <>
                <div className="subcard__header">
                  <h4 className="subcard__title">
                    확정 대상 활동 ({targets.length}건)
                  </h4>
                  <span className="field-help">50건 단위 분할 전송</span>
                </div>
                <ul className={styles.bulkTargetPreview}>
                  {previewTargets.map((item) => (
                    <li key={item.event_id}>• {item.title}</li>
                  ))}
                  {remainingPreviewCount > 0 && (
                    <li>외 {remainingPreviewCount}건</li>
                  )}
                </ul>
              </>
            )}
          </div>
        )}

        {phase === "running" && (
          <div
            className={styles.bulkProgressBox}
            role="status"
            aria-live="polite"
            data-testid="bulk-confirm-progress-box"
          >
            <div className={styles.bulkProgressHeader}>
              <span data-testid="bulk-confirm-progress-label">
                {processedCount}/{totalCount} 처리 중
              </span>
              <span className="field-help mono">
                {progressPercent}%
                {totalChunkCount > 1
                  ? ` · 묶음 ${Math.min(currentChunkIndex + 1, totalChunkCount)}/${totalChunkCount}`
                  : ""}
              </span>
            </div>
            <Progress
              value={progressPercent}
              tone="default"
              data-testid="bulk-confirm-progress"
              aria-label="일괄 확정 진행률"
            />
            {isSlow && (
              <p className={styles.slowNotice} data-testid="slow-mutation-notice">
                처리 중입니다. 서버 응답이 평소보다 지연되고 있으니 잠시만 기다려
                주세요.
              </p>
            )}
          </div>
        )}

        {phase === "completed" && summary && (
          <div className={styles.bulkProgressBox} data-testid="bulk-confirm-result-summary">
            <Progress
              value={100}
              tone={summary.failedCount > 0 ? "warning" : "success"}
              data-testid="bulk-confirm-progress"
              aria-label="일괄 확정 완료"
            />
            <div className={styles.bulkSummaryCounts}>
              <span
                className={styles.bulkSummaryPill}
                data-testid="bulk-result-confirmed-count"
              >
                확정 {summary.confirmedCount}건
              </span>
              <span
                className={styles.bulkSummaryPill}
                data-testid="bulk-result-skipped-count"
              >
                건너뜀 {summary.skippedCount}건
              </span>
              <span
                className={styles.bulkSummaryPill}
                data-testid="bulk-result-failed-count"
              >
                실패 {summary.failedCount}건
              </span>
            </div>

            {summary.usedFallback && (
              <p className="field-help" data-testid="bulk-confirm-fallback-note">
                단건 순차 확정 호환 경로로 안전하게 처리했습니다.
              </p>
            )}

            {failedEntries.length > 0 && (
              <div className="subcard" data-testid="bulk-confirm-failed-section">
                <div className="subcard__header">
                  <h4 className="subcard__title">
                    처리에 실패한 항목 ({failedEntries.length}건)
                  </h4>
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="bulk-confirm-retry-failed-button"
                    onClick={() =>
                      onRetryFailed(failedEntries.map((item) => item.event_id))
                    }
                  >
                    <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                    실패 항목 재시도
                  </Button>
                </div>
                <ul
                  className={styles.bulkFailedList}
                  data-testid="bulk-confirm-failed-list"
                >
                  {failedEntries.map((entry) => {
                    const badge = formatBulkConfirmOutcomeLabel(entry.outcome);
                    return (
                      <li
                        key={entry.event_id}
                        className={styles.bulkFailedItem}
                        data-testid={`bulk-failed-item-${entry.event_id}`}
                        data-outcome={entry.outcome}
                        data-error-code={entry.error_code ?? ""}
                      >
                        <span>{entry.title}</span>
                        <Badge tone={badge.tone}>{badge.label}</Badge>
                      </li>
                    );
                  })}
                </ul>
                <DisclosureAccordion
                  title="실패 오류 코드 자세히 보기"
                  testId="bulk-confirm-failed-technical"
                >
                  <ul className="bullet-list">
                    {failedEntries.map((entry) => (
                      <li key={`code-${entry.event_id}`} className="mono">
                        {entry.event_id} · {entry.outcome}
                        {entry.error_code ? ` (${entry.error_code})` : ""}
                      </li>
                    ))}
                  </ul>
                </DisclosureAccordion>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {phase === "confirm" && (
            <>
              <Button variant="ghost" size="sm" onClick={onCancel}>
                취소
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="confirm-bulk-confirm-submit-button"
                disabled={isLoadingTargets || targets.length === 0}
                onClick={onStartConfirm}
              >
                <CheckCheck className="ui-icon-xs" aria-hidden="true" />
                {targets.length}건 확정하기
              </Button>
            </>
          )}

          {phase === "running" && (
            <Button variant="primary" size="sm" disabled>
              {processedCount}/{totalCount} 처리 중...
            </Button>
          )}

          {phase === "completed" && (
            <>
              <Button
                variant="ghost"
                size="sm"
                data-testid="bulk-confirm-close-button"
                onClick={onCancel}
              >
                목록으로 돌아가기
              </Button>
              <Button asChild variant="primary" size="sm">
                <a
                  href="/claim-review"
                  data-testid="bulk-confirm-go-claim-review-link"
                >
                  성과 문장 검토로 이동
                  <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                </a>
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
