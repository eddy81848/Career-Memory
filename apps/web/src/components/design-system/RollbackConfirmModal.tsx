"use client";

import React from "react";
import { AlertTriangle, Loader2, Lock, RotateCcw } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui";
import {
  PIPELINE_STEPS,
  type PipelineRuntimeMode,
  type RollbackRequest,
} from "@/features/pipeline/types";

export interface RollbackConfirmModalProps {
  request: RollbackRequest | null;
  mode?: PipelineRuntimeMode;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function RollbackConfirmModal({
  request,
  mode = "demo",
  busy = false,
  onCancel,
  onConfirm,
}: RollbackConfirmModalProps) {
  const isServerBacked = mode !== "demo";
  const targetMeta = request
    ? PIPELINE_STEPS.find((s) => s.id === request.targetStep)
    : null;
  const affectedMetas = request
    ? request.affectedSteps
        .map((id) => PIPELINE_STEPS.find((s) => s.id === id))
        .filter((s): s is (typeof PIPELINE_STEPS)[number] => Boolean(s))
    : [];

  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <DialogContent
        className="cm-rollback-modal"
        data-testid="rollback-confirm-modal"
      >
        <DialogHeader>
          <div className="cm-rollback-modal__icon-row">
            <span className="cm-rollback-modal__icon" aria-hidden="true">
              <AlertTriangle className="ui-icon-sm" />
            </span>
            <DialogTitle>
              Step {request?.targetStep} ({targetMeta?.shortTitle})부터 다시
              실행하시겠습니까?
            </DialogTitle>
          </div>
          <DialogDescription>
            {isServerBacked ? (
              <strong>
                해당 단계로 돌아가 이후 단계 작업을 새로 시작합니다. 기존 서버
                감사 이력·이전 버전은 보존(ER-012)되며, 영구 삭제는 상단
                &apos;검색 · 삭제 관리&apos;(OD-003)에서 진행할 수 있습니다.
              </strong>
            ) : (
              <strong>
                해당 단계부터 다시 시작하면 이후 단계의 작업 내용이 모두 삭제되고
                여기서부터 다시 시작됩니다.
              </strong>
            )}
          </DialogDescription>
        </DialogHeader>

        {request ? (
          <div className="cm-rollback-modal__body">
            <div className="cm-rollback-modal__box">
              <p className="cm-rollback-modal__box-title">
                {isServerBacked ? "다시 진행되는 이후 단계" : "초기화되는 이후 단계"}
              </p>
              <ul className="cm-rollback-modal__list">
                {affectedMetas.map((step) => (
                  <li key={step.id}>
                    <span className="mono">Step {step.id}</span> ·{" "}
                    {step.shortTitle}
                    {step.id === 2
                      ? isServerBacked
                        ? " (기존 작업 단위 확정·병합·분할·제외를 초기화하고 처음 후보부터 재정리)"
                        : " (작업 단위 확정 · 병합 · 분할 작업 초기화)"
                      : step.id === 3
                        ? isServerBacked
                          ? " (이전 라운드의 사실·AI 제안·컨펌 결과를 무시하고 새로 생성·검토)"
                          : " (AI 제안 검토 · 수정 · 컨펌 상태 삭제)"
                        : isServerBacked
                          ? " (이전 최종 결과물 확정·내보내기 이력을 무시하고 새로 생성)"
                          : " (최종 결과물 확정 · 내보내기 이력 삭제)"}
                  </li>
                ))}
              </ul>
            </div>

            {request.willPreserveRepoLock && request.lockedRepoFullName ? (
              <div
                className="cm-rollback-modal__lock-note"
                data-testid="rollback-repo-lock-notice"
              >
                <Lock className="ui-icon-xs" aria-hidden="true" />
                <span>
                  레포지토리 잠금 유지: 이 프로젝트에 고정된{" "}
                  <strong className="mono">{request.lockedRepoFullName}</strong>
                  은(는) 유지되며, 다시 실행 시에도 동일 저장소로 분석합니다.
                </span>
              </div>
            ) : null}
          </div>
        ) : null}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onCancel}
            data-testid="rollback-cancel-btn"
          >
            취소하고 기존 결과 유지
          </Button>
          <Button
            type="button"
            variant="danger"
            disabled={busy}
            onClick={onConfirm}
            data-testid="rollback-confirm-btn"
          >
            {busy ? (
              <>
                <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                이후 단계 초기화 중...
              </>
            ) : (
              <>
                <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                {request?.autoStartReanalysis
                  ? "초기화하고 다시 분석 시작"
                  : `초기화하고 Step ${request?.targetStep}부터 재시작`}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
