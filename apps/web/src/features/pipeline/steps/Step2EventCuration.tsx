"use client";

import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  GitCommit,
  GitMerge,
  GitPullRequest,
  Layers,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  Sparkles,
  Split,
  Unlink,
} from "lucide-react";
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
import type {
  ReviewFlagCode,
  SplitPartitionInput,
  WorkEventDetailResponse,
  WorkEventSummaryItem,
} from "@/domain/event-review-models";
import type {
  LlmConnectionConfig,
  PipelineStepId,
} from "../types";

export interface Step2EventCurationProps {
  workEvents: WorkEventSummaryItem[];
  selectedEventIds: string[];
  currentStep: PipelineStepId;
  llm: LlmConnectionConfig;
  mode: "demo" | "hosted" | "live";
  busy: boolean;
  onToggleSelect: (eventId: string) => void;
  onSelectAll: (eventIds: string[]) => void;
  onClearSelection: () => void;
  onConfirmEvents: (events: WorkEventSummaryItem[]) => Promise<void>;
  onExcludeEvents: (events: WorkEventSummaryItem[]) => Promise<void>;
  onEditEvent: (input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }) => Promise<void>;
  onMergeEvents: (input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
  }) => Promise<boolean>;
  onDissolveEvent: (event: WorkEventSummaryItem) => Promise<void>;
  onSplitEvent: (input: {
    event: WorkEventSummaryItem;
    partitions: SplitPartitionInput[];
    reason?: string;
  }) => Promise<boolean>;
  onLoadEventDetail: (
    eventId: string
  ) => Promise<{ ok: boolean; detail?: WorkEventDetailResponse; error?: string }>;
  onRefreshEvents: () => Promise<void>;
  onProceedToClaimGeneration: (confirmedEvents: WorkEventSummaryItem[]) => Promise<void>;
  onOpenLlmSettings: () => void;
  onRequestRerunFromStep2: () => void;
  onReturnToCurrentStep: () => void;
}

type EventFilter =
  | "all"
  | "candidate"
  | "confirmed"
  | "composite"
  | "direct"
  | "excluded";

const REVIEW_FLAG_LABELS: Record<ReviewFlagCode, string> = {
  AMBIGUOUS_AUTHOR_IDENTITY: "작성자 신원 확인 필요",
  DIRECT_COMMIT_ASSOCIATION_CONFIRMATION_NEEDED: "PR 미연결 직접 커밋 확인 필요",
  GENERIC_TITLE_OR_SUMMARY: "제목·요약이 일반적임",
  MIXED_PURPOSE_SIGNALS: "복합 목적 신호 — 분할 검토",
  MULTIPLE_LINKED_ISSUES: "다중 이슈 참조",
  PARTIAL_SOURCE_SKIPPED: "일부 대형/바이너리 근거 생략",
  REVIEW_REQUIRED_MULTI_PARENT: "다중 부모 병합 커밋 확인",
};

function formatPeriodShort(start?: string | null, end?: string | null): string {
  const fmt = (iso?: string | null) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  };
  const s = fmt(start);
  const e = fmt(end);
  if (s && e && s !== e) return `${s} — ${e}`;
  return e || s || "최근 12개월";
}

export function Step2EventCuration({
  workEvents,
  selectedEventIds,
  currentStep,
  llm,
  mode,
  busy,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onConfirmEvents,
  onExcludeEvents,
  onEditEvent,
  onMergeEvents,
  onDissolveEvent,
  onSplitEvent,
  onLoadEventDetail,
  onRefreshEvents,
  onProceedToClaimGeneration,
  onOpenLlmSettings,
  onRequestRerunFromStep2,
  onReturnToCurrentStep,
}: Step2EventCurationProps) {
  const [filter, setFilter] = useState<EventFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editProblem, setEditProblem] = useState("");
  const [editAction, setEditAction] = useState("");
  const [editOutcome, setEditOutcome] = useState("");

  // Detail drill-down cache
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<
    Record<string, WorkEventDetailResponse>
  >({});
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);

  // Merge (USER_COMPOSITE) Modal state
  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [mergeTitle, setMergeTitle] = useState("");
  const [mergeReason, setMergeReason] = useState("");
  const [mergeSubmitting, setMergeSubmitting] = useState(false);

  // Split Modal state
  const [splitTarget, setSplitTarget] = useState<WorkEventSummaryItem | null>(
    null
  );
  const [splitDetail, setSplitDetail] =
    useState<WorkEventDetailResponse | null>(null);
  const [splitLoading, setSplitLoading] = useState(false);
  const [splitTitleA, setSplitTitleA] = useState("");
  const [splitTitleB, setSplitTitleB] = useState("");
  const [splitAssignB, setSplitAssignB] = useState<Record<string, boolean>>({});
  const [splitSubmitting, setSplitSubmitting] = useState(false);
  const [splitError, setSplitError] = useState<string | null>(null);

  // Dissolve confirmation dialog
  const [dissolveTarget, setDissolveTarget] =
    useState<WorkEventSummaryItem | null>(null);

  const isInspectingCompleted = currentStep > 2;

  const counts = useMemo(() => {
    const candidate = workEvents.filter(
      (e) => e.status === "CANDIDATE" || e.status === "STALE"
    ).length;
    const confirmed = workEvents.filter((e) => e.status === "CONFIRMED").length;
    const excluded = workEvents.filter((e) => e.status === "REJECTED").length;
    const composite = workEvents.filter(
      (e) => e.anchor_mode === "USER_COMPOSITE" && e.status !== "REJECTED"
    ).length;
    const direct = workEvents.filter(
      (e) => e.anchor_mode === "DIRECT_COMMIT" && e.status !== "REJECTED"
    ).length;
    return {
      all: workEvents.length,
      candidate,
      confirmed,
      excluded,
      composite,
      direct,
    };
  }, [workEvents]);

  const visibleEvents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return workEvents.filter((e) => {
      if (filter === "candidate" && e.status !== "CANDIDATE" && e.status !== "STALE") {
        return false;
      }
      if (filter === "confirmed" && e.status !== "CONFIRMED") return false;
      if (filter === "excluded" && e.status !== "REJECTED") return false;
      if (filter === "composite" && e.anchor_mode !== "USER_COMPOSITE") return false;
      if (filter === "direct" && e.anchor_mode !== "DIRECT_COMMIT") return false;
      if (q) {
        const hay = `${e.title} ${e.activity_summary?.summary_line ?? ""} ${
          e.activity_summary?.pr_number ? `pr #${e.activity_summary.pr_number}` : ""
        }`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [workEvents, filter, searchQuery]);

  const selectedSet = useMemo(
    () => new Set(selectedEventIds),
    [selectedEventIds]
  );

  const selectedEvents = useMemo(
    () => workEvents.filter((e) => selectedSet.has(e.event_id)),
    [workEvents, selectedSet]
  );

  const mergeEligibility = useMemo(() => {
    if (selectedEvents.length < 2) {
      return {
        canMerge: false,
        reason: "병합하려면 2개 이상의 작업을 선택하세요.",
      };
    }
    if (selectedEvents.some((e) => e.anchor_mode === "USER_COMPOSITE")) {
      return {
        canMerge: false,
        reason: "이미 병합된 작업(USER_COMPOSITE)은 중첩 병합할 수 없습니다.",
      };
    }
    if (
      selectedEvents.some(
        (e) =>
          e.status === "REJECTED" ||
          e.status === "STALE" ||
          e.status === "SUPERSEDED"
      )
    ) {
      return {
        canMerge: false,
        reason: "제외되거나 재검토(STALE) 상태의 작업은 병합할 수 없습니다.",
      };
    }
    return { canMerge: true, reason: null };
  }, [selectedEvents]);

  const selectableVisibleIds = useMemo(
    () =>
      visibleEvents
        .filter((e) => e.status !== "REJECTED" && e.status !== "SUPERSEDED")
        .map((e) => e.event_id),
    [visibleEvents]
  );

  const allVisibleSelected =
    selectableVisibleIds.length > 0 &&
    selectableVisibleIds.every((id) => selectedSet.has(id));

  const confirmedEvents = useMemo(
    () => workEvents.filter((e) => e.status === "CONFIRMED"),
    [workEvents]
  );

  const candidateEvents = useMemo(
    () =>
      workEvents.filter(
        (e) => e.status === "CANDIDATE" || e.status === "STALE"
      ),
    [workEvents]
  );

  const handleToggleExpand = async (ev: WorkEventSummaryItem) => {
    if (expandedId === ev.event_id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(ev.event_id);
    if (!detailCache[ev.event_id]) {
      setLoadingDetailId(ev.event_id);
      const res = await onLoadEventDetail(ev.event_id);
      setLoadingDetailId(null);
      if (res.ok && res.detail) {
        setDetailCache((prev) => ({ ...prev, [ev.event_id]: res.detail! }));
      }
    }
  };

  const openEditForm = (ev: WorkEventSummaryItem) => {
    setEditingId(ev.event_id);
    setEditTitle(ev.title);
    setEditProblem(ev.problem ?? "");
    setEditAction(ev.action ?? "");
    setEditOutcome(ev.outcome ?? "");
  };

  const submitEdit = async (ev: WorkEventSummaryItem) => {
    if (!editTitle.trim()) return;
    await onEditEvent({
      event: ev,
      title: editTitle.trim(),
      problem: editProblem.trim() || null,
      action: editAction.trim() || null,
      outcome: editOutcome.trim() || null,
    });
    setEditingId(null);
  };

  const openMergeModal = () => {
    if (!mergeEligibility.canMerge) return;
    const defaultTitle =
      selectedEvents.length >= 2
        ? `${selectedEvents[0].title.slice(0, 42)} 외 ${selectedEvents.length - 1}건 통합 작업`
        : "통합 작업 단위";
    setMergeTitle(defaultTitle);
    setMergeReason(
      "동일한 기능·릴리스 목표를 달성하기 위한 연속 PR/커밋 작업을 하나의 경력 단위로 묶었습니다."
    );
    setMergeModalOpen(true);
  };

  const confirmMerge = async () => {
    if (!mergeTitle.trim() || !mergeEligibility.canMerge) return;
    setMergeSubmitting(true);
    const ok = await onMergeEvents({
      members: selectedEvents,
      title: mergeTitle.trim(),
      reason: mergeReason.trim() || undefined,
    });
    setMergeSubmitting(false);
    if (ok) {
      setMergeModalOpen(false);
      setMergeTitle("");
      setMergeReason("");
    }
  };

  const openSplitModal = async (ev: WorkEventSummaryItem) => {
    setSplitTarget(ev);
    setSplitDetail(null);
    setSplitError(null);
    setSplitTitleA(`${ev.title} — 파트 1`);
    setSplitTitleB(`${ev.title} — 파트 2`);
    setSplitAssignB({});
    setSplitLoading(true);
    const res = await onLoadEventDetail(ev.event_id);
    setSplitLoading(false);
    if (!res.ok || !res.detail) {
      setSplitError(res.error ?? "상세 근거 목록을 불러오지 못했습니다.");
      return;
    }
    setSplitDetail(res.detail);
    const items = res.detail.evidence_memberships;
    if (items.length >= 2) {
      const half = Math.ceil(items.length / 2);
      const nextAssign: Record<string, boolean> = {};
      items.forEach((m, idx) => {
        nextAssign[m.source_object_id] = idx >= half;
      });
      setSplitAssignB(nextAssign);
    }
  };

  const confirmSplit = async () => {
    if (!splitTarget || !splitDetail) return;
    const uniqueSourceIds = Array.from(
      new Set(splitDetail.evidence_memberships.map((m) => m.source_object_id))
    );
    const groupA = uniqueSourceIds.filter((id) => !splitAssignB[id]);
    const groupB = uniqueSourceIds.filter((id) => Boolean(splitAssignB[id]));

    if (uniqueSourceIds.length < 2) {
      setSplitError(
        "이 작업 단위는 분리 가능한 개별 근거(PR/커밋/리뷰)가 1건뿐이어서 범위 분할할 수 없습니다."
      );
      return;
    }
    if (groupA.length === 0 || groupB.length === 0) {
      setSplitError(
        "분할 파트 A와 파트 B 모두 최소 1개 이상의 근거 항목이 포함되어야 합니다."
      );
      return;
    }
    if (!splitTitleA.trim() || !splitTitleB.trim()) {
      setSplitError("분할될 두 작업의 제목을 모두 입력해 주세요.");
      return;
    }

    setSplitSubmitting(true);
    setSplitError(null);
    const ok = await onSplitEvent({
      event: splitTarget,
      partitions: [
        { title: splitTitleA.trim(), source_object_ids: groupA },
        { title: splitTitleB.trim(), source_object_ids: groupB },
      ],
    });
    setSplitSubmitting(false);
    if (ok) {
      setSplitTarget(null);
      setSplitDetail(null);
    }
  };

  return (
    <section
      className="cm-step-canvas cm-step-canvas--with-bar"
      data-testid="step-2-event-curation"
    >
      {/* Non-destructive Inspection Banner when already progressed past Step 2 */}
      {isInspectingCompleted ? (
        <div
          className="cm-inspect-banner"
          role="status"
          data-testid="step-2-event-inspect-banner"
        >
          <div className="cm-inspect-banner__left">
            <Eye className="ui-icon-sm" aria-hidden="true" />
            <span>
              <strong>이전 단계 결과 보기 (Step 2 완료):</strong> 정리·병합·분할한
              작업 단위 목록을 안전하게 확인하고 있습니다. 작업 구성을 다시 변경하고
              AI 문장을 새로 생성하려면 우측 버튼을 클릭하세요.
            </span>
          </div>
          <div className="cm-inline-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onReturnToCurrentStep}
              data-testid="step-2-event-return-current-btn"
            >
              현재 단계(Step {currentStep})로 돌아가기
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onRequestRerunFromStep2}
              data-testid="step-2-event-rerun-trigger-btn"
            >
              <RotateCcw className="ui-icon-xs" aria-hidden="true" />
              이 단계부터 다시 정리
            </Button>
          </div>
        </div>
      ) : null}

      <header className="cm-step-header cm-step-header--row">
        <div>
          <span className="cm-step-eyebrow">STEP 2 OF 4 · EVENT INBOX &amp; CURATION</span>
          <h1 className="cm-step-title">작업 단위 정리 · 병합 · 분할</h1>
          <p className="cm-step-subtitle">
            AI가 성과 문장을 작성하기 전에 먼저 의미 있는 작업(PR · 직접 커밋)을 고르고,
            관련 작업을 하나로 <strong>병합(USER_COMPOSITE)</strong>하거나 혼합된 PR을{" "}
            <strong>분할(Split)</strong>하세요. 확정한 작업만 AI 분석에 전달되어 요청 한도를
            효율적으로 사용합니다.
          </p>
        </div>

        <div className="cm-step-header__cta">
          <Button
            type="button"
            variant="primary"
            size="md"
            disabled={busy || confirmedEvents.length === 0}
            onClick={() => void onProceedToClaimGeneration(confirmedEvents)}
            data-testid="step-2-generate-claims-btn"
          >
            <Sparkles className="ui-icon-sm" aria-hidden="true" />
            {confirmedEvents.length > 0
              ? `확정된 ${confirmedEvents.length}건으로 AI 성과 문장 생성`
              : "먼저 작업을 1건 이상 확정해 주세요"}
            <ArrowRight className="ui-icon-sm" aria-hidden="true" />
          </Button>
        </div>
      </header>

      {/* Optional LLM reminder in Hosted mode if key not connected yet */}
      {mode === "hosted" && !llm.configured ? (
        <div
          className="cm-callout cm-callout--warning"
          role="status"
          data-testid="step-2-llm-reminder"
        >
          <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
          <div className="cm-callout__body">
            <strong>LLM API 키가 아직 연결되지 않았습니다.</strong> 작업 단위 정리·병합·분할은
            AI 없이도 바로 가능하며, 다음 단계(AI 성과 문장 생성)로 넘어가기 전에 API 키를 연결해 주세요.
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenLlmSettings}
          >
            AI 키 연결
          </Button>
        </div>
      ) : null}

      {/* Filter, Search & Quick Actions Toolbar */}
      <div className="cm-review-toolbar" style={{ flexWrap: "wrap", gap: "0.75rem" }}>
        <div className="cm-review-toolbar__left">
          <label className="cm-select-all-label">
            <input
              type="checkbox"
              checked={allVisibleSelected}
              disabled={busy || selectableVisibleIds.length === 0}
              onChange={(e) => {
                if (e.target.checked) {
                  onSelectAll(selectableVisibleIds);
                } else {
                  onClearSelection();
                }
              }}
              data-testid="event-select-all-checkbox"
            />
            <span>전체 선택 ({selectableVisibleIds.length})</span>
          </label>

          <div className="cm-filter-pills" role="tablist" aria-label="작업 단위 필터">
            {(
              [
                { id: "all", label: `전체 ${counts.all}` },
                { id: "candidate", label: `검토 대기 ${counts.candidate}` },
                { id: "confirmed", label: `확정됨 ${counts.confirmed}` },
                { id: "composite", label: `병합됨 ${counts.composite}` },
                { id: "direct", label: `직접 커밋 ${counts.direct}` },
                { id: "excluded", label: `제외됨 ${counts.excluded}` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filter === tab.id}
                className={`cm-filter-pill ${
                  filter === tab.id ? "cm-filter-pill--active" : ""
                }`}
                onClick={() => setFilter(tab.id)}
                data-testid={`event-filter-${tab.id}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="cm-review-toolbar__right">
          <div className="cm-search-box" style={{ maxWidth: 240 }}>
            <Search className="ui-icon-xs" aria-hidden="true" />
            <input
              type="search"
              className="cm-search-input"
              placeholder="PR 번호·제목 검색..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="event-search-input"
            />
          </div>

          {counts.candidate > 0 ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void onConfirmEvents(candidateEvents)}
              data-testid="event-confirm-all-candidates-btn"
            >
              <CheckCheck className="ui-icon-xs" aria-hidden="true" />
              대기 {counts.candidate}건 모두 확정
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void onRefreshEvents()}
            title="최신 서버 작업 목록 새로고침"
          >
            <RefreshCw className="ui-icon-xs" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Work Event Cards */}
      {visibleEvents.length === 0 ? (
        <Card className="cm-empty-card">
          <CardContent className="cm-empty-card__body">
            <p className="cm-empty-card__title">표시할 작업 단위가 없습니다.</p>
            <p className="cm-empty-card__desc">
              {workEvents.length === 0
                ? "이 저장소에서 최근 12개월 내 적격한 Merged PR 또는 기본 브랜치 직접 커밋을 찾지 못했습니다."
                : "다른 상태 필터를 선택하거나 검색어를 지워 확인해 주세요."}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="cm-proposal-list" data-testid="work-event-list">
          {visibleEvents.map((ev) => {
            const isSelected = selectedSet.has(ev.event_id);
            const isEditing = editingId === ev.event_id;
            const isExpanded = expandedId === ev.event_id;
            const detail = detailCache[ev.event_id] ?? null;
            const isExcluded = ev.status === "REJECTED";
            const isConfirmed = ev.status === "CONFIRMED";
            const isComposite = ev.anchor_mode === "USER_COMPOSITE";
            const isDirect = ev.anchor_mode === "DIRECT_COMMIT";
            const isSegment = ev.anchor_mode === "PR_SEGMENT";

            const anchorLabel = isComposite
              ? ev.composite_summary?.badge_label ||
                `${ev.composite_summary?.member_count ?? 2}개 Event 병합됨`
              : isDirect
                ? `PR 없음 · ${ev.direct_commit_badge?.default_branch ?? "default"} 직접 반영`
                : ev.activity_summary?.pr_number
                  ? isSegment
                    ? `PR #${ev.activity_summary.pr_number} (분할)`
                    : `PR #${ev.activity_summary.pr_number}`
                  : isSegment
                    ? "분할된 작업"
                    : "PR 작업";

            return (
              <Card
                key={ev.event_id}
                className={`cm-proposal-card ${
                  isSelected ? "cm-proposal-card--selected" : ""
                } ${isConfirmed ? "cm-proposal-card--confirmed" : ""} ${
                  isExcluded ? "cm-proposal-card--excluded" : ""
                }`}
                data-testid={`work-event-card-${ev.event_id}`}
                data-event-status={ev.status}
                data-anchor-mode={ev.anchor_mode}
              >
                <CardContent className="cm-proposal-card__body">
                  <div className="cm-proposal-card__select">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      disabled={busy || isExcluded}
                      aria-label={`${ev.title} 선택`}
                      onChange={() => onToggleSelect(ev.event_id)}
                      data-testid={`event-checkbox-${ev.event_id}`}
                    />
                  </div>

                  <div className="cm-proposal-card__main">
                    <div className="cm-proposal-card__top">
                      <div className="cm-proposal-card__badges">
                        <Badge
                          tone={
                            isComposite
                              ? "info"
                              : isDirect
                                ? "warning"
                                : "neutral"
                          }
                          className="mono"
                        >
                          {isComposite ? (
                            <Layers className="ui-icon-xs" aria-hidden="true" />
                          ) : isDirect ? (
                            <GitCommit className="ui-icon-xs" aria-hidden="true" />
                          ) : isSegment ? (
                            <Scissors className="ui-icon-xs" aria-hidden="true" />
                          ) : (
                            <GitPullRequest className="ui-icon-xs" aria-hidden="true" />
                          )}
                          {anchorLabel}
                        </Badge>

                        <Badge
                          tone={
                            isConfirmed
                              ? "success"
                              : isExcluded
                                ? "neutral"
                                : ev.status === "STALE"
                                  ? "danger"
                                  : "info"
                          }
                          data-testid={`event-status-badge-${ev.event_id}`}
                        >
                          {isConfirmed
                            ? "확정됨 (AI 분석 대상)"
                            : isExcluded
                              ? "제외됨 (원본 보존)"
                              : ev.status === "STALE"
                                ? "재검토 필요 (STALE)"
                                : "검토 대기"}
                        </Badge>

                        <Badge tone="neutral">
                          MUST_LINK 근거 {ev.evidence_count}건
                        </Badge>
                        {ev.context_count > 0 ? (
                          <Badge tone="neutral">
                            Context 참조 {ev.context_count}건
                          </Badge>
                        ) : null}
                      </div>

                      <span className="cm-proposal-card__period mono">
                        {formatPeriodShort(ev.occurred_start_at, ev.occurred_end_at)}
                      </span>
                    </div>

                    {isEditing ? (
                      <div className="cm-inline-editor">
                        <label className="cm-field-label">
                          작업 제목
                          <input
                            type="text"
                            className="cm-input"
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                            data-testid={`event-edit-title-${ev.event_id}`}
                          />
                        </label>
                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                            gap: "0.5rem",
                            marginTop: "0.5rem",
                          }}
                        >
                          <label className="cm-field-label">
                            문제(Problem, 선택)
                            <input
                              type="text"
                              className="cm-input"
                              value={editProblem}
                              onChange={(e) => setEditProblem(e.target.value)}
                              placeholder="해결하려던 과제"
                            />
                          </label>
                          <label className="cm-field-label">
                            행동(Action, 선택)
                            <input
                              type="text"
                              className="cm-input"
                              value={editAction}
                              onChange={(e) => setEditAction(e.target.value)}
                              placeholder="수행한 핵심 작업"
                            />
                          </label>
                          <label className="cm-field-label">
                            결과(Outcome, 선택)
                            <input
                              type="text"
                              className="cm-input"
                              value={editOutcome}
                              onChange={(e) => setEditOutcome(e.target.value)}
                              placeholder="관측된 결과"
                            />
                          </label>
                        </div>
                        <div className="cm-inline-editor__footer" style={{ marginTop: "0.5rem" }}>
                          <span className="cm-inline-editor__hint">
                            작업 단위 수정은 새 버전(v{ev.version + 1})으로 기록됩니다.
                          </span>
                          <div className="cm-inline-actions">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setEditingId(null)}
                            >
                              취소
                            </Button>
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              disabled={busy || !editTitle.trim()}
                              onClick={() => void submitEdit(ev)}
                              data-testid={`event-save-edit-${ev.event_id}`}
                            >
                              저장
                            </Button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <>
                        <h3 className="cm-proposal-card__title">{ev.title}</h3>
                        <p className="cm-proposal-card__summary">
                          {ev.activity_summary?.summary_line ??
                            (isComposite
                              ? ev.composite_summary?.merge_reason ??
                                `${ev.composite_summary?.member_count ?? 2}개 작업이 하나의 논리적 Work Event로 통합되었습니다.`
                              : `${anchorLabel} · 확인된 근거 ${ev.evidence_count}건`)}
                        </p>
                      </>
                    )}

                    {/* Notion 7 Review Flags */}
                    {ev.review_flags.length > 0 ? (
                      <div
                        className="cm-atom-list"
                        style={{ marginTop: "0.35rem" }}
                        aria-label="검토 플래그"
                      >
                        {ev.review_flags.map((flag) => (
                          <span
                            key={flag}
                            className="cm-atom-chip cm-atom-chip--USER_CONFIRMED"
                          >
                            <AlertTriangle className="ui-icon-xs" aria-hidden="true" />
                            <span>{REVIEW_FLAG_LABELS[flag] ?? flag}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {/* Expandable Evidence / Context / Composite Members Drill-down */}
                    {isExpanded ? (
                      <div
                        className="cm-event-detail-box"
                        data-testid={`event-detail-panel-${ev.event_id}`}
                      >
                        {loadingDetailId === ev.event_id ? (
                          <div className="cm-inline-actions">
                            <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                            <span>근거·컨텍스트·멤버 상세를 불러오는 중...</span>
                          </div>
                        ) : detail ? (
                          <div className="cm-event-detail-grid">
                            {detail.composite_details ? (
                              <div className="cm-event-detail-section">
                                <h4>
                                  포함된 병합 멤버 ({detail.composite_details.member_count}건 ·
                                  상위 목록에서 중복 집계 제외)
                                </h4>
                                <ul className="cm-event-detail-list">
                                  {detail.composite_details.members.map((m) => (
                                    <li key={m.member_event_id}>
                                      <Badge tone="neutral" className="mono">
                                        {m.anchor_mode}
                                      </Badge>{" "}
                                      <strong>{m.title}</strong>{" "}
                                      <span className="cm-muted">
                                        (이력 보존 · 근거 {m.evidence_count}건)
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            ) : null}

                            <div className="cm-event-detail-section">
                              <h4>
                                MUST_LINK 핵심 근거 ({detail.evidence_memberships.length}건)
                              </h4>
                              {detail.evidence_memberships.length === 0 ? (
                                <p className="cm-muted">연결된 MUST_LINK 항목이 없습니다.</p>
                              ) : (
                                <ul className="cm-event-detail-list">
                                  {detail.evidence_memberships.map((em) => (
                                    <li key={em.membership_id}>
                                      <Badge tone="success" className="mono">
                                        {em.object_type}
                                      </Badge>{" "}
                                      <span>{em.title}</span>
                                      {em.subtitle ? (
                                        <span className="cm-muted"> · {em.subtitle}</span>
                                      ) : null}
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>

                            {detail.context_relations.length > 0 ? (
                              <div className="cm-event-detail-section">
                                <h4>
                                  CONTEXT_ONLY 참고 문맥 ({detail.context_relations.length}건 ·
                                  자동 병합 미포함)
                                </h4>
                                <ul className="cm-event-detail-list">
                                  {detail.context_relations.map((ctx) => (
                                    <li key={ctx.membership_id}>
                                      <Badge tone="neutral" className="mono">
                                        {ctx.object_type}
                                      </Badge>{" "}
                                      <span>{ctx.title}</span>
                                      <span className="cm-muted"> — {ctx.rationale}</span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            ) : null}
                          </div>
                        ) : (
                          <p className="cm-muted">상세 정보를 불러오지 못했습니다.</p>
                        )}
                      </div>
                    ) : null}

                    {/* Card Footer Actions */}
                    <div className="cm-proposal-card__footer">
                      <div className="cm-proposal-card__secondary-actions">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void handleToggleExpand(ev)}
                          data-testid={`event-detail-toggle-${ev.event_id}`}
                        >
                          {isExpanded ? (
                            <ChevronUp className="ui-icon-xs" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="ui-icon-xs" aria-hidden="true" />
                          )}
                          {isComposite
                            ? "포함 멤버 · 근거 보기"
                            : "근거 · 컨텍스트 보기"}
                        </Button>

                        {!isExcluded && !isEditing ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => openEditForm(ev)}
                            data-testid={`event-edit-btn-${ev.event_id}`}
                          >
                            <Pencil className="ui-icon-xs" aria-hidden="true" />
                            편집
                          </Button>
                        ) : null}

                        {!isExcluded && !isComposite ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => void openSplitModal(ev)}
                            data-testid={`event-split-btn-${ev.event_id}`}
                          >
                            <Split className="ui-icon-xs" aria-hidden="true" />
                            분할
                          </Button>
                        ) : null}

                        {!isExcluded && isComposite ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => setDissolveTarget(ev)}
                            data-testid={`event-dissolve-btn-${ev.event_id}`}
                          >
                            <Unlink className="ui-icon-xs" aria-hidden="true" />
                            병합 해제
                          </Button>
                        ) : null}
                      </div>

                      <div className="cm-proposal-card__primary-actions">
                        {!isExcluded ? (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onClick={() => void onExcludeEvents([ev])}
                              data-testid={`event-exclude-btn-${ev.event_id}`}
                              title="검토 목록에서 제외합니다 (원본은 삭제되지 않음)"
                            >
                              <EyeOff className="ui-icon-xs" aria-hidden="true" />
                              제외
                            </Button>

                            {!isConfirmed ? (
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                disabled={busy}
                                onClick={() => void onConfirmEvents([ev])}
                                data-testid={`event-confirm-btn-${ev.event_id}`}
                              >
                                <Check className="ui-icon-xs" aria-hidden="true" />
                                확정
                              </Button>
                            ) : (
                              <Badge tone="success">
                                <Check className="ui-icon-xs" aria-hidden="true" />
                                확정됨
                              </Badge>
                            )}
                          </>
                        ) : (
                          <Badge tone="neutral">제외 상태 (원본 보존)</Badge>
                        )}
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Floating Bulk Action Bar: Bulk Confirm + Merge into USER_COMPOSITE + Exclude */}
      {selectedEventIds.length > 0 ? (
        <div
          className="cm-floating-bar"
          role="region"
          aria-label="선택된 작업 단위 일괄 처리"
          data-testid="event-floating-bulk-bar"
        >
          <div className="cm-floating-bar__info">
            <span className="cm-floating-bar__count">
              {selectedEventIds.length}개 작업 선택됨
            </span>
            {!mergeEligibility.canMerge && selectedEventIds.length >= 2 ? (
              <span className="cm-floating-bar__warning">
                {mergeEligibility.reason}
              </span>
            ) : null}
          </div>

          <div className="cm-floating-bar__actions">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClearSelection}
            >
              선택 해제
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void onExcludeEvents(selectedEvents)}
              data-testid="event-bulk-exclude-btn"
            >
              <EyeOff className="ui-icon-xs" aria-hidden="true" />
              일괄 제외
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy || !mergeEligibility.canMerge}
              onClick={openMergeModal}
              data-testid="event-bulk-merge-btn"
              title={mergeEligibility.reason ?? "선택한 작업을 하나의 USER_COMPOSITE로 병합"}
            >
              <GitMerge className="ui-icon-xs" aria-hidden="true" />
              선택 {selectedEventIds.length}건 병합
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void onConfirmEvents(selectedEvents)}
              data-testid="event-bulk-confirm-btn"
            >
              <CheckCheck className="ui-icon-xs" aria-hidden="true" />
              일괄 확정
            </Button>
          </div>
        </div>
      ) : null}

      {/* Merge (USER_COMPOSITE) Modal — Strictly Server Transaction Authoritative (T-304B) */}
      <Dialog open={mergeModalOpen} onOpenChange={setMergeModalOpen}>
        <DialogContent data-testid="event-merge-modal">
          <DialogHeader>
            <DialogTitle>
              <GitMerge className="ui-icon-sm" aria-hidden="true" />
              선택한 {selectedEvents.length}개 작업을 하나로 병합 (USER_COMPOSITE)
            </DialogTitle>
            <DialogDescription>
              선택한 작업들이 하나의 논리적 Work Event로 통합됩니다. 각 멤버는
              삭제되지 않고 이력(SUPERSEDED)으로 보존되며, 목록·검색·내보내기에서
              중복 집계되지 않습니다.
            </DialogDescription>
          </DialogHeader>

          <div className="cm-modal-stack">
            <div className="cm-callout cm-callout--info">
              <Layers className="ui-icon-sm" aria-hidden="true" />
              <div className="cm-callout__body">
                <strong>병합 영향 안내 (T-304B):</strong> 개별 멤버에 기존
                Fact/Claim이 있더라도 병합본으로 자동 복사되지 않으며, 병합된 전체
                근거 범위에서 새 Fact와 성과 문장을 다시 생성·검증합니다.
              </div>
            </div>

            <div className="cm-event-detail-section">
              <h4>병합될 멤버 ({selectedEvents.length}건)</h4>
              <ul className="cm-event-detail-list">
                {selectedEvents.map((m) => (
                  <li key={m.event_id}>
                    <Badge tone="neutral" className="mono">
                      {m.anchor_mode}
                    </Badge>{" "}
                    {m.title}
                  </li>
                ))}
              </ul>
            </div>

            <label className="cm-field-label">
              통합 작업 제목 (필수)
              <input
                type="text"
                className="cm-input"
                value={mergeTitle}
                onChange={(e) => setMergeTitle(e.target.value)}
                placeholder="예: CI/CD 파이프라인 자동화 및 Artifact Registry 용량 최적화"
                data-testid="merge-title-input"
              />
            </label>

            <label className="cm-field-label">
              병합 사유 (감사 이력 기록)
              <input
                type="text"
                className="cm-input"
                value={mergeReason}
                onChange={(e) => setMergeReason(e.target.value)}
                data-testid="merge-reason-input"
              />
            </label>
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={mergeSubmitting}>
                취소
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="primary"
              disabled={mergeSubmitting || !mergeTitle.trim()}
              onClick={() => void confirmMerge()}
              data-testid="confirm-merge-btn"
            >
              {mergeSubmitting ? (
                <>
                  <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                  서버 트랜잭션 처리 중...
                </>
              ) : (
                "하나의 작업으로 병합"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Split Modal — Scoped Partitioning (PR_SEGMENT / DIRECT_COMMIT) */}
      <Dialog
        open={splitTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSplitTarget(null);
            setSplitDetail(null);
          }
        }}
      >
        <DialogContent data-testid="event-split-modal">
          <DialogHeader>
            <DialogTitle>
              <Split className="ui-icon-sm" aria-hidden="true" />
              작업 범위 분할 (Split)
            </DialogTitle>
            <DialogDescription>
              하나의 PR/커밋에 독립적인 목적이 섞여 있을 때, 포함된 근거(MUST_LINK)를
              2개의 명확한 범위로 분리합니다. 원본은 SUPERSEDED 이력으로 보존됩니다.
            </DialogDescription>
          </DialogHeader>

          <div className="cm-modal-stack">
            {splitLoading ? (
              <div className="cm-inline-actions">
                <Loader2 className="ui-icon-sm cm-spin" aria-hidden="true" />
                <span>분할 가능한 근거 목록을 불러오는 중...</span>
              </div>
            ) : splitError ? (
              <div className="cm-callout cm-callout--warning">
                <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                <span>{splitError}</span>
              </div>
            ) : splitDetail ? (
              <>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "0.75rem",
                  }}
                >
                  <label className="cm-field-label">
                    분할 작업 A 제목
                    <input
                      type="text"
                      className="cm-input"
                      value={splitTitleA}
                      onChange={(e) => setSplitTitleA(e.target.value)}
                      data-testid="split-title-a-input"
                    />
                  </label>
                  <label className="cm-field-label">
                    분할 작업 B 제목
                    <input
                      type="text"
                      className="cm-input"
                      value={splitTitleB}
                      onChange={(e) => setSplitTitleB(e.target.value)}
                      data-testid="split-title-b-input"
                    />
                  </label>
                </div>

                <div className="cm-event-detail-section">
                  <h4>
                    근거 항목 배정 (체크하면 파트 B, 미체크는 파트 A에 배정)
                  </h4>
                  {splitDetail.evidence_memberships.length < 2 ? (
                    <p className="cm-muted">
                      분할 가능한 개별 근거 항목이 2건 미만({splitDetail.evidence_memberships.length}건)이어서
                      분할할 수 없습니다.
                    </p>
                  ) : (
                    <ul className="cm-event-detail-list">
                      {Array.from(
                        new Map(
                          splitDetail.evidence_memberships.map((m) => [
                            m.source_object_id,
                            m,
                          ])
                        ).values()
                      ).map((em) => (
                        <li key={em.source_object_id}>
                          <label className="cm-select-all-label">
                            <input
                              type="checkbox"
                              checked={Boolean(splitAssignB[em.source_object_id])}
                              onChange={(e) =>
                                setSplitAssignB((prev) => ({
                                  ...prev,
                                  [em.source_object_id]: e.target.checked,
                                }))
                              }
                            />
                            <Badge
                              tone={
                                splitAssignB[em.source_object_id]
                                  ? "info"
                                  : "neutral"
                              }
                            >
                              {splitAssignB[em.source_object_id] ? "파트 B" : "파트 A"}
                            </Badge>
                            <span>
                              [{em.object_type}] {em.title}
                            </span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            ) : null}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={splitSubmitting}>
                취소
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="primary"
              disabled={
                splitSubmitting ||
                splitLoading ||
                !splitDetail ||
                splitDetail.evidence_memberships.length < 2
              }
              onClick={() => void confirmSplit()}
              data-testid="confirm-split-btn"
            >
              {splitSubmitting ? "분할 처리 중..." : "2개 작업으로 분할"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dissolve Confirmation Dialog */}
      <Dialog
        open={dissolveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDissolveTarget(null);
        }}
      >
        <DialogContent data-testid="event-dissolve-modal">
          <DialogHeader>
            <DialogTitle>
              <Unlink className="ui-icon-sm" aria-hidden="true" />
              병합된 작업을 해제하시겠습니까? (Dissolve)
            </DialogTitle>
            <DialogDescription>
              <strong>{dissolveTarget?.title}</strong> 병합본은 SUPERSEDED 이력으로
              보존되고, 원래 포함된 멤버 작업들이 개별 작업으로 복원됩니다. 병합본에서
              생성된 기존 Fact/Claim은 STALE 상태로 전환됩니다.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                취소
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              disabled={busy}
              onClick={async () => {
                if (!dissolveTarget) return;
                const target = dissolveTarget;
                setDissolveTarget(null);
                await onDissolveEvent(target);
              }}
              data-testid="confirm-dissolve-btn"
            >
              병합 해제 실행
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
