"use client";

import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  EyeOff,
  FileSearch,
  GitCommit,
  GitPullRequest,
  Layers,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Undo2,
} from "lucide-react";
import { FloatingBulkActionBar } from "@/components/design-system";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import { hasUnsupportedAtoms } from "../engine";
import type {
  AnalysisRunState,
  ProposalItem,
  ProposalVerificationLevel,
} from "../types";

export interface Step4ProposalReviewProps {
  proposals: ProposalItem[];
  selectedProposalIds: string[];
  analysis: AnalysisRunState;
  busy: boolean;
  onToggleSelect: (proposalId: string) => void;
  onSelectAll: (proposalIds: string[]) => void;
  onClearSelection: () => void;
  onConfirmProposal: (proposalId: string) => void;
  onBulkConfirm: () => void;
  onExcludeProposal: (proposalId: string) => void;
  onBulkExclude: () => void;
  onRestoreProposal: (proposalId: string) => void;
  onEditProposal: (proposalId: string, nextText: string) => void;
  onUndoProposalEdit: (proposalId: string) => void;
  onRegenerateProposal: (proposalId: string) => void;
  onOpenEvidence: (proposal: ProposalItem) => void;
  onAdvanceToStep5: () => void;
}

type ReviewFilter = "all" | "pending" | "confirmed" | "excluded";

const VERIFICATION_META: Record<
  ProposalVerificationLevel,
  { label: string; tone: "success" | "info" | "warning" | "danger" }
> = {
  SOURCE_VERIFIED: { label: "원문 검증됨 (SOURCE_VERIFIED)", tone: "success" },
  USER_CONFIRMED: { label: "사용자 확인됨 (USER_CONFIRMED)", tone: "info" },
  MIXED: { label: "부분 검증 · 수정됨 (MIXED)", tone: "warning" },
  UNVERIFIED: { label: "근거 확인 필요 (UNVERIFIED)", tone: "danger" },
};

export function Step4ProposalReview({
  proposals,
  selectedProposalIds,
  analysis,
  busy,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onConfirmProposal,
  onBulkConfirm,
  onExcludeProposal,
  onBulkExclude,
  onRestoreProposal,
  onEditProposal,
  onUndoProposalEdit,
  onRegenerateProposal,
  onOpenEvidence,
  onAdvanceToStep5,
}: Step4ProposalReviewProps) {
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");

  const counts = useMemo(() => {
    const pending = proposals.filter((p) => p.status === "pending").length;
    const confirmed = proposals.filter((p) => p.status === "confirmed").length;
    const excluded = proposals.filter((p) => p.status === "excluded").length;
    return { all: proposals.length, pending, confirmed, excluded };
  }, [proposals]);

  const visibleProposals = useMemo(() => {
    if (filter === "all") return proposals;
    return proposals.filter((p) => p.status === filter);
  }, [proposals, filter]);

  const selectableIds = useMemo(
    () =>
      visibleProposals
        .filter((p) => p.status !== "excluded")
        .map((p) => p.id),
    [visibleProposals]
  );

  const selectedSet = useMemo(
    () => new Set(selectedProposalIds),
    [selectedProposalIds]
  );

  const allVisibleSelected =
    selectableIds.length > 0 &&
    selectableIds.every((id) => selectedSet.has(id));

  const unsupportedSelectedCount = useMemo(
    () =>
      proposals.filter(
        (p) => selectedSet.has(p.id) && hasUnsupportedAtoms(p)
      ).length,
    [proposals, selectedSet]
  );

  const startEditing = (item: ProposalItem) => {
    setEditingId(item.id);
    setDraftText(item.claimText);
  };

  const commitEdit = (proposalId: string) => {
    if (!draftText.trim()) return;
    onEditProposal(proposalId, draftText.trim());
    setEditingId(null);
    setDraftText("");
  };

  return (
    <section
      className="cm-step-canvas cm-step-canvas--with-bar"
      data-testid="step-4-proposal-review"
    >
      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">STEP 4 OF 5 · REVIEW &amp; BULK CONFIRM</p>
          <h1 className="cm-step-title">AI 제안 검토 · 수정 및 일괄 컨펌</h1>
          <p className="cm-step-desc">
            각 제안의 원문 근거와 검증 등급을 확인한 뒤 개별 수정하거나,
            체크박스로 여러 항목을 한 번에 선택해 일괄 컨펌하세요.
          </p>
        </div>

        <Button
          type="button"
          variant="primary"
          disabled={counts.confirmed === 0 || busy}
          onClick={onAdvanceToStep5}
          data-testid="step-4-advance-btn"
        >
          확정된 {counts.confirmed}건으로 최종 결과물 보기
          <ArrowRight className="ui-icon-xs" aria-hidden="true" />
        </Button>
      </div>

      {/* Partial Failure / Limit Transparency Notice (N-07) */}
      {analysis.phase === "partial" ||
      analysis.phase === "partial_with_limit" ||
      analysis.prAssociationUnknownCount > 0 ? (
        <div className="cm-partial-banner" role="status">
          <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
          <span>
            일부 저장소 데이터에 수집 한도 또는 연결 미확인(PR_ASSOCIATION_UNKNOWN{" "}
            {analysis.prAssociationUnknownCount}건)이 있었으나, 정상 수집된 활동
            기반으로 {proposals.length}건의 제안을 생성했습니다.
          </span>
        </div>
      ) : null}

      {/* Filter Pills + Select All Bar */}
      <div className="cm-review-toolbar">
        <div className="cm-review-toolbar__left">
          <label className="cm-select-all-label">
            <input
              type="checkbox"
              checked={allVisibleSelected}
              disabled={selectableIds.length === 0}
              onChange={(e) => {
                if (e.target.checked) {
                  onSelectAll(selectableIds);
                } else {
                  onClearSelection();
                }
              }}
              data-testid="select-all-proposals-checkbox"
            />
            <span>
              전체 선택 ({selectableIds.length}건)
            </span>
          </label>

          <div className="cm-chip-row" role="tablist" aria-label="제안 상태 필터">
            {(
              [
                ["all", `전체 ${counts.all}`],
                ["pending", `검토 대기 ${counts.pending}`],
                ["confirmed", `컨펌됨 ${counts.confirmed}`],
                ["excluded", `제외됨 ${counts.excluded}`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`cm-chip ${filter === key ? "cm-chip--active" : ""}`}
                onClick={() => setFilter(key)}
                data-testid={`filter-proposals-${key}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="cm-review-toolbar__summary">
          <span className="mono">
            컨펌 진행률: <strong>{counts.confirmed}</strong> /{" "}
            {counts.all - counts.excluded}건
          </span>
        </div>
      </div>

      {/* Proposal Cards List */}
      {visibleProposals.length === 0 ? (
        <Card>
          <CardContent>
            <div className="cm-empty-state">
              <Sparkles className="cm-empty-state__icon" aria-hidden="true" />
              <h3>표시할 AI 제안 항목이 없습니다</h3>
              <p>
                {proposals.length === 0
                  ? "수집된 공개 활동에서 생성된 성과 후보가 없습니다."
                  : "선택한 필터 조건에 해당하는 항목이 없습니다."}
              </p>
              {filter !== "all" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setFilter("all")}
                >
                  전체 항목 보기
                </Button>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="cm-proposal-list">
          {visibleProposals.map((item) => {
            const isSelected = selectedSet.has(item.id);
            const isEditing = editingId === item.id;
            const unsupported = hasUnsupportedAtoms(item);
            const verifMeta = VERIFICATION_META[item.verification];
            const unsupportedAtoms = item.atoms.filter(
              (a) => a.status === "UNSUPPORTED"
            );

            return (
              <article
                key={item.id}
                className={`cm-proposal-card cm-proposal-card--${item.status} ${
                  isSelected ? "cm-proposal-card--selected" : ""
                }`}
                data-testid={`proposal-card-${item.id}`}
                data-proposal-status={item.status}
              >
                <div className="cm-proposal-card__gutter">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    disabled={item.status === "excluded"}
                    aria-label={`${item.title} 선택`}
                    onChange={() => onToggleSelect(item.id)}
                    data-testid={`proposal-checkbox-${item.id}`}
                  />
                </div>

                <div className="cm-proposal-card__main">
                  {/* Top Badges Row */}
                  <div className="cm-proposal-card__top">
                    <div className="cm-proposal-card__badges">
                      <Badge tone="neutral" className="mono">
                        {item.anchorType === "PR" ? (
                          <GitPullRequest className="ui-icon-xs" aria-hidden="true" />
                        ) : item.anchorType === "DIRECT_COMMIT" ? (
                          <GitCommit className="ui-icon-xs" aria-hidden="true" />
                        ) : (
                          <Layers className="ui-icon-xs" aria-hidden="true" />
                        )}
                        {item.anchorRef}
                      </Badge>

                      <Badge tone={verifMeta.tone}>{verifMeta.label}</Badge>

                      {item.status === "confirmed" ? (
                        <Badge tone="success" data-testid={`proposal-confirmed-badge-${item.id}`}>
                          <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
                          컨펌됨
                        </Badge>
                      ) : item.status === "excluded" ? (
                        <Badge tone="neutral">제외됨</Badge>
                      ) : (
                        <Badge tone="info">검토 대기</Badge>
                      )}

                      {item.userEdited ? (
                        <Badge tone="neutral">직접 수정됨</Badge>
                      ) : null}
                    </div>

                    <span className="cm-proposal-card__period mono">
                      {item.periodLabel}
                    </span>
                  </div>

                  {/* Event Title & Metadata Summary */}
                  <h2 className="cm-proposal-card__title">{item.title}</h2>
                  <p className="cm-proposal-card__meta-line mono">
                    {item.summaryLine}
                  </p>

                  {/* Claim Statement OR Inline Editor */}
                  {isEditing ? (
                    <div className="cm-inline-editor" data-testid={`proposal-editor-${item.id}`}>
                      <textarea
                        className="cm-textarea"
                        rows={3}
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        aria-label="AI 제안 성과 문장 편집"
                        data-testid={`proposal-textarea-${item.id}`}
                      />
                      <div className="cm-inline-editor__actions">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setEditingId(null);
                            setDraftText("");
                          }}
                        >
                          취소
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={!draftText.trim()}
                          onClick={() => commitEdit(item.id)}
                          data-testid={`proposal-save-edit-${item.id}`}
                        >
                          <Check className="ui-icon-xs" aria-hidden="true" />
                          수정 내용 저장
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <p
                      className="cm-proposal-card__claim"
                      data-testid={`proposal-text-${item.id}`}
                    >
                      {item.claimText}
                    </p>
                  )}

                  {/* Context Refs + Atom Support Coverage (N-05 / N-06) */}
                  {item.atoms.length > 0 ? (
                    <div className="cm-atom-strip">
                      {item.atoms.map((atom) => (
                        <span
                          key={atom.atomId}
                          className={`cm-atom-pill cm-atom-pill--${atom.status.toLowerCase()}`}
                          title={atom.blockReason ?? atom.sourceRef ?? atom.text}
                        >
                          <span className="mono">{atom.atomType}</span>
                          <span>{atom.text}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {/* Exaggeration / Unsupported Atom Block Callout (N-05) */}
                  {unsupported ? (
                    <div
                      className="cm-unsupported-callout"
                      role="note"
                      data-testid={`proposal-unsupported-warning-${item.id}`}
                    >
                      <ShieldAlert className="ui-icon-sm" aria-hidden="true" />
                      <div>
                        <strong>과장 방지 차단 (근거 미확인 항목 포함):</strong>{" "}
                        {unsupportedAtoms[0]?.blockReason ??
                          "원문 근거와 일치하지 않는 표현이 포함되어 있습니다. 문구를 직접 수정하거나 AI 재생성으로 근거에 맞게 다듬어 주세요."}
                      </div>
                    </div>
                  ) : null}

                  {/* Action Row */}
                  <div className="cm-proposal-card__actions">
                    <div className="cm-proposal-card__actions-left">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => onOpenEvidence(item)}
                        data-testid={`proposal-evidence-btn-${item.id}`}
                      >
                        <FileSearch className="ui-icon-xs" aria-hidden="true" />
                        원문 근거 보기
                      </Button>

                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={isEditing || item.status === "excluded"}
                        onClick={() => startEditing(item)}
                        data-testid={`proposal-edit-btn-${item.id}`}
                      >
                        <Pencil className="ui-icon-xs" aria-hidden="true" />
                        수정
                      </Button>

                      {item.editHistory.length > 0 ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => onUndoProposalEdit(item.id)}
                          data-testid={`proposal-undo-btn-${item.id}`}
                        >
                          <Undo2 className="ui-icon-xs" aria-hidden="true" />
                          되돌리기
                        </Button>
                      ) : null}

                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={item.regenerating || item.status === "excluded"}
                        onClick={() => onRegenerateProposal(item.id)}
                        data-testid={`proposal-regen-btn-${item.id}`}
                      >
                        {item.regenerating ? (
                          <Loader2
                            className="ui-icon-xs ui-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                        )}
                        AI 재생성
                      </Button>
                    </div>

                    <div className="cm-proposal-card__actions-right">
                      {item.status === "excluded" ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => onRestoreProposal(item.id)}
                          data-testid={`proposal-restore-btn-${item.id}`}
                        >
                          <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                          제외 복원
                        </Button>
                      ) : (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => onExcludeProposal(item.id)}
                            data-testid={`proposal-exclude-btn-${item.id}`}
                          >
                            <EyeOff className="ui-icon-xs" aria-hidden="true" />
                            제외
                          </Button>
                          {item.status !== "confirmed" ? (
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              disabled={unsupported || busy}
                              onClick={() => onConfirmProposal(item.id)}
                              data-testid={`proposal-confirm-btn-${item.id}`}
                            >
                              <Check className="ui-icon-xs" aria-hidden="true" />
                              컨펌
                            </Button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Bottom Sticky CTA Strip when no multi-select active */}
      {selectedProposalIds.length === 0 && counts.confirmed > 0 ? (
        <div className="cm-step-bottom-cta">
          <span>
            <strong>{counts.confirmed}건</strong>의 성과 문장이 컨펌되었습니다.
            최종 결과물 화면에서 문서 형태로 다듬고 바로 내보낼 수 있습니다.
          </span>
          <Button
            type="button"
            variant="primary"
            onClick={onAdvanceToStep5}
            data-testid="step-4-bottom-advance-btn"
          >
            최종 결과물 확인 및 편집으로 이동
            <ArrowRight className="ui-icon-xs" aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {/* Linear-style Floating Bulk Action Bar */}
      <FloatingBulkActionBar
        selectedCount={selectedProposalIds.length}
        unsupportedSelectedCount={unsupportedSelectedCount}
        onBulkConfirm={onBulkConfirm}
        onBulkExclude={onBulkExclude}
        onClearSelection={onClearSelection}
        busy={busy}
      />
    </section>
  );
}
