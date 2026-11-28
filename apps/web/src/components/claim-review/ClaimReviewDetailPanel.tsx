"use client";

import React, { useEffect, useState } from "react";
import { Check, Pencil, RefreshCw, XCircle } from "lucide-react";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import {
  Badge,
  Button,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import type {
  ClaimDetailResponse,
  ClaimSupportsResponse,
} from "@/domain/claim-review-models";
import {
  evaluateClaimApprovalGate,
  formatClaimAtomCountsSummary,
  formatClaimStatusBadge,
  formatComputedVerificationBadge,
} from "@/domain/claim-review-presenter";
import { ClaimProvenanceDrilldown } from "./ClaimProvenanceDrilldown";

interface ClaimReviewDetailPanelProps {
  adapter: ClaimReviewAdapter;
  claim: ClaimDetailResponse | null;
  supports: ClaimSupportsResponse | null;
  isLoadingDetail: boolean;
  isLoadingSupports: boolean;
  mutationsLocked: boolean;
  inFlightAction: string | null;
  onEditClaim: (params: {
    claim: ClaimDetailResponse;
    claim_text: string;
    edit_reason: string;
  }) => void;
  onRevalidateClaim: (claim: ClaimDetailResponse) => void;
  onApproveClaim: (params: {
    claim: ClaimDetailResponse;
    acknowledge_user_confirmed_atoms: boolean;
  }) => void;
  onRejectClaim: (params: {
    claim: ClaimDetailResponse;
    reason: string;
  }) => void;
}

export function ClaimReviewDetailPanel({
  adapter,
  claim,
  supports,
  isLoadingDetail,
  isLoadingSupports,
  mutationsLocked,
  inFlightAction,
  onEditClaim,
  onRevalidateClaim,
  onApproveClaim,
  onRejectClaim,
}: ClaimReviewDetailPanelProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [editReason, setEditReason] = useState("표현 명확화 및 근거 범위 일치 수정");
  const [ackUserConfirmed, setAckUserConfirmed] = useState(false);
  const [showRejectBox, setShowRejectBox] = useState(false);
  const [rejectReason, setRejectReason] = useState("포트폴리오 기재 대상에서 제외");

  useEffect(() => {
    setIsEditing(false);
    setShowRejectBox(false);
    setAckUserConfirmed(false);
    if (claim) {
      setEditText(claim.claim_text);
    }
  }, [claim?.claim_id, claim?.version]);

  if (isLoadingDetail && !claim) {
    return (
      <div className="subcard" role="status" data-testid="claim-detail-loading">
        성과 문장 상세 정보를 불러오는 중입니다...
      </div>
    );
  }

  if (!claim) {
    return (
      <div className="empty-state" data-testid="claim-detail-empty">
        <p className="empty-state__title">검토할 성과 문장을 선택해 주세요</p>
        <p className="empty-state__body">
          왼쪽 목록에서 문장을 선택하면 검토 상태, 자동 검증 등급, 연결된 원문
          근거를 확인하고 승인할 수 있습니다.
        </p>
      </div>
    );
  }

  const workflowBadge = formatClaimStatusBadge(claim.status);
  const verificationBadge = formatComputedVerificationBadge(
    claim.computed_verification
  );
  const gate = evaluateClaimApprovalGate(claim, {
    acknowledgeUserConfirmed: ackUserConfirmed,
    workspaceMutationsLocked: mutationsLocked,
  });

  const isBusy = inFlightAction !== null;
  const canEdit =
    !mutationsLocked &&
    !isBusy &&
    claim.status !== "SUPERSEDED" &&
    claim.status !== "REJECTED";
  const canRevalidate =
    !mutationsLocked &&
    !isBusy &&
    claim.status !== "SUPERSEDED" &&
    claim.status !== "REJECTED";
  const canReject =
    !mutationsLocked &&
    !isBusy &&
    claim.status !== "SUPERSEDED" &&
    claim.status !== "REJECTED";

  // Single Primary CTA rule:
  // - If revalidation is needed -> Primary CTA is "원문 근거 다시 확인" in callout banner
  // - Else if claim is reviewable (not yet APPROVED) -> Primary CTA is "문장 승인"
  // - All secondary actions (edit, revalidate, reject) use outline / ghost hierarchy
  const approveIsPrimary = !gate.needsRevalidation && claim.status !== "APPROVED";

  return (
    <article
      className="card claim-detail-panel"
      aria-label="선택된 성과 문장 상세 검토 패널"
      data-testid="claim-detail-panel"
      data-claim-id={claim.claim_id}
      data-claim-version={claim.version}
      data-claim-status={claim.status}
      data-computed-verification={claim.computed_verification}
      data-approvable={String(claim.approvable)}
    >
      {/* Strict Separation: Workflow Status vs Read-Only Automatic Verification Grade */}
      <div
        className="claim-status-split"
        data-testid="claim-status-verification-split"
      >
        <div className="subcard" data-testid="claim-workflow-status-box">
          <div className="section-header__title-wrap">
            <span className="step-kicker">검토 상태</span>
            <InfoTooltip
              label="검토 상태 안내"
              content="사용자가 문장을 편집·승인·제외하는 진행 단계입니다. 자동 검증 등급과는 별도로 관리됩니다."
            />
          </div>
          <div className="status-banner__badges">
            <Badge
              tone={workflowBadge.tone}
              data-testid="claim-workflow-status-badge"
            >
              {workflowBadge.label}
            </Badge>
            <Badge tone="neutral" data-testid="claim-version-badge">
              v{claim.version}
            </Badge>
            {claim.supersedes_claim_id && (
              <Badge tone="info">수정 버전</Badge>
            )}
          </div>
          <p className="field-help">{workflowBadge.description}</p>
        </div>

        <div className="subcard" data-testid="claim-computed-verification-box">
          <div className="section-header__title-wrap">
            <span className="step-kicker">자동 검증 등급 · 읽기 전용</span>
            <InfoTooltip
              label="자동 검증 등급 안내"
              content="서버가 저장소 원문과 대조해 자동으로 계산하는 등급입니다. 사용자가 임의로 변경할 수 없으며 문장 승인 여부와 독립적으로 표시됩니다."
            />
          </div>
          <div className="status-banner__badges">
            <Badge
              tone={verificationBadge.tone}
              data-testid="claim-computed-verification-badge"
            >
              {verificationBadge.label}
            </Badge>
          </div>
          <p className="field-help">{verificationBadge.description}</p>
          <p className="field-help">{formatClaimAtomCountsSummary(claim)}</p>
        </div>
      </div>

      {/* Claim Statement + Progressive Disclosure Technical Details */}
      <div className="subcard" data-testid="claim-text-card">
        <span className="step-kicker">성과 문장</span>
        <p className="claim-statement-text" data-testid="claim-detail-text">
          {claim.claim_text}
        </p>

        <DisclosureAccordion
          title="검증 기준 및 기술 정보 자세히 보기"
          testId="claim-tech-details-accordion"
          triggerTestId="claim-tech-details-trigger"
        >
          <dl className="plan-meta-grid mono">
            <div>
              <dt>문장 ID / 버전</dt>
              <dd>
                {claim.claim_id} (v{claim.version})
                {claim.supersedes_claim_id
                  ? ` · supersedes ${claim.supersedes_claim_id}`
                  : ""}
              </dd>
            </div>
            <div>
              <dt>내부 상태 / 검증 코드</dt>
              <dd>
                status={claim.status}
                <br />
                verification={claim.computed_verification} (read-only)
              </dd>
            </div>
            <div>
              <dt>근거 그래프 / 이벤트</dt>
              <dd>
                event_id={claim.event_id}
                <br />
                epoch=#{String(claim.support_graph_epoch)}
              </dd>
            </div>
            <div>
              <dt>검증 및 승인 시각</dt>
              <dd>
                최근 검증: {claim.last_verified_at ?? "미검증"}
                {claim.approved_at ? (
                  <>
                    <br />
                    승인 시각: {claim.approved_at}
                  </>
                ) : null}
              </dd>
            </div>
          </dl>
          <p className="field-help" style={{ margin: 0 }}>
            원문 코드는 서버에 영구 저장하지 않으며, 외부 AI 모델로 코드를
            전송하지 않는 규칙 기반 검증 정책이 적용됩니다.
          </p>
        </DisclosureAccordion>
      </div>

      {/* Non-Optimistic Edit Revalidation Callout (Primary CTA when revalidation needed) */}
      {gate.needsRevalidation && (
        <div
          className="status-banner status-banner--warning"
          role="status"
          data-testid="claim-needs-revalidation-banner"
        >
          <div className="status-banner__top">
            <Badge tone="warning">근거 재확인 필요</Badge>
          </div>
          <p className="status-banner__headline">
            수정된 문장은 원문 근거를 다시 확인한 뒤 승인할 수 있습니다
          </p>
          <p className="status-banner__detail">
            새 초안(v{claim.version})은 이전 승인 상태를 자동으로 이어받지
            않습니다. 아래 버튼을 눌러 저장소 근거와 다시 대조해 주세요.
          </p>
          <div className="action-row">
            <Button
              variant="primary"
              size="sm"
              data-testid="run-revalidation-button"
              disabled={!canRevalidate}
              onClick={() => onRevalidateClaim(claim)}
            >
              <RefreshCw className="ui-icon-xs" aria-hidden="true" />
              {inFlightAction === "revalidate"
                ? "원문 근거 확인 중..."
                : "원문 근거 다시 확인"}
            </Button>
          </div>
        </div>
      )}

      {/* Explicit Approval Block Reasons (when approvable == false) */}
      {!claim.approvable && (
        <div
          className="status-banner status-banner--danger"
          role="alert"
          data-testid="claim-approval-blocked-banner"
        >
          <div className="status-banner__top">
            <Badge tone="danger">승인 보류</Badge>
          </div>
          <p className="status-banner__headline">
            근거가 부족하거나 원문이 변경되어 아직 승인할 수 없습니다
          </p>
          <ul
            className="bullet-list"
            data-testid="claim-approval-block-reasons"
          >
            {gate.blockReasons.map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>
          {gate.technicalBlockReasons.length > 0 && (
            <DisclosureAccordion
              title="차단 상세 기술 사유 보기"
              testId="claim-block-tech-accordion"
            >
              <ul className="bullet-list mono">
                {gate.technicalBlockReasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            </DisclosureAccordion>
          )}
        </div>
      )}

      {/* User-Confirmed Limitation Acknowledgement (required for USER_CONFIRMED / MIXED) */}
      {gate.requiresUserConfirmedAck &&
        claim.status === "SUPPORT_VALIDATED" &&
        claim.approvable && (
          <div
            className="detail-box detail-box--warning"
            data-testid="user-confirmed-ack-box"
          >
            <p className="detail-box__title">직접 확인 근거 포함 안내</p>
            <p className="detail-box__body">
              이 문장에는 원문 자동 대조 대신 사용자가 직접 확인한 내용이 일부
              또는 전부 포함되어 있습니다. 승인하더라도 자동 검증 등급은
              &apos;원문 근거 확인됨&apos;으로 바뀌지 않습니다.
            </p>
            <label className="checkbox-row">
              <input
                type="checkbox"
                data-testid="acknowledge-user-confirmed-checkbox"
                checked={ackUserConfirmed}
                disabled={mutationsLocked || isBusy}
                onChange={(e) => setAckUserConfirmed(e.target.checked)}
              />
              <span>
                <strong>직접 확인한 근거의 한계를 이해했으며 승인합니다</strong>
              </span>
            </label>
          </div>
        )}

      {/* Action Toolbar (ZERO verification setter inputs!) */}
      <div className="run-actions-panel" data-testid="claim-action-toolbar">
        <div className="action-row">
          <Button
            variant={approveIsPrimary ? "primary" : "secondary"}
            size="sm"
            data-testid="claim-approve-button"
            disabled={!gate.canApprove || isBusy}
            onClick={() =>
              onApproveClaim({
                claim,
                acknowledge_user_confirmed_atoms: ackUserConfirmed,
              })
            }
          >
            <Check className="ui-icon-xs" aria-hidden="true" />
            {inFlightAction === "approve"
              ? "승인 처리 중..."
              : claim.status === "APPROVED"
                ? "승인 완료"
                : "문장 승인"}
          </Button>

          <Button
            variant="outline"
            size="sm"
            data-testid="claim-edit-button"
            disabled={!canEdit}
            onClick={() => {
              setShowRejectBox(false);
              setIsEditing((prev) => !prev);
            }}
          >
            <Pencil className="ui-icon-xs" aria-hidden="true" />
            문구 편집
          </Button>

          {!gate.needsRevalidation && (
            <Button
              variant="outline"
              size="sm"
              data-testid="claim-revalidate-secondary-button"
              disabled={!canRevalidate}
              onClick={() => onRevalidateClaim(claim)}
            >
              <RefreshCw className="ui-icon-xs" aria-hidden="true" />
              {inFlightAction === "revalidate"
                ? "확인 중..."
                : "원문 근거 다시 확인"}
            </Button>
          )}

          <Button
            variant="ghost"
            size="sm"
            data-testid="claim-reject-button"
            disabled={!canReject}
            onClick={() => {
              setIsEditing(false);
              setShowRejectBox((prev) => !prev);
            }}
          >
            <XCircle className="ui-icon-xs" aria-hidden="true" />
            제외
          </Button>
        </div>
      </div>

      {/* Inline Non-Optimistic Edit Form (NEVER sends verification or SOURCE_VERIFIED) */}
      {isEditing && !mutationsLocked && (
        <form
          className="subcard"
          data-testid="claim-edit-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!editText.trim()) return;
            onEditClaim({
              claim,
              claim_text: editText.trim(),
              edit_reason: editReason.trim() || "사용자 편집",
            });
            setIsEditing(false);
          }}
        >
          <h4 className="subcard__title">
            성과 문장 편집 (새 초안 v{claim.version + 1} 생성)
          </h4>
          <p className="field-help">
            문장을 수정하면 기존 버전은 기록으로 유지되고 새 초안이 생성됩니다.
            저장 후 원문 근거를 다시 확인해야 승인할 수 있습니다.
          </p>
          <div className="form-field">
            <label htmlFor="claim-edit-textarea" className="field-label">
              성과 문장 내용
            </label>
            <textarea
              id="claim-edit-textarea"
              className="textarea-input"
              rows={3}
              data-testid="claim-edit-textarea"
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              required
            />
          </div>
          <div className="form-field">
            <label htmlFor="claim-edit-reason-input" className="field-label">
              수정 사유
            </label>
            <input
              id="claim-edit-reason-input"
              type="text"
              className="text-input"
              data-testid="claim-edit-reason-input"
              value={editReason}
              onChange={(e) => setEditReason(e.target.value)}
            />
          </div>
          <div className="action-row">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-testid="claim-edit-submit-button"
              disabled={isBusy || !editText.trim()}
            >
              새 초안으로 저장
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setIsEditing(false)}
            >
              취소
            </Button>
          </div>
        </form>
      )}

      {/* Inline Reject Form */}
      {showRejectBox && !mutationsLocked && (
        <div
          className="detail-box detail-box--warning"
          data-testid="claim-reject-form"
        >
          <p className="detail-box__title">성과 문장 제외 확인</p>
          <div className="form-field">
            <label htmlFor="claim-reject-reason-input" className="field-label">
              제외 사유
            </label>
            <input
              id="claim-reject-reason-input"
              type="text"
              className="text-input"
              data-testid="claim-reject-reason-input"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
            />
          </div>
          <div className="action-row">
            <Button
              variant="danger"
              size="sm"
              data-testid="claim-reject-confirm-button"
              disabled={isBusy || !rejectReason.trim()}
              onClick={() => {
                onRejectClaim({ claim, reason: rejectReason.trim() });
                setShowRejectBox(false);
              }}
            >
              제외 확정
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowRejectBox(false)}
            >
              취소
            </Button>
          </div>
        </div>
      )}

      {/* Interactive Provenance Citation Drill-down & Ephemeral Source Viewer */}
      <ClaimProvenanceDrilldown
        adapter={adapter}
        claim={claim}
        supports={supports}
        isLoadingSupports={isLoadingSupports}
        mutationsLocked={mutationsLocked}
      />
    </article>
  );
}
