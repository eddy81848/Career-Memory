"use client";

import React from "react";
import { Button, DisclosureAccordion } from "@/components/ui";
import type { EventReviewScenarioId } from "@/domain/event-review-models";
import { EVENT_REVIEW_SCENARIOS } from "@/domain/event-review-presenter";

interface EventReviewScenarioBarProps {
  scenarioId: EventReviewScenarioId;
  selectedEventId: string | null;
  disabled: boolean;
  onScenarioChange: (scenarioId: EventReviewScenarioId) => void;
  onSimulateConcurrentUpdate: () => void;
  onReset: () => void;
}

export function EventReviewScenarioBar({
  scenarioId,
  selectedEventId,
  disabled,
  onScenarioChange,
  onSimulateConcurrentUpdate,
  onReset,
}: EventReviewScenarioBarProps) {
  const activeMeta = EVENT_REVIEW_SCENARIOS.find(
    (item) => item.id === scenarioId
  );

  return (
    <aside
      aria-label="개발용 시나리오 시뮬레이터"
      className="prototype-bar"
      data-testid="event-review-scenario-bar"
    >
      <DisclosureAccordion
        title="개발용 시나리오 시뮬레이터"
        defaultOpen={false}
        testId="event-review-simulator-accordion"
        triggerTestId="event-review-simulator-trigger"
      >
        <div className="prototype-bar__controls">
          <div className="prototype-bar__select-wrap">
            <label
              htmlFor="event-review-scenario-select"
              className="field-label"
            >
              응답 시나리오
            </label>
            <select
              id="event-review-scenario-select"
              className="select-input"
              data-testid="event-review-scenario-select"
              value={scenarioId}
              disabled={disabled}
              onChange={(event) =>
                onScenarioChange(event.target.value as EventReviewScenarioId)
              }
            >
              {EVENT_REVIEW_SCENARIOS.map((scenario) => (
                <option key={scenario.id} value={scenario.id}>
                  {scenario.label}
                </option>
              ))}
            </select>
            {activeMeta && (
              <p className="field-help">{activeMeta.shortDescription}</p>
            )}
          </div>

          <div className="prototype-bar__actions">
            <Button
              variant="outline"
              size="sm"
              data-testid="simulate-concurrent-update-button"
              disabled={disabled || !selectedEventId}
              onClick={onSimulateConcurrentUpdate}
            >
              선택 항목 동시 수정 시뮬레이션
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="reset-event-inbox-button"
              disabled={disabled}
              onClick={onReset}
            >
              목록 초기화
            </Button>
          </div>
        </div>
      </DisclosureAccordion>
    </aside>
  );
}
