"use client";

import React, { useMemo, useState } from "react";
import { Download, Eye, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import type {
  ClaimSummaryItem,
  ExportDetailResponse,
  ExportFormat,
  ExportPolicy,
  ExportSummaryItem,
} from "@/domain/claim-review-models";
import {
  evaluateExportSelection,
  formatComputedVerificationBadge,
  formatExportPolicyLabel,
  formatExportStatusBadge,
} from "@/domain/claim-review-presenter";

interface ExportPanelProps {
  claims: ClaimSummaryItem[];
  exportsList: ExportSummaryItem[];
  selectedExport: ExportDetailResponse | null;
  mutationsLocked: boolean;
  isBusy: boolean;
  onCreateExport: (params: {
    format: ExportFormat;
    export_policy: ExportPolicy;
    claim_ids: string[];
    expected_claim_versions: Record<string, number>;
  }) => void;
  onSelectExport: (exportId: string) => void;
  onDeleteExport: (exportId: string) => void;
}

export function ExportPanel({
  claims,
  exportsList,
  selectedExport,
  mutationsLocked,
  isBusy,
  onCreateExport,
  onSelectExport,
  onDeleteExport,
}: ExportPanelProps) {
  const approvedClaims = useMemo(
    () => claims.filter((c) => c.status === "APPROVED"),
    [claims]
  );

  const [selectedClaimIds, setSelectedClaimIds] = useState<string[]>(() =>
    approvedClaims
      .filter((c) => c.computed_verification === "SOURCE_VERIFIED")
      .map((c) => c.claim_id)
  );
  const [format, setFormat] = useState<ExportFormat>("MARKDOWN");
  const [policy, setPolicy] = useState<ExportPolicy>("SOURCE_VERIFIED_ONLY");

  const effectiveSelectedIds = useMemo(
    () =>
      selectedClaimIds.filter((id) =>
        approvedClaims.some((c) => c.claim_id === id)
      ),
    [approvedClaims, selectedClaimIds]
  );

  const selectedClaimObjects = useMemo(
    () =>
      approvedClaims.filter((c) => effectiveSelectedIds.includes(c.claim_id)),
    [approvedClaims, effectiveSelectedIds]
  );

  const evaluation = useMemo(
    () => evaluateExportSelection(selectedClaimObjects, policy),
    [selectedClaimObjects, policy]
  );

  const toggleClaim = (claimId: string) => {
    setSelectedClaimIds((prev) =>
      prev.includes(claimId)
        ? prev.filter((id) => id !== claimId)
        : [...prev, claimId]
    );
  };

  const handleSubmitExport = () => {
    if (!evaluation.valid || mutationsLocked || isBusy) return;
    const expectedVersions: Record<string, number> = {};
    for (const c of evaluation.eligibleClaims) {
      expectedVersions[c.claim_id] = c.version;
    }
    onCreateExport({
      format,
      export_policy: policy,
      claim_ids: evaluation.eligibleClaims.map((c) => c.claim_id),
      expected_claim_versions: expectedVersions,
    });
  };

  return (
    <section
      className="card"
      aria-labelledby="export-panel-heading"
      data-testid="claim-export-panel"
    >
      <div className="section-header">
        <div className="section-header__title-wrap">
          <h2 id="export-panel-heading" className="section-title">
            성과 문장 내보내기
          </h2>
          <InfoTooltip
            label="내보내기 보안 안내"
            content="승인한 문장만 내보낼 수 있으며, 원문 코드나 본문을 직접 복사하지 않고 출처 링크와 검증 위치 정보만 안전하게 함께 기록합니다."
          />
        </div>
        <p className="section-subtitle">
          승인된 성과 문장을 Markdown 또는 JSON 형식으로 생성하고 출처 정보를
          확인합니다.
        </p>
      </div>

      {/* Export Builder */}
      <div className="subcard" data-testid="export-builder-card">
        <h3 className="subcard__title">
          1. 내보낼 승인 문장 선택 ({approvedClaims.length}건 가능)
        </h3>
        {approvedClaims.length === 0 ? (
          <p className="field-help">
            승인된 성과 문장이 아직 없습니다. 먼저 &apos;성과 문장&apos; 탭에서
            문장을 검토하고 승인해 주세요.
          </p>
        ) : (
          <ul className="checkbox-list" data-testid="export-claim-selector-list">
            {approvedClaims.map((claim) => {
              const verBadge = formatComputedVerificationBadge(
                claim.computed_verification
              );
              const checked = effectiveSelectedIds.includes(claim.claim_id);
              return (
                <li key={claim.claim_id}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      data-testid={`export-select-claim-${claim.claim_id}`}
                      checked={checked}
                      disabled={mutationsLocked || isBusy}
                      onChange={() => toggleClaim(claim.claim_id)}
                    />
                    <span>
                      <span className="status-banner__badges">
                        <Badge tone={verBadge.tone}>{verBadge.label}</Badge>
                        <Badge tone="neutral">v{claim.version}</Badge>
                      </span>
                      <span className="export-claim-text">
                        {claim.claim_text}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}

        <div className="export-options-grid">
          <div className="form-field">
            <label htmlFor="export-format-select" className="field-label">
              내보내기 형식
            </label>
            <select
              id="export-format-select"
              className="select-input"
              data-testid="export-format-select"
              value={format}
              disabled={mutationsLocked || isBusy}
              onChange={(e) => setFormat(e.target.value as ExportFormat)}
            >
              <option value="MARKDOWN">
                Markdown (이력서·포트폴리오 초안)
              </option>
              <option value="JSON">JSON (구조화 데이터 및 출처 정보)</option>
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="export-policy-select" className="field-label">
              포함 기준
            </label>
            <select
              id="export-policy-select"
              className="select-input"
              data-testid="export-policy-select"
              value={policy}
              disabled={mutationsLocked || isBusy}
              onChange={(e) => setPolicy(e.target.value as ExportPolicy)}
            >
              <option value="SOURCE_VERIFIED_ONLY">
                원문 근거 확인 문장만 포함 (권장)
              </option>
              <option value="ALLOW_USER_CONFIRMED">
                직접 확인 문장 포함 (안내 문구 함께 기재)
              </option>
            </select>
          </div>
        </div>

        {/* Policy Violation or Limitation Notice */}
        {!evaluation.valid && evaluation.ineligibleReason && (
          <div
            className="inline-alert inline-alert--warning"
            role="alert"
            data-testid="export-validation-warning"
          >
            {evaluation.ineligibleReason}
          </div>
        )}

        {evaluation.requiresLimitationNotice && evaluation.limitationNotice && (
          <div
            className="inline-alert inline-alert--info"
            role="status"
            data-testid="export-user-confirmed-limitation-notice"
          >
            {evaluation.limitationNotice}
          </div>
        )}

        <div className="action-row">
          <Button
            variant="primary"
            size="sm"
            data-testid="run-export-button"
            disabled={!evaluation.valid || mutationsLocked || isBusy}
            onClick={handleSubmitExport}
          >
            <Download className="ui-icon-xs" aria-hidden="true" />
            {isBusy
              ? "내보내기 생성 중..."
              : `${format === "MARKDOWN" ? "Markdown" : "JSON"} 내보내기 생성`}
          </Button>
        </div>
      </div>

      {/* Export History & Non-Quote Citation Preview */}
      <div className="readiness-grid">
        <div className="subcard" data-testid="export-history-card">
          <h3 className="subcard__title">
            생성된 내보내기 목록 ({exportsList.length}건)
          </h3>
          {exportsList.length === 0 ? (
            <p className="field-help">생성된 내보내기 파일이 없습니다.</p>
          ) : (
            <ul className="stage-list" data-testid="export-list">
              {exportsList.map((exp) => {
                const statusBadge = formatExportStatusBadge(exp.status);
                return (
                  <li
                    key={exp.export_id}
                    className="stage-list__item"
                    data-testid={`export-list-item-${exp.export_id}`}
                    data-export-status={exp.status}
                  >
                    <div className="stage-list__row">
                      <span className="stage-list__name">
                        {exp.format === "MARKDOWN" ? "Markdown" : "JSON"} 문서 ·
                        문장 {exp.claim_ids.length}건
                      </span>
                      <div className="status-banner__badges">
                        <Badge tone={statusBadge.tone}>
                          {statusBadge.label}
                        </Badge>
                        <Badge tone="neutral">
                          {formatExportPolicyLabel(exp.export_policy)}
                        </Badge>
                      </div>
                    </div>
                    {exp.invalidation_reason && (
                      <p
                        className="inline-alert inline-alert--warning"
                        data-testid={`export-invalidated-reason-${exp.export_id}`}
                      >
                        연결된 사실이나 성과 문장이 변경되어 이전 결과가
                        만료되었습니다. 최신 승인 문장으로 다시 생성해 주세요.
                      </p>
                    )}
                    <div className="action-row" style={{ marginTop: 8 }}>
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid={`view-export-${exp.export_id}`}
                        onClick={() => onSelectExport(exp.export_id)}
                      >
                        <Eye className="ui-icon-xs" aria-hidden="true" />
                        미리보기
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid={`delete-export-${exp.export_id}`}
                        disabled={mutationsLocked || isBusy}
                        onClick={() => onDeleteExport(exp.export_id)}
                      >
                        <Trash2 className="ui-icon-xs" aria-hidden="true" />
                        삭제
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Non-Quote Citation & Rendered Preview */}
        <div className="subcard" data-testid="export-preview-card">
          <div className="subcard__header">
            <h3 className="subcard__title">내보내기 미리보기</h3>
            {selectedExport && (
              <Badge tone="success">원문 미포함 안전 형식</Badge>
            )}
          </div>

          {!selectedExport ? (
            <p className="field-help">
              내보내기를 생성하거나 왼쪽 목록에서 항목을 선택하면 출처 정보와
              문서 미리보기를 확인할 수 있습니다.
            </p>
          ) : (
            <div className="export-preview-body">
              {selectedExport.status === "INVALIDATED" && (
                <div
                  className="status-banner status-banner--warning"
                  role="alert"
                  data-testid="selected-export-invalidated-banner"
                >
                  <p className="status-banner__headline">
                    이 내보내기 문서는 최신 상태가 아니므로 재생성이 필요합니다
                  </p>
                  <p className="status-banner__detail">
                    연결된 핵심 사실 또는 성과 문장 버전이 변경되었습니다. 최신
                    승인 문장으로 다시 생성해 주세요.
                  </p>
                </div>
              )}

              {/* Non-Quote Citations Summary */}
              <div data-testid="export-citations-manifest">
                <p className="field-label">
                  출처 정보 ({selectedExport.manifest.citations.length}건 · 원문
                  직접 인용 없음)
                </p>
                <ul className="bullet-list">
                  {selectedExport.manifest.citations.map((cite) => {
                    const verBadge = formatComputedVerificationBadge(
                      cite.computed_verification
                    );
                    const locLabel =
                      cite.locator?.file_path ??
                      cite.locator?.section ??
                      "원문 위치";
                    const lines =
                      cite.locator?.start_line != null
                        ? ` (${cite.locator.start_line}–${cite.locator.end_line ?? cite.locator.start_line}줄)`
                        : "";
                    return (
                      <li key={`${cite.claim_id}-v${cite.claim_version}`}>
                        <strong>{verBadge.label}</strong> · v{cite.claim_version}
                        {" · "}
                        {locLabel}
                        {lines}
                        {cite.source_url ? ` · ${cite.source_url}` : ""}
                      </li>
                    );
                  })}
                </ul>
              </div>

              <DisclosureAccordion
                title="출처 해시 및 매니페스트 기술 정보 자세히 보기"
                testId="export-manifest-tech-accordion"
              >
                <ul className="bullet-list mono">
                  {selectedExport.manifest.citations.map((cite) => (
                    <li key={`${cite.claim_id}-v${cite.claim_version}-tech`}>
                      {cite.claim_id} (v{cite.claim_version} ·{" "}
                      {cite.computed_verification}) | contains_raw_quotes=false |
                      hash: {cite.revision_content_hash ?? "N/A"} | observed_at:{" "}
                      {cite.observed_at ?? "N/A"} | checked_at:{" "}
                      {cite.checked_at ?? "N/A"}
                    </li>
                  ))}
                </ul>
              </DisclosureAccordion>

              {selectedExport.rendered_markdown && (
                <pre
                  className="ephemeral-pre"
                  data-testid="export-rendered-markdown"
                >
                  {selectedExport.rendered_markdown}
                </pre>
              )}

              {selectedExport.rendered_json && (
                <pre
                  className="ephemeral-pre"
                  data-testid="export-rendered-json"
                >
                  {JSON.stringify(selectedExport.rendered_json, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
