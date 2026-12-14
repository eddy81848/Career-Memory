"use client";

import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCheck,
  CheckCircle2,
  Eye,
  EyeOff,
  FileSearch,
  GitCommit,
  GitPullRequest,
  Layers,
  ListChecks,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Scissors,
  ShieldAlert,
  Sparkles,
  Undo2,
} from "lucide-react";
import { FloatingBulkActionBar } from "@/components/design-system";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import {
  hasUnsupportedAtoms,
  isProposalConfirmable,
  isProposalGenerated,
} from "../engine";
import type {
  AnalysisRunState,
  PipelineStepId,
  ProposalItem,
  ProposalVerificationLevel,
} from "../types";

export interface Step2ProposalReviewProps {
  proposals: ProposalItem[];
  selectedProposalIds: string[];
  currentStep: PipelineStepId;
  analysis: AnalysisRunState;
  busy: boolean;
  onToggleSelect: (proposalId: string) => void;
  onSelectAll: (proposalIds: string[]) => void;
  onClearSelection: () => void;
  onConfirmProposal: (proposalId: string) => void;
  onConfirmAllVerified: () => void;
  onBulkConfirm: () => void;
  onExcludeProposal: (proposalId: string) => void;
  onBulkExclude: () => void;
  onRestoreProposal: (proposalId: string) => void;
  onEditProposal: (proposalId: string, nextText: string) => void;
  onUndoProposalEdit: (proposalId: string) => void;
  onRegenerateProposal: (proposalId: string) => void;
  onGenerateMissingProposals?: (ungenerated: ProposalItem[]) => void;
  generatingMissing?: boolean;
  onOpenEvidence: (proposal: ProposalItem) => void;
  onOpenFacts?: (proposal: ProposalItem) => void;
  onAdvanceToFinal: () => void;
  onRequestRerunFromStep2: () => void;
  onReturnToCurrentStep: () => void;
}

type ReviewFilter = "all" | "pending" | "ungenerated" | "confirmed" | "excluded";

const VERIFICATION_META: Record<
  ProposalVerificationLevel,
  { label: string; tone: "success" | "info" | "warning" | "danger" }
> = {
  SOURCE_VERIFIED: { label: "원문 검증됨", tone: "success" },
  USER_CONFIRMED: { label: "사용자 확인됨", tone: "info" },
  MIXED: { label: "수정 · 부분 검증", tone: "warning" },
  UNVERIFIED: { label: "근거 확인 필요", tone: "danger" },
};

export function Step2ProposalReview({
  proposals,
  selectedProposalIds,
  currentStep,
  analysis,
  busy,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onConfirmProposal,
  onConfirmAllVerified,
  onBulkConfirm,
  onExcludeProposal,
  onBulkExclude,
  onRestoreProposal,
  onEditProposal,
  onUndoProposalEdit,
  onRegenerateProposal,
  onGenerateMissingProposals,
  generatingMissing = false,
  onOpenEvidence,
  onOpenFacts,
  onAdvanceToFinal,
  onRequestRerunFromStep2,
  onReturnToCurrentStep,
}: Step2ProposalReviewProps) {
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");

  const isInspectingCompleted = currentStep > 3;

  const ungeneratedProposals = useMemo(
    () =>
      proposals.filter(
        (p) => p.status !== "excluded" && !isProposalGenerated(p)
      ),
    [proposals]
  );

  const counts = useMemo(() => {
    const pending = proposals.filter((p) => p.status === "pending").length;
    const confirmed = proposals.filter((p) => p.status === "confirmed").length;
    const excluded = proposals.filter((p) => p.status === "excluded").length;
    const ungenerated = ungeneratedProposals.length;
    const quickConfirmable = proposals.filter(
      (p) => p.status === "pending" && isProposalConfirmable(p)
    ).length;
    return {
      all: proposals.length,
      pending,
      ungenerated,
      confirmed,
      excluded,
      quickConfirmable,
    };
  }, [proposals, ungeneratedProposals]);

  const visibleProposals = useMemo(() => {
    if (filter === "all") return proposals;
    if (filter === "ungenerated") {
      return proposals.filter(
        (p) => p.status !== "excluded" && !isProposalGenerated(p)
      );
    }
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

  const nonConfirmableSelectedCount = useMemo(
    () =>
      proposals.filter(
        (p) =>
          selectedSet.has(p.id) &&
          p.status !== "confirmed" &&
          !isProposalConfirmable(p)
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
      data-testid="step-2-proposal-review"
    >
      {/* Non-destructive Inspection Banner when already finalized on Step 3 */}
      {isInspectingCompleted ? (
        <div
          className="cm-inspect-banner"
          role="status"
          data-testid="step-2-inspect-banner"
        >
          <div className="cm-inspect-banner__left">
            <Eye className="ui-icon-sm" aria-hidden="true" />
            <span>
              <strong>이전 단계 결과 보기 (Step 3 완료):</strong> 기존 검토
              결과와 원문 근거를 자유롭게 확인할 수 있습니다. 검토 상태를 초기화하고
              다시 확정하려면 우측 &apos;이 단계부터 다시 검토&apos;를 클릭하세요.
            </span>
          </div>
          <div className="cm-inline-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRequestRerunFromStep2}
              data-testid="step-2-rerun-trigger-btn"
            >
              <RotateCcw className="ui-icon-xs" aria-hidden="true" />
              이 단계부터 다시 검토...
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={onReturnToCurrentStep}
              data-testid="inspect-return-final-btn"
            >
              Step 4 · 최종 결과물로 돌아가기
              <ArrowRight className="ui-icon-xs" aria-hidden="true" />
            </Button>
          </div>
        </div>
      ) : null}

      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">STEP 3 OF 4 · FACT &amp; CLAIM REVIEW</p>
          <h1 className="cm-step-title">사실(Fact) · AI 제안 검토 및 일괄 컨펌</h1>
          <p className="cm-step-desc">
            각 작업 단위에서 추출된 핵심 사실과 AI 성과 문장의 원문 근거를 확인하고,
            체크박스로 여러 항목을 선택해 한 번에 일괄 컨펌하세요.
          </p>
        </div>

        {!isInspectingCompleted ? (
          <Button
            type="button"
            variant="primary"
            disabled={counts.confirmed === 0 || busy}
            onClick={onAdvanceToFinal}
            data-testid="step-2-advance-btn"
          >
            확정된 {counts.confirmed}건으로 최종 결과물 보기
            <ArrowRight className="ui-icon-xs" aria-hidden="true" />
          </Button>
        ) : null}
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

      {/* Filter Pills + Select All + 1-Click Verified Bulk Action */}
      <div className="cm-review-toolbar">
        <div className="cm-review-toolbar__left">
          {!isInspectingCompleted ? (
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
              <span>전체 선택 ({selectableIds.length})</span>
            </label>
          ) : null}

          <div className="cm-chip-row" role="tablist" aria-label="제안 상태 필터">
            {(
              [
                ["all", `전체 ${counts.all}`],
                ["pending", `검토 대기 ${counts.pending}`],
                ...(counts.ungenerated > 0
                  ? ([["ungenerated", `AI 미생성 ${counts.ungenerated}`]] as const)
                  : []),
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

        <div className="cm-review-toolbar__right">
          {!isInspectingCompleted &&
          counts.ungenerated > 0 &&
          onGenerateMissingProposals ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || generatingMissing}
              onClick={() => onGenerateMissingProposals(ungeneratedProposals)}
              data-testid="generate-missing-claims-btn"
            >
              {generatingMissing ? (
                <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="ui-icon-xs" aria-hidden="true" />
              )}
              {generatingMissing
                ? "AI 문장 생성 중..."
                : `미생성 ${counts.ungenerated}건 이어서 AI 생성`}
            </Button>
          ) : null}
          {!isInspectingCompleted && counts.quickConfirmable > 0 ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={onConfirmAllVerified}
              data-testid="quick-confirm-all-verified-btn"
            >
              <CheckCheck className="ui-icon-xs" aria-hidden="true" />
              검증된 {counts.quickConfirmable}건 모두 컨펌
            </Button>
          ) : null}
          <span className="cm-review-toolbar__summary mono">
            컨펌 <strong>{counts.confirmed}</strong> /{" "}
            {counts.all - counts.excluded}건
          </span>
        </div>
      </div>

      {/* Proposal Cards */}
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
            const generated = isProposalGenerated(item);
            const unsupported = hasUnsupportedAtoms(item);
            const confirmable = isProposalConfirmable(item);
            const verifMeta = !generated
              ? item.claimGenerationState === "rate_limited"
                ? { label: "요청 한도 대기 (429)", tone: "warning" as const }
                : item.claimGenerationState === "failed"
                  ? { label: "AI 생성 실패", tone: "danger" as const }
                  : { label: "AI 문장 미생성", tone: "neutral" as const }
              : VERIFICATION_META[item.verification];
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
                data-claim-generated={generated ? "true" : "false"}
              >
                {!isInspectingCompleted ? (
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
                ) : null}

                <div className="cm-proposal-card__main">
                  <div className="cm-proposal-card__top">
                    <div className="cm-proposal-card__badges">
                      <Badge tone="neutral" className="mono">
                        {item.anchorType === "PR" ? (
                          <GitPullRequest className="ui-icon-xs" aria-hidden="true" />
                        ) : item.anchorType === "PR_SEGMENT" ? (
                          <Scissors className="ui-icon-xs" aria-hidden="true" />
                        ) : item.anchorType === "DIRECT_COMMIT" ? (
                          <GitCommit className="ui-icon-xs" aria-hidden="true" />
                        ) : (
                          <Layers className="ui-icon-xs" aria-hidden="true" />
                        )}
                        {item.anchorRef}
                      </Badge>

                      {item.anchorType === "USER_COMPOSITE" ? (
                        <Badge tone="info">
                          통합 작업{item.compositeMemberCount ? ` (${item.compositeMemberCount}건)` : ""}
                        </Badge>
                      ) : null}

                      <Badge
                        tone={verifMeta.tone}
                        data-testid={`proposal-verif-badge-${item.id}`}
                      >
                        {verifMeta.label}
                      </Badge>

                      {item.status === "confirmed" ? (
                        <Badge
                          tone="success"
                          data-testid={`proposal-confirmed-badge-${item.id}`}
                        >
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

                  <h2 className="cm-proposal-card__title">{item.title}</h2>
                  <p className="cm-proposal-card__meta-line mono">
                    {item.summaryLine}
                  </p>

                  {isEditing ? (
                    <div
                      className="cm-inline-editor"
                      data-testid={`proposal-editor-${item.id}`}
                    >
                      <textarea
                        className="cm-textarea"
                        rows={3}
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            commitEdit(item.id);
                          } else if (e.key === "Escape") {
                            setEditingId(null);
                            setDraftText("");
                          }
                        }}
                        aria-label="AI 제안 성과 문장 편집"
                        data-testid={`proposal-textarea-${item.id}`}
                      />
                      <div className="cm-inline-editor__actions">
                        <span className="cm-kbd-hint">⌘/Ctrl+Enter 저장 · Esc 취소</span>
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
                          저장
                        </Button>
                      </div>
                    </div>
                  ) : !generated ? (
                    <div
                      className="cm-ungenerated-box"
                      data-testid={`proposal-ungenerated-box-${item.id}`}
                    >
                      <div className="cm-ungenerated-box__text">
                        <strong>
                          {item.claimGenerationState === "rate_limited"
                            ? "LLM 공급자 요청 한도(429)로 이 항목의 AI 초안 생성이 일시 보류되었습니다."
                            : item.claimGenerationState === "failed"
                              ? "AI 성과 문장 생성에 실패했습니다."
                              : "아직 AI 성과 문장이 생성되지 않은 항목입니다."}
                        </strong>
                        <p>
                          {item.generationError ??
                            "PR/커밋 메타데이터만으로는 성과 문장으로 확정할 수 없습니다. 'AI 문장 생성'을 눌러 초안을 생성하거나 '직접 작성'으로 입력해 주세요."}
                        </p>
                      </div>
                      {!isInspectingCompleted && item.status !== "excluded" ? (
                        <div className="cm-inline-actions">
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            disabled={item.regenerating || busy}
                            onClick={() => onRegenerateProposal(item.id)}
                            data-testid={`proposal-generate-now-btn-${item.id}`}
                          >
                            {item.regenerating ? (
                              <Loader2
                                className="ui-icon-xs ui-spin"
                                aria-hidden="true"
                              />
                            ) : (
                              <Sparkles className="ui-icon-xs" aria-hidden="true" />
                            )}
                            AI 문장 생성
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => startEditing(item)}
                          >
                            <Pencil className="ui-icon-xs" aria-hidden="true" />
                            직접 작성
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <p
                      className="cm-proposal-card__claim"
                      data-testid={`proposal-text-${item.id}`}
                    >
                      {item.claimText}
                    </p>
                  )}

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
                          "원문 근거와 일치하지 않는 표현이 포함되어 있습니다. 문구를 직접 수정하거나 AI 재생성으로 다듬어 주세요."}
                      </div>
                    </div>
                  ) : null}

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

                      {onOpenFacts ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => onOpenFacts(item)}
                          data-testid={`proposal-facts-btn-${item.id}`}
                        >
                          <ListChecks className="ui-icon-xs" aria-hidden="true" />
                          추출 사실(Fact)
                        </Button>
                      ) : null}

                      {!isInspectingCompleted ? (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={isEditing || item.status === "excluded"}
                            onClick={() => startEditing(item)}
                            data-testid={`proposal-edit-btn-${item.id}`}
                          >
                            <Pencil className="ui-icon-xs" aria-hidden="true" />
                            {generated ? "수정" : "직접 작성"}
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
                            disabled={
                              item.regenerating || item.status === "excluded"
                            }
                            onClick={() => onRegenerateProposal(item.id)}
                            data-testid={`proposal-regen-btn-${item.id}`}
                          >
                            {item.regenerating ? (
                              <Loader2
                                className="ui-icon-xs ui-spin"
                                aria-hidden="true"
                              />
                            ) : (
                              <RefreshCw
                                className="ui-icon-xs"
                                aria-hidden="true"
                              />
                            )}
                            {generated ? "AI 재생성" : "AI 문장 생성"}
                          </Button>
                        </>
                      ) : null}
                    </div>

                    {!isInspectingCompleted ? (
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
                                disabled={!confirmable || busy}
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
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {!isInspectingCompleted &&
      selectedProposalIds.length === 0 &&
      counts.confirmed > 0 ? (
        <div className="cm-step-bottom-cta">
          <span>
            <strong>{counts.confirmed}건</strong>의 성과 문장이 컨펌되었습니다.
            최종 결과물 화면에서 문서 형태로 다듬고 바로 내보내세요.
          </span>
          <Button
            type="button"
            variant="primary"
            onClick={onAdvanceToFinal}
            data-testid="step-2-bottom-advance-btn"
          >
            최종 결과물 확인 및 편집으로 이동
            <ArrowRight className="ui-icon-xs" aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {!isInspectingCompleted ? (
        <FloatingBulkActionBar
          selectedCount={selectedProposalIds.length}
          unsupportedSelectedCount={nonConfirmableSelectedCount}
          onBulkConfirm={onBulkConfirm}
          onBulkExclude={onBulkExclude}
          onClearSelection={onClearSelection}
          busy={busy}
        />
      ) : null}
    </section>
  );
}
