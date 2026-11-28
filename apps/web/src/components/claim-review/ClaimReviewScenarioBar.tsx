"use client";

import React from "react";
import type { EphemeralResolutionOverrideMode } from "@/adapters/claim-review-adapter";
import { Button, DisclosureAccordion } from "@/components/ui";
import type { ClaimReviewScenarioId } from "@/domain/claim-review-models";
import { CLAIM_REVIEW_SCENARIOS } from "@/domain/claim-review-presenter";

interface ClaimReviewScenarioBarProps {
  scenarioId: ClaimReviewScenarioId;
  ephemeralOverride: EphemeralResolutionOverrideMode;
  selectedClaimId: string | null;
  disabled: boolean;
  onScenarioChange: (scenarioId: ClaimReviewScenarioId) => void;
  onEphemeralOverrideChange: (mode: EphemeralResolutionOverrideMode) => void;
  onSimulateConcurrentClaimUpdate: () => void;
  onReset: () => void;
}

const EPHEMERAL_OVERRIDE_OPTIONS: Array<{
  value: EphemeralResolutionOverrideMode;
  label: string;
}> = [
  { value: "DEFAULT", label: "기본 (항목별 상태 그대로 표시)" },
  { value: "MATCHED", label: "원문 일치 확인 (임시 원문 표시)" },
  { value: "REVISION_MISMATCH", label: "원문 변경 감지 (내용 불일치)" },
  { value: "INVALID_LOCATOR", label: "원문 위치 변경 (구간 불일치)" },
  {
    value: "UNAVAILABLE_RETRYABLE_503",
    label: "일시적 조회 불가 (다시 시도 가능)",
  },
  {
    value: "UNAVAILABLE_PROVIDER_404",
    label: "원문을 찾을 수 없음 (삭제·허위 단정 안 함)",
  },
  { value: "POLICY_BLOCKED", label: "원문 열람 제한 (정책 차단)" },
  { value: "PARTIAL_WITH_LIMIT", label: "조회 한도 초과 (잘림 방지)" },
];

export function ClaimReviewScenarioBar({
  scenarioId,
  ephemeralOverride,
  selectedClaimId,
  disabled,
  onScenarioChange,
  onEphemeralOverrideChange,
  onSimulateConcurrentClaimUpdate,
  onReset,
}: ClaimReviewScenarioBarProps) {
  const activeMeta = CLAIM_REVIEW_SCENARIOS.find(
    (item) => item.id === scenarioId
  );

  return (
    <aside
      aria-label="개발용 시나리오 시뮬레이터"
      className="prototype-bar"
      data-testid="claim-review-scenario-bar"
    >
      <DisclosureAccordion
        title="개발용 시나리오 시뮬레이터"
        defaultOpen
        testId="claim-review-simulator-accordion"
        triggerTestId="claim-review-simulator-trigger"
      >
        <div className="prototype-bar__controls">
          <div className="prototype-bar__select-wrap">
            <label
              htmlFor="claim-review-scenario-select"
              className="field-label"
            >
              검토 시나리오
            </label>
            <select
              id="claim-review-scenario-select"
              className="select-input"
              data-testid="claim-review-scenario-select"
              value={scenarioId}
              disabled={disabled}
              onChange={(e) =>
                onScenarioChange(e.target.value as ClaimReviewScenarioId)
              }
            >
              {CLAIM_REVIEW_SCENARIOS.map((scenario) => (
                <option key={scenario.id} value={scenario.id}>
                  {scenario.label}
                </option>
              ))}
            </select>
            {activeMeta && (
              <p className="field-help">{activeMeta.shortDescription}</p>
            )}
          </div>

          <div className="prototype-bar__select-wrap">
            <label
              htmlFor="ephemeral-resolution-override-select"
              className="field-label"
            >
              실시간 원문 대조 응답 시뮬레이션
            </label>
            <select
              id="ephemeral-resolution-override-select"
              className="select-input"
              data-testid="ephemeral-resolution-override-select"
              value={ephemeralOverride}
              disabled={disabled}
              onChange={(e) =>
                onEphemeralOverrideChange(
                  e.target.value as EphemeralResolutionOverrideMode
                )
              }
            >
              {EPHEMERAL_OVERRIDE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="prototype-bar__actions">
            <Button
              variant="outline"
              size="sm"
              data-testid="simulate-concurrent-claim-update-button"
              disabled={disabled || !selectedClaimId}
              onClick={onSimulateConcurrentClaimUpdate}
            >
              동시 수정 충돌 시뮬레이션
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="reset-claim-review-button"
              disabled={disabled}
              onClick={onReset}
            >
              검토 상태 초기화
            </Button>
          </div>
        </div>
      </DisclosureAccordion>
    </aside>
  );
}
