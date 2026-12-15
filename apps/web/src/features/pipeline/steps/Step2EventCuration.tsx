"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Eye,
  EyeOff,
  FileSearch,
  GitCommit,
  GitMerge,
  GitPullRequest,
  Layers,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  Sparkles,
  Split,
  Unlink,
  X,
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
  CannotLinkConflictItem,
  ReviewFlagCode,
  SplitPartitionInput,
  WorkEventDetailResponse,
  WorkEventSummaryItem,
} from "@/domain/event-review-models";
import { sanitizeGithubActivityUrl } from "@/domain/event-review-presenter";
import type {
  LlmConnectionConfig,
  PendingMutationState,
  PipelineStepId,
} from "../types";

export interface Step2EventCurationProps {
  workEvents: WorkEventSummaryItem[];
  selectedEventIds: string[];
  currentStep: PipelineStepId;
  llm: LlmConnectionConfig;
  mode: "demo" | "hosted" | "live";
  busy: boolean;
  pendingMutation?: PendingMutationState | null;
  onToggleSelect: (eventId: string) => void;
  onSelectAll: (eventIds: string[]) => void;
  onClearSelection: () => void;
  onConfirmEvents: (
    events: WorkEventSummaryItem[],
    options?: { confirmAll?: boolean }
  ) => Promise<void>;
  onExcludeEvents: (events: WorkEventSummaryItem[]) => Promise<void>;
  onRestoreEvents: (events: WorkEventSummaryItem[]) => Promise<void>;
  onEditEvent: (input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }) => Promise<{ ok: boolean; detail?: WorkEventDetailResponse; error?: string } | void>;
  onMergeEvents: (input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
    revokeCannotLinkConstraintIds?: string[];
  }) => Promise<{
    ok: boolean;
    error?: string;
    cannotLinkConflicts?: CannotLinkConflictItem[];
  }>;
  onDissolveEvent: (
    event: WorkEventSummaryItem
  ) => Promise<{ ok: boolean; error?: string } | void>;
  onSplitEvent: (input: {
    event: WorkEventSummaryItem;
    partitions: SplitPartitionInput[];
    reason?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onUnsplitEvent?: (
    event: WorkEventSummaryItem
  ) => Promise<{ ok: boolean; error?: string } | void>;
  onLoadEventDetail: (
    eventId: string
  ) => Promise<{ ok: boolean; detail?: WorkEventDetailResponse; error?: string }>;
  onOpenEventEvidence?: (input: {
    contentUnitId: string;
    contentUnitIds?: string[];
    title: string;
    anchorRef?: string | null;
    sourceUrl?: string | null;
  }) => void;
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

const RATIONALE_CODE_LABELS: Record<string, string> = {
  PR_ANCHOR: "대표 PR",
  DIRECT_COMMIT_ANCHOR: "대표 직접 커밋",
  MATCHED_PR_COMMIT: "포함된 커밋",
  MATCHED_PR_REVIEW: "PR 리뷰",
  MATCHED_PR_COMMENT: "PR 코멘트",
  PRIMARY_ANCHOR: "대표 근거",
  PR_COMMIT: "포함된 커밋",
  PR_REVIEW: "PR 리뷰",
  PR_COMMENT: "PR 코멘트",
  ISSUE_REFERENCE: "참조 이슈",
  CONTEXT_ONLY: "참고 문맥",
};

function formatEvidenceSubtitle(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return RATIONALE_CODE_LABELS[trimmed] ?? trimmed;
}

function formatEvidenceItemLabel(em: {
  object_type: string;
  provider_object_id: string;
  title: string;
  is_merge_commit?: boolean;
}): string {
  const rawType = (em.object_type || "").toUpperCase();
  const pid = (em.provider_object_id || "").trim();
  const title = (em.title || "").trim();
  const isRawGenerated =
    !title ||
    title === `${rawType} ${pid}` ||
    title.toUpperCase() === `${rawType} ${pid.toUpperCase()}` ||
    (rawType === "PULL_REQUEST" && title.toUpperCase() === `PR ${pid.toUpperCase()}`);

  if (rawType === "PULL_REQUEST" || rawType === "PR") {
    return isRawGenerated ? `PR #${pid || "?"}` : `PR #${pid} · ${title}`;
  }
  if (rawType === "COMMIT") {
    const shortSha = pid.length > 10 ? pid.slice(0, 7) : pid;
    if (em.is_merge_commit) {
      return isRawGenerated ? `Merge ${shortSha}` : `Merge ${shortSha} · ${title}`;
    }
    return isRawGenerated ? `Commit ${shortSha}` : `${shortSha} · ${title}`;
  }
  return isRawGenerated ? `${rawType} ${pid}` : `[${rawType}] ${title}`;
}

function parseCommaOrLinePaths(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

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
  pendingMutation = null,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onConfirmEvents,
  onExcludeEvents,
  onRestoreEvents,
  onEditEvent,
  onMergeEvents,
  onDissolveEvent,
  onSplitEvent,
  onUnsplitEvent,
  onLoadEventDetail,
  onOpenEventEvidence,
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
  const [editError, setEditError] = useState<string | null>(null);

  // Detail drill-down cache (version-verified)
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<
    Record<string, WorkEventDetailResponse>
  >({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const detailReqIdRef = useRef(0);
  const splitReqIdRef = useRef(0);

  // Merge (USER_COMPOSITE) Modal state
  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [mergeTitle, setMergeTitle] = useState("");
  const [mergeReason, setMergeReason] = useState("");
  const [mergeSubmitting, setMergeSubmitting] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [mergeCannotLinkConflicts, setMergeCannotLinkConflicts] = useState<
    CannotLinkConflictItem[]
  >([]);

  // Split Modal state (tracks live event_id so concurrent version updates never leave a stale snapshot)
  const [splitTargetId, setSplitTargetId] = useState<string | null>(null);
  const splitTarget = useMemo(
    () =>
      splitTargetId
        ? workEvents.find((e) => e.event_id === splitTargetId) ?? null
        : null,
    [splitTargetId, workEvents]
  );
  const [splitDetail, setSplitDetail] =
    useState<WorkEventDetailResponse | null>(null);
  const [splitLoading, setSplitLoading] = useState(false);
  const [splitParts, setSplitParts] = useState<
    Array<{ title: string; paths: string }>
  >([
    { title: "", paths: "" },
    { title: "", paths: "" },
  ]);
  const [splitAssignPart, setSplitAssignPart] = useState<Record<string, number>>({});
  const [splitSubmitting, setSplitSubmitting] = useState(false);
  const [splitError, setSplitError] = useState<string | null>(null);

  // Unsplit confirmation dialog (restore original parent WorkEvent from split segments)
  const [unsplitTarget, setUnsplitTarget] =
    useState<WorkEventSummaryItem | null>(null);
  const [unsplitSubmitting, setUnsplitSubmitting] = useState(false);
  const [unsplitError, setUnsplitError] = useState<string | null>(null);

  // Dissolve confirmation dialog (non-optimistic server-authoritative close)
  const [dissolveTarget, setDissolveTarget] =
    useState<WorkEventSummaryItem | null>(null);
  const [dissolveSubmitting, setDissolveSubmitting] = useState(false);
  const [dissolveError, setDissolveError] = useState<string | null>(null);

  const isInspectingCompleted = currentStep > 2;

  const loadEventDetail = useCallback(
    async (ev: WorkEventSummaryItem) => {
      const reqId = ++detailReqIdRef.current;
      setLoadingDetailId(ev.event_id);
      setDetailErrors((prev) => {
        if (!prev[ev.event_id]) return prev;
        const next = { ...prev };
        delete next[ev.event_id];
        return next;
      });
      try {
        const res = await onLoadEventDetail(ev.event_id);
        if (detailReqIdRef.current !== reqId) return;
        if (res.ok && res.detail) {
          setDetailCache((prev) => ({ ...prev, [ev.event_id]: res.detail! }));
        } else {
          setDetailErrors((prev) => ({
            ...prev,
            [ev.event_id]: res.error ?? "상세 정보를 불러오지 못했습니다.",
          }));
        }
      } catch (err) {
        if (detailReqIdRef.current !== reqId) return;
        setDetailErrors((prev) => ({
          ...prev,
          [ev.event_id]:
            err instanceof Error
              ? err.message
              : "상세 정보를 불러오지 못했습니다.",
        }));
      } finally {
        if (detailReqIdRef.current === reqId) {
          setLoadingDetailId(null);
        }
      }
    },
    [onLoadEventDetail]
  );

  // Keep expandedId, editingId, splitTargetId, and detailCache coherent when workEvents change (edit/split/merge/dissolve/exclude)
  useEffect(() => {
    const byId = new Map(workEvents.map((e) => [e.event_id, e]));
    if (expandedId && !byId.has(expandedId)) {
      setExpandedId(null);
    }
    if (editingId) {
      const target = byId.get(editingId);
      if (!target || target.status === "REJECTED" || target.status === "SUPERSEDED") {
        setEditingId(null);
        setEditError(null);
      }
    }
    if (splitTargetId && !splitSubmitting && !byId.has(splitTargetId)) {
      setSplitTargetId(null);
      setSplitDetail(null);
      setSplitError(null);
    }
    setDetailCache((prev) => {
      let changed = false;
      const next: Record<string, WorkEventDetailResponse> = {};
      for (const [id, detail] of Object.entries(prev)) {
        const cur = byId.get(id);
        if (cur && cur.version === detail.version) {
          next[id] = detail;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [workEvents, expandedId, editingId, splitTargetId, splitSubmitting]);

  // Auto-refetch expanded event detail after its version bumps (e.g. inline edit while expanded)
  useEffect(() => {
    if (!expandedId) return;
    const ev = workEvents.find((e) => e.event_id === expandedId);
    if (!ev) return;
    const cached = detailCache[expandedId];
    if (cached && cached.version === ev.version) return;
    if (loadingDetailId === expandedId || detailErrors[expandedId]) return;
    void loadEventDetail(ev);
  }, [
    expandedId,
    workEvents,
    detailCache,
    loadingDetailId,
    detailErrors,
    loadEventDetail,
  ]);

  const counts = useMemo(() => {
    const activeEvents = workEvents.filter(
      (e) => e.status !== "REJECTED" && e.status !== "SUPERSEDED"
    );
    const candidate = activeEvents.filter(
      (e) => e.status === "CANDIDATE" || e.status === "STALE"
    ).length;
    const confirmed = activeEvents.filter((e) => e.status === "CONFIRMED").length;
    const excluded = workEvents.filter((e) => e.status === "REJECTED").length;
    const composite = activeEvents.filter(
      (e) => e.anchor_mode === "USER_COMPOSITE"
    ).length;
    const direct = activeEvents.filter(
      (e) => e.anchor_mode === "DIRECT_COMMIT"
    ).length;
    return {
      all: activeEvents.length,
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
      if (e.status === "SUPERSEDED") return false;
      if (filter === "all" && e.status === "REJECTED") return false;
      if (filter === "candidate" && e.status !== "CANDIDATE" && e.status !== "STALE") {
        return false;
      }
      if (filter === "confirmed" && e.status !== "CONFIRMED") return false;
      if (filter === "excluded" && e.status !== "REJECTED") return false;
      if (filter === "composite" && (e.anchor_mode !== "USER_COMPOSITE" || e.status === "REJECTED")) return false;
      if (filter === "direct" && (e.anchor_mode !== "DIRECT_COMMIT" || e.status === "REJECTED")) return false;
      if (q) {
        const hay = [
          e.title,
          e.problem ?? "",
          e.action ?? "",
          e.outcome ?? "",
          e.activity_summary?.summary_line ?? "",
          e.activity_summary?.pr_number
            ? `pr #${e.activity_summary.pr_number} #${e.activity_summary.pr_number}`
            : "",
          ...(e.activity_summary?.top_paths ?? []),
          ...(e.activity_summary?.labels ?? []),
          ...(e.activity_summary?.file_extensions ?? []),
          ...(e.activity_summary?.commit_subjects ?? []),
          e.direct_commit_badge?.abbreviated_sha ?? "",
          e.direct_commit_badge?.default_branch ?? "",
          e.composite_summary?.merge_reason ?? "",
          e.composite_summary?.badge_label ?? "",
          e.anchor_mode,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [workEvents, filter, searchQuery]);

  const selectedSet = useMemo(
    () => new Set(selectedEventIds),
    [selectedEventIds]
  );

  const visibleIdSet = useMemo(
    () => new Set(visibleEvents.map((e) => e.event_id)),
    [visibleEvents]
  );

  // Scope bulk operations strictly to currently visible selected active items so hidden cross-tab items are never silently mutated
  const selectedEvents = useMemo(
    () =>
      workEvents.filter(
        (e) => selectedSet.has(e.event_id) && visibleIdSet.has(e.event_id)
      ),
    [workEvents, selectedSet, visibleIdSet]
  );

  const confirmableSelectedEvents = useMemo(
    () =>
      selectedEvents.filter(
        (e) =>
          (e.status === "CANDIDATE" || e.status === "STALE") &&
          e.policy_state.status === "ACTIVE"
      ),
    [selectedEvents]
  );

  const excludableSelectedEvents = useMemo(
    () =>
      selectedEvents.filter(
        (e) =>
          e.status !== "REJECTED" &&
          e.status !== "SUPERSEDED" &&
          e.anchor_mode !== "USER_COMPOSITE" &&
          e.policy_state.status === "ACTIVE"
      ),
    [selectedEvents]
  );

  const mergeEligibility = useMemo(() => {
    if (selectedEvents.length < 2) {
      return {
        canMerge: false,
        reason: "병합하려면 2개 이상의 작업을 선택하세요.",
      };
    }
    if (selectedEvents.some((e) => e.policy_state.status !== "ACTIVE")) {
      return {
        canMerge: false,
        reason: "정책 차단 또는 삭제 예정 상태의 작업은 병합할 수 없습니다.",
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

  const restorableSelectedEvents = useMemo(
    () =>
      selectedEvents.filter(
        (e) => e.status === "REJECTED" && e.policy_state.status === "ACTIVE"
      ),
    [selectedEvents]
  );

  const selectableVisibleIds = useMemo(
    () =>
      visibleEvents
        .filter((e) => {
          if (e.status === "SUPERSEDED" || e.policy_state.status !== "ACTIVE") {
            return false;
          }
          if (filter === "excluded") {
            return e.status === "REJECTED";
          }
          return e.status !== "REJECTED";
        })
        .map((e) => e.event_id),
    [visibleEvents, filter]
  );

  const allVisibleSelected =
    selectableVisibleIds.length > 0 &&
    selectableVisibleIds.every((id) => selectedSet.has(id));

  const confirmedEvents = useMemo(
    () =>
      workEvents.filter(
        (e) => e.status === "CONFIRMED" && e.policy_state.status === "ACTIVE"
      ),
    [workEvents]
  );

  // Exclude STALE from 1-click blind bulk confirm; STALE items require explicit review/selection
  const candidateEvents = useMemo(
    () =>
      workEvents.filter(
        (e) => e.status === "CANDIDATE" && e.policy_state.status === "ACTIVE"
      ),
    [workEvents]
  );

  const handleToggleExpand = async (ev: WorkEventSummaryItem) => {
    if (expandedId === ev.event_id) {
      detailReqIdRef.current += 1;
      setExpandedId(null);
      setLoadingDetailId(null);
      return;
    }
    setExpandedId(ev.event_id);
    const cached = detailCache[ev.event_id];
    if (!cached || cached.version !== ev.version) {
      await loadEventDetail(ev);
    }
  };

  const openEditForm = (ev: WorkEventSummaryItem) => {
    setEditingId(ev.event_id);
    setEditTitle(ev.title);
    setEditProblem(ev.problem ?? "");
    setEditAction(ev.action ?? "");
    setEditOutcome(ev.outcome ?? "");
    setEditError(null);
  };

  const submitEdit = async (ev: WorkEventSummaryItem) => {
    if (!editTitle.trim()) return;
    setEditError(null);
    const res = await onEditEvent({
      event: ev,
      title: editTitle.trim(),
      problem: editProblem.trim() || null,
      action: editAction.trim() || null,
      outcome: editOutcome.trim() || null,
    });
    if (res && !res.ok) {
      setEditError(res.error ?? "작업 단위 수정에 실패했습니다.");
      return;
    }
    if (res?.detail) {
      setDetailCache((prev) => ({
        ...prev,
        [ev.event_id]: res.detail!,
      }));
    } else {
      setDetailCache((prev) => {
        const next = { ...prev };
        delete next[ev.event_id];
        return next;
      });
    }
    setEditingId(null);
    setEditError(null);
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
    setMergeError(null);
    setMergeCannotLinkConflicts([]);
    setMergeModalOpen(true);
  };

  const revocableCannotLinkIds = useMemo(() => {
    if (mergeCannotLinkConflicts.length === 0) return [];
    const allRevocable = mergeCannotLinkConflicts.every(
      (c) =>
        c.conflict_kind === "PAIRWISE_EVENT_CANNOT_LINK" &&
        (c.origin === "SPLIT" || c.origin === "USER") &&
        Boolean(c.constraint_id)
    );
    if (!allRevocable) return [];
    return Array.from(
      new Set(
        mergeCannotLinkConflicts
          .map((c) => c.constraint_id)
          .filter((id): id is string => Boolean(id))
      )
    );
  }, [mergeCannotLinkConflicts]);

  const confirmMerge = async (revokeCannotLinkConstraintIds?: string[]) => {
    if (!mergeTitle.trim() || !mergeEligibility.canMerge) return;
    setMergeSubmitting(true);
    setMergeError(null);
    const res = await onMergeEvents({
      members: selectedEvents,
      title: mergeTitle.trim(),
      reason: mergeReason.trim() || undefined,
      revokeCannotLinkConstraintIds,
    });
    setMergeSubmitting(false);
    if (res.ok) {
      setMergeModalOpen(false);
      setMergeTitle("");
      setMergeReason("");
      setMergeError(null);
      setMergeCannotLinkConflicts([]);
    } else {
      setMergeError(res.error ?? "작업 병합에 실패했습니다.");
      setMergeCannotLinkConflicts(res.cannotLinkConflicts ?? []);
    }
  };

  const SPLIT_PART_LETTERS = ["A", "B", "C", "D", "E", "F"] as const;

  const openSplitModal = async (ev: WorkEventSummaryItem) => {
    const reqId = ++splitReqIdRef.current;
    setSplitTargetId(ev.event_id);
    setSplitDetail(null);
    setSplitError(null);
    const suggestedPaths = ev.activity_summary?.top_paths ?? [];
    setSplitParts([
      {
        title: `${ev.title} — 파트 1`,
        paths: suggestedPaths[0] ?? "",
      },
      {
        title: `${ev.title} — 파트 2`,
        paths: suggestedPaths.slice(1).join(", "),
      },
    ]);
    setSplitAssignPart({});
    const assignInitial = (detail: WorkEventDetailResponse) => {
      const uniqueItems = Array.from(
        new Map(
          detail.evidence_memberships.map((m) => [m.source_object_id, m])
        ).values()
      );
      if (uniqueItems.length >= 2) {
        const half = Math.ceil(uniqueItems.length / 2);
        const nextAssign: Record<string, number> = {};
        uniqueItems.forEach((m, idx) => {
          nextAssign[m.source_object_id] = idx >= half ? 1 : 0;
        });
        setSplitAssignPart(nextAssign);
      }
    };
    const cached = detailCache[ev.event_id];
    if (cached && cached.version === ev.version) {
      setSplitDetail(cached);
      assignInitial(cached);
      setSplitLoading(false);
      return;
    }
    setSplitLoading(true);
    try {
      const res = await onLoadEventDetail(ev.event_id);
      if (splitReqIdRef.current !== reqId) return;
      if (!res.ok || !res.detail) {
        setSplitError(res.error ?? "상세 근거 목록을 불러오지 못했습니다.");
        return;
      }
      setSplitDetail(res.detail);
      setDetailCache((prev) => ({ ...prev, [ev.event_id]: res.detail! }));
      assignInitial(res.detail);
    } finally {
      if (splitReqIdRef.current === reqId) {
        setSplitLoading(false);
      }
    }
  };

  const handleAddSplitPart = () => {
    if (!splitTarget || splitParts.length >= SPLIT_PART_LETTERS.length) return;
    const nextIdx = splitParts.length;
    setSplitParts((prev) => [
      ...prev,
      { title: `${splitTarget.title} — 파트 ${nextIdx + 1}`, paths: "" },
    ]);
    // Auto-move 1 evidence item from the fullest part (>=2 items) into the new part for smooth 1-click UX
    setSplitAssignPart((prev) => {
      const idsByPart = new Map<number, string[]>();
      for (const [sid, pIdx] of Object.entries(prev)) {
        const list = idsByPart.get(pIdx) ?? [];
        list.push(sid);
        idsByPart.set(pIdx, list);
      }
      let donorPart = -1;
      let donorCount = 1;
      for (const [pIdx, list] of idsByPart.entries()) {
        if (list.length > donorCount) {
          donorCount = list.length;
          donorPart = pIdx;
        }
      }
      if (donorPart < 0) return prev;
      const donorList = idsByPart.get(donorPart)!;
      const moveSid = donorList[donorList.length - 1];
      return { ...prev, [moveSid]: nextIdx };
    });
    setSplitError(null);
  };

  const handleRemoveSplitPart = (removeIdx: number) => {
    if (splitParts.length <= 2 || removeIdx < 2) return;
    setSplitParts((prev) => prev.filter((_, idx) => idx !== removeIdx));
    setSplitAssignPart((prev) => {
      const next: Record<string, number> = {};
      for (const [sid, pIdx] of Object.entries(prev)) {
        if (pIdx === removeIdx) {
          next[sid] = 0;
        } else if (pIdx > removeIdx) {
          next[sid] = pIdx - 1;
        } else {
          next[sid] = pIdx;
        }
      }
      return next;
    });
    setSplitError(null);
  };

  const confirmSplit = async () => {
    if (!splitTarget || !splitDetail) return;
    if (splitParts.length < 2) {
      setSplitError("최소 2개 이상의 분할 파트가 필요합니다.");
      return;
    }
    for (let i = 0; i < splitParts.length; i += 1) {
      if (!splitParts[i].title.trim()) {
        setSplitError(
          `분할 작업 ${SPLIT_PART_LETTERS[i] ?? i + 1}의 제목을 입력해 주세요.`
        );
        return;
      }
    }

    const uniqueMembers = Array.from(
      new Map(
        splitDetail.evidence_memberships.map((m) => [m.source_object_id, m])
      ).values()
    );
    const uniqueSourceIds = uniqueMembers.map((m) => m.source_object_id);
    const partitions: SplitPartitionInput[] = [];

    if (uniqueSourceIds.length >= 2) {
      for (let pIdx = 0; pIdx < splitParts.length; pIdx += 1) {
        const partMembers = uniqueMembers.filter(
          (m) => (splitAssignPart[m.source_object_id] ?? 0) === pIdx
        );
        const groupIds = partMembers.map((m) => m.source_object_id);
        if (groupIds.length === 0) {
          setSplitError(
            `파트 ${SPLIT_PART_LETTERS[pIdx] ?? pIdx + 1}에 최소 1개 이상의 근거 항목을 배정해 주세요.`
          );
          return;
        }
        const cus = partMembers
          .filter((m) => Boolean(m.content_unit_id))
          .map((m) => m.content_unit_id!);
        partitions.push({
          title: splitParts[pIdx].title.trim(),
          source_object_ids: groupIds,
          ...(cus.length > 0 ? { anchor_scope: { content_unit_ids: cus } } : {}),
        });
      }
    } else {
      const seenPathToPart = new Map<string, number>();
      for (let pIdx = 0; pIdx < splitParts.length; pIdx += 1) {
        const paths = parseCommaOrLinePaths(splitParts[pIdx].paths);
        if (paths.length === 0) {
          setSplitError(
            `개별 커밋/근거가 1건인 작업은 파트 ${SPLIT_PART_LETTERS[pIdx] ?? pIdx + 1}에 겹치지 않는 파일 경로(예: apps/web, apps/api)를 입력해 분할해 주세요.`
          );
          return;
        }
        for (const p of paths) {
          const existingPart = seenPathToPart.get(p);
          if (existingPart !== undefined) {
            setSplitError(
              `파트 ${SPLIT_PART_LETTERS[existingPart] ?? existingPart + 1}과 파트 ${SPLIT_PART_LETTERS[pIdx] ?? pIdx + 1}의 파일 경로가 겹칩니다: ${p}`
            );
            return;
          }
          seenPathToPart.set(p, pIdx);
        }
        partitions.push({
          title: splitParts[pIdx].title.trim(),
          source_object_ids: uniqueSourceIds,
          anchor_scope: { file_paths: paths },
        });
      }
    }

    setSplitSubmitting(true);
    setSplitError(null);
    const res = await onSplitEvent({
      event: splitTarget,
      partitions,
    });
    setSplitSubmitting(false);
    if (res.ok) {
      const closedId = splitTarget.event_id;
      setSplitTargetId(null);
      setSplitDetail(null);
      setSplitError(null);
      setDetailCache((prev) => {
        const next = { ...prev };
        delete next[closedId];
        return next;
      });
    } else {
      setSplitError(res.error ?? "작업 분할에 실패했습니다. 입력 범위를 확인해 주세요.");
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

        {!isInspectingCompleted ? (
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
        ) : null}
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
      <div className="cm-review-toolbar">
        <div className="cm-review-toolbar__left">
          {!isInspectingCompleted ? (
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
          ) : null}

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
                onClick={() => {
                  setFilter(tab.id);
                  onClearSelection();
                }}
                data-testid={`event-filter-${tab.id}`}
              >
                {tab.label}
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
              placeholder="PR 번호·제목 검색..."
              aria-label="작업 단위 검색"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="event-search-input"
            />
          </div>

          {!isInspectingCompleted && candidateEvents.length > 0 ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() =>
                void onConfirmEvents(candidateEvents, { confirmAll: true })
              }
              data-testid="event-confirm-all-candidates-btn"
            >
              {pendingMutation?.kind === "events:confirm-all" ? (
                <>
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  모두 확정 중...
                </>
              ) : (
                <>
                  <CheckCheck className="ui-icon-xs" aria-hidden="true" />
                  대기 {candidateEvents.length}건 모두 확정
                </>
              )}
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setDetailCache({});
              void onRefreshEvents();
            }}
            title="최신 서버 작업 목록 새로고침"
          >
            <RefreshCw
              className={`ui-icon-xs ${
                pendingMutation?.kind === "events:refresh" ? "ui-spin" : ""
              }`}
              aria-hidden="true"
            />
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
            const isSuperseded = ev.status === "SUPERSEDED";
            const isConfirmed = ev.status === "CONFIRMED";
            const isComposite = ev.anchor_mode === "USER_COMPOSITE";
            const isDirect = ev.anchor_mode === "DIRECT_COMMIT";
            const isSegment = ev.anchor_mode === "PR_SEGMENT";
            const isPolicyActive = ev.policy_state.status === "ACTIVE";
            const canMutateCard =
              !isInspectingCompleted && !isSuperseded && isPolicyActive;

            const anchorLabel = isComposite
              ? ev.composite_summary?.badge_label ||
                `${ev.composite_summary?.member_count ?? 2}개 Event 병합됨`
              : isDirect
                ? `PR 없음 · ${ev.direct_commit_badge?.default_branch ?? "default"}${
                    ev.direct_commit_badge?.abbreviated_sha
                      ? `@${ev.direct_commit_badge.abbreviated_sha}`
                      : ""
                  } 직접 반영`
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
                  {!isInspectingCompleted ? (
                    <div className="cm-proposal-card__select">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        disabled={
                          busy ||
                          isSuperseded ||
                          !isPolicyActive ||
                          (isExcluded && filter !== "excluded")
                        }
                        aria-label={`${ev.title} 선택`}
                        onChange={() => onToggleSelect(ev.event_id)}
                        data-testid={`event-checkbox-${ev.event_id}`}
                      />
                    </div>
                  ) : null}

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

                        {!isPolicyActive ? (
                          <Badge tone="danger">
                            {ev.policy_state.status === "DELETION_PENDING"
                              ? "삭제 예정"
                              : "정책 차단됨"}
                          </Badge>
                        ) : null}

                        {isComposite ? (
                          <Badge tone="neutral">
                            병합 멤버 {ev.composite_summary?.member_count ?? 2}건
                          </Badge>
                        ) : (
                          <Badge tone="neutral">
                            MUST_LINK 근거 {ev.evidence_count}건
                          </Badge>
                        )}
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
                        {editError ? (
                          <div
                            className="cm-callout cm-callout--danger"
                            role="alert"
                            style={{ marginTop: "0.5rem" }}
                            data-testid={`event-edit-error-${ev.event_id}`}
                          >
                            <AlertTriangle className="ui-icon-xs" aria-hidden="true" />
                            <span>{editError}</span>
                          </div>
                        ) : null}
                        <div className="cm-inline-editor__footer" style={{ marginTop: "0.5rem" }}>
                          <span className="cm-inline-editor__hint">
                            작업 단위 수정은 새 버전(v{ev.version + 1})으로 기록됩니다.
                            {isConfirmed ? " 수정 시 검토 대기 상태로 재확인이 필요합니다." : ""}
                          </span>
                          <div className="cm-inline-actions">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onClick={() => {
                                setEditingId(null);
                                setEditError(null);
                              }}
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
                              {pendingMutation?.kind === "events:edit" &&
                              pendingMutation.targetId === ev.event_id ? (
                                <>
                                  <Loader2
                                    className="ui-icon-xs ui-spin"
                                    aria-hidden="true"
                                  />
                                  저장 중...
                                </>
                              ) : (
                                "저장"
                              )}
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
                              : [
                                  anchorLabel,
                                  !isDirect &&
                                  typeof ev.activity_summary?.commit_count === "number" &&
                                  ev.activity_summary.commit_count > 0
                                    ? `커밋 ${ev.activity_summary.commit_count}개`
                                    : null,
                                  `확인된 근거 ${ev.evidence_count}건`,
                                ]
                                  .filter(Boolean)
                                  .join(" · "))}
                        </p>
                        {(() => {
                          const previewSubjects = (
                            ev.activity_summary?.commit_subjects ?? []
                          ).filter(
                            (s) =>
                              s.trim() &&
                              !(
                                isDirect &&
                                s.trim().toLowerCase() === ev.title.trim().toLowerCase()
                              )
                          );
                          const totalCommitCount =
                            ev.activity_summary?.commit_count ?? previewSubjects.length;
                          const shownSubjects = previewSubjects.slice(0, 3);
                          const remainingCount = Math.max(
                            0,
                            Math.max(previewSubjects.length, totalCommitCount) -
                              shownSubjects.length
                          );
                          const safeUrl = sanitizeGithubActivityUrl(
                            ev.activity_summary?.html_url
                          );
                          const labels = ev.activity_summary?.labels ?? [];
                          const exts = ev.activity_summary?.file_extensions ?? [];

                          return (
                            <>
                              {shownSubjects.length > 0 ? (
                                <ul
                                  className="cm-event-commit-preview"
                                  aria-label="포함된 커밋 메시지 요약"
                                  data-testid={`event-commit-preview-${ev.event_id}`}
                                >
                                  {shownSubjects.map((subj, sIdx) => (
                                    <li key={`${ev.event_id}-subj-${sIdx}`}>
                                      <GitCommit
                                        className="ui-icon-xs"
                                        aria-hidden="true"
                                      />
                                      <span>{subj}</span>
                                    </li>
                                  ))}
                                  {remainingCount > 0 ? (
                                    <li className="cm-event-commit-preview__more">
                                      +{remainingCount}개 커밋 더 있음 (아래 &lsquo;근거 ·
                                      컨텍스트 보기&rsquo;에서 확인)
                                    </li>
                                  ) : null}
                                </ul>
                              ) : null}

                              {safeUrl || labels.length > 0 || exts.length > 0 ? (
                                <div className="cm-event-meta-strip">
                                  {labels.slice(0, 4).map((lbl) => (
                                    <span key={lbl} className="cm-event-meta-tag">
                                      {lbl}
                                    </span>
                                  ))}
                                  {exts.slice(0, 4).map((ext) => (
                                    <span
                                      key={ext}
                                      className="cm-event-meta-tag mono"
                                    >
                                      {ext}
                                    </span>
                                  ))}
                                  {safeUrl ? (
                                    <a
                                      href={safeUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="cm-event-github-link"
                                      data-testid={`event-github-link-${ev.event_id}`}
                                    >
                                      <ExternalLink
                                        className="ui-icon-xs"
                                        aria-hidden="true"
                                      />
                                      GitHub에서 보기
                                    </a>
                                  ) : null}
                                </div>
                              ) : null}
                            </>
                          );
                        })()}
                        {ev.problem || ev.action || ev.outcome ? (
                          <dl
                            className="cm-event-pao"
                            style={{
                              display: "grid",
                              gap: "0.25rem",
                              margin: "0.45rem 0 0",
                              fontSize: "0.82rem",
                              color: "var(--cm-text-muted)",
                            }}
                            data-testid={`event-pao-${ev.event_id}`}
                          >
                            {ev.problem ? (
                              <div>
                                <strong style={{ color: "var(--cm-text)" }}>문제:</strong>{" "}
                                {ev.problem}
                              </div>
                            ) : null}
                            {ev.action ? (
                              <div>
                                <strong style={{ color: "var(--cm-text)" }}>행동:</strong>{" "}
                                {ev.action}
                              </div>
                            ) : null}
                            {ev.outcome ? (
                              <div>
                                <strong style={{ color: "var(--cm-text)" }}>결과:</strong>{" "}
                                {ev.outcome}
                              </div>
                            ) : null}
                          </dl>
                        ) : null}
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

                            {!detail.composite_details ||
                            detail.evidence_memberships.length > 0 ? (
                              <div className="cm-event-detail-section">
                                {(() => {
                                  const prCommitMembers = detail.evidence_memberships.filter(
                                    (m) => m.object_type === "COMMIT" && !m.is_merge_commit
                                  ).length;
                                  const mergeCommitMembers = detail.evidence_memberships.filter(
                                    (m) => m.object_type === "COMMIT" && Boolean(m.is_merge_commit)
                                  ).length;
                                  const reportedPrCommits =
                                    detail.activity_summary?.commit_count ??
                                    ev.activity_summary?.commit_count ??
                                    null;
                                  let commitBreakdown = "";
                                  if (detail.anchor_mode === "DIRECT_COMMIT") {
                                    if (prCommitMembers > 0) {
                                      commitBreakdown = ` · 직접 커밋 ${prCommitMembers}개`;
                                    }
                                  } else if (mergeCommitMembers > 0) {
                                    const workCount =
                                      reportedPrCommits !== null && reportedPrCommits > 0
                                        ? reportedPrCommits
                                        : prCommitMembers;
                                    commitBreakdown =
                                      workCount > 0
                                        ? ` · PR 커밋 ${workCount}개 + 머지 커밋 ${mergeCommitMembers}개`
                                        : ` · 머지 커밋 ${mergeCommitMembers}개`;
                                  } else if (
                                    reportedPrCommits !== null &&
                                    reportedPrCommits > prCommitMembers &&
                                    prCommitMembers > 0
                                  ) {
                                    commitBreakdown = ` · PR 커밋 ${reportedPrCommits}개 → 스쿼시 병합 커밋 ${prCommitMembers}개`;
                                  } else if (
                                    prCommitMembers > 0 ||
                                    (reportedPrCommits !== null && reportedPrCommits > 0)
                                  ) {
                                    const count =
                                      reportedPrCommits !== null && reportedPrCommits > 0
                                        ? reportedPrCommits
                                        : prCommitMembers;
                                    commitBreakdown = ` · PR 커밋 ${count}개`;
                                  }
                                  return (
                                    <h4 data-testid={`event-evidence-heading-${ev.event_id}`}>
                                      MUST_LINK 핵심 근거 ({detail.evidence_memberships.length}건
                                      {commitBreakdown})
                                    </h4>
                                  );
                                })()}
                                {detail.evidence_memberships.length === 0 ? (
                                  <p className="cm-muted">연결된 MUST_LINK 항목이 없습니다.</p>
                                ) : (
                                  <ul className="cm-event-detail-list">
                                    {detail.evidence_memberships.map((em) => {
                                      const formattedSub = formatEvidenceSubtitle(em.subtitle);
                                      const emUrl = sanitizeGithubActivityUrl(em.html_url);
                                      const badgeLabel = em.is_merge_commit
                                        ? "MERGE"
                                        : em.object_type === "PULL_REQUEST"
                                          ? "PR"
                                          : em.object_type;
                                      return (
                                        <li
                                          key={em.membership_id}
                                          className="cm-event-evidence-row"
                                          data-testid={`event-evidence-item-${em.source_object_id}`}
                                        >
                                          <div className="cm-event-evidence-row__main">
                                            <Badge
                                              tone={em.is_merge_commit ? "neutral" : "success"}
                                              className="mono"
                                            >
                                              {badgeLabel}
                                            </Badge>
                                            <span className="cm-event-evidence-row__title">
                                              {formatEvidenceItemLabel(em)}
                                            </span>
                                            {formattedSub ? (
                                              <span className="cm-muted">
                                                · {formattedSub}
                                              </span>
                                            ) : null}
                                          </div>
                                          <div className="cm-event-evidence-row__actions">
                                            {em.content_unit_id && onOpenEventEvidence ? (
                                              <Button
                                                type="button"
                                                variant="outline"
                                                size="sm"
                                                onClick={() =>
                                                  onOpenEventEvidence({
                                                    contentUnitId: em.content_unit_id!,
                                                    contentUnitIds:
                                                      em.content_unit_ids &&
                                                      em.content_unit_ids.length > 0
                                                        ? em.content_unit_ids
                                                        : [em.content_unit_id!],
                                                    title: formatEvidenceItemLabel(em),
                                                    anchorRef:
                                                      em.top_paths?.[0] ??
                                                      em.file_paths?.[0] ??
                                                      anchorLabel,
                                                    sourceUrl:
                                                      emUrl ??
                                                      sanitizeGithubActivityUrl(
                                                        ev.activity_summary?.html_url
                                                      ),
                                                  })
                                                }
                                                data-testid={`event-evidence-view-raw-${em.source_object_id}`}
                                              >
                                                <FileSearch
                                                  className="ui-icon-xs"
                                                  aria-hidden="true"
                                                />
                                                원문 보기
                                              </Button>
                                            ) : null}
                                            {emUrl ? (
                                              <a
                                                href={emUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="cm-event-github-link"
                                              >
                                                <ExternalLink
                                                  className="ui-icon-xs"
                                                  aria-hidden="true"
                                                />
                                                GitHub
                                              </a>
                                            ) : null}
                                          </div>
                                        </li>
                                      );
                                    })}
                                  </ul>
                                )}
                              </div>
                            ) : null}

                            {detail.context_relations.length > 0 ? (
                              <div className="cm-event-detail-section">
                                <h4>
                                  CONTEXT_ONLY 참고 문맥 ({detail.context_relations.length}건 ·
                                  자동 병합 미포함)
                                </h4>
                                <ul className="cm-event-detail-list">
                                  {detail.context_relations.map((ctx) => {
                                    const ctxUrl = sanitizeGithubActivityUrl(ctx.html_url);
                                    return (
                                      <li
                                        key={ctx.membership_id}
                                        className="cm-event-evidence-row"
                                      >
                                        <div className="cm-event-evidence-row__main">
                                          <Badge tone="neutral" className="mono">
                                            {ctx.object_type}
                                          </Badge>
                                          <span>{ctx.title}</span>
                                          <span className="cm-muted">
                                            — {formatEvidenceSubtitle(ctx.rationale) ?? ctx.rationale}
                                          </span>
                                        </div>
                                        {ctxUrl ? (
                                          <div className="cm-event-evidence-row__actions">
                                            <a
                                              href={ctxUrl}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="cm-event-github-link"
                                            >
                                              <ExternalLink
                                                className="ui-icon-xs"
                                                aria-hidden="true"
                                              />
                                              GitHub
                                            </a>
                                          </div>
                                        ) : null}
                                      </li>
                                    );
                                  })}
                                </ul>
                              </div>
                            ) : null}

                            {detail.downstream_impact.fact_count > 0 ||
                            detail.downstream_impact.claim_count > 0 ||
                            detail.downstream_impact.export_count > 0 ? (
                              <div className="cm-event-detail-section">
                                <h4>하위 영향 범위 (수정·제외·분할 시 재검토 대상)</h4>
                                <p className="cm-muted mono">
                                  Fact {detail.downstream_impact.fact_count}건 · Claim{" "}
                                  {detail.downstream_impact.claim_count}건 · Export{" "}
                                  {detail.downstream_impact.export_count}건
                                </p>
                              </div>
                            ) : null}

                            {detail.cannot_link_constraints.constraints.length > 0 ? (
                              <div className="cm-event-detail-section">
                                <h4>
                                  분리 제약 (CANNOT_LINK {detail.cannot_link_constraints.constraints.length}건)
                                </h4>
                                <p className="cm-muted">
                                  분할 이력으로 인해 재병합 방지 제약이 기록되어 있습니다.
                                </p>
                              </div>
                            ) : null}
                          </div>
                        ) : (
                          <div className="cm-inline-actions">
                            <p className="cm-muted">
                              {detailErrors[ev.event_id] ??
                                "상세 정보를 불러오지 못했습니다."}
                            </p>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void loadEventDetail(ev)}
                              data-testid={`event-detail-retry-${ev.event_id}`}
                            >
                              <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                              다시 불러오기
                            </Button>
                          </div>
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

                        {canMutateCard &&
                        !isExcluded &&
                        !isEditing &&
                        ev.allowed_actions.includes("EDIT") ? (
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

                        {canMutateCard &&
                        !isExcluded &&
                        !isEditing &&
                        !isComposite &&
                        ev.anchor_mode !== "PR_SEGMENT" &&
                        ev.allowed_actions.includes("SPLIT") ? (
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

                        {canMutateCard &&
                        !isExcluded &&
                        !isEditing &&
                        !isComposite &&
                        (isSegment || Boolean(ev.split_parent_event_id)) &&
                        onUnsplitEvent ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => setUnsplitTarget(ev)}
                            data-testid={`event-unsplit-btn-${ev.event_id}`}
                            title="분할된 파트들을 되돌려 원본 작업으로 복원한 뒤 다시 분할할 수 있습니다."
                          >
                            <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                            분할 취소
                          </Button>
                        ) : null}

                        {canMutateCard &&
                        !isExcluded &&
                        !isEditing &&
                        isComposite &&
                        ev.allowed_actions.includes("DISSOLVE") ? (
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
                        {isInspectingCompleted ? null : isExcluded ? (
                          isPolicyActive ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() => void onRestoreEvents([ev])}
                              data-testid={`event-restore-btn-${ev.event_id}`}
                            >
                              {pendingMutation?.kind === "events:restore" &&
                              pendingMutation.targetId === ev.event_id ? (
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
                          ) : null
                        ) : canMutateCard && !isEditing ? (
                          <>
                            {!isComposite && ev.allowed_actions.includes("REJECT") ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy}
                                onClick={() => void onExcludeEvents([ev])}
                                data-testid={`event-exclude-btn-${ev.event_id}`}
                                title="검토 목록에서 제외합니다 (원본은 삭제되지 않음)"
                              >
                                {pendingMutation?.kind === "events:exclude" &&
                                pendingMutation.targetId === ev.event_id ? (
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
                            ) : null}

                            {!isConfirmed ? (
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                disabled={busy}
                                onClick={() => void onConfirmEvents([ev])}
                                data-testid={`event-confirm-btn-${ev.event_id}`}
                              >
                                {pendingMutation?.kind === "events:confirm" &&
                                pendingMutation.targetId === ev.event_id ? (
                                  <>
                                    <Loader2
                                      className="ui-icon-xs ui-spin"
                                      aria-hidden="true"
                                    />
                                    확정 중...
                                  </>
                                ) : (
                                  <>
                                    <Check className="ui-icon-xs" aria-hidden="true" />
                                    확정
                                  </>
                                )}
                              </Button>
                            ) : (
                              <Badge tone="success">
                                <Check className="ui-icon-xs" aria-hidden="true" />
                                확정됨
                              </Badge>
                            )}
                          </>
                        ) : null}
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
      {!isInspectingCompleted && selectedEvents.length > 0 ? (() => {
        const isBulkExcluding =
          pendingMutation?.kind === "events:exclude" && !pendingMutation.targetId;
        const isBulkConfirming =
          pendingMutation?.kind === "events:confirm" && !pendingMutation.targetId;
        const isBulkRestoring =
          pendingMutation?.kind === "events:restore" && !pendingMutation.targetId;
        const activeBulk = isBulkExcluding || isBulkConfirming || isBulkRestoring;
        const bulkProgressSuffix =
          typeof pendingMutation?.completed === "number" &&
          typeof pendingMutation?.total === "number" &&
          pendingMutation.total > 1
            ? ` (${pendingMutation.completed}/${pendingMutation.total})`
            : "";

        return (
          <div
            className="cm-floating-bar"
            role="region"
            aria-label="선택된 작업 단위 일괄 처리"
            data-testid="event-floating-bulk-bar"
          >
            <div className="cm-floating-bar__info">
              <span className="cm-floating-bar__count">
                {activeBulk ? (
                  <span className="cm-inline-actions">
                    <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                    <span>{pendingMutation?.label}</span>
                  </span>
                ) : (
                  `${selectedEvents.length}개 작업 선택됨`
                )}
              </span>
              {!activeBulk && !mergeEligibility.canMerge && selectedEvents.length >= 2 ? (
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
                disabled={busy}
                onClick={onClearSelection}
              >
                선택 해제
              </Button>
              {filter === "excluded" ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busy || restorableSelectedEvents.length === 0}
                  onClick={() => void onRestoreEvents(restorableSelectedEvents)}
                  data-testid="event-bulk-restore-btn"
                >
                  {isBulkRestoring ? (
                    <>
                      <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                      복원 중{bulkProgressSuffix}...
                    </>
                  ) : (
                    <>
                      <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                      일괄 복원 ({restorableSelectedEvents.length})
                    </>
                  )}
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || excludableSelectedEvents.length === 0}
                    onClick={() => void onExcludeEvents(excludableSelectedEvents)}
                    data-testid="event-bulk-exclude-btn"
                    title={
                      excludableSelectedEvents.length === 0
                        ? "병합된 작업(USER_COMPOSITE)은 제외 대신 '병합 해제'를 사용해 주세요."
                        : `선택 항목 중 ${excludableSelectedEvents.length}건을 제외합니다`
                    }
                  >
                    {isBulkExcluding ? (
                      <>
                        <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                        제외 중{bulkProgressSuffix}...
                      </>
                    ) : (
                      <>
                        <EyeOff className="ui-icon-xs" aria-hidden="true" />
                        일괄 제외 ({excludableSelectedEvents.length})
                      </>
                    )}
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
                    선택 {selectedEvents.length}건 병합
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={busy || confirmableSelectedEvents.length === 0}
                    onClick={() => void onConfirmEvents(confirmableSelectedEvents)}
                    data-testid="event-bulk-confirm-btn"
                    title={
                      confirmableSelectedEvents.length === 0
                        ? "선택한 작업은 이미 확정되었습니다."
                        : `선택 항목 중 대기 ${confirmableSelectedEvents.length}건을 확정합니다`
                    }
                  >
                    {isBulkConfirming ? (
                      <>
                        <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                        확정 중{bulkProgressSuffix}...
                      </>
                    ) : (
                      <>
                        <CheckCheck className="ui-icon-xs" aria-hidden="true" />
                        일괄 확정 ({confirmableSelectedEvents.length})
                      </>
                    )}
                  </Button>
                </>
              )}
            </div>
          </div>
        );
      })() : null}

      {/* Merge (USER_COMPOSITE) Modal — Strictly Server Transaction Authoritative (T-304B) */}
      <Dialog
        open={mergeModalOpen}
        onOpenChange={(open) => {
          if (!open && mergeSubmitting) return;
          setMergeModalOpen(open);
        }}
      >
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

            {mergeError ? (
              <div
                className="cm-callout cm-callout--danger"
                role="alert"
                data-testid="merge-modal-error"
              >
                <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                <div className="cm-callout__body">
                  <span>{mergeError}</span>
                  {revocableCannotLinkIds.length > 0 ? (
                    <p style={{ margin: "0.35rem 0 0", fontSize: "0.82rem" }}>
                      이전에 분할(SPLIT)했던 작업을 의도적으로 다시 합치려면 아래{" "}
                      <strong>&apos;분리 제약 해제 후 병합&apos;</strong> 버튼을
                      클릭해 주세요. (제약 해제 이력이 감사 로그에 기록됩니다.)
                    </p>
                  ) : mergeCannotLinkConflicts.length > 0 ? (
                    <p style={{ margin: "0.35rem 0 0", fontSize: "0.82rem" }}>
                      정책(POLICY) 또는 원문 소스 수준의 분리 제약은 해제할 수
                      없습니다.
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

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
            {revocableCannotLinkIds.length > 0 ? (
              <Button
                type="button"
                variant="primary"
                disabled={
                  mergeSubmitting || !mergeTitle.trim() || !mergeEligibility.canMerge
                }
                onClick={() => void confirmMerge(revocableCannotLinkIds)}
                data-testid="confirm-merge-override-cannot-link-btn"
              >
                {mergeSubmitting ? (
                  <>
                    <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                    분리 제약 해제 및 병합 중...
                  </>
                ) : (
                  <>
                    <GitMerge className="ui-icon-xs" aria-hidden="true" />
                    분리 제약 해제 후 병합
                  </>
                )}
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                disabled={
                  mergeSubmitting || !mergeTitle.trim() || !mergeEligibility.canMerge
                }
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
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Split Modal — Scoped Partitioning (PR_SEGMENT / DIRECT_COMMIT) */}
      <Dialog
        open={splitTarget !== null}
        onOpenChange={(open) => {
          if (!open && splitSubmitting) return;
          if (!open) {
            splitReqIdRef.current += 1;
            setSplitTargetId(null);
            setSplitDetail(null);
            setSplitError(null);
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
              2개 이상의 명확한 범위로 분리합니다. 원본은 SUPERSEDED 이력으로 보존되며,
              필요 시 언제든 &apos;분할 취소&apos;로 되돌려 다시 분할할 수 있습니다.
            </DialogDescription>
          </DialogHeader>

          <div className="cm-modal-stack">
            {splitError ? (
              <div
                className="cm-callout cm-callout--danger"
                role="alert"
                data-testid="split-modal-error"
              >
                <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                <span>{splitError}</span>
              </div>
            ) : null}

            {splitLoading ? (
              <div className="cm-inline-actions">
                <Loader2 className="ui-icon-sm cm-spin" aria-hidden="true" />
                <span>분할 가능한 근거 목록을 불러오는 중...</span>
              </div>
            ) : splitDetail ? (() => {
              const uniqueMembers = Array.from(
                new Map(
                  splitDetail.evidence_memberships.map((m) => [
                    m.source_object_id,
                    m,
                  ])
                ).values()
              );
              const isMultiEvidence = uniqueMembers.length >= 2;
              const maxAllowedParts = isMultiEvidence
                ? Math.min(SPLIT_PART_LETTERS.length, uniqueMembers.length)
                : SPLIT_PART_LETTERS.length;

              return (
                <>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "0.5rem",
                    }}
                  >
                    <span className="cm-muted" style={{ fontSize: "0.84rem" }}>
                      분할 파트 ({splitParts.length}개)
                    </span>
                    {splitParts.length < maxAllowedParts ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={splitSubmitting}
                        onClick={handleAddSplitPart}
                        data-testid="split-add-part-btn"
                      >
                        <Plus className="ui-icon-xs" aria-hidden="true" />
                        파트 추가
                      </Button>
                    ) : null}
                  </div>

                  {splitParts.map((part, pIdx) => {
                    const letter = SPLIT_PART_LETTERS[pIdx] ?? String(pIdx + 1);
                    const letterLower = letter.toLowerCase();
                    return (
                      <div
                        key={`split-part-${pIdx}`}
                        style={{
                          display: "grid",
                          gap: "0.35rem",
                          padding: "0.65rem 0.75rem",
                          borderRadius: "var(--radius-md, 8px)",
                          border: "1px solid var(--cm-border)",
                          background: "var(--cm-surface-subtle, rgba(15, 23, 42, 0.02))",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: "0.5rem",
                          }}
                        >
                          <span style={{ fontSize: "0.82rem", fontWeight: 600 }}>
                            분할 작업 {letter} 제목
                          </span>
                          {pIdx >= 2 ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={splitSubmitting}
                              onClick={() => handleRemoveSplitPart(pIdx)}
                              aria-label={`파트 ${letter} 제거`}
                              data-testid={`split-remove-part-${letterLower}-btn`}
                            >
                              <X className="ui-icon-xs" aria-hidden="true" />
                            </Button>
                          ) : null}
                        </div>
                        <input
                          type="text"
                          className="cm-input"
                          value={part.title}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSplitParts((prev) =>
                              prev.map((item, idx) =>
                                idx === pIdx ? { ...item, title: val } : item
                              )
                            );
                          }}
                          aria-label={`분할 작업 ${letter} 제목`}
                          data-testid={`split-title-${letterLower}-input`}
                        />
                        {!isMultiEvidence ? (
                          <label className="cm-field-label" style={{ marginTop: "0.2rem" }}>
                            파트 {letter} 파일 경로 (쉼표로 구분)
                            <input
                              type="text"
                              className="cm-input mono"
                              value={part.paths}
                              onChange={(e) => {
                                const val = e.target.value;
                                setSplitParts((prev) =>
                                  prev.map((item, idx) =>
                                    idx === pIdx ? { ...item, paths: val } : item
                                  )
                                );
                              }}
                              placeholder={pIdx === 0 ? "예: apps/web" : "예: apps/api"}
                              data-testid={`split-paths-${letterLower}-input`}
                            />
                          </label>
                        ) : null}
                      </div>
                    );
                  })}

                  {isMultiEvidence ? (
                    <div className="cm-event-detail-section">
                      <h4>
                        근거 항목 배정 (각 항목이 속할 파트를 선택해 주세요)
                      </h4>
                      <ul className="cm-event-detail-list">
                        {uniqueMembers.map((em) => {
                          const assignedIdx =
                            splitAssignPart[em.source_object_id] ?? 0;
                          return (
                            <li
                              key={em.source_object_id}
                              style={{
                                display: "flex",
                                flexWrap: "wrap",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: "0.5rem",
                              }}
                            >
                              <span
                                className="mono"
                                style={{
                                  flex: "1 1 220px",
                                  fontSize: "0.84rem",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "0.4rem",
                                  flexWrap: "wrap",
                                }}
                              >
                                <Badge
                                  tone={em.is_merge_commit ? "neutral" : "success"}
                                  className="mono"
                                >
                                  {em.is_merge_commit
                                    ? "MERGE"
                                    : em.object_type === "PULL_REQUEST"
                                      ? "PR"
                                      : em.object_type}
                                </Badge>
                                <span>{formatEvidenceItemLabel(em)}</span>
                              </span>
                              <div
                                className="cm-inline-actions"
                                role="group"
                                aria-label={`${formatEvidenceItemLabel(em)} 파트 배정`}
                              >
                                {splitParts.map((_, pIdx) => {
                                  const letter =
                                    SPLIT_PART_LETTERS[pIdx] ?? String(pIdx + 1);
                                  const active = assignedIdx === pIdx;
                                  return (
                                    <button
                                      key={pIdx}
                                      type="button"
                                      className={`cm-filter-pill ${
                                        active ? "cm-filter-pill--active" : ""
                                      }`}
                                      style={{
                                        padding: "0.2rem 0.55rem",
                                        fontSize: "0.76rem",
                                      }}
                                      aria-pressed={active}
                                      onClick={() =>
                                        setSplitAssignPart((prev) => ({
                                          ...prev,
                                          [em.source_object_id]: pIdx,
                                        }))
                                      }
                                    >
                                      파트 {letter}
                                    </button>
                                  );
                                })}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : (
                    <p className="cm-muted" style={{ fontSize: "0.82rem" }}>
                      단일 PR/커밋 근거로 구성된 작업은 각 파트의 대상 파일 경로가
                      겹치지 않게 입력해 분할할 수 있습니다.
                    </p>
                  )}
                </>
              );
            })() : null}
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
              disabled={splitSubmitting || splitLoading || !splitDetail}
              onClick={() => void confirmSplit()}
              data-testid="confirm-split-btn"
            >
              {splitSubmitting ? (
                <>
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  분할 처리 중...
                </>
              ) : (
                `${splitParts.length}개 작업으로 분할`
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Unsplit Confirmation Dialog (Restore Original Split Parent) */}
      <Dialog
        open={unsplitTarget !== null}
        onOpenChange={(open) => {
          if (!open && unsplitSubmitting) return;
          if (!open) {
            setUnsplitTarget(null);
            setUnsplitError(null);
          }
        }}
      >
        <DialogContent data-testid="event-unsplit-modal">
          <DialogHeader>
            <DialogTitle>
              <RotateCcw className="ui-icon-sm" aria-hidden="true" />
              분할을 취소하고 원본 작업으로 복원하시겠습니까?
            </DialogTitle>
            <DialogDescription>
              이 PR/커밋에서 나뉜 모든 분할 파트가 SUPERSEDED 이력으로 정리되고,
              원래 작업 단위가 다시 활성화됩니다. 복원 후 그대로 확정하거나
              원하는 기준으로 새로 분할할 수 있습니다.
            </DialogDescription>
          </DialogHeader>
          {unsplitError ? (
            <div
              className="cm-callout cm-callout--danger"
              role="alert"
              data-testid="unsplit-modal-error"
            >
              <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
              <span>{unsplitError}</span>
            </div>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="outline"
                disabled={unsplitSubmitting}
              >
                취소
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="primary"
              disabled={busy || unsplitSubmitting}
              onClick={async () => {
                if (!unsplitTarget || !onUnsplitEvent) return;
                const target = unsplitTarget;
                setUnsplitSubmitting(true);
                setUnsplitError(null);
                try {
                  const res = await onUnsplitEvent(target);
                  if (res && !res.ok) {
                    setUnsplitError(res.error ?? "분할 취소에 실패했습니다.");
                    return;
                  }
                  setUnsplitTarget(null);
                  setUnsplitError(null);
                } catch (err) {
                  setUnsplitError(
                    err instanceof Error
                      ? err.message
                      : "분할 취소에 실패했습니다."
                  );
                } finally {
                  setUnsplitSubmitting(false);
                }
              }}
              data-testid="confirm-unsplit-btn"
            >
              {unsplitSubmitting ? (
                <>
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  원본 작업 복원 중...
                </>
              ) : (
                "분할 취소 · 원본 복원"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dissolve Confirmation Dialog */}
      <Dialog
        open={dissolveTarget !== null}
        onOpenChange={(open) => {
          if (!open && dissolveSubmitting) return;
          if (!open) {
            setDissolveTarget(null);
            setDissolveError(null);
          }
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
          {dissolveError ? (
            <div
              className="cm-callout cm-callout--danger"
              role="alert"
              data-testid="dissolve-modal-error"
            >
              <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
              <span>{dissolveError}</span>
            </div>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="outline"
                disabled={dissolveSubmitting}
              >
                취소
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              disabled={busy || dissolveSubmitting}
              onClick={async () => {
                if (!dissolveTarget) return;
                const target = dissolveTarget;
                setDissolveSubmitting(true);
                setDissolveError(null);
                try {
                  const res = await onDissolveEvent(target);
                  if (res && !res.ok) {
                    setDissolveError(res.error ?? "병합 해제에 실패했습니다.");
                    return;
                  }
                  setDissolveTarget(null);
                  setDissolveError(null);
                } catch (err) {
                  setDissolveError(
                    err instanceof Error
                      ? err.message
                      : "병합 해제에 실패했습니다."
                  );
                } finally {
                  setDissolveSubmitting(false);
                }
              }}
              data-testid="confirm-dissolve-btn"
            >
              {dissolveSubmitting ? (
                <>
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  병합 해제 처리 중...
                </>
              ) : (
                "병합 해제 실행"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
