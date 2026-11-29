"use client";

import React, { useState } from "react";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui";
import type { WorkEventDetailResponse } from "@/domain/event-review-models";

interface DissolveConfirmModalProps {
  event: WorkEventDetailResponse;
  isSubmitting: boolean;
  onCancel: () => void;
  onConfirmDissolve: (reason: string) => void;
}

export function DissolveConfirmModal({
  event,
  isSubmitting,
  onCancel,
  onConfirmDissolve,
}: DissolveConfirmModalProps) {
  const [reason, setReason] = useState(
    "개별 작업 단위로 다시 나누어 검토하기 위해 통합 해제"
  );

  const memberCount =
    event.composite_details?.member_count ??
    event.composite_summary?.member_count ??
    0;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isSubmitting) {
          onCancel();
        }
      }}
    >
      <DialogContent
        data-testid="dissolve-confirm-modal"
        style={{ maxWidth: 600 }}
        onEscapeKeyDown={(e) => {
          if (isSubmitting) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (isSubmitting) e.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="status-banner__badges">
            <Badge tone="warning">통합 해제 확인</Badge>
          </div>
          <DialogTitle id="dissolve-modal-title">
            이 통합 활동을 개별 활동으로 다시 나눌까요?
          </DialogTitle>
          <DialogDescription>{event.title}</DialogDescription>
        </DialogHeader>

        <div
          className="status-banner status-banner--warning"
          role="alert"
          data-testid="dissolve-impact-warning"
        >
          <p className="status-banner__headline">
            통합을 해제하면 기존 성과 문장은 재확인 필요 상태로 전환됩니다
          </p>
          <p className="status-banner__detail">
            이 통합 활동에 연결된{" "}
            <strong className="mono">
              정리된 사실 {event.downstream_impact.fact_count}건 · 성과 문장{" "}
              {event.downstream_impact.claim_count}건 · 내보내기{" "}
              {event.downstream_impact.export_count}건
            </strong>
            은 재확인 필요 상태로 표시되며, 포함된{" "}
            <strong>{memberCount}개의 개별 활동</strong>이 현재 기준으로 다시
            목록에 복원됩니다.
          </p>
        </div>

        <div className="form-field">
          <label htmlFor="dissolve-reason-input" className="field-label">
            해제 사유
          </label>
          <textarea
            id="dissolve-reason-input"
            className="textarea-input"
            rows={2}
            data-testid="dissolve-reason-input"
            value={reason}
            disabled={isSubmitting}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>

        {isSubmitting && (
          <div
            className="inline-alert inline-alert--info"
            role="status"
            data-testid="dissolve-modal-processing-status"
          >
            <strong>통합을 해제하고 있습니다...</strong> 서버 저장 응답이
            완료되기 전에는 상태를 변경하지 않습니다.
          </div>
        )}

        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            onClick={onCancel}
            disabled={isSubmitting}
          >
            취소
          </Button>
          <Button
            variant="danger"
            size="sm"
            data-testid="confirm-dissolve-submit-button"
            disabled={isSubmitting}
            onClick={() => onConfirmDissolve(reason.trim())}
          >
            {isSubmitting ? "통합 해제 중..." : "통합 해제하기"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
