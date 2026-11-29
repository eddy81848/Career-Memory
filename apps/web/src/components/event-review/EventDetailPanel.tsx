"use client";

import React, { useEffect, useState } from "react";
import {
  ArrowRight,
  Check,
  ExternalLink,
  GitBranch,
  Pencil,
  Scissors,
  ShieldAlert,
  Unlink,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import type { WorkEventDetailResponse } from "@/domain/event-review-models";
import {
  buildActivitySummaryView,
  formatAnchorModeBadge,
  formatContextRelationLabel,
  formatEventStatusLabel,
  formatEvidenceRelationLabel,
  formatReviewActionLabel,
  formatShortDate,
  isEventMutationBlockedByPolicyOrDeletion,
  REVIEW_FLAG_CATALOG,
} from "@/domain/event-review-presenter";
import styles from "./EventReview.module.css";

interface EventDetailPanelProps {
  event: WorkEventDetailResponse | null;
  isLoadingDetail: boolean;
  isMutating: boolean;
  inFlightAction: string | null;
  onConfirmKeep: (event: WorkEventDetailResponse) => void;
  onSubmitEdit: (params: {
    event: WorkEventDetailResponse;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
    reason: string;
  }) => void;
  onConfirmExclude: (params: {
    event: WorkEventDetailResponse;
    reason: string;
  }) => void;
  onOpenSplitModal: (event: WorkEventDetailResponse) => void;
  onOpenDissolveModal: (event: WorkEventDetailResponse) => void;
}

export function EventDetailPanel({
  event,
  isLoadingDetail,
  isMutating,
  inFlightAction,
  onConfirmKeep,
  onSubmitEdit,
  onConfirmExclude,
  onOpenSplitModal,
  onOpenDissolveModal,
}: EventDetailPanelProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editProblem, setEditProblem] = useState("");
  const [editAction, setEditAction] = useState("");
  const [editOutcome, setEditOutcome] = useState("");
  const [editReason, setEditReason] = useState("사용자 검토 내용 반영");

  const [showExcludeConfirm, setShowExcludeConfirm] = useState(false);
  const [excludeReason, setExcludeReason] = useState(
    "포트폴리오·경력 기록 대상에서 제외"
  );
  const [showMemberSnapshots, setShowMemberSnapshots] = useState(true);

  useEffect(() => {
    setIsEditing(false);
    setShowExcludeConfirm(false);
    if (event) {
      setEditTitle(event.title);
      setEditProblem(event.problem ?? "");
      setEditAction(event.action ?? "");
      setEditOutcome(event.outcome ?? "");
    }
  }, [event?.event_id, event?.version]);

  if (isLoadingDetail && !event) {
    return (
      <div
        className={styles.skeletonCard}
        role="status"
        aria-busy="true"
        aria-label="활동 상세 정보를 불러오고 있습니다"
        data-testid="event-detail-loading"
      >
        <div className={styles.skeletonRow} data-testid="event-detail-skeleton">
          <span className={`${styles.skeletonBar} ${styles.skeletonBadge}`} />
          <span className={`${styles.skeletonBar} ${styles.skeletonBadge}`} />
        </div>
        <div className={`${styles.skeletonBar} ${styles.skeletonTitle}`} />
        <div className={styles.skeletonBar} style={{ width: "42%" }} />
        <div className={styles.skeletonGrid}>
          <div className={`${styles.skeletonBar} ${styles.skeletonBlock}`} />
          <div className={`${styles.skeletonBar} ${styles.skeletonBlock}`} />
        </div>
        <div className={`${styles.skeletonBar} ${styles.skeletonBlock}`} />
        <span className="sr-only">
          선택한 활동의 상세 정보를 불러오고 있습니다...
        </span>
      </div>
    );
  }

  if (!event) {
    return (
      <div className="empty-state" data-testid="event-detail-empty">
        <p className="empty-state__title">검토할 활동을 선택하세요</p>
        <p className="empty-state__body">
          왼쪽 목록에서 활동을 선택하면 핵심 근거, 참고 활동, 확인이 필요한
          항목과 검토 액션을 확인할 수 있습니다.
        </p>
      </div>
    );
  }

  const statusInfo = formatEventStatusLabel(event.status);
  const anchorInfo = formatAnchorModeBadge(event);
  const policyOrDeletionBlocked = isEventMutationBlockedByPolicyOrDeletion(event);
  const canConfirm =
    !policyOrDeletionBlocked &&
    !isMutating &&
    event.allowed_actions.includes("CONFIRM");
  const canEdit =
    !policyOrDeletionBlocked &&
    !isMutating &&
    event.allowed_actions.includes("EDIT");
  const canReject =
    !policyOrDeletionBlocked &&
    !isMutating &&
    event.allowed_actions.includes("REJECT");
  const canSplit =
    !policyOrDeletionBlocked &&
    !isMutating &&
    event.allowed_actions.includes("SPLIT") &&
    event.evidence_memberships.length >= 2;
  const canDissolve =
    !policyOrDeletionBlocked &&
    !isMutating &&
    event.anchor_mode === "USER_COMPOSITE" &&
    event.allowed_actions.includes("DISSOLVE");

  const showClaimHandoffPrimary =
    event.status === "CONFIRMED" && !policyOrDeletionBlocked;

  const showDerivedRegenBanner =
    event.anchor_mode === "USER_COMPOSITE" &&
    (event.downstream_impact.processing_status === "FAILED" ||
      event.downstream_impact.processing_status === "RUNNING");

  const startDate = formatShortDate(event.occurred_start_at);
  const endDate = formatShortDate(event.occurred_end_at);
  const dateRangeLabel =
    startDate === endDate ? startDate : `${startDate} ~ ${endDate}`;

  return (
    <article
      aria-label="선택된 경력 이벤트 상세 검토 패널"
      data-testid="event-detail-panel"
      data-event-id={event.event_id}
      data-event-version={event.version}
      data-event-status={event.status}
      data-anchor-mode={event.anchor_mode}
    >
      <Card>
        <CardContent className="event-detail-panel">
          {/* Top badges & metadata */}
          <div className="event-detail__header">
            <div className="status-banner__badges">
              <Badge tone={anchorInfo.tone} data-testid="detail-anchor-badge">
                {anchorInfo.label}
              </Badge>
              <Badge
                tone={statusInfo.tone}
                data-testid="detail-status-badge"
                data-status={event.status}
              >
                {statusInfo.label}
              </Badge>
              {event.created_by === "USER" && (
                <Badge tone="neutral">직접 편집됨</Badge>
              )}
            </div>

            <h3 className="event-detail__title" data-testid="detail-event-title">
              {event.title}
            </h3>
            <p className="field-help">
              활동 기간: {dateRangeLabel}
              {event.reviewed_at
                ? ` · 마지막 검토: ${formatShortDate(event.reviewed_at)}`
                : ""}
            </p>
          </div>

          {/* Policy / Deletion Fence Block Banner */}
          {event.policy_state.status === "POLICY_BLOCKED" && (
            <div
              className="status-banner status-banner--danger"
              role="alert"
              data-testid="detail-policy-blocked-banner"
              data-policy-status="POLICY_BLOCKED"
            >
              <div className="status-banner__top">
                <Badge tone="danger">
                  <ShieldAlert className="ui-icon-xs" aria-hidden="true" />
                  정책 확인 필요로 변경 제한
                </Badge>
              </div>
              <p className="status-banner__headline">
                저장소 공개 상태 확인이 필요해 모든 편집과 상태 변경이 일시
                중단되었습니다
              </p>
              <p className="status-banner__detail">
                GitHub 원본이 삭제된 것으로 처리하지 않으며, 저장소 공개 정책을
                다시 확인한 뒤 작업을 이어갈 수 있습니다.
              </p>
            </div>
          )}

          {event.policy_state.status === "DELETION_PENDING" && (
            <div
              className="status-banner status-banner--warning"
              role="alert"
              data-testid="detail-deletion-pending-banner"
              data-policy-status="DELETION_PENDING"
            >
              <div className="status-banner__top">
                <Badge tone="warning">
                  <ShieldAlert className="ui-icon-xs" aria-hidden="true" />
                  삭제 진행 중 잠금
                </Badge>
              </div>
              <p className="status-banner__headline">
                데이터 삭제 작업이 진행 중이어서 이 활동의 모든 변경이 일시
                차단되었습니다
              </p>
              <p className="status-banner__detail">
                삭제 작업이 완료될 때까지 확정·편집·제외·분할·통합 해제를
                실행할 수 없습니다.
              </p>
            </div>
          )}

          {/* Direct Commit Metadata & Confirmation Notice */}
          {event.anchor_mode === "DIRECT_COMMIT" && event.direct_commit_badge && (
            <div
              className="status-banner status-banner--warning"
              role="status"
              data-testid="direct-commit-detail-box"
            >
              <div className="status-banner__top">
                <div className="status-banner__badges">
                  <Badge tone="warning">
                    <GitBranch className="ui-icon-xs" aria-hidden="true" />
                    커밋 이력 기반
                  </Badge>
                  <span
                    className="mono run-id-chip"
                    data-testid="direct-commit-meta-chip"
                  >
                    {event.direct_commit_badge.default_branch} 브랜치 · 커밋{" "}
                    {event.direct_commit_badge.abbreviated_sha}
                  </span>
                </div>
                <InfoTooltip
                  testId="direct-commit-tooltip"
                  label="기본 브랜치 직접 커밋 안내"
                  content="연결된 Pull Request가 확인되지 않았으나 확정적으로 PR이 없다고 단정하지 않습니다. 실제 독립 작업인지 확인한 뒤 확정하거나 제외해 주세요."
                />
              </div>
              <p className="status-banner__headline">
                연결된 Pull Request가 확인되지 않은 기본 브랜치 커밋입니다
              </p>
              <p className="status-banner__detail">
                기본 브랜치(
                <code className="mono">
                  {event.direct_commit_badge.default_branch}
                </code>
                )에 직접 반영된 커밋(
                <code className="mono">
                  {event.direct_commit_badge.abbreviated_sha}
                </code>
                )입니다. 독립된 경력 활동이 맞는지 확인한 뒤{" "}
                <strong>이 이벤트 확정하기</strong> 또는{" "}
                <strong>검토에서 제외</strong>를 선택해 주세요.
              </p>
            </div>
          )}

          {/* Composite Separate Downstream Regeneration Status Banner */}
          {showDerivedRegenBanner && (
            <div
              className={`status-banner ${
                event.downstream_impact.processing_status === "FAILED"
                  ? "status-banner--warning"
                  : "status-banner--info"
              }`}
              role="status"
              data-testid="composite-regeneration-status-banner"
              data-processing-status={event.downstream_impact.processing_status}
            >
              <div className="status-banner__top">
                <Badge tone="success">활동 통합 저장 완료</Badge>
                <Badge
                  tone={
                    event.downstream_impact.processing_status === "FAILED"
                      ? "danger"
                      : "info"
                  }
                >
                  {event.downstream_impact.processing_status === "FAILED"
                    ? "성과 문장 재생성 실패"
                    : "성과 문장 재생성 중"}
                </Badge>
              </div>
              <p className="status-banner__headline">
                {event.downstream_impact.processing_status === "FAILED"
                  ? "활동 통합은 정상 저장되었으나, 연결된 성과 문장 재생성이 일부 실패했습니다"
                  : "활동 통합이 완료되었으며 연결된 성과 문장을 다시 정리하고 있습니다"}
              </p>
              <p className="status-banner__detail">
                통합된 이벤트 자체는 안전하게 보존되며, 성과 문장 재생성 상태는
                별도로 관리됩니다.
              </p>
            </div>
          )}

          {/* Curation Action Toolbar — Strictly 1 Primary CTA per state */}
          <div className="run-actions-panel" data-testid="event-curation-actions">
            <div className="action-row">
              {showClaimHandoffPrimary && (
                <Button asChild variant="primary" size="sm">
                  <a
                    href={`/claim-review?event_id=${encodeURIComponent(event.event_id)}`}
                    data-testid="review-grounded-claims-link"
                  >
                    성과 문장 검토로 이동
                    <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                  </a>
                </Button>
              )}

              <Button
                variant={showClaimHandoffPrimary ? "outline" : "primary"}
                size="sm"
                data-testid="action-keep-button"
                disabled={!canConfirm}
                onClick={() => onConfirmKeep(event)}
              >
                <Check className="ui-icon-xs" aria-hidden="true" />
                {inFlightAction === "confirm"
                  ? "확정 중..."
                  : "이 이벤트 확정하기"}
              </Button>

              <Button
                variant="secondary"
                size="sm"
                data-testid="action-edit-button"
                disabled={!canEdit}
                onClick={() => {
                  setShowExcludeConfirm(false);
                  setIsEditing((prev) => !prev);
                }}
              >
                <Pencil className="ui-icon-xs" aria-hidden="true" />
                내용 편집
              </Button>

              {event.anchor_mode !== "USER_COMPOSITE" && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="action-split-button"
                  disabled={!canSplit}
                  onClick={() => onOpenSplitModal(event)}
                >
                  <Scissors className="ui-icon-xs" aria-hidden="true" />
                  범위 나누기
                </Button>
              )}

              {event.anchor_mode === "USER_COMPOSITE" && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="action-dissolve-button"
                  disabled={!canDissolve}
                  onClick={() => onOpenDissolveModal(event)}
                >
                  <Unlink className="ui-icon-xs" aria-hidden="true" />
                  {inFlightAction === "dissolve"
                    ? "통합 해제 중..."
                    : "통합 해제"}
                </Button>
              )}

              <Button
                variant="ghost"
                size="sm"
                data-testid="action-exclude-button"
                disabled={!canReject}
                onClick={() => {
                  setIsEditing(false);
                  setShowExcludeConfirm((prev) => !prev);
                }}
              >
                검토에서 제외
              </Button>
            </div>
          </div>

          {/* Inline Edit Form (PATCH /v1/work-events/{id}) */}
          {isEditing && !policyOrDeletionBlocked && (
            <form
              className="subcard"
              data-testid="event-edit-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!editTitle.trim()) return;
                onSubmitEdit({
                  event,
                  title: editTitle.trim(),
                  problem: editProblem.trim() || null,
                  action: editAction.trim() || null,
                  outcome: editOutcome.trim() || null,
                  reason: editReason.trim() || "사용자 편집",
                });
                setIsEditing(false);
              }}
            >
              <div className="subcard__header">
                <h4 className="subcard__title">이벤트 내용 편집</h4>
                <span className="field-help">
                  저장하면 검토 대기 상태로 새 버전이 기록됩니다
                </span>
              </div>
              <div className="form-field">
                <label htmlFor="edit-event-title" className="field-label">
                  제목
                </label>
                <input
                  id="edit-event-title"
                  type="text"
                  className="text-input"
                  data-testid="edit-title-input"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="edit-event-problem" className="field-label">
                  배경 및 문제
                </label>
                <textarea
                  id="edit-event-problem"
                  className="textarea-input"
                  rows={2}
                  data-testid="edit-problem-input"
                  value={editProblem}
                  onChange={(e) => setEditProblem(e.target.value)}
                />
              </div>
              <div className="form-field">
                <label htmlFor="edit-event-action" className="field-label">
                  진행한 작업
                </label>
                <textarea
                  id="edit-event-action"
                  className="textarea-input"
                  rows={2}
                  data-testid="edit-action-input"
                  value={editAction}
                  onChange={(e) => setEditAction(e.target.value)}
                />
              </div>
              <div className="form-field">
                <label htmlFor="edit-event-outcome" className="field-label">
                  결과 및 성과
                </label>
                <textarea
                  id="edit-event-outcome"
                  className="textarea-input"
                  rows={2}
                  data-testid="edit-outcome-input"
                  value={editOutcome}
                  onChange={(e) => setEditOutcome(e.target.value)}
                />
              </div>
              <div className="form-field">
                <label htmlFor="edit-event-reason" className="field-label">
                  수정 사유
                </label>
                <input
                  id="edit-event-reason"
                  type="text"
                  className="text-input"
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                />
              </div>
              <div className="action-row">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  data-testid="submit-edit-button"
                  disabled={isMutating || !editTitle.trim()}
                >
                  변경 사항 저장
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

          {/* Inline Exclude Confirmation (POST /v1/work-events/{id}/actions/reject) */}
          {showExcludeConfirm && !policyOrDeletionBlocked && (
            <div
              className="detail-box detail-box--warning"
              data-testid="exclude-confirm-box"
            >
              <h4 className="detail-box__title">검토 대상에서 제외하기</h4>
              <p
                className="detail-box__body"
                data-testid="exclude-non-deletion-notice"
              >
                <strong>
                  원본 GitHub 기록과 저장소 데이터는 삭제되지 않습니다.
                </strong>{" "}
                이 활동만 경력 검토 대상에서 제외됩니다.
              </p>
              <div className="form-field">
                <label htmlFor="exclude-reason-input" className="field-label">
                  제외 사유
                </label>
                <input
                  id="exclude-reason-input"
                  type="text"
                  className="text-input"
                  data-testid="exclude-reason-input"
                  value={excludeReason}
                  onChange={(e) => setExcludeReason(e.target.value)}
                />
              </div>
              <div className="action-row">
                <Button
                  variant="danger"
                  size="sm"
                  data-testid="confirm-exclude-submit-button"
                  disabled={isMutating}
                  onClick={() => {
                    onConfirmExclude({
                      event,
                      reason: excludeReason.trim() || "사용자 제외",
                    });
                    setShowExcludeConfirm(false);
                  }}
                >
                  제외하기
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowExcludeConfirm(false)}
                >
                  취소
                </Button>
              </div>
            </div>
          )}

          {/* Activity Summary (Factual activity_summary + GitHub link + Compact User Narrative) */}
          {(() => {
            const summaryView = buildActivitySummaryView(event);
            const filledNarratives = [
              { key: "problem", label: "배경 및 문제", value: event.problem?.trim() || null },
              { key: "action", label: "진행한 작업", value: event.action?.trim() || null },
              { key: "outcome", label: "결과 및 성과", value: event.outcome?.trim() || null },
            ];
            const presentNarratives = filledNarratives.filter((f) => Boolean(f.value));
            const missingNarrativeLabels = filledNarratives
              .filter((f) => !f.value)
              .map((f) => f.label);

            const hasChangeMetrics =
              summaryView.commitCount !== null ||
              summaryView.changedFiles !== null ||
              summaryView.additions !== null ||
              summaryView.deletions !== null;

            return (
              <div className="subcard" data-testid="event-summary-fields">
                <div className="subcard__header">
                  <div className="section-header__title-wrap">
                    <h4 className="subcard__title">활동 요약</h4>
                    {summaryView.prNumber !== null && (
                      <Badge tone="neutral" className="mono">
                        #{summaryView.prNumber}
                      </Badge>
                    )}
                    {summaryView.prStateLabel && (
                      <Badge tone="neutral">{summaryView.prStateLabel}</Badge>
                    )}
                  </div>
                  {summaryView.githubUrl && (
                    <Button asChild variant="outline" size="sm">
                      <a
                        href={summaryView.githubUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="detail-github-link"
                      >
                        GitHub에서 보기
                        <ExternalLink className="ui-icon-xs" aria-hidden="true" />
                      </a>
                    </Button>
                  )}
                </div>

                {summaryView.hasSummary ? (
                  <div data-testid="detail-activity-summary">
                    {summaryView.summaryLine && (
                      <p
                        className={styles.summaryLead}
                        data-testid="detail-activity-summary-line"
                      >
                        {summaryView.summaryLine}
                      </p>
                    )}
                    <dl className={styles.factGrid}>
                      {summaryView.authorLogin && (
                        <div className={styles.factGridItem}>
                          <dt>작성자</dt>
                          <dd className="mono" data-testid="detail-summary-author">
                            @{summaryView.authorLogin}
                          </dd>
                        </div>
                      )}
                      {summaryView.detailDateRange && (
                        <div className={styles.factGridItem}>
                          <dt>기간</dt>
                          <dd className="mono" data-testid="detail-summary-period">
                            {summaryView.detailDateRange}
                          </dd>
                        </div>
                      )}
                      {hasChangeMetrics && (
                        <div className={styles.factGridItem}>
                          <dt>변경 규모</dt>
                          <dd className="mono" data-testid="detail-summary-metrics">
                            {summaryView.commitCount !== null && (
                              <span>커밋 {summaryView.commitCount}건</span>
                            )}
                            {summaryView.changedFiles !== null && (
                              <span>파일 {summaryView.changedFiles}개</span>
                            )}
                            {(summaryView.additions !== null ||
                              summaryView.deletions !== null) && (
                              <span>
                                {summaryView.additions !== null && (
                                  <span className={styles.diffAdd}>
                                    +{summaryView.additions}
                                  </span>
                                )}
                                {summaryView.additions !== null &&
                                  summaryView.deletions !== null &&
                                  " / "}
                                {summaryView.deletions !== null && (
                                  <span className={styles.diffDel}>
                                    −{summaryView.deletions}
                                  </span>
                                )}
                              </span>
                            )}
                          </dd>
                        </div>
                      )}
                      {summaryView.linkedIssueCount !== null && (
                        <div className={styles.factGridItem}>
                          <dt>연결 이슈</dt>
                          <dd
                            className="mono"
                            data-testid="detail-summary-linked-issues"
                          >
                            {summaryView.linkedIssueCount}건
                          </dd>
                        </div>
                      )}
                      {summaryView.topPaths.length > 0 && (
                        <div
                          className={`${styles.factGridItem} ${styles.factGridItemFull}`}
                        >
                          <dt>주요 경로</dt>
                          <dd data-testid="detail-summary-top-paths">
                            {summaryView.topPaths.map((filePath) => (
                              <span key={filePath} className={styles.pathChip}>
                                {filePath}
                              </span>
                            ))}
                          </dd>
                        </div>
                      )}
                      {summaryView.labels.length > 0 && (
                        <div
                          className={`${styles.factGridItem} ${styles.factGridItemFull}`}
                        >
                          <dt>라벨</dt>
                          <dd data-testid="detail-summary-labels">
                            {summaryView.labels.map((label) => (
                              <span key={label} className={styles.labelChip}>
                                {label}
                              </span>
                            ))}
                          </dd>
                        </div>
                      )}
                    </dl>
                  </div>
                ) : (
                  <p
                    className={styles.summaryEmptyNotice}
                    data-testid="detail-activity-summary-empty"
                  >
                    요약 정보 없음
                  </p>
                )}

                <div className={styles.narrativeSection}>
                  {presentNarratives.length > 0 && (
                    <dl className="meta-list" data-testid="detail-narrative-fields">
                      {presentNarratives.map((field) => (
                        <div key={field.key}>
                          <dt>{field.label}</dt>
                          <dd>{field.value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}

                  {missingNarrativeLabels.length > 0 && (
                    <div
                      className={styles.narrativeHint}
                      data-testid="detail-narrative-empty-hint"
                    >
                      <span>
                        {presentNarratives.length === 0
                          ? "배경·진행·결과 메모는 내용 편집으로 직접 작성할 수 있습니다."
                          : `${missingNarrativeLabels.join(" · ")} 항목은 내용 편집으로 직접 작성할 수 있습니다.`}
                      </span>
                      {canEdit && !isEditing && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setShowExcludeConfirm(false);
                            setIsEditing(true);
                          }}
                        >
                          <Pencil className="ui-icon-xs" aria-hidden="true" />
                          작성하기
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {/* Deterministic Review Hints (7 types) */}
          {event.review_flags.length > 0 && (
            <div className="subcard" data-testid="review-flags-section">
              <div className="subcard__header">
                <div className="section-header__title-wrap">
                  <h4 className="subcard__title">
                    확인이 필요한 항목 ({event.review_flags.length}건)
                  </h4>
                  <InfoTooltip
                    testId="review-flags-tooltip"
                    label="자동 점검 안내"
                    content="작성자 일치 여부, 제목 길이, 복합 변경 신호 등을 규칙 기준으로 자동 점검해 안내합니다."
                  />
                </div>
                <Badge tone="neutral">규칙 기반 점검</Badge>
              </div>
              <ul className="stage-list">
                {event.review_flags.map((flagCode) => {
                  const meta = REVIEW_FLAG_CATALOG[flagCode];
                  return (
                    <li
                      key={flagCode}
                      className="stage-list__item"
                      data-testid={`review-flag-${flagCode}`}
                    >
                      <div className="stage-list__row">
                        <span className="stage-list__name">{meta.label}</span>
                        <Badge tone={meta.tone}>
                          {meta.tone === "warning" ? "확인 필요" : "참고"}
                        </Badge>
                      </div>
                      <p className="stage-list__detail">{meta.description}</p>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Merged Member Snapshots Drilldown */}
          {event.anchor_mode === "USER_COMPOSITE" && event.composite_details && (
            <div
              className="subcard composite-members-card"
              data-testid="composite-member-snapshots"
            >
              <div className="subcard__header">
                <div className="section-header__title-wrap">
                  <h4 className="subcard__title">
                    포함된 개별 활동 ({event.composite_details.members.length}건)
                  </h4>
                  <InfoTooltip
                    testId="composite-members-tooltip"
                    label="통합 활동 집계 안내"
                    content="하나로 통합된 원래 개별 활동입니다. 기본 목록에서는 숨겨지고 이 이벤트 1건으로만 집계됩니다."
                  />
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="toggle-member-snapshots-button"
                  onClick={() => setShowMemberSnapshots((prev) => !prev)}
                >
                  {showMemberSnapshots ? "접기" : "펼치기"}
                </Button>
              </div>
              <p className="field-help">
                <strong>통합 사유:</strong>{" "}
                {event.composite_details.merge_reason}
              </p>
              {showMemberSnapshots && (
                <ul className="stage-list" data-testid="composite-member-list">
                  {event.composite_details.members.map((member) => {
                    const memberAnchor = formatAnchorModeBadge({
                      anchor_mode: member.anchor_mode,
                      composite_summary: null,
                      direct_commit_badge: member.direct_commit_badge ?? null,
                    });
                    const memberStatus = formatEventStatusLabel(
                      member.current_status
                    );
                    return (
                      <li
                        key={member.member_event_id}
                        className="stage-list__item"
                        data-testid={`composite-member-${member.member_event_id}`}
                        data-member-event-id={member.member_event_id}
                      >
                        <div className="stage-list__row">
                          <span className="stage-list__name">
                            {member.title}
                          </span>
                          <div className="status-banner__badges">
                            <Badge tone={memberAnchor.tone}>
                              {memberAnchor.label}
                            </Badge>
                            <Badge tone={memberStatus.tone}>
                              {memberStatus.label}
                            </Badge>
                          </div>
                        </div>
                        <p className="stage-list__detail">
                          핵심 근거 {member.evidence_count}건
                          {member.direct_commit_badge
                            ? ` · ${member.direct_commit_badge.default_branch} 브랜치 (${member.direct_commit_badge.abbreviated_sha})`
                            : ""}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {/* STRICT SEPARATION 1: Core Evidence (MUST_LINK) */}
          <section
            className="subcard evidence-must-link"
            aria-labelledby="must-link-heading"
            data-testid="must-link-section"
          >
            <div className="subcard__header">
              <div className="section-header__title-wrap">
                <h4 id="must-link-heading" className="subcard__title">
                  핵심 근거 ({event.evidence_memberships.length}건)
                </h4>
                <InfoTooltip
                  testId="must-link-tooltip"
                  label="핵심 근거 안내"
                  content="이 경력 이벤트를 직접 뒷받침하는 Pull Request, 커밋, 코드 리뷰 기록입니다. 통합 유지 규칙(MUST_LINK)으로 관리됩니다."
                />
              </div>
              <Badge tone="success">직접 근거</Badge>
            </div>
            {event.evidence_memberships.length === 0 ? (
              <p className="subcard__body">연결된 핵심 근거가 없습니다.</p>
            ) : (
              <ul className="stage-list">
                {event.evidence_memberships.map((item) => (
                  <li
                    key={item.membership_id}
                    className="stage-list__item"
                    data-testid={`must-link-item-${item.source_object_id}`}
                  >
                    <div className="stage-list__row">
                      <span className="stage-list__name">{item.title}</span>
                      <div className="status-banner__badges">
                        <Badge tone="success">
                          {formatEvidenceRelationLabel(item.relation_type)}
                        </Badge>
                        <Badge tone="neutral" className="mono">
                          {item.provider_object_id}
                        </Badge>
                      </div>
                    </div>
                    {item.file_paths && item.file_paths.length > 0 && (
                      <p className="stage-list__detail mono">
                        변경 파일: {item.file_paths.join(", ")}
                        {item.hunk_range ? ` (${item.hunk_range})` : ""}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* STRICT SEPARATION 2: Reference Activities (CONTEXT_ONLY) */}
          <section
            className="subcard context-only-section"
            aria-labelledby="context-only-heading"
            data-testid="context-only-section"
          >
            <div className="subcard__header">
              <div className="section-header__title-wrap">
                <h4 id="context-only-heading" className="subcard__title">
                  참고 활동 ({event.context_relations.length}건)
                </h4>
                <InfoTooltip
                  testId="context-only-tooltip"
                  label="참고 활동 안내"
                  content="이슈·티켓 언급 등 배경 이해를 돕는 참고 기록입니다. 직접 근거로 승격되거나 다른 Pull Request와 자동 통합되지 않습니다."
                />
              </div>
              <Badge tone="neutral">배경 참고용</Badge>
            </div>
            <p className="field-help">
              배경 파악을 돕는 참고 활동이며, 이 이벤트의 직접 근거에는 포함되지
              않습니다.
            </p>
            {event.context_relations.length === 0 ? (
              <p className="subcard__body">연결된 참고 활동이 없습니다.</p>
            ) : (
              <ul className="stage-list">
                {event.context_relations.map((ctx) => (
                  <li
                    key={ctx.membership_id}
                    className="stage-list__item"
                    data-testid={`context-only-item-${ctx.source_object_id}`}
                  >
                    <div className="stage-list__row">
                      <span className="stage-list__name">{ctx.title}</span>
                      <div className="status-banner__badges">
                        <Badge tone="neutral">
                          {formatContextRelationLabel(ctx.relation_type)}
                        </Badge>
                        <Badge tone="neutral" className="mono">
                          {ctx.provider_object_id}
                        </Badge>
                      </div>
                    </div>
                    <p className="stage-list__detail">
                      배경 참고로만 연결되며 자동 통합에는 사용되지 않습니다.
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* STRICT SEPARATION 3: Separation Rules (CANNOT_LINK) */}
          {event.cannot_link_constraints.constraints.length > 0 && (
            <section
              className="subcard cannot-link-section"
              aria-labelledby="cannot-link-heading"
              data-testid="cannot-link-section"
            >
              <div className="subcard__header">
                <div className="section-header__title-wrap">
                  <h4 id="cannot-link-heading" className="subcard__title">
                    분리 유지 규칙 (
                    {event.cannot_link_constraints.constraints.length}건)
                  </h4>
                  <InfoTooltip
                    testId="cannot-link-tooltip"
                    label="분리 유지 규칙 안내"
                    content="서로 다른 작업으로 구분해 둔 활동입니다. 실수로 함께 통합되지 않도록 보호합니다."
                  />
                </div>
                <Badge tone="danger">통합 제한</Badge>
              </div>
              <ul className="stage-list">
                {event.cannot_link_constraints.constraints.map((c) => (
                  <li key={c.constraint_id} className="stage-list__item">
                    <div className="stage-list__row">
                      <span className="stage-list__name">{c.target_label}</span>
                      <Badge tone="danger">분리 유지</Badge>
                    </div>
                    <p className="stage-list__detail">
                      서로 다른 작업 단위로 구분되어 있어 함께 통합할 수
                      없습니다.
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Downstream Impact Summary */}
          <div className="subcard" data-testid="downstream-impact-card">
            <h4 className="subcard__title">연결된 산출물 요약</h4>
            <dl className="meta-list meta-list--compact">
              <div>
                <dt>정리된 사실</dt>
                <dd className="mono">
                  {event.downstream_impact.fact_count}건
                  {event.downstream_impact.stale_fact_count > 0
                    ? ` (재확인 필요 ${event.downstream_impact.stale_fact_count}건)`
                    : ""}
                </dd>
              </div>
              <div>
                <dt>성과 문장</dt>
                <dd className="mono">
                  {event.downstream_impact.claim_count}건
                  {event.downstream_impact.stale_claim_count > 0
                    ? ` (재확인 필요 ${event.downstream_impact.stale_claim_count}건)`
                    : ""}
                </dd>
              </div>
              <div>
                <dt>내보내기</dt>
                <dd className="mono">
                  {event.downstream_impact.export_count}건
                </dd>
              </div>
            </dl>
          </div>

          {/* Progressive Disclosure: Technical Identifiers, Rule Codes & Audit History */}
          <DisclosureAccordion
            title="기술 및 규칙 상세 보기"
            testId="event-technical-details-accordion"
            triggerTestId="event-technical-details-trigger"
          >
            <div
              className="status-banner__top"
              data-testid="detail-technical-ids"
            >
              <div className="status-banner__badges">
                <Badge
                  tone="neutral"
                  className="mono"
                  data-testid="detail-version-badge"
                >
                  v{event.version} · ETag {event.etag}
                </Badge>
                <Badge tone="neutral" className="mono">
                  {event.anchor_mode}
                </Badge>
                <Badge tone="neutral" className="mono">
                  {event.status}
                </Badge>
                <Badge tone="neutral" className="mono">
                  policy_state: {event.policy_state.status}
                </Badge>
              </div>
              <span className="mono run-id-chip">{event.event_id}</span>
            </div>

            <dl className="plan-meta-grid">
              <div>
                <dt>규칙 분류</dt>
                <dd className="mono">
                  MUST_LINK {event.evidence_memberships.length} · CONTEXT_ONLY{" "}
                  {event.context_relations.length} · CANNOT_LINK{" "}
                  {event.cannot_link_constraints.constraints.length}
                </dd>
              </div>
              <div>
                <dt>생성 주체 및 기간</dt>
                <dd className="mono">
                  created_by: {event.created_by} · {event.occurred_start_at} ~{" "}
                  {event.occurred_end_at}
                </dd>
              </div>
              <div>
                <dt>파생 처리 상태</dt>
                <dd className="mono">
                  processing_status: {event.downstream_impact.processing_status}
                </dd>
              </div>
            </dl>

            {event.direct_commit_badge && (
              <p className="detail-box__meta mono">
                default_branch: {event.direct_commit_badge.default_branch} ·
                sha: {event.direct_commit_badge.abbreviated_sha} ·
                pr_association_state:{" "}
                {event.direct_commit_badge.pr_association_state}
              </p>
            )}

            {event.review_flags.length > 0 && (
              <p className="detail-box__meta mono">
                review_flags: {event.review_flags.join(", ")}
              </p>
            )}

            {event.cannot_link_constraints.constraints.length > 0 && (
              <div className="stream-section">
                <span className="field-label">분리 유지 규칙 상세 (CANNOT_LINK)</span>
                <ul className="bullet-list">
                  {event.cannot_link_constraints.constraints.map((c) => (
                    <li key={`tech-cl-${c.constraint_id}`} className="mono">
                      {c.target_type} · {c.target_id} — {c.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {event.composite_details &&
              event.composite_details.members.length > 0 && (
                <div className="stream-section">
                  <span className="field-label">통합 멤버 식별자</span>
                  <ul className="bullet-list">
                    {event.composite_details.members.map((member) => (
                      <li
                        key={`tech-member-${member.member_event_id}`}
                        className="mono"
                      >
                        {member.member_event_id} · v{member.member_version} (
                        {member.anchor_mode} · {member.status_at_merge} →{" "}
                        {member.current_status})
                      </li>
                    ))}
                  </ul>
                </div>
              )}

            <div className="stream-section" data-testid="version-history-card">
              <span className="field-label">
                버전 및 검토 이력 ({event.version_history.length}건)
              </span>
              <ul className="bullet-list">
                {event.version_history.map((entry) => (
                  <li key={`${entry.version}-${entry.action}`} className="mono">
                    v{entry.version} · {formatReviewActionLabel(entry.action)} (
                    {entry.status} · {entry.actor})
                    {entry.reason ? ` — ${entry.reason}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          </DisclosureAccordion>
        </CardContent>
      </Card>
    </article>
  );
}
