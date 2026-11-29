"use client";

import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "./button";
import { cn } from "./cn";

export interface SkeletonProps extends React.HTMLAttributes<HTMLSpanElement> {
  /** Optional explicit width (CSS value or px number). */
  width?: string | number;
  /** Optional explicit height (CSS value or px number). */
  height?: string | number;
}

export function Skeleton({
  className,
  width,
  height,
  style,
  ...props
}: SkeletonProps) {
  return (
    <span
      aria-hidden="true"
      className={cn("ui-skeleton", className)}
      style={{
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...style,
      }}
      {...props}
    />
  );
}

export interface WorkspaceLoadingSkeletonProps {
  testId?: string;
  showHeader?: boolean;
  statusMessage?: string;
  startedAtMs?: number;
  slowThresholdMs?: number;
  onRetry?: () => void;
}

/**
 * Unified workspace loading skeleton matching the final import layout
 * (header bar, 3-step onboarding stepper, and primary cards).
 * Never renders unauthenticated/disconnected copy while loading.
 */
export function WorkspaceLoadingSkeleton({
  testId = "workspace-loading-skeleton",
  showHeader = true,
  statusMessage = "작업 공간을 불러오는 중입니다",
  startedAtMs,
  slowThresholdMs = 8_000,
  onRetry,
}: WorkspaceLoadingSkeletonProps) {
  const [isSlow, setIsSlow] = useState(false);

  useEffect(() => {
    const originMs = startedAtMs ?? Date.now();
    const remainingMs = Math.max(0, slowThresholdMs - (Date.now() - originMs));
    if (remainingMs === 0) {
      setIsSlow(true);
      return;
    }
    setIsSlow(false);
    const timer = window.setTimeout(() => {
      setIsSlow(true);
    }, remainingMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [startedAtMs, slowThresholdMs]);

  return (
    <div
      className="workspace-skeleton-shell"
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid={testId}
    >
      {showHeader && (
        <div className="saas-topbar" aria-hidden="true">
          <div className="saas-topbar__inner">
            <div className="saas-topbar__left">
              <Skeleton width={24} height={24} />
              <Skeleton width={116} height={16} />
              <span className="saas-topbar__divider" />
              <Skeleton width={140} height={14} />
            </div>
            <div className="saas-topbar__nav">
              <Skeleton width={88} height={28} />
              <Skeleton width={76} height={28} />
              <Skeleton width={88} height={28} />
              <Skeleton width={76} height={28} />
            </div>
          </div>
        </div>
      )}

      <div className="main-content">
        <div className="workspace-skeleton__status-row">
          <p className="workspace-skeleton__status-text">{statusMessage}</p>
          {isSlow && (
            <div
              className="workspace-skeleton__slow-banner"
              data-testid="loading-slow-notice"
            >
              <span>평소보다 오래 걸리고 있어요</span>
              {onRetry && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="loading-slow-retry-button"
                  onClick={onRetry}
                >
                  <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                  다시 시도
                </Button>
              )}
            </div>
          )}
        </div>

        {/* 3-step stepper slot */}
        <div className="ui-wizard-stepper" aria-hidden="true">
          <div className="ui-wizard-stepper__list">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="ui-wizard-stepper__item">
                <Skeleton width={24} height={24} />
                <div className="workspace-skeleton__stack">
                  <Skeleton width="70%" height={14} />
                  <Skeleton width="45%" height={11} />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Connection card slot */}
        <div className="ui-card" aria-hidden="true">
          <div className="ui-card__header">
            <Skeleton width={160} height={18} />
          </div>
          <div className="ui-card__content">
            <div className="workspace-skeleton__row">
              <div className="workspace-skeleton__stack">
                <Skeleton width={130} height={15} />
                <Skeleton width={220} height={12} />
              </div>
              <Skeleton width={76} height={32} />
            </div>
            <div className="workspace-skeleton__row">
              <div className="workspace-skeleton__stack">
                <Skeleton width={145} height={15} />
                <Skeleton width={240} height={12} />
              </div>
              <Skeleton width={84} height={32} />
            </div>
          </div>
        </div>

        {/* Repository selector card slot */}
        <div className="ui-card" aria-hidden="true">
          <div className="ui-card__header">
            <div className="section-header__row">
              <Skeleton width={120} height={18} />
              <Skeleton width={140} height={22} />
            </div>
            <Skeleton width={240} height={13} />
          </div>
          <div className="ui-card__content">
            <div className="workspace-skeleton__repo-item">
              <Skeleton width="42%" height={15} />
              <Skeleton width="76%" height={13} />
              <Skeleton width="52%" height={12} />
            </div>
            <div className="workspace-skeleton__repo-item">
              <Skeleton width="38%" height={15} />
              <Skeleton width="68%" height={13} />
              <Skeleton width="46%" height={12} />
            </div>
            <div className="workspace-skeleton__footer-row">
              <Skeleton width={220} height={13} />
              <Skeleton width={180} height={40} />
            </div>
          </div>
        </div>

        {/* Status panel card slot */}
        <div className="ui-card" aria-hidden="true">
          <div className="ui-card__header">
            <Skeleton width={96} height={18} />
          </div>
          <div className="ui-card__content">
            <Skeleton width="100%" height={72} />
          </div>
        </div>
      </div>
    </div>
  );
}
