"use client";

import React from "react";
import {
  AlertCircle,
  Check,
  Lock,
  RotateCcw,
} from "lucide-react";
import {
  PIPELINE_STEPS,
  type PipelineProject,
  type PipelineStepId,
} from "@/features/pipeline/types";
import {
  canTriggerRollbackToStep,
  computeProjectProgressPercent,
  computeStepStatus,
} from "@/features/pipeline/engine";

export interface PipelineStepperProps {
  project: PipelineProject;
  onSelectPreviousStep: (targetStep: PipelineStepId) => void;
}

export function PipelineStepper({
  project,
  onSelectPreviousStep,
}: PipelineStepperProps) {
  const progressPct = computeProjectProgressPercent(project);

  return (
    <aside
      className="cm-rail"
      aria-label="5단계 Career Memory 파이프라인 진행 단계"
      data-testid="pipeline-stepper"
    >
      <div className="cm-rail__summary">
        <div className="cm-rail__summary-row">
          <span className="cm-rail__eyebrow">PIPELINE PROGRESS</span>
          <span className="cm-rail__pct mono" data-testid="pipeline-progress-pct">
            {progressPct}%
          </span>
        </div>
        <div
          className="cm-rail__bar-track"
          role="progressbar"
          aria-valuenow={progressPct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="전체 파이프라인 진행률"
        >
          <div
            className="cm-rail__bar-fill"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      <ol className="cm-stepper-list">
        {PIPELINE_STEPS.map((step) => {
          const status = computeStepStatus(project, step.id);
          const canRollback = canTriggerRollbackToStep(project, step.id);
          const isStep3Locked = step.id === 3 && Boolean(project.lockedRepository);

          const statusLabel =
            status === "active"
              ? "진행 중"
              : status === "locked"
                ? "고정 완료"
                : status === "completed"
                  ? "완료"
                  : status === "error"
                    ? "오류"
                    : "대기";

          return (
            <li
              key={step.id}
              className={`cm-stepper-item cm-stepper-item--${status}`}
              data-testid={`stepper-step-${step.id}`}
              data-step-status={status}
            >
              <button
                type="button"
                className="cm-stepper-btn"
                disabled={!canRollback}
                aria-current={status === "active" ? "step" : undefined}
                title={
                  canRollback
                    ? `Step ${step.id}(${step.shortTitle})로 되돌아가기 — 이후 단계는 초기화됩니다.`
                    : status === "active"
                      ? `현재 진행 중인 단계: ${step.shortTitle}`
                      : `아직 진행 전 단계: ${step.shortTitle}`
                }
                onClick={() => {
                  if (canRollback) {
                    onSelectPreviousStep(step.id);
                  }
                }}
              >
                <span className="cm-stepper-marker" aria-hidden="true">
                  {status === "locked" ? (
                    <Lock className="ui-icon-xs" />
                  ) : status === "completed" ? (
                    <Check className="ui-icon-xs" />
                  ) : status === "error" ? (
                    <AlertCircle className="ui-icon-xs" />
                  ) : (
                    <span>{step.id}</span>
                  )}
                </span>

                <span className="cm-stepper-body">
                  <span className="cm-stepper-row">
                    <span className="cm-stepper-title">{step.shortTitle}</span>
                    <span className={`cm-stepper-pill cm-stepper-pill--${status}`}>
                      {statusLabel}
                    </span>
                  </span>

                  {isStep3Locked && project.lockedRepository ? (
                    <span className="cm-stepper-sub mono">
                      {project.lockedRepository.fullName}
                    </span>
                  ) : (
                    <span className="cm-stepper-sub">{step.description}</span>
                  )}

                  {canRollback ? (
                    <span className="cm-stepper-rollback-hint">
                      <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                      클릭해 이 단계부터 재시작
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <div className="cm-rail__footer">
        <p className="cm-rail__footnote">
          완료된 이전 단계를 클릭하면 확인 모달을 거쳐 이후 단계를 초기화하고 다시
          시작할 수 있습니다.
        </p>
      </div>
    </aside>
  );
}
