"use client";

import React from "react";
import { Clock, RefreshCw, Unlink } from "lucide-react";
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
import type { QuotaStatusResponse } from "@/domain/memory-ops-models";
import {
  computeMeterBarWidthPercent,
  formatCircuitBreakerBadge,
  formatFreeAlternativeText,
  formatQuotaAdmissionBadge,
  formatQuotaMeterStatusBadge,
  formatQuotaMetricLabel,
  formatQuotaPauseBadge,
  formatRetryAfterDuration,
  formatUtilizationPercent,
  resolveQuotaMeterProgressTone,
} from "@/domain/memory-ops-presenter";

interface QuotaBudgetBannerProps {
  quotaStatus: QuotaStatusResponse | null;
  isLoading: boolean;
  onRefreshQuota: () => void;
  onTriggerDisconnectNotice?: () => void;
  disconnectNotice?: string | null;
}

export function QuotaBudgetBanner({
  quotaStatus,
  isLoading,
  onRefreshQuota,
  onTriggerDisconnectNotice,
  disconnectNotice,
}: QuotaBudgetBannerProps) {
  if (isLoading && !quotaStatus) {
    return (
      <Card
        aria-label="서비스 이용 한도 불러오는 중"
        data-testid="quota-status-loading"
      >
        <CardContent>
          <p className="field-help">서비스 이용 한도 상태를 확인하고 있습니다...</p>
        </CardContent>
      </Card>
    );
  }

  if (!quotaStatus) {
    return null;
  }

  const admissionBadge = formatQuotaAdmissionBadge(quotaStatus.admission_state);
  const pauseBadge = formatQuotaPauseBadge(quotaStatus.pause_state);
  const breakerBadge = formatCircuitBreakerBadge(
    quotaStatus.circuit_breaker_state
  );
  const retryAfterText = formatRetryAfterDuration(
    quotaStatus.retry_after_seconds
  );

  const isWarning = quotaStatus.admission_state === "WARNING_80_PERCENT";
  const isCutoffOrPaused =
    quotaStatus.admission_state === "CUTOFF_95_PERCENT" ||
    quotaStatus.admission_state === "PAUSED" ||
    !quotaStatus.high_cost_operations_allowed;

  const bannerToneClass = isCutoffOrPaused
    ? "status-banner--danger"
    : isWarning
      ? "status-banner--warning"
      : "status-banner--success";

  return (
    <section
      aria-labelledby="quota-status-heading"
      data-testid="quota-budget-banner"
      data-admission-state={quotaStatus.admission_state}
      data-pause-state={quotaStatus.pause_state}
      data-paid-fallback-allowed={String(quotaStatus.paid_fallback_allowed)}
      data-safety-operations-allowed={String(
        quotaStatus.safety_operations_allowed
      )}
    >
      <Card>
        <CardHeader>
          <div className="event-inbox-topbar">
            <div>
              <div className="onboarding-row__title-line">
                <CardTitle id="quota-status-heading">서비스 이용 한도</CardTitle>
                <Badge tone="neutral">{quotaStatus.period_key}</Badge>
                <InfoTooltip
                  label="서비스 이용 한도 안내"
                  testId="quota-info-tooltip"
                  content="무료 이용 구간 내에서 안전하게 사용하도록 항목별 사용량을 추적합니다. 한도를 초과해도 유료 요금으로 자동 전환되지 않으며, 저장소 삭제와 계정 연결 해제는 항상 유지됩니다."
                />
              </div>
              <CardDescription>
                현재 월간 무료 사용량과 안전 작업 가능 여부를 확인합니다.
              </CardDescription>
            </div>

            <div className="action-row">
              <Button
                variant="outline"
                size="sm"
                data-testid="refresh-quota-status-button"
                disabled={isLoading}
                onClick={onRefreshQuota}
              >
                <RefreshCw
                  className={isLoading ? "ui-icon-xs ui-spin" : "ui-icon-xs"}
                  aria-hidden="true"
                />
                {isLoading ? "확인 중..." : "한도 새로고침"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-testid="safety-account-disconnect-button"
                disabled={!quotaStatus.safety_operations_allowed}
                onClick={onTriggerDisconnectNotice}
              >
                <Unlink className="ui-icon-xs" aria-hidden="true" />
                GitHub 계정 연결 해제
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent>
          {/* Primary Admission / Pause Callout */}
          <div
            className={`status-banner ${bannerToneClass}`}
            role={isCutoffOrPaused ? "alert" : "status"}
            data-testid="quota-admission-callout"
          >
            <div className="status-banner__top">
              <div className="status-banner__badges">
                <Badge
                  tone={admissionBadge.tone}
                  data-testid="quota-admission-badge"
                  data-state-code={quotaStatus.admission_state}
                >
                  {admissionBadge.label}
                </Badge>
                <Badge
                  tone={pauseBadge.tone}
                  data-testid="quota-pause-badge"
                  data-state-code={quotaStatus.pause_state}
                >
                  {pauseBadge.label}
                </Badge>
                <Badge
                  tone={breakerBadge.tone}
                  data-testid="quota-breaker-badge"
                  data-state-code={quotaStatus.circuit_breaker_state}
                >
                  {breakerBadge.label}
                </Badge>
              </div>
              {retryAfterText && (
                <Badge
                  tone="neutral"
                  data-testid="quota-retry-after-chip"
                  data-retry-after-seconds={String(
                    quotaStatus.retry_after_seconds ?? ""
                  )}
                >
                  <Clock className="ui-icon-xs" aria-hidden="true" />
                  {retryAfterText}
                </Badge>
              )}
            </div>

            <p className="status-banner__headline">
              {isCutoffOrPaused
                ? "무료 이용 한도에 도달해 불러오기·AI 분석·내보내기 작업이 일시 제한되었습니다."
                : isWarning
                  ? "무료 이용 한도의 80%를 넘어섰습니다. 범위를 줄이거나 무료 대안을 활용해 보세요."
                  : "모든 무료 이용 한도가 정상 범위 내에서 운영되고 있습니다."}
            </p>

            <p
              className="status-banner__detail"
              data-testid="quota-safety-guarantee-text"
            >
              <strong>비용 보호 안내:</strong> 한도를 초과해도 유료 요금으로 자동
              전환되지 않습니다. 이용이 제한된 상태에서도{" "}
              <strong>저장소 데이터 삭제</strong>와{" "}
              <strong>GitHub 계정 연결 해제</strong>는 언제든 실행할 수
              있습니다.
            </p>

            {quotaStatus.free_alternatives.length > 0 && (
              <div data-testid="quota-free-alternatives">
                <p className="field-label">계속 이용할 수 있는 방법</p>
                <ul className="bullet-list">
                  {quotaStatus.free_alternatives.map((alt) => (
                    <li key={alt}>{formatFreeAlternativeText(alt)}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {disconnectNotice && (
            <div
              className="inline-alert inline-alert--info"
              role="status"
              data-testid="safety-disconnect-notice"
            >
              {disconnectNotice}
            </div>
          )}

          {/* Meter Progress Cards */}
          {quotaStatus.meters.length > 0 && (
            <div className="quota-meters-grid" data-testid="quota-meters-grid">
              {quotaStatus.meters.map((meter) => {
                const mBadge = formatQuotaMeterStatusBadge(meter.status);
                const widthPct = computeMeterBarWidthPercent(meter);
                const progressTone = resolveQuotaMeterProgressTone(meter.status);
                const metricLabel = formatQuotaMetricLabel(meter.metric_kind);

                return (
                  <div
                    key={meter.metric_kind}
                    className="subcard quota-meter-card"
                    data-testid={`quota-meter-${meter.metric_kind}`}
                    data-meter-status={meter.status}
                  >
                    <div className="subcard__header">
                      <span className="quota-meter-card__title">
                        {metricLabel}
                      </span>
                      <Badge tone={mBadge.tone}>{mBadge.label}</Badge>
                    </div>

                    <Progress
                      value={widthPct}
                      tone={progressTone}
                      size="md"
                      aria-label={`${metricLabel} 사용률`}
                      data-testid={`quota-meter-progress-${meter.metric_kind}`}
                    />

                    <p className="field-help">
                      사용률{" "}
                      <strong>
                        {formatUtilizationPercent(meter.utilization_percent)}
                      </strong>{" "}
                      · 현재 {meter.used_value.toLocaleString()} / 경고 기준{" "}
                      {meter.soft_warning_limit.toLocaleString()} / 최대{" "}
                      {meter.hard_cutoff_limit.toLocaleString()}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          {/* Progressive Disclosure for Technical Quota Diagnostics */}
          <DisclosureAccordion
            title="상세 진단 정보 보기"
            testId="quota-diagnostics-accordion"
            triggerTestId="quota-diagnostics-trigger"
          >
            <div className="search-meta-strip mono" data-testid="quota-diagnostics-meta">
              <span>workspace_id={quotaStatus.workspace_id}</span>
              <span>admission_state={quotaStatus.admission_state}</span>
              <span>pause_state={quotaStatus.pause_state}</span>
              <span>circuit_breaker={quotaStatus.circuit_breaker_state}</span>
              {quotaStatus.pause_reason_code && (
                <span>pause_reason_code={quotaStatus.pause_reason_code}</span>
              )}
              <span>
                paid_fallback_allowed={String(quotaStatus.paid_fallback_allowed)}
              </span>
              <span>
                safety_operations_allowed=
                {String(quotaStatus.safety_operations_allowed)}
              </span>
              {quotaStatus.retry_after_seconds !== null && (
                <span>retry_after_seconds={quotaStatus.retry_after_seconds}s</span>
              )}
              <span>checked_at={quotaStatus.checked_at}</span>
            </div>
            {quotaStatus.meters.length > 0 && (
              <div className="search-meta-strip mono">
                {quotaStatus.meters.map((meter) => (
                  <span key={meter.metric_kind}>
                    {meter.metric_kind}:{meter.status}(
                    {formatUtilizationPercent(meter.utilization_percent)})
                  </span>
                ))}
              </div>
            )}
          </DisclosureAccordion>
        </CardContent>
      </Card>
    </section>
  );
}
