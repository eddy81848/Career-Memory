"use client";

import React from "react";
import { PROTOTYPE_SCENARIOS } from "@/adapters/fixtures";
import { Button, DisclosureAccordion } from "@/components/ui";
import type { PrototypeScenarioId } from "@/domain/view-models";

const CLEAN_SCENARIO_LABELS: Partial<Record<PrototypeScenarioId, string>> = {
  success_full: "정상 완료 (전체 준비 완료)",
  success_import_ready_derived_pending: "활동 내역 완료 · 경력 이벤트 정리 실패",
  success_blocked_policy: "완료 이력 · 정책 확인 필요 차단",
  success_blocked_source: "완료 이력 · 저장소 접근 제한 차단",
  partial_retryable: "일부만 불러옴 (다시 시도 가능)",
  partial_non_retryable: "일부만 불러옴 (재시도 불가)",
  partial_plan_drift: "일부만 불러옴 (저장소 변경 감지)",
  limit_rate_limited: "일시적 호출 제한 (다시 시도 가능)",
  limit_cap_blocked: "분석 한도 도달 (재시도 불가)",
  error_retryable: "일시적 오류 (다시 시도 가능)",
  error_non_retryable: "불러오기 실패 (재시도 불가)",
  canceled_run: "불러오기 취소됨",
  permission_revoked: "GitHub 권한 해제됨",
  session_expired_on_submit: "세션 만료 (재로그인 필요)",
  network_error_on_submit: "네트워크 오류 (응답 미수신)",
  conflict_existing_run: "진행 중인 기존 작업 연결",
  empty_403: "권한 오류 일반 안내 (403)",
  empty_409: "충돌 오류 일반 안내 (409)",
  empty_422: "요청 오류 일반 안내 (422)",
  running_slow_for_reload: "장기 실행 (새로고침 복구 확인용)",
};

interface PrototypeScenarioBarProps {
  scenarioId: PrototypeScenarioId;
  disabled: boolean;
  isAuthenticated?: boolean;
  isGitHubConnected?: boolean;
  onScenarioChange: (scenarioId: PrototypeScenarioId) => void;
  onSimulateReloadRecovery: () => void;
  onSimulatePollNetworkError: () => void;
  onSimulateSessionExpired?: () => void;
  onSimulateGitHubRevoked?: () => void;
  onResetPrototype: () => void;
}

export function PrototypeScenarioBar({
  scenarioId,
  disabled,
  isAuthenticated = false,
  isGitHubConnected = false,
  onScenarioChange,
  onSimulateReloadRecovery,
  onSimulatePollNetworkError,
  onSimulateSessionExpired,
  onSimulateGitHubRevoked,
  onResetPrototype,
}: PrototypeScenarioBarProps) {
  return (
    <aside
      aria-label="개발용 시나리오 시뮬레이터"
      className="prototype-bar"
    >
      <DisclosureAccordion
        title="개발용 시나리오 시뮬레이터"
        defaultOpen
        testId="prototype-simulator-accordion"
        triggerTestId="prototype-simulator-trigger"
      >
        <div className="prototype-bar__controls">
          <div className="prototype-bar__select-wrap">
            <label htmlFor="prototype-scenario-select" className="field-label">
              응답 시나리오
            </label>
            <select
              id="prototype-scenario-select"
              className="select-input"
              value={scenarioId}
              disabled={disabled}
              onChange={(event) =>
                onScenarioChange(event.target.value as PrototypeScenarioId)
              }
            >
              {PROTOTYPE_SCENARIOS.map((scenario) => (
                <option key={scenario.id} value={scenario.id}>
                  {CLEAN_SCENARIO_LABELS[scenario.id] ?? scenario.id}
                </option>
              ))}
            </select>
          </div>

          <div className="prototype-bar__actions">
            <Button
              variant="outline"
              size="sm"
              onClick={onSimulateReloadRecovery}
              disabled={disabled}
            >
              새로고침 복구 확인
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={onSimulatePollNetworkError}
              disabled={disabled}
            >
              다음 조회 네트워크 오류 주입
            </Button>
            {onSimulateSessionExpired && isAuthenticated && (
              <Button
                variant="outline"
                size="sm"
                onClick={onSimulateSessionExpired}
                disabled={disabled}
              >
                세션 만료 시뮬레이션
              </Button>
            )}
            {onSimulateGitHubRevoked && isGitHubConnected && (
              <Button
                variant="outline"
                size="sm"
                onClick={onSimulateGitHubRevoked}
                disabled={disabled}
              >
                권한 상실 시뮬레이션
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={onResetPrototype}
              disabled={disabled}
            >
              진행 결과 초기화
            </Button>
          </div>
        </div>
      </DisclosureAccordion>
    </aside>
  );
}
