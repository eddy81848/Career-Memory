"use client";

import React from "react";
import { RefreshCw, Trash2, X } from "lucide-react";
import {
  Badge,
  Button,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import type {
  DeletionPreviewResponse,
  MemoryOpsError,
  WorkspaceSourceResourceSummary,
} from "@/domain/memory-ops-models";
import {
  buildDeletionImpactRows,
  sumDeletionImpactCounts,
} from "@/domain/memory-ops-presenter";

interface SourceDeletionModalProps {
  repository: WorkspaceSourceResourceSummary;
  preview: DeletionPreviewResponse | null;
  isLoadingPreview: boolean;
  isConfirming: boolean;
  acknowledged: boolean;
  confirmError: MemoryOpsError | null;
  onChangeAcknowledged: (checked: boolean) => void;
  onRefreshPreview: () => void;
  onConfirmDeletion: () => void;
  onClose: () => void;
}

export function SourceDeletionModal({
  repository,
  preview,
  isLoadingPreview,
  isConfirming,
  acknowledged,
  confirmError,
  onChangeAcknowledged,
  onRefreshPreview,
  onConfirmDeletion,
  onClose,
}: SourceDeletionModalProps) {
  const isStaleOrExpiredPreview =
    confirmError !== null &&
    (confirmError.kind === "deletion_preview_expired" ||
      confirmError.kind === "deletion_preview_scope_changed");

  const impactRows = preview
    ? buildDeletionImpactRows(preview.impact_counts)
    : [];
  const totalAffected = preview
    ? sumDeletionImpactCounts(preview.impact_counts)
    : 0;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="source-deletion-modal-title"
      data-testid="source-deletion-modal"
      data-resource-version={preview?.resource_version ?? ""}
      data-impact-scope-version={preview?.impact_scope_version ?? ""}
    >
      <div className="modal-card">
        <div className="modal-card__header">
          <div>
            <div className="onboarding-row__title-line">
              <h2 id="source-deletion-modal-title" className="section-title">
                저장소 데이터 삭제 — {repository.repository_full_name}
              </h2>
              <InfoTooltip
                label="저장소 데이터 삭제 안전 안내"
                testId="deletion-modal-info-tooltip"
                content="삭제를 확정하기 전에 영향을 받는 모든 항목 수를 미리 확인합니다. 미리보기 이후 데이터가 변경되면 실수로 더 많은 항목이 지워지지 않도록 자동으로 삭제를 중단하고 재조회를 안내합니다."
              />
            </div>
            <p className="section-subtitle">
              삭제를 확정하면 아래 항목이 영구적으로 제거되며 복구할 수 없습니다.
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            data-testid="close-deletion-modal-button"
            disabled={isConfirming}
            onClick={onClose}
          >
            <X className="ui-icon-xs" aria-hidden="true" />
            닫기
          </Button>
        </div>

        {/* Loading state */}
        {isLoadingPreview && !preview && (
          <p className="field-help" data-testid="deletion-preview-loading">
            삭제 영향 범위를 확인하고 있습니다...
          </p>
        )}

        {/* 409 Stale / Expired Preview Recovery Banner */}
        {isStaleOrExpiredPreview && confirmError && (
          <div
            className="status-banner status-banner--warning"
            role="alert"
            data-testid="deletion-preview-conflict-banner"
            data-error-code={confirmError.code}
          >
            <div className="status-banner__top">
              <Badge tone="warning">
                {confirmError.kind === "deletion_preview_expired"
                  ? "미리보기 유효 시간 만료"
                  : "영향 범위 변경 감지"}
              </Badge>
            </div>
            <p className="status-banner__headline">
              {confirmError.kind === "deletion_preview_expired"
                ? "삭제 미리보기 유효 시간이 지나 삭제를 중단했습니다."
                : "미리보기 이후 저장소 기록이 변경되어 삭제를 중단했습니다."}
            </p>
            <p className="status-banner__detail">
              안전한 삭제를 위해 최신 영향 범위를 다시 확인한 뒤 진행해 주세요.
            </p>
            <div className="action-row">
              <Button
                variant="primary"
                size="sm"
                data-testid="refresh-deletion-preview-button"
                disabled={isLoadingPreview}
                onClick={onRefreshPreview}
              >
                <RefreshCw
                  className={
                    isLoadingPreview ? "ui-icon-xs ui-spin" : "ui-icon-xs"
                  }
                  aria-hidden="true"
                />
                {isLoadingPreview
                  ? "영향 범위 다시 조회 중..."
                  : "영향 범위 다시 조회"}
              </Button>
            </div>
          </div>
        )}

        {/* Generic error banner */}
        {confirmError && !isStaleOrExpiredPreview && (
          <div
            className="status-banner status-banner--danger"
            role="alert"
            data-testid="deletion-modal-error-banner"
            data-error-code={confirmError.code}
          >
            <div className="status-banner__top">
              <Badge tone="danger">삭제 요청 오류</Badge>
            </div>
            <p className="status-banner__headline">{confirmError.message}</p>
          </div>
        )}

        {preview && (
          <>
            {/* All 10 Impact Counts */}
            <section
              className="subcard"
              aria-label="영구 삭제 대상 항목"
              data-testid="deletion-impact-counts-section"
            >
              <div className="subcard__header">
                <h3 className="subcard__title">
                  영구 삭제 대상 항목 (총 {totalAffected}건 · 10개 분류)
                </h3>
                <Badge tone="danger">복구 불가 영구 파기</Badge>
              </div>
              <p className="subcard__body">
                직접 <strong>수정한 성과 문장</strong>,{" "}
                <strong>승인한 성과 문장</strong>,{" "}
                <strong>이전 버전 이력</strong> 및{" "}
                <strong>서버에 저장된 내보내기 파일</strong>까지 모두 영구
                삭제됩니다.
              </p>

              <div className="deletion-impact-grid">
                {impactRows.map((row) => (
                  <div
                    key={row.key}
                    className={`deletion-impact-cell ${
                      row.highRisk ? "deletion-impact-cell--highlight" : ""
                    }`}
                    data-testid={`impact-count-${row.key}`}
                  >
                    <div className="deletion-impact-cell__top">
                      <span className="deletion-impact-cell__label">
                        {row.label}
                      </span>
                      <strong className="deletion-impact-cell__value">
                        {row.count}건
                      </strong>
                    </div>
                    <p className="field-help">{row.description}</p>
                  </div>
                ))}
              </div>
            </section>

            {/* Non-Recoverable Scopes Notice */}
            <div
              className="detail-box detail-box--warning"
              data-testid="deletion-non-recoverable-notice"
              data-already-downloaded-exports={String(
                preview.non_recoverable_scopes.already_downloaded_exports
              )}
              data-provider-hosted-originals={String(
                preview.non_recoverable_scopes.provider_hosted_originals
              )}
            >
              <h3 className="detail-box__title">
                서버 삭제로 회수할 수 없는 항목
              </h3>
              <p className="detail-box__body">
                {preview.non_recoverable_scopes.notice}
              </p>
              <ul className="bullet-list">
                <li>
                  이미 사용자 기기로 다운로드한 내보내기 파일은 회수되지 않습니다.
                </li>
                <li>
                  GitHub에 보관된 원본 저장소, PR, 커밋은 영향을 받지 않습니다.
                </li>
              </ul>
            </div>

            {/* Sibling Repo & Shared Account Preservation Notice */}
            <div
              className="detail-box detail-box--neutral"
              data-testid="deletion-preservation-notice"
            >
              <h3 className="detail-box__title">삭제 후에도 유지되는 항목</h3>
              <p className="detail-box__body">
                워크스페이스에 연결된 <strong>다른 독립 저장소</strong>의
                데이터와 공유 <strong>GitHub 계정 연결</strong>은 영향을 받지
                않고 그대로 유지됩니다.
              </p>
            </div>

            {/* Explicit Irreversible Acknowledgement Checkbox */}
            <label
              className="checkbox-row deletion-ack-box"
              data-testid="deletion-ack-label"
            >
              <input
                type="checkbox"
                data-testid="deletion-ack-checkbox"
                checked={acknowledged}
                disabled={isConfirming || isStaleOrExpiredPreview}
                onChange={(e) => onChangeAcknowledged(e.target.checked)}
              />
              <span>
                <strong>
                  위 삭제 대상 항목과 이미 다운로드한 파일은 회수할 수 없음을
                  확인했으며 영구 삭제에 동의합니다.
                </strong>{" "}
                확정 즉시 해당 저장소의 검색과 내보내기 접근이 차단됩니다.
              </span>
            </label>

            {/* Progressive Disclosure for Technical Preview Metadata */}
            <DisclosureAccordion
              title="상세 진단 정보 보기"
              testId="deletion-modal-diagnostics-accordion"
              triggerTestId="deletion-modal-diagnostics-trigger"
            >
              <dl
                className="plan-meta-grid"
                data-testid="deletion-preview-version-meta"
              >
                <div>
                  <dt>source_resource_id</dt>
                  <dd className="mono">{repository.source_resource_id}</dd>
                </div>
                <div>
                  <dt>resource_version</dt>
                  <dd className="mono" data-testid="preview-resource-version">
                    {preview.resource_version}
                  </dd>
                </div>
                <div>
                  <dt>impact_scope_version</dt>
                  <dd
                    className="mono"
                    data-testid="preview-impact-scope-version"
                  >
                    {preview.impact_scope_version}
                  </dd>
                </div>
                <div>
                  <dt>미리보기 만료 시각 (expires_at)</dt>
                  <dd className="mono">{preview.expires_at}</dd>
                </div>
              </dl>
              {confirmError && (
                <div className="search-meta-strip mono">
                  <span>
                    error_code={confirmError.httpStatus ?? ""}{" "}
                    {confirmError.code}
                  </span>
                  <span>detail={confirmError.message}</span>
                </div>
              )}
            </DisclosureAccordion>
          </>
        )}

        <div className="action-row modal-card__footer">
          <Button
            variant="outline"
            size="sm"
            disabled={isLoadingPreview || isConfirming}
            onClick={onRefreshPreview}
          >
            <RefreshCw
              className={isLoadingPreview ? "ui-icon-xs ui-spin" : "ui-icon-xs"}
              aria-hidden="true"
            />
            영향 범위 새로고침
          </Button>
          <Button
            variant="danger"
            size="sm"
            data-testid="confirm-source-deletion-button"
            disabled={
              !preview ||
              !acknowledged ||
              isConfirming ||
              isLoadingPreview ||
              isStaleOrExpiredPreview
            }
            onClick={onConfirmDeletion}
          >
            <Trash2 className="ui-icon-xs" aria-hidden="true" />
            {isConfirming
              ? "영구 삭제 접수 중..."
              : "저장소 데이터 영구 삭제 확정"}
          </Button>
        </div>
      </div>
    </div>
  );
}
