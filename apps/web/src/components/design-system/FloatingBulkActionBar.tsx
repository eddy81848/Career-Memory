"use client";

import React from "react";
import { CheckCheck, EyeOff, X } from "lucide-react";
import { Button } from "@/components/ui";

export interface FloatingBulkActionBarProps {
  selectedCount: number;
  unsupportedSelectedCount: number;
  onBulkConfirm: () => void;
  onBulkExclude: () => void;
  onClearSelection: () => void;
  busy?: boolean;
}

export function FloatingBulkActionBar({
  selectedCount,
  unsupportedSelectedCount,
  onBulkConfirm,
  onBulkExclude,
  onClearSelection,
  busy = false,
}: FloatingBulkActionBarProps) {
  if (selectedCount <= 0) return null;

  return (
    <div
      className="cm-floating-bar"
      role="region"
      aria-label="선택된 AI 제안 일괄 작업 바"
      data-testid="floating-bulk-action-bar"
    >
      <div className="cm-floating-bar__left">
        <span className="cm-floating-bar__count" data-testid="floating-selected-count">
          {selectedCount}개 선택됨
        </span>
        {unsupportedSelectedCount > 0 ? (
          <span className="cm-floating-bar__warn">
            근거 미확인 {unsupportedSelectedCount}건은 컨펌 제외
          </span>
        ) : null}
      </div>

      <div className="cm-floating-bar__actions">
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={onBulkConfirm}
          data-testid="bulk-confirm-btn"
        >
          <CheckCheck className="ui-icon-xs" aria-hidden="true" />
          선택 항목 일괄 컨펌
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onBulkExclude}
          data-testid="bulk-exclude-btn"
        >
          <EyeOff className="ui-icon-xs" aria-hidden="true" />
          제외
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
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
