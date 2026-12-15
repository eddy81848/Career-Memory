"use client";

import React from "react";
import { CheckCheck, EyeOff, Loader2, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui";

export interface FloatingBulkActionBarProps {
  selectedCount: number;
  eligibleConfirmCount?: number;
  unsupportedSelectedCount: number;
  onBulkConfirm: () => void;
  onBulkRegenerate?: () => void;
  bulkRegenerating?: boolean;
  bulkRegeneratingLabel?: string | null;
  activeBulkAction?: {
    kind: "confirm" | "exclude";
    label: string;
    completed?: number;
    total?: number;
  } | null;
  onBulkExclude: () => void;
  onClearSelection: () => void;
  busy?: boolean;
}

export function FloatingBulkActionBar({
  selectedCount,
  eligibleConfirmCount,
  unsupportedSelectedCount,
  onBulkConfirm,
  onBulkRegenerate,
  bulkRegenerating = false,
  bulkRegeneratingLabel = null,
  activeBulkAction = null,
  onBulkExclude,
  onClearSelection,
  busy = false,
}: FloatingBulkActionBarProps) {
  if (selectedCount <= 0 && !bulkRegenerating && !activeBulkAction) return null;

  const effectiveEligible =
    eligibleConfirmCount !== undefined
      ? eligibleConfirmCount
      : Math.max(0, selectedCount - unsupportedSelectedCount);
  const actionsDisabled = busy || bulkRegenerating || Boolean(activeBulkAction);
  const highlightRegenerate =
    Boolean(onBulkRegenerate) &&
    effectiveEligible <= 0 &&
    unsupportedSelectedCount > 0;
  const activeProgressSuffix =
    activeBulkAction &&
    typeof activeBulkAction.completed === "number" &&
    typeof activeBulkAction.total === "number" &&
    activeBulkAction.total > 1
      ? ` (${activeBulkAction.completed}/${activeBulkAction.total})`
      : "";

  return (
    <div
      className="cm-floating-bar"
      role="region"
      aria-label="선택된 AI 제안 일괄 작업 바"
      data-testid="floating-bulk-action-bar"
    >
      <div className="cm-floating-bar__left">
        <span className="cm-floating-bar__count" data-testid="floating-selected-count">
          {bulkRegenerating && bulkRegeneratingLabel ? (
            <span className="cm-inline-actions">
              <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
              <span>{bulkRegeneratingLabel}</span>
            </span>
          ) : activeBulkAction ? (
            <span className="cm-inline-actions">
              <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
              <span>{activeBulkAction.label}</span>
            </span>
          ) : (
            `${selectedCount}개 선택됨`
          )}
        </span>
        {!bulkRegenerating && !activeBulkAction && unsupportedSelectedCount > 0 ? (
          <span className="cm-floating-bar__warn">
            미생성·근거 미확인 {unsupportedSelectedCount}건은 AI 재생성 또는 수정 필요
          </span>
        ) : null}
      </div>

      <div className="cm-floating-bar__actions">
        {onBulkRegenerate ? (
          <Button
            type="button"
            variant={highlightRegenerate ? "primary" : "outline"}
            size="sm"
            disabled={actionsDisabled || selectedCount <= 0}
            onClick={onBulkRegenerate}
            data-testid="bulk-regenerate-btn"
          >
            {bulkRegenerating ? (
              <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="ui-icon-xs" aria-hidden="true" />
            )}
            {bulkRegenerating
              ? bulkRegeneratingLabel ?? "AI 재생성 중..."
              : `선택 항목 AI 재생성 (${selectedCount}건)`}
          </Button>
        ) : null}
        <Button
          type="button"
          variant={highlightRegenerate ? "outline" : "primary"}
          size="sm"
          disabled={actionsDisabled || effectiveEligible <= 0}
          onClick={onBulkConfirm}
          data-testid="bulk-confirm-btn"
          title={
            effectiveEligible <= 0
              ? "새로 컨펌할 수 있는 검증된 대기 항목이 없습니다."
              : undefined
          }
        >
          {activeBulkAction?.kind === "confirm" ? (
            <>
              <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
              컨펌 중{activeProgressSuffix}...
            </>
          ) : (
            <>
              <CheckCheck className="ui-icon-xs" aria-hidden="true" />
              선택 항목 일괄 컨펌
            </>
          )}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={actionsDisabled || selectedCount <= 0}
          onClick={onBulkExclude}
          data-testid="bulk-exclude-btn"
        >
          {activeBulkAction?.kind === "exclude" ? (
            <>
              <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
              제외 중{activeProgressSuffix}...
            </>
          ) : (
            <>
              <EyeOff className="ui-icon-xs" aria-hidden="true" />
              제외
            </>
          )}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={actionsDisabled}
          onClick={onClearSelection}
          data-testid="bulk-clear-btn"
        >
          <X className="ui-icon-xs" aria-hidden="true" />
          선택 해제
        </Button>
      </div>
    </div>
  );
}
