"use client";

import React, { useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { BrandMark } from "@/components/ui/brand-mark";
import { Button } from "@/components/ui";

export interface WorkspaceLoadingViewProps {
  message?: string;
  onRetry?: () => void;
}

/**
 * Calm, layout-matched v2 loading shell (replaces full-bleed stretched legacy skeleton).
 * Mirrors the real topbar chrome and centers a compact status indicator so wide monitors
 * never show awkward edge-to-edge gray rectangles.
 */
export function WorkspaceLoadingView({
  message = "워크스페이스를 불러오고 있습니다",
  onRetry,
}: WorkspaceLoadingViewProps) {
  const [showSlowHint, setShowSlowHint] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryEpoch, setRetryEpoch] = useState(0);

  useEffect(() => {
    setShowSlowHint(false);
    const timer = window.setTimeout(() => setShowSlowHint(true), 6_000);
    return () => window.clearTimeout(timer);
  }, [retryEpoch]);

  const handleRetryClick = async () => {
    if (!onRetry || retrying) return;
    setRetrying(true);
    setRetryEpoch((n) => n + 1);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      className="cm-app-shell"
      data-testid="workspace-loading-view"
      aria-busy="true"
    >
      <header className="cm-topbar">
        <div className="cm-topbar__left">
          <span className="cm-brand-btn">
            <BrandMark size={20} />
            <span>Career Memory</span>
          </span>
        </div>
        <div className="cm-topbar__right" aria-hidden="true">
          <span className="cm-loading-pill" style={{ width: 96 }} />
          <span className="cm-loading-pill" style={{ width: 120 }} />
        </div>
      </header>

      <main className="cm-loading-center">
        <div className="cm-loading-card" role="status" aria-live="polite">
          <div className="cm-loading-card__spinner" aria-hidden="true">
            <Loader2 className="ui-icon-sm ui-spin" />
          </div>
          <div className="cm-loading-card__body">
            <p className="cm-loading-card__title">{message}</p>
            <p className="cm-loading-card__sub">
              로그인 세션과 최근 작업 상태를 안전하게 확인하는 중입니다.
            </p>
          </div>
          <div className="cm-loading-indeterminate" aria-hidden="true">
            <div className="cm-loading-indeterminate__bar" />
          </div>
          {showSlowHint ? (
            <div className="cm-loading-card__slow">
              <span>서버 응답이 지연되고 있습니다.</span>
              {onRetry ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={retrying}
                  onClick={() => void handleRetryClick()}
                >
                  <RefreshCw
                    className={`ui-icon-xs ${retrying ? "ui-spin" : ""}`}
                    aria-hidden="true"
                  />
                  다시 확인
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
}
