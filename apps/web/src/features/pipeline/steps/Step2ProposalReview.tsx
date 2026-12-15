"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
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
  Search,
  ShieldAlert,
  Sparkles,
  Undo2,
} from "lucide-react";
import { FloatingBulkActionBar } from "@/components/design-system";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui";
import {
  hasStaleAtoms,
  hasUnsupportedAtoms,
  isProposalConfirmable,
  isProposalGenerated,
} from "../engine";
import type {
  AnalysisRunState,
  PendingMutationState,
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
  pendingMutation?: PendingMutationState | null;
  onToggleSelect: (proposalId: string) => void;
  onSelectAll: (proposalIds: string[]) => void;
  onClearSelection: () => void;
  onConfirmProposal: (proposalId: string) => void;
  onConfirmAllVerified: () => void;
  onBulkConfirm: () => void;
  onExcludeProposal: (proposalId: string) => void;
  onBulkExclude: () => void;
  onRestoreProposal: (proposalId: string) => void;
  onEditProposal: (
    proposalId: string,
    nextText: string
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  onUndoProposalEdit: (proposalId: string) => void;
  onRegenerateProposal: (proposalId: string) => void;
  onBulkRegenerate?: (proposalIds: string[]) => void;
  bulkRegenerating?: boolean;
  bulkRegeneratingLabel?: string | null;
  onGenerateMissingProposals?: (ungenerated: ProposalItem[]) => void;
  generatingMissing?: boolean;
  generatingMissingLabel?: string | null;
  onOpenEvidence: (proposal: ProposalItem) => void;
  onOpenFacts?: (proposal: ProposalItem) => void;
  onAdvanceToFinal: () => void;
  onRequestRerunFromStep2: () => void;
  onReturnToCurrentStep: () => void;
}

type ReviewFilter = "verified" | "needs_review" | "confirmed" | "excluded";

function isVerifiedPendingProposal(p: ProposalItem): boolean {
  return (
    p.status === "pending" &&
    isProposalConfirmable(p) &&
    p.verification === "SOURCE_VERIFIED"
  );
}

function isNeedsReviewPendingProposal(p: ProposalItem): boolean {
  return p.status === "pending" && !isVerifiedPendingProposal(p);
}

const BLOCK_REASON_KO: Record<string, string> = {
  CLAIM_DRAFT_INVALID:
    "원문 근거(Fact)와 직접 일치하지 않는 표현이 포함되어 있습니다. 문구를 다듬어 저장하거나 'AI 재생성'으로 다시 검증해 주세요.",
  UNSUPPORTED_ATOMS_PRESENT:
    "원문 근거로 확인되지 않은 세부 항목이 포함되어 있습니다. 문구를 수정 저장하거나 'AI 재생성'으로 다시 검증해 주세요.",
  NO_MATCHING_CANONICAL_FACT:
    "문장 내 표현과 일치하는 원문 핵심 사실(Fact)을 찾지 못했습니다. 원문에 확인된 사실 기준으로 문구를 수정하거나 'AI 재생성'을 시도해 주세요.",
  METRIC_GROUNDING_MISSING:
    "수치·성과 지표의 원문 근거가 확인되지 않았습니다. 확인된 수치만 남기거나 문구를 수정해 주세요.",
  ROLE_CONTRIBUTION_GROUNDING_FAILED:
    "역할·단독 기여 표현의 원문 근거가 확인되지 않았습니다. 객관적인 기여 표현으로 수정해 주세요.",
  UNVERIFIED_PRODUCTION_ENVIRONMENT_CLAIM:
    "프로덕션·실서비스 환경 표현의 원문 근거가 확인되지 않았습니다.",
  UNVERIFIED_COMPLETION_CLAIM:
    "완료 여부·배포 상태 표현의 원문 근거가 확인되지 않았습니다.",
  UNVERIFIED_FUTURE_OR_PLANNED_CLAIM:
    "예정·향후 계획 표현은 완료된 성과로 확정할 수 없습니다.",
  STALE_SUPPORT_GRAPH:
    "연결된 핵심 사실(Fact)이 변경되어 재검증이 필요합니다. 문구를 저장하거나 'AI 재생성'으로 다시 검증해 주세요.",
  CLAIM_STALE:
    "연결된 핵심 사실(Fact)이 변경되어 재검증이 필요합니다. 문구를 저장하거나 'AI 재생성'으로 다시 검증해 주세요.",
  USER_CONFIRMED_ACKNOWLEDGMENT_REQUIRED:
    "사용자 확인(USER_CONFIRMED) 사실이 포함되어 개별 인지 후 승인해야 합니다.",
  REVALIDATION_FAILED:
    "서버 근거 재검증 요청에 실패했습니다. 잠시 후 다시 저장하거나 'AI 재생성'을 시도해 주세요.",
};

function formatBlockReasonKo(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[가-힣]/.test(trimmed)) return trimmed;
  const codes = trimmed
    .split(/[,\s]+/)
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  for (const code of codes) {
    if (code !== "CLAIM_DRAFT_INVALID" && BLOCK_REASON_KO[code]) {
      return BLOCK_REASON_KO[code];
    }
  }
  for (const code of codes) {
    if (BLOCK_REASON_KO[code]) return BLOCK_REASON_KO[code];
  }
  return trimmed;
}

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
  pendingMutation = null,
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
  onBulkRegenerate,
  bulkRegenerating = false,
  bulkRegeneratingLabel = null,
  onGenerateMissingProposals,
  generatingMissing = false,
  generatingMissingLabel = null,
  onOpenEvidence,
  onOpenFacts,
  onAdvanceToFinal,
  onRequestRerunFromStep2,
  onReturnToCurrentStep,
}: Step2ProposalReviewProps) {
  const isInspectingCompleted = currentStep > 3;
  const actionBusy = busy || bulkRegenerating;

  const ungeneratedProposals = useMemo(
    () =>
      proposals.filter(
        (p) => p.status !== "excluded" && !isProposalGenerated(p)
      ),
    [proposals]
  );

  const counts = useMemo(() => {
    const active = proposals.filter((p) => p.status !== "excluded");
    // CLAIM-09: 1-click bulk confirm strictly covers SOURCE_VERIFIED items only;
    // split pending proposals explicitly into "원문 검증" vs "확인 필요" so the
    // filter bar always matches the 1-click button 1:1 with zero ambiguity.
    const verifiedPending = active.filter(isVerifiedPendingProposal).length;
    const needsReview = active.filter(isNeedsReviewPendingProposal).length;
    const confirmed = active.filter((p) => p.status === "confirmed").length;
    const excluded = proposals.filter((p) => p.status === "excluded").length;
    const ungenerated = ungeneratedProposals.length;
    return {
      all: active.length,
      verifiedPending,
      needsReview,
      ungenerated,
      confirmed,
      excluded,
      quickConfirmable: verifiedPending,
    };
  }, [proposals, ungeneratedProposals]);

  const [filter, setFilter] = useState<ReviewFilter>(() => {
    if (isInspectingCompleted && counts.confirmed > 0) return "confirmed";
    if (counts.verifiedPending > 0) return "verified";
    if (counts.needsReview > 0) return "needs_review";
    if (counts.confirmed > 0) return "confirmed";
    return "verified";
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  // CLAIM-09 explicit acknowledgment modal for USER_CONFIRMED / MIXED claims
  const [pendingUserConfirmedAck, setPendingUserConfirmedAck] = useState<
    | { kind: "single"; proposalId: string; titles: string[] }
    | { kind: "bulk"; count: number; titles: string[] }
    | null
  >(null);

  const prevCountsRef = useRef({
    total: proposals.length,
    verifiedPending: counts.verifiedPending,
    needsReview: counts.needsReview,
    inspecting: isInspectingCompleted,
  });

  // Automatically advance off a tab that just emptied (e.g. after 1-click "원문 검증 N건 모두 컨펌"
  // or after regenerating/fixing the last "확인 필요" item), without overriding manual clicks on empty tabs.
  useEffect(() => {
    const prev = prevCountsRef.current;
    if (
      (prev.total === 0 && proposals.length > 0) ||
      (!prev.inspecting && isInspectingCompleted)
    ) {
      if (isInspectingCompleted && counts.confirmed > 0) {
        setFilter("confirmed");
      } else if (counts.verifiedPending > 0) {
        setFilter("verified");
      } else if (counts.needsReview > 0) {
        setFilter("needs_review");
      } else if (counts.confirmed > 0) {
        setFilter("confirmed");
      }
    } else if (
      filter === "verified" &&
      prev.verifiedPending > 0 &&
      counts.verifiedPending === 0
    ) {
      if (counts.needsReview > 0) {
        setFilter("needs_review");
        onClearSelection();
      } else if (counts.confirmed > 0) {
        setFilter("confirmed");
        onClearSelection();
      }
    } else if (
      filter === "needs_review" &&
      prev.needsReview > 0 &&
      counts.needsReview === 0
    ) {
      if (counts.verifiedPending > 0) {
        setFilter("verified");
        onClearSelection();
      } else if (counts.confirmed > 0) {
        setFilter("confirmed");
        onClearSelection();
      }
    }
    prevCountsRef.current = {
      total: proposals.length,
      verifiedPending: counts.verifiedPending,
      needsReview: counts.needsReview,
      inspecting: isInspectingCompleted,
    };
  }, [
    filter,
    proposals.length,
    counts.verifiedPending,
    counts.needsReview,
    counts.confirmed,
    isInspectingCompleted,
    onClearSelection,
  ]);

  const visibleProposals = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return proposals.filter((p) => {
      if (filter === "verified" && !isVerifiedPendingProposal(p)) return false;
      if (filter === "needs_review" && !isNeedsReviewPendingProposal(p)) {
        return false;
      }
      if (filter === "confirmed" && p.status !== "confirmed") return false;
      if (filter === "excluded" && p.status !== "excluded") return false;
      if (q) {
        const hay = [
          p.title,
          p.claimText,
          p.summaryLine,
          p.anchorRef,
          p.anchorType,
          ...p.tags,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [proposals, filter, searchQuery]);

  // On "verified" / "needs_review" tabs, select pending proposals; on "confirmed", select confirmed proposals.
  const selectableIds = useMemo(
    () =>
      visibleProposals
        .filter((p) => {
          if (p.status === "excluded") return false;
          if (filter === "confirmed") return p.status === "confirmed";
          return p.status === "pending";
        })
        .map((p) => p.id),
    [visibleProposals, filter]
  );

  const selectedSet = useMemo(
    () => new Set(selectedProposalIds),
    [selectedProposalIds]
  );

  // Scope bulk counts & actions strictly to currently visible selected proposals
  const visibleSelectedProposals = useMemo(
    () =>
      visibleProposals.filter(
        (p) => selectedSet.has(p.id) && p.status !== "excluded"
      ),
    [visibleProposals, selectedSet]
  );

  const allVisibleSelected =
    selectableIds.length > 0 &&
    selectableIds.every((id) => selectedSet.has(id));

  const nonConfirmableSelectedCount = useMemo(
    () =>
      visibleSelectedProposals.filter(
        (p) => p.status === "pending" && !isProposalConfirmable(p)
      ).length,
    [visibleSelectedProposals]
  );

  const eligibleConfirmSelectedProposals = useMemo(
    () =>
      visibleSelectedProposals.filter(
        (p) => p.status === "pending" && isProposalConfirmable(p)
      ),
    [visibleSelectedProposals]
  );

  const eligibleConfirmSelectedCount = eligibleConfirmSelectedProposals.length;

  const requestConfirmSingle = (item: ProposalItem) => {
    if (!isProposalConfirmable(item)) return;
    if (item.verification !== "SOURCE_VERIFIED") {
      setPendingUserConfirmedAck({
        kind: "single",
        proposalId: item.id,
        titles: [item.title],
      });
      return;
    }
    onConfirmProposal(item.id);
  };

  const requestBulkConfirm = () => {
    const userConfirmedItems = eligibleConfirmSelectedProposals.filter(
      (p) => p.verification !== "SOURCE_VERIFIED"
    );
    if (userConfirmedItems.length > 0) {
      setPendingUserConfirmedAck({
        kind: "bulk",
        count: userConfirmedItems.length,
        titles: userConfirmedItems.slice(0, 4).map((p) => p.title),
      });
      return;
    }
    onBulkConfirm();
  };

  const startEditing = (item: ProposalItem) => {
    setEditingId(item.id);
    setDraftText(item.claimText);
    setEditError(null);
  };

  const commitEdit = async (proposalId: string) => {
    if (!draftText.trim()) return;
    setEditError(null);
    const res = await onEditProposal(proposalId, draftText.trim());
    if (res && !res.ok) {
      setEditError(res.error ?? "문장 수정에 실패했습니다.");
      return;
    }
    setEditingId(null);
    setDraftText("");
    setEditError(null);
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
              결과와 원문 근거를 자유롭게 확인할 수 있습니다. 검토 단계로 돌아가
              다시 수정·확정하려면 우측 &apos;이 단계부터 다시 검토...&apos;를 클릭하세요.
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
            disabled={counts.confirmed === 0 || actionBusy}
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

          <div className="cm-chip-row" role="tablist" aria-label="제안 검증 상태 필터">
            {(
              [
                ["verified", `원문 검증 ${counts.verifiedPending}`],
                ["needs_review", `확인 필요 ${counts.needsReview}`],
                ["confirmed", `컨펌됨 ${counts.confirmed}`],
                ["excluded", `제외됨 ${counts.excluded}`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`cm-chip ${
                  filter === key
                    ? "cm-chip--active"
                    : key === "needs_review" && counts.needsReview > 0
                      ? "cm-chip--needs-review"
                      : ""
                }`}
                onClick={() => {
                  setFilter(key);
                  onClearSelection();
                }}
                data-testid={`filter-proposals-${key}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="cm-review-toolbar__right cm-review-toolbar__right--nowrap">
          <div className="cm-search-box cm-search-box--compact">
            <Search
              className="ui-icon-xs cm-search-box__icon"
              aria-hidden="true"
            />
            <input
              type="search"
              className="cm-search-input"
              placeholder="PR 번호·제목·문장 검색..."
              aria-label="AI 제안 검색"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                if (selectedProposalIds.length > 0) {
                  onClearSelection();
                }
              }}
              data-testid="proposal-search-input"
            />
          </div>
          {!isInspectingCompleted &&
          counts.ungenerated > 0 &&
          onGenerateMissingProposals ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={actionBusy || generatingMissing}
              onClick={() => onGenerateMissingProposals(ungeneratedProposals)}
              data-testid="generate-missing-claims-btn"
            >
              {generatingMissing ? (
                <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="ui-icon-xs" aria-hidden="true" />
              )}
              {generatingMissing
                ? generatingMissingLabel ?? "AI 문장 생성 중..."
                : `미생성 ${counts.ungenerated}건 이어서 AI 생성`}
            </Button>
          ) : null}
          {!isInspectingCompleted && counts.quickConfirmable > 0 ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={actionBusy}
              onClick={onConfirmAllVerified}
              data-testid="quick-confirm-all-verified-btn"
            >
              {pendingMutation?.kind === "proposals:confirm-all" ? (
                <>
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  {typeof pendingMutation.completed === "number" &&
                  typeof pendingMutation.total === "number"
                    ? `컨펌 중 (${pendingMutation.completed}/${pendingMutation.total})...`
                    : "일괄 컨펌 중..."}
                </>
              ) : (
                <>
                  <CheckCheck className="ui-icon-xs" aria-hidden="true" />
                  원문 검증 {counts.quickConfirmable}건 모두 컨펌
                </>
              )}
            </Button>
          ) : null}
          <span className="cm-review-toolbar__summary mono">
            컨펌 <strong>{counts.confirmed}</strong> / {counts.all}건
          </span>
        </div>
      </div>

      {!isInspectingCompleted &&
      filter === "needs_review" &&
      counts.needsReview > 0 ? (
        <div
          className="cm-filter-hint"
          role="note"
          data-testid="needs-review-filter-hint"
        >
          <AlertTriangle className="ui-icon-xs" aria-hidden="true" />
          <span>
            원문 검증을 통과하지 않았거나 사용자 확인·AI 생성이 필요한 항목입니다.
            체크박스로 선택해 하단에서 <strong>선택 항목 AI 재생성</strong>을 일괄
            실행하거나 문구를 직접 수정·저장해 재검증할 수 있습니다.
          </span>
        </div>
      ) : null}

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
                  : searchQuery.trim()
                    ? `"${searchQuery.trim()}" 검색어와 일치하는 항목이 현재 탭에 없습니다.`
                    : "선택한 필터 탭에 해당하는 항목이 없습니다."}
              </p>
              {searchQuery.trim() ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSearchQuery("")}
                >
                  검색어 지우기
                </Button>
              ) : counts.verifiedPending > 0 && filter !== "verified" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setFilter("verified")}
                >
                  원문 검증 {counts.verifiedPending}건 보기
                </Button>
              ) : counts.needsReview > 0 && filter !== "needs_review" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setFilter("needs_review")}
                >
                  확인 필요 {counts.needsReview}건 보기
                </Button>
              ) : counts.confirmed > 0 && filter !== "confirmed" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setFilter("confirmed")}
                >
                  컨펌됨 {counts.confirmed}건 보기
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
            const stale = hasStaleAtoms(item);
            const confirmable = isProposalConfirmable(item);
            const verifMeta = !generated
              ? item.claimGenerationState === "rate_limited"
                ? { label: "요청 한도 대기 (429)", tone: "warning" as const }
                : item.claimGenerationState === "failed"
                  ? { label: "AI 생성 실패", tone: "danger" as const }
                  : { label: "AI 문장 미생성", tone: "neutral" as const }
              : VERIFICATION_META[item.verification];
            const blockingAtoms = item.atoms.filter(
              (a) => a.status === "UNSUPPORTED" || a.status === "STALE"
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
                      {editError ? (
                        <div
                          className="cm-callout cm-callout--danger"
                          role="alert"
                          style={{ marginTop: "0.4rem" }}
                          data-testid={`proposal-edit-error-${item.id}`}
                        >
                          <AlertTriangle className="ui-icon-xs" aria-hidden="true" />
                          <span>{editError}</span>
                        </div>
                      ) : null}
                      <div className="cm-inline-editor__actions">
                        <span className="cm-kbd-hint">⌘/Ctrl+Enter 저장 · Esc 취소</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={actionBusy}
                          onClick={() => {
                            setEditingId(null);
                            setDraftText("");
                            setEditError(null);
                          }}
                        >
                          취소
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={actionBusy || !draftText.trim()}
                          onClick={() => void commitEdit(item.id)}
                          data-testid={`proposal-save-edit-${item.id}`}
                        >
                          {pendingMutation?.kind === "proposals:edit" &&
                          pendingMutation.targetId === item.id ? (
                            <>
                              <Loader2
                                className="ui-icon-xs ui-spin"
                                aria-hidden="true"
                              />
                              저장·재검증 중...
                            </>
                          ) : (
                            <>
                              <Check className="ui-icon-xs" aria-hidden="true" />
                              저장
                            </>
                          )}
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
                            disabled={item.regenerating || actionBusy || generatingMissing}
                            onClick={() => onRegenerateProposal(item.id)}
                            data-testid={`proposal-generate-now-btn-${item.id}`}
                          >
                            {item.regenerating ? (
                              <>
                                <Loader2
                                  className="ui-icon-xs ui-spin"
                                  aria-hidden="true"
                                />
                                AI 생성 중...
                              </>
                            ) : (
                              <>
                                <Sparkles className="ui-icon-xs" aria-hidden="true" />
                                AI 문장 생성
                              </>
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={actionBusy}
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

                  {generated &&
                  item.status !== "excluded" &&
                  (unsupported ||
                    stale ||
                    item.verification === "UNVERIFIED" ||
                    item.approvable === false) ? (
                    <div
                      className="cm-unsupported-callout"
                      role="note"
                      data-testid={`proposal-unsupported-warning-${item.id}`}
                    >
                      <ShieldAlert className="ui-icon-sm" aria-hidden="true" />
                      <div>
                        <strong>
                          {stale
                            ? "근거 재검증 필요 (STALE):"
                            : "과장 방지 차단 (근거 미확인 항목 포함):"}
                        </strong>{" "}
                        {formatBlockReasonKo(blockingAtoms[0]?.blockReason) ??
                          (stale
                            ? "연결된 핵심 사실(Fact)이 변경되어 재검증이 필요합니다. 문구를 수정 저장하거나 'AI 재생성'으로 다시 검증해 주세요."
                            : "원문 근거와 일치하지 않는 표현이 포함되어 있습니다. 문구를 직접 수정하거나 AI 재생성으로 다듬어 주세요.")}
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
                            disabled={actionBusy || isEditing || item.status === "excluded"}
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
                              disabled={actionBusy || item.status === "excluded"}
                              onClick={() => onUndoProposalEdit(item.id)}
                              title="이전 성과 문장(Claim) 버전으로 되돌립니다. 추출 사실(Fact) 변경은 '추출 사실(Fact)' 창에서 복원할 수 있습니다."
                              data-testid={`proposal-undo-btn-${item.id}`}
                            >
                              {pendingMutation?.kind === "proposals:undo" &&
                              pendingMutation.targetId === item.id ? (
                                <>
                                  <Loader2
                                    className="ui-icon-xs ui-spin"
                                    aria-hidden="true"
                                  />
                                  되돌리는 중...
                                </>
                              ) : (
                                <>
                                  <Undo2 className="ui-icon-xs" aria-hidden="true" />
                                  문장 되돌리기
                                </>
                              )}
                            </Button>
                          ) : null}

                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={
                              actionBusy ||
                              generatingMissing ||
                              item.regenerating ||
                              item.status === "excluded"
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
                            {item.regenerating
                              ? generated
                                ? "AI 재생성 중..."
                                : "AI 생성 중..."
                              : generated
                                ? "AI 재생성"
                                : "AI 문장 생성"}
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
                            disabled={actionBusy}
                            onClick={() => onRestoreProposal(item.id)}
                            data-testid={`proposal-restore-btn-${item.id}`}
                          >
                            {pendingMutation?.kind === "proposals:restore" &&
                            pendingMutation.targetId === item.id ? (
                              <>
                                <Loader2
                                  className="ui-icon-xs ui-spin"
                                  aria-hidden="true"
                                />
                                복원 중...
                              </>
                            ) : (
                              <>
                                <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                                제외 복원
                              </>
                            )}
                          </Button>
                        ) : (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={actionBusy}
                              onClick={() => onExcludeProposal(item.id)}
                              data-testid={`proposal-exclude-btn-${item.id}`}
                            >
                              {pendingMutation?.kind === "proposals:exclude" &&
                              pendingMutation.targetId === item.id ? (
                                <>
                                  <Loader2
                                    className="ui-icon-xs ui-spin"
                                    aria-hidden="true"
                                  />
                                  제외 중...
                                </>
                              ) : (
                                <>
                                  <EyeOff className="ui-icon-xs" aria-hidden="true" />
                                  제외
                                </>
                              )}
                            </Button>
                            {item.status !== "confirmed" ? (
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                disabled={!confirmable || actionBusy}
                                onClick={() => requestConfirmSingle(item)}
                                data-testid={`proposal-confirm-btn-${item.id}`}
                              >
                                {pendingMutation?.kind === "proposals:confirm" &&
                                pendingMutation.targetId === item.id ? (
                                  <>
                                    <Loader2
                                      className="ui-icon-xs ui-spin"
                                      aria-hidden="true"
                                    />
                                    컨펌 중...
                                  </>
                                ) : (
                                  <>
                                    <Check className="ui-icon-xs" aria-hidden="true" />
                                    컨펌
                                  </>
                                )}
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
      visibleSelectedProposals.length === 0 &&
      counts.confirmed > 0 ? (
        <div className="cm-step-bottom-cta">
          <span>
            <strong>{counts.confirmed}건</strong>의 성과 문장이 컨펌되었습니다.
            최종 결과물 화면에서 문서 형태로 다듬고 바로 내보내세요.
          </span>
          <Button
            type="button"
            variant="primary"
            disabled={actionBusy}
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
          selectedCount={visibleSelectedProposals.length}
          eligibleConfirmCount={eligibleConfirmSelectedCount}
          unsupportedSelectedCount={nonConfirmableSelectedCount}
          onBulkConfirm={requestBulkConfirm}
          onBulkRegenerate={
            onBulkRegenerate
              ? () =>
                  onBulkRegenerate(visibleSelectedProposals.map((p) => p.id))
              : undefined
          }
          bulkRegenerating={bulkRegenerating}
          bulkRegeneratingLabel={bulkRegeneratingLabel}
          activeBulkAction={
            pendingMutation?.kind === "proposals:confirm" &&
            !pendingMutation.targetId
              ? {
                  kind: "confirm",
                  label: pendingMutation.label,
                  completed: pendingMutation.completed,
                  total: pendingMutation.total,
                }
              : pendingMutation?.kind === "proposals:exclude" &&
                  !pendingMutation.targetId
                ? {
                    kind: "exclude",
                    label: pendingMutation.label,
                    completed: pendingMutation.completed,
                    total: pendingMutation.total,
                  }
                : null
          }
          onBulkExclude={onBulkExclude}
          onClearSelection={onClearSelection}
          busy={busy}
        />
      ) : null}

      {/* CLAIM-09: Explicit acknowledgment before approving USER_CONFIRMED / MIXED claims */}
      <Dialog
        open={pendingUserConfirmedAck !== null}
        onOpenChange={(open) => {
          if (!open) setPendingUserConfirmedAck(null);
        }}
      >
        <DialogContent data-testid="user-confirmed-ack-modal">
          <DialogHeader>
            <DialogTitle>
              <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
              사용자 확인(USER_CONFIRMED) 근거 포함 승인 확인
            </DialogTitle>
            <DialogDescription>
              선택한 항목 중{" "}
              {pendingUserConfirmedAck?.kind === "bulk"
                ? `${pendingUserConfirmedAck.count}건`
                : "1건"}
              은 원문 코드 직접 일치(SOURCE_VERIFIED)가 아닌 사용자 확인 사실 또는
              메타데이터 기반 문장입니다. 내보내기 시 <code>ALLOW_USER_CONFIRMED</code>{" "}
              정책이 적용되며, 원문 직접 근거 없이 사용자 확인 사실이 포함됨을
              인지하고 승인합니다.
            </DialogDescription>
          </DialogHeader>
          {pendingUserConfirmedAck && pendingUserConfirmedAck.titles.length > 0 ? (
            <ul className="cm-event-detail-list">
              {pendingUserConfirmedAck.titles.map((t, idx) => (
                <li key={`${t}_${idx}`}>{t}</li>
              ))}
            </ul>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                취소
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={() => {
                const pending = pendingUserConfirmedAck;
                setPendingUserConfirmedAck(null);
                if (!pending) return;
                if (pending.kind === "single") {
                  onConfirmProposal(pending.proposalId);
                } else {
                  onBulkConfirm();
                }
              }}
              data-testid="confirm-user-confirmed-ack-btn"
            >
              인지하고 승인
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
