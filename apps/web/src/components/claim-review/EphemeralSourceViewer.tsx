"use client";

import React, { useState } from "react";
import { Eye, RefreshCw, X } from "lucide-react";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import {
  Badge,
  Button,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import type { SpanLocatorV1 } from "@/domain/claim-review-models";
import {
  buildEphemeralViewerStateFromError,
  buildEphemeralViewerStateFromSuccess,
  formatUnitTypeLabel,
  type EphemeralViewerViewModel,
} from "@/domain/claim-review-presenter";

/**
 * Ephemeral Source Viewer (Refetch-only, zero persistent raw text storage).
 *
 * CRITICAL INVARIANTS:
 * - Metadata-only mode renders cleanly BEFORE any remote/ephemeral source fetch.
 * - Clicking "원문 보기" triggers `GET /v1/content-units/{id}/content`.
 * - Ephemeral source text lives strictly in React component memory (`useState`) ONLY —
 *   NEVER written to localStorage, sessionStorage, IndexedDB, URL query params, or console logs!
 * - Distinctly renders all 6 resolution states:
 *   Loading | Matched | Changed (REVISION_MISMATCH / INVALID_LOCATOR) |
 *   Unavailable (retryable 429/503/timeout vs provider 404) | Policy blocked | Limit.
 */

interface EphemeralSourceViewerProps {
  adapter: ClaimReviewAdapter;
  workspaceId: string;
  contentUnitId: string;
  unitType: string;
  locator: SpanLocatorV1 | null;
  revisionContentHash: string | null;
  revisionObservedAt: string | null;
  lastCheckedAt: string | null;
  sourceObjectRevisionId?: string | null;
  lastVerifiedAt?: string | null;
  lastResolutionStatus?: string | null;
  revisionIsTombstone?: boolean;
  disabledByPolicyOrFence?: boolean;
}

export function EphemeralSourceViewer({
  adapter,
  workspaceId,
  contentUnitId,
  unitType,
  locator,
  revisionContentHash,
  revisionObservedAt,
  lastCheckedAt,
  sourceObjectRevisionId = null,
  lastVerifiedAt = null,
  lastResolutionStatus = null,
  revisionIsTombstone = false,
  disabledByPolicyOrFence = false,
}: EphemeralSourceViewerProps) {
  // STRICTLY IN-MEMORY REACT STATE ONLY (zero storage / URL / console writes)
  const [viewerState, setViewerState] = useState<EphemeralViewerViewModel | null>(
    null
  );
  const [isLoading, setIsLoading] = useState(false);

  const handleFetchEphemeralSource = async () => {
    setIsLoading(true);
    setViewerState({
      uiState: "LOADING",
      badgeLabel: "원문 확인 중",
      tone: "info",
      badgeClass: "badge--info",
      bannerTone: "info",
      headline: "저장소에서 원문을 실시간으로 대조하고 있습니다...",
      explanation:
        "원문은 별도로 저장하지 않으며, 요청 시점에만 안전하게 다시 불러와 대조합니다.",
      canRetry: false,
      resolution: null,
      content: null,
      context: null,
    });

    const result = await adapter.getContentUnitContent({
      content_unit_id: contentUnitId,
      workspace_id: workspaceId,
      include_context: true,
    });

    setIsLoading(false);
    if (result.ok) {
      setViewerState(buildEphemeralViewerStateFromSuccess(result.data));
    } else {
      setViewerState(buildEphemeralViewerStateFromError(result.error));
    }
  };

  const handleClearFromMemory = () => {
    setViewerState(null);
  };

  const uiState = isLoading
    ? "LOADING"
    : viewerState?.uiState ?? "IDLE_METADATA_ONLY";

  const locationLabel =
    locator?.file_path ?? locator?.section ?? formatUnitTypeLabel(unitType);
  const lineRange =
    locator?.start_line != null
      ? locator.end_line != null && locator.end_line !== locator.start_line
        ? `${locator.start_line}–${locator.end_line}줄`
        : `${locator.start_line}줄`
      : null;

  return (
    <div
      className="ephemeral-viewer"
      data-testid={`ephemeral-viewer-${contentUnitId}`}
      data-ephemeral-state={uiState}
    >
      {/* Metadata-only summary (always works without fetching raw source) */}
      <div className="ephemeral-viewer__bar">
        <div className="ephemeral-viewer__meta">
          <div className="section-header__title-wrap">
            <strong>{locationLabel}</strong>
            {lineRange && (
              <Badge tone="neutral">{lineRange}</Badge>
            )}
            <Badge tone="neutral">{formatUnitTypeLabel(unitType)}</Badge>
            <InfoTooltip
              label="실시간 원문 보기 안내"
              content="원문 코드는 서버나 브라우저에 저장하지 않습니다. '원문 보기'를 누를 때만 저장소에서 실시간으로 대조해 이 화면에 잠시 표시합니다."
            />
          </div>
        </div>

        <div className="action-row">
          <Button
            variant="outline"
            size="sm"
            data-testid={`view-ephemeral-source-${contentUnitId}`}
            disabled={isLoading || disabledByPolicyOrFence}
            onClick={() => void handleFetchEphemeralSource()}
          >
            <Eye className="ui-icon-xs" aria-hidden="true" />
            {isLoading ? "확인 중..." : "원문 보기"}
          </Button>
          {viewerState && !isLoading && (
            <Button
              variant="ghost"
              size="sm"
              data-testid={`clear-ephemeral-source-${contentUnitId}`}
              onClick={handleClearFromMemory}
            >
              <X className="ui-icon-xs" aria-hidden="true" />
              원문 닫기
            </Button>
          )}
        </div>
      </div>

      {/* Progressive Disclosure: Hashes, Locator & Technical Metadata */}
      <DisclosureAccordion
        title="출처 해시 및 기술 정보 자세히 보기"
        testId={`ephemeral-tech-accordion-${contentUnitId}`}
        triggerTestId={`ephemeral-tech-trigger-${contentUnitId}`}
      >
        <dl className="plan-meta-grid mono">
          <div>
            <dt>원문 단위 / 위치 규격</dt>
            <dd>
              {contentUnitId} ({unitType} · {locator?.schema ?? "cm-locator-v1"})
            </dd>
          </div>
          <div>
            <dt>리비전 ID / 해시</dt>
            <dd>
              {sourceObjectRevisionId ?? "N/A"}
              {revisionIsTombstone ? " (TOMBSTONE)" : ""}
              <br />
              {revisionContentHash ?? "N/A"}
            </dd>
          </div>
          <div>
            <dt>구간 해시 (span_sha256)</dt>
            <dd>
              {locator?.span_sha256
                ? `${locator.span_sha256.slice(0, 28)}...`
                : "N/A"}
              {locator?.start_char != null
                ? ` (chars ${locator.start_char}..${locator.end_char ?? "?"})`
                : ""}
            </dd>
          </div>
          <div>
            <dt>관측 / 최근 검증 / 대조 시각</dt>
            <dd>
              관측: {revisionObservedAt ?? "N/A"}
              <br />
              검증: {lastVerifiedAt ?? "미검증"}
              <br />
              대조: {lastCheckedAt ?? "미대조"}
              {lastResolutionStatus ? ` (${lastResolutionStatus})` : ""}
            </dd>
          </div>
        </dl>
      </DisclosureAccordion>

      {/* 6 Distinct Resolution States */}
      {viewerState && (
        <div
          className={`status-banner status-banner--${viewerState.bannerTone} ephemeral-viewer__result`}
          role={
            viewerState.uiState === "LOADING" || viewerState.uiState === "MATCHED"
              ? "status"
              : "alert"
          }
          data-testid={`ephemeral-result-${contentUnitId}`}
          data-resolution-ui-state={viewerState.uiState}
          data-resolution-status={
            viewerState.resolution?.status ?? viewerState.uiState
          }
        >
          <div className="status-banner__top">
            <Badge tone={viewerState.tone}>{viewerState.badgeLabel}</Badge>
          </div>

          <p className="status-banner__headline">{viewerState.headline}</p>
          <p className="status-banner__detail">{viewerState.explanation}</p>

          {/* MATCHED ephemeral text & context callout (strictly memory-only!) */}
          {viewerState.uiState === "MATCHED" && viewerState.content !== null && (
            <div
              className="ephemeral-code-box"
              data-testid={`ephemeral-content-box-${contentUnitId}`}
            >
              <div className="ephemeral-code-box__header">
                <Badge tone="success">
                  실시간 확인 원문 (임시 표시 · 저장 안 됨)
                </Badge>
                {viewerState.context?.file_path && (
                  <span className="mono field-help">
                    {viewerState.context.file_path}
                    {viewerState.context.hunk_header
                      ? ` ${viewerState.context.hunk_header}`
                      : ""}
                  </span>
                )}
              </div>
              {viewerState.context?.preceding_text && (
                <pre className="ephemeral-pre ephemeral-pre--context">
                  {viewerState.context.preceding_text}
                </pre>
              )}
              <pre
                className="ephemeral-pre"
                data-testid={`ephemeral-raw-text-${contentUnitId}`}
              >
                {viewerState.content}
              </pre>
              {viewerState.context?.following_text && (
                <pre className="ephemeral-pre ephemeral-pre--context">
                  {viewerState.context.following_text}
                </pre>
              )}
            </div>
          )}

          {/* Resolution technical hashes & codes in DisclosureAccordion */}
          {viewerState.resolution && (
            <DisclosureAccordion
              title="대조 결과 기술 정보 자세히 보기"
              testId={`ephemeral-resolution-tech-${contentUnitId}`}
            >
              <p className="status-banner__meta mono">
                status: {viewerState.resolution.status}
                {viewerState.resolution.reason_code
                  ? ` · reason: ${viewerState.resolution.reason_code}`
                  : ""}
                {" · "}checked_at: {viewerState.resolution.checked_at || "now"}
              </p>
              {(viewerState.resolution.expected_revision_hash ||
                viewerState.resolution.observed_revision_hash) && (
                <p className="status-banner__meta mono">
                  expected_hash:{" "}
                  {viewerState.resolution.expected_revision_hash ?? "N/A"}
                  <br />
                  observed_hash:{" "}
                  {viewerState.resolution.observed_revision_hash ?? "N/A"}
                </p>
              )}
            </DisclosureAccordion>
          )}

          {/* Retry button ONLY for retryable UNAVAILABLE (429/503/timeout) */}
          {viewerState.uiState === "UNAVAILABLE" && viewerState.canRetry && (
            <div className="action-row">
              <Button
                variant="outline"
                size="sm"
                data-testid={`retry-ephemeral-source-${contentUnitId}`}
                disabled={isLoading || disabledByPolicyOrFence}
                onClick={() => void handleFetchEphemeralSource()}
              >
                <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                원문 다시 확인
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
