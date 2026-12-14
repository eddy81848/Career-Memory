"use client";

import * as React from "react";
import { AlertCircle, Check, Circle, Loader2, ShieldAlert } from "lucide-react";
import { cn } from "./cn";
import { Progress, type ProgressTone } from "./progress";

export type WizardStepStatus = "completed" | "current" | "upcoming" | "error";

export interface WizardStepItem {
  id: string;
  label: string;
  status: WizardStepStatus;
  hint?: string;
}

export interface WizardStepperProps {
  steps: WizardStepItem[];
  className?: string;
  testId?: string;
}

export function WizardStepper({ steps, className, testId }: WizardStepperProps) {
  return (
    <nav
      aria-label="진행 단계"
      className={cn("ui-wizard-stepper", className)}
      data-testid={testId}
    >
      <ol className="ui-wizard-stepper__list">
        {steps.map((step, index) => (
          <li
            key={step.id}
            className={cn(
              "ui-wizard-stepper__item",
              `ui-wizard-stepper__item--${step.status}`
            )}
            aria-current={step.status === "current" ? "step" : undefined}
            data-step-status={step.status}
          >
            <span className="ui-wizard-stepper__marker" aria-hidden="true">
              {step.status === "completed" ? (
                <Check className="ui-icon-xs" />
              ) : step.status === "error" ? (
                <AlertCircle className="ui-icon-xs" />
              ) : (
                <span>{index + 1}</span>
              )}
            </span>
            <div className="ui-wizard-stepper__text">
              <span className="ui-wizard-stepper__label">{step.label}</span>
              {step.hint && (
                <span className="ui-wizard-stepper__hint">{step.hint}</span>
              )}
            </div>
          </li>
        ))}
      </ol>
    </nav>
  );
}

export type StageStepStatus =
  | "pending"
  | "active"
  | "completed"
  | "failed"
  | "blocked";

export interface StageStepItem {
  id: string;
  label: string;
  status: StageStepStatus;
  percent: number;
  detail: string;
  statusLabel: string;
  testId?: string;
}

export interface StageProgressStepperProps {
  stages: StageStepItem[];
  className?: string;
  testId?: string;
}

function getStageProgressTone(status: StageStepStatus): ProgressTone {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
    case "blocked":
      return "danger";
    default:
      return "default";
  }
}

export function StageProgressStepper({
  stages,
  className,
  testId,
}: StageProgressStepperProps) {
  return (
    <ol
      className={cn("ui-stage-stepper", className)}
      data-testid={testId}
      aria-label="세부 진행 단계"
    >
      {stages.map((stage) => {
        const safePercent = Number.isFinite(stage.percent) ? stage.percent : 0;
        const clampedPercent = Math.max(0, Math.min(100, Math.round(safePercent)));
        return (
          <li
            key={stage.id}
            className={cn(
              "ui-stage-stepper__item",
              `ui-stage-stepper__item--${stage.status}`
            )}
            data-testid={stage.testId}
            data-stage-status={stage.status}
          >
            <div className="ui-stage-stepper__top">
              <div className="ui-stage-stepper__title-group">
                <span className="ui-stage-stepper__icon" aria-hidden="true">
                  {stage.status === "completed" ? (
                    <Check className="ui-icon-xs" />
                  ) : stage.status === "active" ? (
                    <Loader2 className="ui-icon-xs ui-spin" />
                  ) : stage.status === "blocked" ? (
                    <ShieldAlert className="ui-icon-xs" />
                  ) : stage.status === "failed" ? (
                    <AlertCircle className="ui-icon-xs" />
                  ) : (
                    <Circle className="ui-icon-xs" />
                  )}
                </span>
                <span className="ui-stage-stepper__label">{stage.label}</span>
              </div>
              <div className="ui-stage-stepper__meta">
                <span className="ui-stage-stepper__status-text">
                  {stage.statusLabel}
                </span>
                <span className="ui-stage-stepper__percent mono">
                  {clampedPercent}%
                </span>
              </div>
            </div>
            <Progress
              value={clampedPercent}
              size="sm"
              tone={getStageProgressTone(stage.status)}
              aria-label={`${stage.label} 진행률 ${clampedPercent}%`}
            />
            {stage.detail && (
              <p className="ui-stage-stepper__detail">{stage.detail}</p>
            )}
          </li>
        );
      })}
    </ol>
  );
}
