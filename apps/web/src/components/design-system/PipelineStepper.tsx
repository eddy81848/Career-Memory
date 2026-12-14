"use client";

import React from "react";
import {
  AlertCircle,
  ArrowRight,
  Check,
  Eye,
  Lock,
} from "lucide-react";
import {
  PIPELINE_STEPS,
  type PipelineProject,
  type PipelineStepId,
} from "@/features/pipeline/types";
import {
  canInspectStep,
  computeProjectProgressPercent,
  computeStepStatus,
} from "@/features/pipeline/engine";

export interface PipelineStepperProps {
  project: PipelineProject;
  onInspectStep: (stepId: PipelineStepId) => void;
}

export function PipelineStepper({
  project,
  onInspectStep,
}: PipelineStepperProps) {
  const progressPct = computeProjectProgressPercent(project);
  const isInspectingEarlier = project.viewingStep < project.currentStep;
  const confirmedEventCount = project.workEvents.filter(
    (e) => e.status === "CONFIRMED" && e.policy_state.status === "ACTIVE"
  ).length;
  const activeEventTotal = project.workEvents.filter(
    (e) => e.status !== "REJECTED" && e.status !== "SUPERSEDED"
  ).length;
  const confirmedCount = project.proposals.filter(
    (p) => p.status === "confirmed"
  ).length;
  const activeProposalTotal = project.proposals.filter(
    (p) => p.status !== "excluded"
  ).length;

  return (
    <aside
      className="cm-rail"
      aria-label="4단계 Career Memory 프로젝트 진행 단계"
      data-testid="pipeline-stepper"
    >
      <div className="cm-rail__summary">
        <div className="cm-rail__summary-row">
          <span className="cm-rail__eyebrow">PROJECT PIPELINE</span>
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
          aria-label="프로젝트 진행률"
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
          const canClick = canInspectStep(project, step.id);
          const isViewing = project.viewingStep === step.id;

          const statusLabel =
            isViewing && step.id < project.currentStep
              ? "보는 중"
              : status === "active"
                ? "진행 중"
                : status === "locked"
                  ? "고정됨"
                  : status === "completed"
                    ? "완료"
                    : status === "error"
                      ? "오류"
                      : "대기";

          let subText = step.description;
          let subIsMono = false;
          if (step.id === 1 && project.lockedRepository) {
            subText = project.lockedRepository.fullName;
            subIsMono = true;
          } else if (step.id === 2 && project.workEvents.length > 0) {
            subText = `확정 ${confirmedEventCount} / ${activeEventTotal}건 · 병합·분할`;
          } else if (step.id === 3 && project.proposals.length > 0) {
            subText = `컨펌 ${confirmedCount} / ${activeProposalTotal}건`;
          } else if (step.id === 4 && project.currentStep === 4) {
            subText = `확정 ${confirmedCount}건 · 편집 및 내보내기`;
          }

          return (
            <li
              key={step.id}
              className={`cm-stepper-item cm-stepper-item--${status} ${
                isViewing ? "cm-stepper-item--viewing" : ""
              }`}
              data-testid={`stepper-step-${step.id}`}
              data-step-status={status}
              data-step-viewing={isViewing ? "true" : "false"}
            >
              <button
                type="button"
                className="cm-stepper-btn"
                disabled={!canClick}
                aria-current={isViewing ? "step" : undefined}
                title={
                  canClick
                    ? step.id < project.currentStep
                      ? `Step ${step.id}(${step.shortTitle}) 결과 보기`
                      : `Step ${step.id}(${step.shortTitle})로 이동`
                    : project.analysis.phase === "running"
                      ? "분석이 진행 중입니다. 완료 후 단계를 이동할 수 있습니다."
                      : `아직 진행 전 단계: ${step.shortTitle}`
                }
                onClick={() => {
                  if (canClick) {
                    onInspectStep(step.id);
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
                    <span
                      className={`cm-stepper-pill ${
                        isViewing && step.id < project.currentStep
                          ? "cm-stepper-pill--viewing"
                          : `cm-stepper-pill--${status}`
                      }`}
                    >
                      {isViewing && step.id < project.currentStep ? (
                        <Eye className="ui-icon-xs" aria-hidden="true" />
                      ) : null}
                      {statusLabel}
                    </span>
                  </span>

                  <span className={`cm-stepper-sub ${subIsMono ? "mono" : ""}`}>
                    {subText}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      {isInspectingEarlier ? (
        <button
          type="button"
          className="cm-rail-return-btn"
          onClick={() => onInspectStep(project.currentStep)}
          data-testid="rail-return-current-btn"
        >
          <span>현재 단계(Step {project.currentStep})로 복귀</span>
          <ArrowRight className="ui-icon-xs" aria-hidden="true" />
        </button>
      ) : null}

      <div className="cm-rail__footer">
        <p className="cm-rail__footnote">
          이전 단계를 클릭하면 작업 내용을 초기화하지 않고 결과를 그대로 확인할
          수 있습니다. 재실행이 필요하면 각 단계 화면에서 직접 선택하세요.
        </p>
      </div>
    </aside>
  );
}
