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
  DisclosureAccordion,
} from "@/components/ui";
import type { WorkEventSummaryItem } from "@/domain/event-review-models";
import {
  formatAnchorModeBadge,
  formatEventStatusLabel,
} from "@/domain/event-review-presenter";

interface MergeConfirmModalProps {
  selectedEvents: WorkEventSummaryItem[];
  affectedImpact: {
    fact_count: number;
    claim_count: number;
    export_count: number;
  };
  isSubmitting: boolean;
  onCancel: () => void;
  onConfirmMerge: (params: { title: string; reason: string }) => void;
}

export function MergeConfirmModal({
  selectedEvents,
  affectedImpact,
  isSubmitting,
  onCancel,
  onConfirmMerge,
}: MergeConfirmModalProps) {
  const defaultTitle =
    selectedEvents.length > 0
      ? `${selectedEvents[0].title} 외 ${selectedEvents.length - 1}건 통합 작업`
      : "통합된 경력 이벤트";

  const [title, setTitle] = useState(defaultTitle);
  const [reason, setReason] = useState(
    "서로 연결된 단일 업무 단위로 통합 검토"
  );

  const canSubmit = title.trim().length > 0 && !isSubmitting;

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
        data-testid="merge-confirm-modal"
        style={{ maxWidth: 680 }}
        onEscapeKeyDown={(event) => {
          if (isSubmitting) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (isSubmitting) event.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="status-banner__badges">
            <Badge tone="info">활동 통합 확인</Badge>
          </div>
          <DialogTitle id="merge-modal-title">
            선택한 {selectedEvents.length}개 활동을 하나의 이벤트로 통합할까요?
          </DialogTitle>
          <DialogDescription>
            통합된 활동은 하나의 경력 이벤트로 집계되며, 원래 개별 활동은
            통합·대체됨 이력에 보존됩니다.
          </DialogDescription>
        </DialogHeader>

        <div className="subcard" data-testid="merge-modal-member-versions">
          <h4 className="subcard__title">
            통합할 활동 목록 ({selectedEvents.length}건)
          </h4>
          <ul className="stage-list">
            {selectedEvents.map((item) => {
              const anchor = formatAnchorModeBadge(item);
              const status = formatEventStatusLabel(item.status);
              return (
                <li
                  key={item.event_id}
                  className="stage-list__item"
                  data-member-event-id={item.event_id}
                  data-member-version={item.version}
                >
                  <div className="stage-list__row">
                    <span className="stage-list__name">{item.title}</span>
                    <div className="status-banner__badges">
                      <Badge tone={anchor.tone}>{anchor.label}</Badge>
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          <DisclosureAccordion
            title="통합 대상 기술 정보 보기"
            testId="merge-modal-technical-details"
            triggerTestId="merge-modal-technical-trigger"
          >
            <ul className="bullet-list">
              {selectedEvents.map((item) => (
                <li key={`tech-${item.event_id}`} className="mono">
                  {item.event_id} · v{item.version} ({item.anchor_mode} ·{" "}
                  {item.status})
                </li>
              ))}
            </ul>
          </DisclosureAccordion>
        </div>

        <div
          className="status-banner status-banner--warning"
          role="alert"
          data-testid="merge-modal-impact-warning"
        >
          <p className="status-banner__headline">
            기존 성과 문장은 새 통합 이벤트 기준으로 다시 생성됩니다
          </p>
          <p className="status-banner__detail">
            영향받는 기존 산출물:{" "}
            <strong className="mono">
              정리된 사실 {affectedImpact.fact_count}건 · 성과 문장{" "}
              {affectedImpact.claim_count}건 · 내보내기{" "}
              {affectedImpact.export_count}건
            </strong>
            . 통합이 완료되면 기존 개별 활동의 산출물은 자동 승계되지 않고 새
            통합 활동 기준으로 재생성·재검증됩니다.
          </p>
        </div>

        <div className="form-field">
          <label htmlFor="merge-title-input" className="field-label">
            새 통합 이벤트 제목
          </label>
          <input
            id="merge-title-input"
            type="text"
            className="text-input"
            data-testid="merge-title-input"
            value={title}
            disabled={isSubmitting}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        <div className="form-field">
          <label htmlFor="merge-reason-input" className="field-label">
            통합 사유
          </label>
          <textarea
            id="merge-reason-input"
            className="textarea-input"
            rows={2}
            data-testid="merge-reason-input"
            value={reason}
            disabled={isSubmitting}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>

        {isSubmitting && (
          <div
            className="inline-alert inline-alert--info"
            role="status"
            data-testid="merge-modal-processing-status"
          >
            <strong>통합을 저장하고 있습니다...</strong> 서버 저장 응답이
            완료되기 전에는 목록을 변경하지 않습니다.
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
            variant="primary"
            size="sm"
            data-testid="confirm-merge-submit-button"
            disabled={!canSubmit}
            onClick={() =>
              onConfirmMerge({ title: title.trim(), reason: reason.trim() })
            }
          >
            {isSubmitting ? "통합 저장 중..." : "활동 통합하기"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
