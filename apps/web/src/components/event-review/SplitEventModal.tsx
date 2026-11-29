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
import type {
  SplitPartitionInput,
  WorkEventDetailResponse,
} from "@/domain/event-review-models";
import { validateSplitPartitions } from "@/domain/event-review-presenter";

interface SplitEventModalProps {
  event: WorkEventDetailResponse;
  isSubmitting: boolean;
  onCancel: () => void;
  onConfirmSplit: (params: {
    partitions: SplitPartitionInput[];
    reason: string;
  }) => void;
}

export function SplitEventModal({
  event,
  isSubmitting,
  onCancel,
  onConfirmSplit,
}: SplitEventModalProps) {
  const evidenceItems = event.evidence_memberships;
  const midpoint = Math.max(1, Math.floor(evidenceItems.length / 2));

  const [part1Title, setPart1Title] = useState(`${event.title} — 범위 A`);
  const [part2Title, setPart2Title] = useState(`${event.title} — 범위 B`);
  const [part1Ids, setPart1Ids] = useState<string[]>(
    evidenceItems.slice(0, midpoint).map((m) => m.source_object_id)
  );
  const [part2Ids, setPart2Ids] = useState<string[]>(
    evidenceItems.slice(midpoint).map((m) => m.source_object_id)
  );
  const [reason, setReason] = useState(
    "서로 다른 목적의 변경 범위를 개별 경력 이벤트로 분리"
  );

  const toggleAssignment = (
    partitionIndex: 1 | 2,
    sourceObjectId: string
  ) => {
    if (partitionIndex === 1) {
      setPart1Ids((prev) =>
        prev.includes(sourceObjectId)
          ? prev.filter((id) => id !== sourceObjectId)
          : [...prev, sourceObjectId]
      );
    } else {
      setPart2Ids((prev) =>
        prev.includes(sourceObjectId)
          ? prev.filter((id) => id !== sourceObjectId)
          : [...prev, sourceObjectId]
      );
    }
  };

  const partitions: SplitPartitionInput[] = [
    {
      title: part1Title,
      source_object_ids: part1Ids,
      anchor_scope: {
        file_paths: Array.from(
          new Set(
            evidenceItems
              .filter((m) => part1Ids.includes(m.source_object_id))
              .flatMap((m) => m.file_paths ?? [])
          )
        ),
      },
    },
    {
      title: part2Title,
      source_object_ids: part2Ids,
      anchor_scope: {
        file_paths: Array.from(
          new Set(
            evidenceItems
              .filter((m) => part2Ids.includes(m.source_object_id))
              .flatMap((m) => m.file_paths ?? [])
          )
        ),
      },
    },
  ];

  const validation = validateSplitPartitions(
    partitions,
    evidenceItems.map((m) => m.source_object_id)
  );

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
        data-testid="split-event-modal"
        style={{ maxWidth: 720 }}
        onEscapeKeyDown={(e) => {
          if (isSubmitting) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (isSubmitting) e.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="status-banner__badges">
            <Badge tone="info">범위 나누기</Badge>
          </div>
          <DialogTitle id="split-modal-title">
            핵심 근거를 겹치지 않는 2개의 활동으로 나누기
          </DialogTitle>
          <DialogDescription>
            원래 활동은 삭제되지 않고 통합·대체됨 이력에 보관되며, 나눈 각
            그룹은 독립된 검토 대기 이벤트로 생성됩니다.
          </DialogDescription>
        </DialogHeader>

        <div className="split-grid">
          <div className="subcard" data-testid="split-partition-1">
            <label htmlFor="split-part1-title" className="field-label">
              첫 번째 활동 제목
            </label>
            <input
              id="split-part1-title"
              type="text"
              className="text-input"
              data-testid="split-part1-title"
              value={part1Title}
              disabled={isSubmitting}
              onChange={(e) => setPart1Title(e.target.value)}
            />
            <span className="field-label">포함할 핵심 근거 선택</span>
            <ul className="checkbox-list">
              {evidenceItems.map((item) => (
                <li key={`p1-${item.source_object_id}`}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={part1Ids.includes(item.source_object_id)}
                      disabled={isSubmitting}
                      onChange={() => toggleAssignment(1, item.source_object_id)}
                    />
                    <span>
                      <code className="mono">{item.provider_object_id}</code> —{" "}
                      {item.title}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>

          <div className="subcard" data-testid="split-partition-2">
            <label htmlFor="split-part2-title" className="field-label">
              두 번째 활동 제목
            </label>
            <input
              id="split-part2-title"
              type="text"
              className="text-input"
              data-testid="split-part2-title"
              value={part2Title}
              disabled={isSubmitting}
              onChange={(e) => setPart2Title(e.target.value)}
            />
            <span className="field-label">포함할 핵심 근거 선택</span>
            <ul className="checkbox-list">
              {evidenceItems.map((item) => (
                <li key={`p2-${item.source_object_id}`}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={part2Ids.includes(item.source_object_id)}
                      disabled={isSubmitting}
                      onChange={() => toggleAssignment(2, item.source_object_id)}
                    />
                    <span>
                      <code className="mono">{item.provider_object_id}</code> —{" "}
                      {item.title}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="form-field">
          <label htmlFor="split-reason-input" className="field-label">
            분할 사유
          </label>
          <input
            id="split-reason-input"
            type="text"
            className="text-input"
            data-testid="split-reason-input"
            value={reason}
            disabled={isSubmitting}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>

        {!validation.valid && validation.reason && (
          <div
            className="inline-alert inline-alert--danger"
            role="alert"
            data-testid="split-validation-error"
          >
            {validation.reason}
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
            data-testid="confirm-split-submit-button"
            disabled={!validation.valid || isSubmitting}
            onClick={() =>
              onConfirmSplit({
                partitions,
                reason: reason.trim(),
              })
            }
          >
            {isSubmitting ? "범위 나누는 중..." : "범위 나누기 실행"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
