"use client";

import React from "react";
import { RotateCcw } from "lucide-react";
import { Button, DisclosureAccordion } from "@/components/ui";
import type { MemoryOpsScenarioId } from "@/domain/memory-ops-models";
import { MEMORY_OPS_SCENARIOS } from "@/domain/memory-ops-presenter";

interface MemoryOpsScenarioBarProps {
  scenarioId: MemoryOpsScenarioId;
  repoCountMode: "single" | "multi";
  disabled: boolean;
  onScenarioChange: (scenarioId: MemoryOpsScenarioId) => void;
  onRepoCountModeChange: (mode: "single" | "multi") => void;
  onReset: () => void;
}

export function MemoryOpsScenarioBar({
  scenarioId,
  repoCountMode,
  disabled,
  onScenarioChange,
  onRepoCountModeChange,
  onReset,
}: MemoryOpsScenarioBarProps) {
  const activeMeta = MEMORY_OPS_SCENARIOS.find(
    (item) => item.id === scenarioId
  );

  return (
    <aside
      aria-label="개발용 시나리오 시뮬레이터"
      className="prototype-bar"
      data-testid="memory-ops-scenario-bar"
    >
      <DisclosureAccordion
        title="개발용 시나리오 시뮬레이터"
        defaultOpen
        testId="memory-ops-simulator-accordion"
        triggerTestId="memory-ops-simulator-trigger"
      >
        <div className="prototype-bar__controls">
          <div className="prototype-bar__select-wrap">
            <label
              htmlFor="memory-ops-scenario-select"
              className="field-label"
            >
              응답 시나리오
            </label>
            <select
              id="memory-ops-scenario-select"
              className="select-input"
              data-testid="memory-ops-scenario-select"
              value={scenarioId}
              disabled={disabled}
              onChange={(e) =>
                onScenarioChange(e.target.value as MemoryOpsScenarioId)
              }
            >
              {MEMORY_OPS_SCENARIOS.map((scenario) => (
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
              htmlFor="memory-ops-repo-mode-select"
              className="field-label"
            >
              연결 저장소 수 모드
            </label>
            <select
              id="memory-ops-repo-mode-select"
              className="select-input"
              data-testid="memory-ops-repo-mode-select"
              value={repoCountMode}
              disabled={disabled}
              onChange={(e) =>
                onRepoCountModeChange(e.target.value as "single" | "multi")
              }
            >
              <option value="multi">다중 저장소 (2개 · 범위 선택기 표시)</option>
              <option value="single">단일 저장소 (1개 · 저장소 자동 선택)</option>
            </select>
          </div>

          <div className="prototype-bar__actions">
            <Button
              variant="ghost"
              size="sm"
              data-testid="reset-memory-ops-button"
              disabled={disabled}
              onClick={onReset}
            >
              <RotateCcw className="ui-icon-xs" aria-hidden="true" />
              시뮬레이션 초기화
            </Button>
          </div>
        </div>
      </DisclosureAccordion>
    </aside>
  );
}
