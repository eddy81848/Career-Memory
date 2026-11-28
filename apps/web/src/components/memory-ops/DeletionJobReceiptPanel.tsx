"use client";

import React from "react";
import { CheckCircle2, RefreshCw } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DisclosureAccordion,
  InfoTooltip,
  Progress,
} from "@/components/ui";
import type { DeletionJobStatusResponse } from "@/domain/memory-ops-models";
import {
  formatDeletionComponentLabel,
  formatDeletionComponentStatusBadge,
  formatDeletionUserVisibleStateBadge,
  summarizeDeletionReceipt,
} from "@/domain/memory-ops-presenter";

interface DeletionJobReceiptPanelProps {
  job: DeletionJobStatusResponse;
  repositoryName?: string;
  isRefreshing: boolean;
  canSimulateAdvance?: boolean;
  onRefreshReceipt: () => void;
  onSimulateAdvance?: () => void;
}

export function DeletionJobReceiptPanel({
  job,
  repositoryName,
  isRefreshing,
  canSimulateAdvance = false,
  onRefreshReceipt,
  onSimulateAdvance,
}: DeletionJobReceiptPanelProps) {
  const stateBadge = formatDeletionUserVisibleStateBadge(
    job.user_visible_state,
    job.status
  );
  const summary = summarizeDeletionReceipt(job);

  const bannerToneClass = summary.isFullyDeleted
    ? "status-banner--success"
    : job.user_visible_state === "DELETION_FAILED"
      ? "status-banner--danger"
      : "status-banner--warning";

  const progressTone = summary.isFullyDeleted
    ? "success"
    : summary.failedCount > 0 || job.user_visible_state === "DELETION_FAILED"
      ? "danger"
      : "warning";

  const incompleteLabels = summary.incompleteComponents.map(
    formatDeletionComponentLabel
  );

  return (
    <section
      aria-labelledby="deletion-receipt-heading"
      data-testid="deletion-job-receipt-panel"
      data-deletion-job-id={job.deletion_job_id}
      data-user-visible-state={job.user_visible_state}
      data-internal-status={job.status}
      data-fence-active={String(job.fence_active)}
      data-progress-percent={String(summary.progressPercent)}
    >
      <Card>
        <CardHeader>
          <div className="event-inbox-topbar">
            <div>
              <div className="onboarding-row__title-line">
                <CardTitle id="deletion-receipt-heading">
                  저장소 삭제 진행 현황
                  {repositoryName ? ` — ${repositoryName}` : ""}
                </CardTitle>
                <InfoTooltip
                  label="저장소 삭제 단계 안내"
                  testId="deletion-receipt-info-tooltip"
                  content="저장소 데이터는 5단계에 걸쳐 안전하게 정리됩니다. 모든 단계가 완료되기 전까지 해당 저장소의 검색과 내보내기 접근은 자동으로 차단됩니다."
                />
              </div>
              <CardDescription>
                백그라운드에서 진행 중인 단계별 정리 현황과 완료 비율을
                확인합니다.
              </CardDescription>
            </div>

            <div className="action-row">
              <Button
                variant="outline"
                size="sm"
                data-testid="refresh-deletion-receipt-button"
                disabled={isRefreshing}
                onClick={onRefreshReceipt}
              >
                <RefreshCw
                  className={isRefreshing ? "ui-icon-xs ui-spin" : "ui-icon-xs"}
                  aria-hidden="true"
                />
                {isRefreshing ? "확인 중..." : "진행 현황 새로고침"}
              </Button>
              {canSimulateAdvance &&
                !summary.isFullyDeleted &&
                onSimulateAdvance && (
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="simulate-deletion-complete-button"
                    disabled={isRefreshing}
                    onClick={onSimulateAdvance}
                  >
                    <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
                    남은 단계 정리 완료 시뮬레이션
                  </Button>
                )}
            </div>
          </div>
        </CardHeader>

        <CardContent>
          {/* Overall Progress Bar (%) */}
          <div
            className="subcard"
            data-testid="deletion-progress-summary"
          >
            <div className="subcard__header">
              <span className="quota-meter-card__title">전체 삭제 진행률</span>
              <strong
                className="deletion-impact-cell__value"
                data-testid="deletion-progress-percent"
              >
                {summary.progressPercent}%
              </strong>
            </div>
            <Progress
              value={summary.progressPercent}
              tone={progressTone}
              size="md"
              aria-label="저장소 삭제 전체 진행률"
              data-testid="deletion-progress-bar"
            />
            <p className="field-help">
              완료 단계 {summary.succeededCount}/{summary.totalComponents} · 총{" "}
              {summary.totalPurgedCount}건 정리됨
            </p>
          </div>

          {/* Top User-Visible State Summary */}
          <div
            className={`status-banner ${bannerToneClass}`}
            role={summary.isFullyDeleted ? "status" : "alert"}
            data-testid="deletion-receipt-state-banner"
          >
            <div className="status-banner__top">
              <div className="status-banner__badges">
                <Badge
                  tone={stateBadge.tone}
                  data-testid="deletion-user-visible-badge"
                  data-state-code={job.user_visible_state}
                >
                  {stateBadge.label}
                </Badge>
                <Badge tone="neutral">
                  완료 {summary.succeededCount}/{summary.totalComponents}단계 ·
                  총 {summary.totalPurgedCount}건 정리
                </Badge>
                {job.fence_active && (
                  <Badge tone="warning">접근 차단 적용 중</Badge>
                )}
              </div>
            </div>

            {summary.isFullyDeleted ? (
              <>
                <p className="status-banner__headline">
                  모든 5단계 정리가 완료되어 저장소 데이터가 영구 삭제되었습니다.
                </p>
                <p className="status-banner__detail">
                  다른 독립 저장소와 공유 GitHub 계정 연결은 영향을 받지 않고
                  그대로 유지됩니다.
                </p>
              </>
            ) : (
              <>
                <p className="status-banner__headline">
                  남은 삭제 단계를 백그라운드에서 자동으로 다시 시도하고 있습니다.
                </p>
                <p
                  className="status-banner__detail"
                  data-testid="deletion-partial-retry-guidance"
                  data-incomplete-components={summary.incompleteComponents.join(
                    ","
                  )}
                >
                  현재 남은 단계:{" "}
                  <strong>{incompleteLabels.join(", ") || "없음"}</strong>. 모든
                  단계가 끝날 때까지 해당 저장소의 검색과 내보내기 접근은 계속
                  차단됩니다.
                </p>
              </>
            )}
          </div>

          {/* 5-Component Receipt List */}
          <div
            className="deletion-components-list"
            data-testid="deletion-components-list"
          >
            {job.components.map((comp) => {
              const compBadge = formatDeletionComponentStatusBadge(comp.status);
              return (
                <div
                  key={comp.component}
                  className="subcard deletion-component-row"
                  data-testid={`deletion-component-${comp.component}`}
                  data-component-status={comp.status}
                >
                  <div className="subcard__header">
                    <div>
                      <strong className="deletion-component-row__name">
                        {formatDeletionComponentLabel(comp.component)}
                      </strong>
                      <p className="field-help">
                        정리된 항목 {comp.purged_count}건 · 시도 {comp.attempt}회
                      </p>
                    </div>
                    <Badge tone={compBadge.tone}>{compBadge.label}</Badge>
                  </div>
                  {comp.last_error_code && (
                    <p
                      className="inline-alert inline-alert--danger"
                      data-testid={`deletion-component-error-${comp.component}`}
                      data-error-code={comp.last_error_code}
                    >
                      일시적인 처리 지연이 발생해 백그라운드에서 자동으로 다시
                      시도하고 있습니다.
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          {/* Progressive Disclosure for Technical Receipt Diagnostics */}
          <DisclosureAccordion
            title="상세 진단 정보 보기"
            testId="deletion-receipt-diagnostics-accordion"
            triggerTestId="deletion-receipt-diagnostics-trigger"
          >
            <div
              className="search-meta-strip mono"
              data-testid="deletion-receipt-diagnostics-meta"
            >
              <span>deletion_job_id={job.deletion_job_id}</span>
              <span>source_resource_id={job.source_resource_id}</span>
              <span>user_visible_state={job.user_visible_state}</span>
              <span>status={job.status}</span>
              <span>fence_active={String(job.fence_active)}</span>
              {job.completed_at && <span>completed_at={job.completed_at}</span>}
            </div>
            <div className="search-meta-strip mono">
              {job.components.map((comp) => (
                <span key={comp.component}>
                  {comp.component}={comp.status}(purged={comp.purged_count}
                  {comp.last_error_code ? `, err=${comp.last_error_code}` : ""})
                </span>
              ))}
            </div>
          </DisclosureAccordion>
        </CardContent>
      </Card>
    </section>
  );
}
