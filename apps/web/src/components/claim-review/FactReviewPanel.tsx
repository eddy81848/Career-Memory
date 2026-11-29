"use client";

import React, { useState } from "react";
import { Check, ChevronDown, ChevronUp, Pencil, XCircle } from "lucide-react";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import {
  Badge,
  Button,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import type {
  FactSummaryItem,
  FactSupportItem,
} from "@/domain/claim-review-models";
import {
  extractMetricSixElementPills,
  formatFactStatusBadge,
  formatFactTypeLabel,
  formatQualifierLabel,
  formatSupportTypeBadge,
} from "@/domain/claim-review-presenter";
import { EphemeralSourceViewer } from "./EphemeralSourceViewer";

interface FactReviewPanelProps {
  adapter: ClaimReviewAdapter;
  facts: FactSummaryItem[];
  supportsByFactId: Record<string, FactSupportItem[] | undefined>;
  loadingSupportsForId: string | null;
  mutationsLocked: boolean;
  isMutating: boolean;
  onLoadFactSupports: (factId: string) => void;
  onApproveFact: (fact: FactSummaryItem) => void;
  onRejectFact: (fact: FactSummaryItem, reason: string) => void;
  onEditFact: (params: {
    fact: FactSummaryItem;
    predicate: string;
    object_text: string;
  }) => void;
}

export function FactReviewPanel({
  adapter,
  facts,
  supportsByFactId,
  loadingSupportsForId,
  mutationsLocked,
  isMutating,
  onLoadFactSupports,
  onApproveFact,
  onRejectFact,
  onEditFact,
}: FactReviewPanelProps) {
  const [expandedFactId, setExpandedFactId] = useState<string | null>(null);
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editPredicate, setEditPredicate] = useState("");
  const [editObjectText, setEditObjectText] = useState("");
  const [rejectingFactId, setRejectingFactId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("근거 범위와 맞지 않아 제외");

  const handleToggleSupports = (factId: string) => {
    if (expandedFactId === factId) {
      setExpandedFactId(null);
      return;
    }
    setExpandedFactId(factId);
    if (!supportsByFactId[factId]) {
      onLoadFactSupports(factId);
    }
  };

  if (facts.length === 0) {
    return (
      <section className="empty-state" data-testid="fact-review-empty">
        <p className="empty-state__title">검토할 핵심 사실이 없습니다</p>
        <p className="empty-state__body">
          확정한 경력 활동에서 추출된 핵심 사실이 여기에 표시됩니다.
        </p>
      </section>
    );
  }

  return (
    <section
      className="card"
      aria-labelledby="fact-review-heading"
      data-testid="fact-review-panel"
    >
      <div className="section-header">
        <div className="section-header__title-wrap">
          <h2 id="fact-review-heading" className="section-title">
            핵심 사실 검토 ({facts.length}건)
          </h2>
          <InfoTooltip
            label="핵심 사실 검토 안내"
            content="확인 대기 중인 핵심 사실을 직접 승인하면 '직접 확인됨'으로 표시되며, 원문 자동 확인 등급으로 자동 승격되지 않습니다. 편집 시 기존 기록은 보존되고 새 버전이 생성됩니다."
          />
        </div>
        <p className="section-subtitle">
          성과 문장의 근거가 되는 핵심 사실과 연결된 원문 위치를 확인하고
          필요한 항목을 보완할 수 있습니다.
        </p>
      </div>

      <ul className="stage-list" data-testid="fact-list">
        {facts.map((fact) => {
          const statusBadge = formatFactStatusBadge(fact.status);
          const isExpanded = expandedFactId === fact.fact_id;
          const isEditing = editingFactId === fact.fact_id;
          const isRejecting = rejectingFactId === fact.fact_id;
          const supports = supportsByFactId[fact.fact_id];
          const metricInfo =
            fact.fact_type === "METRIC"
              ? extractMetricSixElementPills(fact.normalized_value)
              : null;

          const canApproveFact =
            !mutationsLocked && !isMutating && fact.status === "CANDIDATE";
          const canEditOrReject =
            !mutationsLocked &&
            !isMutating &&
            fact.status !== "SUPERSEDED" &&
            fact.status !== "REJECTED";

          const supportSummaryParts: string[] = [
            `직접 근거 ${fact.direct_support_count}건`,
            `참고 ${fact.context_support_count}건`,
          ];
          if (fact.contradicts_support_count > 0) {
            supportSummaryParts.push(`상충 ${fact.contradicts_support_count}건`);
          }

          return (
            <li
              key={fact.fact_id}
              className="subcard fact-card"
              data-testid={`fact-item-${fact.fact_id}`}
              data-fact-status={fact.status}
              data-fact-version={fact.version}
            >
              <div className="status-banner__top">
                <div className="status-banner__badges">
                  <Badge tone="neutral">
                    {formatFactTypeLabel(fact.fact_type)}
                  </Badge>
                  <Badge
                    tone={statusBadge.tone}
                    data-testid={`fact-status-badge-${fact.fact_id}`}
                  >
                    {statusBadge.label}
                  </Badge>
                  <Badge tone="neutral">v{fact.version}</Badge>
                  {fact.supersedes_fact_id && (
                    <Badge tone="info">수정 버전</Badge>
                  )}
                </div>
                <span className="field-help">
                  {supportSummaryParts.join(" · ")}
                </span>
              </div>

              <p className="fact-card__statement">{fact.object_text}</p>

              {/* Semantic qualifiers in plain Korean */}
              {fact.normalized_value && (
                <div className="status-banner__badges">
                  {fact.normalized_value.completion_state && (
                    <Badge tone="neutral">
                      {formatQualifierLabel(
                        "completion",
                        fact.normalized_value.completion_state
                      )}
                    </Badge>
                  )}
                  {fact.normalized_value.scope && (
                    <Badge tone="neutral">
                      {formatQualifierLabel("scope", fact.normalized_value.scope)}
                    </Badge>
                  )}
                  {fact.normalized_value.environment_scope && (
                    <Badge tone="neutral">
                      {formatQualifierLabel(
                        "environment",
                        fact.normalized_value.environment_scope
                      )}
                    </Badge>
                  )}
                </div>
              )}

              {/* 6-Element Metric Pills */}
              {metricInfo && (
                <div
                  className="metric-pills-box"
                  data-testid={`fact-metric-pills-${fact.fact_id}`}
                >
                  <p className="field-label" style={{ margin: 0 }}>
                    성과 지표 근거 요소 ({metricInfo.completeCount}/6)
                  </p>
                  <div className="metric-pills-row">
                    {metricInfo.pills.map((pill) => (
                      <Badge
                        key={pill.key}
                        tone={pill.present ? "success" : "danger"}
                      >
                        {pill.label}: {pill.displayValue ?? "미기재"}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              {/* Fact actions with clear hierarchy */}
              <div className="action-row">
                <Button
                  variant={canApproveFact ? "primary" : "secondary"}
                  size="sm"
                  data-testid={`fact-approve-button-${fact.fact_id}`}
                  disabled={!canApproveFact}
                  onClick={() => onApproveFact(fact)}
                >
                  <Check className="ui-icon-xs" aria-hidden="true" />
                  직접 확인 승인
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={`fact-toggle-supports-${fact.fact_id}`}
                  onClick={() => handleToggleSupports(fact.fact_id)}
                >
                  {isExpanded ? (
                    <>
                      <ChevronUp className="ui-icon-xs" aria-hidden="true" />
                      근거 위치 접기
                    </>
                  ) : (
                    <>
                      <ChevronDown className="ui-icon-xs" aria-hidden="true" />
                      근거 위치 보기
                    </>
                  )}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={`fact-edit-button-${fact.fact_id}`}
                  disabled={!canEditOrReject}
                  onClick={() => {
                    setRejectingFactId(null);
                    setEditingFactId(isEditing ? null : fact.fact_id);
                    setEditPredicate(fact.predicate);
                    setEditObjectText(fact.object_text);
                  }}
                >
                  <Pencil className="ui-icon-xs" aria-hidden="true" />
                  새 버전 편집
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`fact-reject-button-${fact.fact_id}`}
                  disabled={!canEditOrReject}
                  onClick={() => {
                    setEditingFactId(null);
                    setRejectingFactId(isRejecting ? null : fact.fact_id);
                  }}
                >
                  <XCircle className="ui-icon-xs" aria-hidden="true" />
                  제외
                </Button>
              </div>

              {/* Technical metadata hidden in progressive disclosure */}
              <DisclosureAccordion title="사실 식별자 및 기술 정보 자세히 보기">
                <p className="field-help mono" style={{ margin: 0 }}>
                  id={fact.fact_id} · v{fact.version} · status={fact.status} ·
                  predicate={fact.predicate}
                  {fact.supersedes_fact_id
                    ? ` · supersedes=${fact.supersedes_fact_id}`
                    : ""}
                </p>
              </DisclosureAccordion>

              {/* Inline Non-Overwrite Fact Edit Form */}
              {isEditing && !mutationsLocked && (
                <form
                  className="detail-box detail-box--neutral"
                  data-testid={`fact-edit-form-${fact.fact_id}`}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!editPredicate.trim() || !editObjectText.trim()) return;
                    onEditFact({
                      fact,
                      predicate: editPredicate.trim(),
                      object_text: editObjectText.trim(),
                    });
                    setEditingFactId(null);
                  }}
                >
                  <p className="detail-box__title">
                    핵심 사실 새 버전 편집 (v{fact.version + 1} 생성)
                  </p>
                  <p className="field-help">
                    기존 기록은 덮어쓰지 않고 보존되며, 수정된 내용으로 확인 대기
                    상태의 새 버전이 생성됩니다.
                  </p>
                  <div className="form-field">
                    <label
                      htmlFor={`fact-predicate-${fact.fact_id}`}
                      className="field-label"
                    >
                      항목 구분
                    </label>
                    <input
                      id={`fact-predicate-${fact.fact_id}`}
                      type="text"
                      className="text-input"
                      data-testid={`fact-edit-predicate-${fact.fact_id}`}
                      value={editPredicate}
                      onChange={(e) => setEditPredicate(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-field">
                    <label
                      htmlFor={`fact-object-${fact.fact_id}`}
                      className="field-label"
                    >
                      핵심 사실 내용
                    </label>
                    <textarea
                      id={`fact-object-${fact.fact_id}`}
                      rows={2}
                      className="textarea-input"
                      data-testid={`fact-edit-object-${fact.fact_id}`}
                      value={editObjectText}
                      onChange={(e) => setEditObjectText(e.target.value)}
                      required
                    />
                  </div>
                  <div className="action-row">
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      data-testid={`fact-edit-submit-${fact.fact_id}`}
                      disabled={isMutating}
                    >
                      새 버전으로 저장
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setEditingFactId(null)}
                    >
                      취소
                    </Button>
                  </div>
                </form>
              )}

              {/* Inline Fact Reject Form */}
              {isRejecting && !mutationsLocked && (
                <div
                  className="detail-box detail-box--warning"
                  data-testid={`fact-reject-form-${fact.fact_id}`}
                >
                  <p className="detail-box__title">핵심 사실 제외 확인</p>
                  <div className="form-field">
                    <label
                      htmlFor={`fact-reject-reason-${fact.fact_id}`}
                      className="field-label"
                    >
                      제외 사유
                    </label>
                    <input
                      id={`fact-reject-reason-${fact.fact_id}`}
                      type="text"
                      className="text-input"
                      data-testid={`fact-reject-reason-${fact.fact_id}`}
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                    />
                  </div>
                  <div className="action-row">
                    <Button
                      variant="danger"
                      size="sm"
                      data-testid={`fact-reject-confirm-${fact.fact_id}`}
                      disabled={isMutating || !rejectReason.trim()}
                      onClick={() => {
                        onRejectFact(fact, rejectReason.trim());
                        setRejectingFactId(null);
                      }}
                    >
                      제외 확정
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setRejectingFactId(null)}
                    >
                      취소
                    </Button>
                  </div>
                </div>
              )}

              {/* Fact Supports (Zero extracted_span + Ephemeral Source Viewer) */}
              {isExpanded && (
                <div
                  className="provenance-subpanel"
                  data-testid={`fact-supports-panel-${fact.fact_id}`}
                >
                  {loadingSupportsForId === fact.fact_id ? (
                    <p className="field-help">근거 위치를 불러오는 중입니다...</p>
                  ) : !supports || supports.length === 0 ? (
                    <p className="field-help">연결된 원문 근거가 없습니다.</p>
                  ) : (
                    <ul className="stage-list">
                      {supports.map((sup) => {
                        const supBadge = formatSupportTypeBadge(sup.support_type);
                        return (
                          <li
                            key={sup.support_id}
                            className="stage-list__item"
                            data-testid={`fact-support-item-${sup.support_id}`}
                          >
                            <div
                              className="status-banner__badges"
                              style={{ marginBottom: 8 }}
                            >
                              <Badge tone={supBadge.tone}>
                                {supBadge.label}
                              </Badge>
                            </div>
                            <EphemeralSourceViewer
                              adapter={adapter}
                              workspaceId={fact.workspace_id}
                              contentUnitId={sup.content_unit_id}
                              unitType={sup.unit_type}
                              locator={sup.locator ?? null}
                              revisionContentHash={
                                sup.revision_content_hash ?? null
                              }
                              revisionObservedAt={sup.revision_observed_at ?? null}
                              lastCheckedAt={sup.last_checked_at ?? null}
                              sourceObjectRevisionId={
                                sup.source_object_revision_id ?? null
                              }
                              lastResolutionStatus={
                                sup.last_resolution_status ?? null
                              }
                              revisionIsTombstone={sup.revision_is_tombstone}
                              disabledByPolicyOrFence={mutationsLocked}
                            />
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
