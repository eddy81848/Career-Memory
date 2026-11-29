"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CheckCheck,
  Layers,
  RefreshCw,
  Search,
  ShieldAlert,
} from "lucide-react";
import type {
  EventReviewAdapter,
  EventReviewHarnessControls,
  EventReviewResult,
} from "@/adapters/event-review-adapter";
import { MockEventReviewAdapter } from "@/adapters/mock-event-review-adapter";
import {
  Badge,
  Button,
  Card,
  CardContent,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import { BrandMark } from "@/components/ui/brand-mark";
import type {
  EventInboxAvailabilityState,
  EventReviewError,
  EventReviewScenarioId,
  SplitPartitionInput,
  WorkEventDetailResponse,
  WorkEventStatus,
  WorkEventSummaryItem,
} from "@/domain/event-review-models";
import {
  buildActivitySummaryView,
  chunkItems,
  computeActiveTopLevelCount,
  formatEventStatusLabel,
  getBulkConfirmableEvents,
  getSelectableEvents,
  isEventBulkConfirmable,
  isEventMutationBlockedByPolicyOrDeletion,
  isEventSelectableInList,
  isUnconfirmedTimeoutOrNetworkError,
  REVIEW_FLAG_CATALOG,
  validateMergeSelection,
} from "@/domain/event-review-presenter";
import {
  BulkConfirmModal,
  type BulkConfirmModalPhase,
  type BulkConfirmResultEntry,
  type BulkConfirmRunSummary,
  type BulkConfirmTarget,
} from "./BulkConfirmModal";
import { DissolveConfirmModal } from "./DissolveConfirmModal";
import { EventDetailPanel } from "./EventDetailPanel";
import styles from "./EventReview.module.css";
import { EventReviewScenarioBar } from "./EventReviewScenarioBar";
import { MergeConfirmModal } from "./MergeConfirmModal";
import { SplitEventModal } from "./SplitEventModal";

export interface EventInboxAppProps {
  adapter?: EventReviewAdapter;
  harness?: EventReviewHarnessControls;
  sourceResourceId?: string;
  repositoryLabel?: string;
  embedded?: boolean;
  onBackToImport?: () => void;
  /** Guided Step 2 -> Step 3 handoff: receives selected/confirmed event IDs to carry forward. */
  onProceedToClaims?: (eventIds: string[]) => void;
  slowMutationThresholdMs?: number;
}

type StatusFilterValue = "ACTIVE" | WorkEventStatus;

const BULK_CONFIRM_CHUNK_SIZE = 50;
const MAX_CANDIDATE_FETCH_PAGES = 20;

export function EventInboxApp({
  adapter: injectedAdapter,
  harness: injectedHarness,
  sourceResourceId,
  repositoryLabel = "seoyeon-lab-demo/ledger-engine",
  embedded = false,
  onBackToImport,
  onProceedToClaims,
  slowMutationThresholdMs = 5000,
}: EventInboxAppProps) {
  const defaultAdapterRef = useRef<MockEventReviewAdapter | null>(null);
  if (!injectedAdapter && !defaultAdapterRef.current) {
    defaultAdapterRef.current = new MockEventReviewAdapter({
      latencyMs: 100,
      sourceResourceId,
    });
  }

  const adapter: EventReviewAdapter =
    injectedAdapter ?? defaultAdapterRef.current!;
  const harness: EventReviewHarnessControls | undefined =
    injectedHarness ??
    (injectedAdapter ? undefined : defaultAdapterRef.current ?? undefined);

  const [scenarioId, setScenarioId] = useState<EventReviewScenarioId>(
    harness?.getScenario() ?? "default_inbox"
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>("ACTIVE");
  const [items, setItems] = useState<WorkEventSummaryItem[]>([]);
  const [listHasMore, setListHasMore] = useState(false);
  const [activeTopLevelTotal, setActiveTopLevelTotal] = useState<number>(0);
  const [countsByStatus, setCountsByStatus] = useState<Record<string, number>>(
    {}
  );
  const [inboxState, setInboxState] =
    useState<EventInboxAvailabilityState>("READY");
  const [inboxNotice, setInboxNotice] = useState<string | null>(null);

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<
    Record<string, WorkEventDetailResponse>
  >({});
  const [checkedForMergeIds, setCheckedForMergeIds] = useState<string[]>([]);

  const [isLoadingList, setIsLoadingList] = useState(true);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [inFlightAction, setInFlightAction] = useState<
    null | "confirm" | "edit" | "reject" | "split" | "merge" | "dissolve"
  >(null);
  const [isSlowMutation, setIsSlowMutation] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [activeError, setActiveError] = useState<EventReviewError | null>(null);

  const [isMergeModalOpen, setIsMergeModalOpen] = useState(false);
  const [isSplitModalOpen, setIsSplitModalOpen] = useState(false);
  const [isDissolveModalOpen, setIsDissolveModalOpen] = useState(false);

  // Bulk confirm modal & progress state
  const [isBulkModalOpen, setIsBulkModalOpen] = useState(false);
  const [bulkModalMode, setBulkModalMode] = useState<
    "selected" | "all_candidates"
  >("selected");
  const [bulkModalPhase, setBulkModalPhase] =
    useState<BulkConfirmModalPhase>("confirm");
  const [bulkTargets, setBulkTargets] = useState<BulkConfirmTarget[]>([]);
  const [isLoadingBulkTargets, setIsLoadingBulkTargets] = useState(false);
  const [bulkProcessedCount, setBulkProcessedCount] = useState(0);
  const [bulkTotalCount, setBulkTotalCount] = useState(0);
  const [bulkChunkIndex, setBulkChunkIndex] = useState(0);
  const [bulkTotalChunks, setBulkTotalChunks] = useState(0);
  const [bulkRunSummary, setBulkRunSummary] =
    useState<BulkConfirmRunSummary | null>(null);
  const [isProceedingToClaims, setIsProceedingToClaims] = useState(false);

  const isMountedRef = useRef(true);
  const selectedEventIdRef = useRef<string | null>(null);
  const lastMutationEventIdRef = useRef<string | null>(null);
  const inFlightDetailRef = useRef<
    Map<string, Promise<EventReviewResult<WorkEventDetailResponse>>>
  >(new Map());
  const preloadedAttemptedRef = useRef<Set<string>>(new Set());
  const selectAllCheckboxRef = useRef<HTMLInputElement | null>(null);
  const bulkRunningLockRef = useRef(false);

  useEffect(() => {
    selectedEventIdRef.current = selectedEventId;
  }, [selectedEventId]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Clear in-flight detail cache if adapter instance changes
  useEffect(() => {
    inFlightDetailRef.current.clear();
    preloadedAttemptedRef.current.clear();
  }, [adapter]);

  // Slow mutation guidance (> 5s by default)
  const isBulkRunning = isBulkModalOpen && bulkModalPhase === "running";
  useEffect(() => {
    if (inFlightAction === null && !isBulkRunning) {
      setIsSlowMutation(false);
      return;
    }
    setIsSlowMutation(false);
    const timer = setTimeout(() => {
      if (isMountedRef.current) {
        setIsSlowMutation(true);
      }
    }, slowMutationThresholdMs);
    return () => {
      clearTimeout(timer);
    };
  }, [inFlightAction, isBulkRunning, slowMutationThresholdMs]);

  const loadDetail = useCallback(
    async (
      eventId: string,
      options?: { silent?: boolean }
    ): Promise<EventReviewResult<WorkEventDetailResponse>> => {
      const silent = Boolean(options?.silent);
      if (!silent) {
        setIsLoadingDetail(true);
      }

      let requestPromise = inFlightDetailRef.current.get(eventId);
      if (!requestPromise) {
        requestPromise = adapter.getWorkEventDetail(eventId).finally(() => {
          if (inFlightDetailRef.current.get(eventId) === requestPromise) {
            inFlightDetailRef.current.delete(eventId);
          }
        });
        inFlightDetailRef.current.set(eventId, requestPromise);
      }

      const res = await requestPromise;
      if (!isMountedRef.current) return res;

      if (!silent && selectedEventIdRef.current === eventId) {
        setIsLoadingDetail(false);
      }
      if (res.ok) {
        setDetailsById((prev) => ({ ...prev, [eventId]: res.data }));
      } else if (!silent) {
        setActiveError(res.error);
      }
      return res;
    },
    [adapter]
  );

  const loadList = useCallback(
    async (options?: {
      filter?: StatusFilterValue;
      preserveSelectedId?: string | null;
      clearError?: boolean;
      skipDetailRefreshForId?: string | null;
    }) => {
      const targetFilter = options?.filter ?? statusFilter;
      setIsLoadingList(true);
      if (options?.clearError) {
        setActiveError(null);
      }

      const res = await adapter.listWorkEvents({
        limit: 50,
        status: targetFilter,
        source_resource_id: sourceResourceId,
      });
      if (!isMountedRef.current) return;
      setIsLoadingList(false);

      if (!res.ok) {
        setActiveError(res.error);
        return;
      }

      const listData = res.data;
      setItems(listData.items);
      setListHasMore(Boolean(listData.page?.has_more));
      setActiveTopLevelTotal(
        typeof listData.counts?.active_top_level_total === "number"
          ? listData.counts.active_top_level_total
          : computeActiveTopLevelCount(listData.items)
      );
      setCountsByStatus(listData.counts?.by_status ?? {});
      setInboxState(
        listData.inbox_state ??
          (listData.items.length === 0 ? "EMPTY_NO_ELIGIBLE_EVENTS" : "READY")
      );
      setInboxNotice(listData.inbox_notice ?? null);

      const candidateId =
        options?.preserveSelectedId !== undefined
          ? options.preserveSelectedId
          : selectedEventIdRef.current;

      const nextSelected =
        candidateId && listData.items.some((i) => i.event_id === candidateId)
          ? candidateId
          : listData.items[0]?.event_id ?? null;

      selectedEventIdRef.current = nextSelected;
      setSelectedEventId(nextSelected);
      setCheckedForMergeIds((prev) =>
        prev.filter((id) => listData.items.some((i) => i.event_id === id))
      );

      if (nextSelected && nextSelected !== options?.skipDetailRefreshForId) {
        await loadDetail(nextSelected);
      } else if (!nextSelected) {
        setIsLoadingDetail(false);
      }
    },
    [adapter, loadDetail, sourceResourceId, statusFilter]
  );

  useEffect(() => {
    void loadList({ filter: statusFilter, clearError: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, sourceResourceId, adapter]);

  const selectedDetail = selectedEventId
    ? detailsById[selectedEventId] ?? null
    : null;

  const selectableItems = useMemo(() => getSelectableEvents(items), [items]);

  const selectedForMerge = useMemo(
    () => items.filter((item) => checkedForMergeIds.includes(item.event_id)),
    [items, checkedForMergeIds]
  );

  const confirmableSelected = useMemo(
    () => getBulkConfirmableEvents(selectedForMerge),
    [selectedForMerge]
  );

  const mergeValidation = useMemo(
    () => validateMergeSelection(selectedForMerge, detailsById),
    [selectedForMerge, detailsById]
  );

  const checkedSelectableCount = useMemo(
    () =>
      selectableItems.filter((item) =>
        checkedForMergeIds.includes(item.event_id)
      ).length,
    [selectableItems, checkedForMergeIds]
  );

  const allSelectableChecked =
    selectableItems.length > 0 &&
    checkedSelectableCount === selectableItems.length;
  const someSelectableChecked =
    checkedSelectableCount > 0 && !allSelectableChecked;

  useEffect(() => {
    if (selectAllCheckboxRef.current) {
      selectAllCheckboxRef.current.indeterminate = someSelectableChecked;
    }
  }, [someSelectableChecked]);

  // Preload details ONLY for small mergeable selections (2..10 items) so CANNOT_LINK
  // & downstream impact stay exact without spamming N detail GETs on "Select All".
  useEffect(() => {
    if (selectedForMerge.length < 2 || selectedForMerge.length > 10) {
      return;
    }
    const repoIds = new Set(selectedForMerge.map((e) => e.source_resource_id));
    if (repoIds.size > 1) return;
    if (
      selectedForMerge.some(
        (e) =>
          e.anchor_mode === "USER_COMPOSITE" ||
          isEventMutationBlockedByPolicyOrDeletion(e)
      )
    ) {
      return;
    }
    for (const item of selectedForMerge) {
      if (
        !detailsById[item.event_id] &&
        !preloadedAttemptedRef.current.has(item.event_id)
      ) {
        preloadedAttemptedRef.current.add(item.event_id);
        void loadDetail(item.event_id, { silent: true });
      }
    }
  }, [selectedForMerge, detailsById, loadDetail]);

  const handleSelectEvent = (eventId: string) => {
    selectedEventIdRef.current = eventId;
    setSelectedEventId(eventId);
    setActiveError(null);
    void loadDetail(eventId);
  };

  const handleToggleMergeCheck = (eventId: string) => {
    setCheckedForMergeIds((prev) =>
      prev.includes(eventId)
        ? prev.filter((id) => id !== eventId)
        : [...prev, eventId]
    );
  };

  const handleToggleSelectAll = () => {
    if (allSelectableChecked) {
      setCheckedForMergeIds([]);
    } else {
      setCheckedForMergeIds(selectableItems.map((item) => item.event_id));
    }
  };

  // --- 6 Single/Merge Curation Actions (STRICTLY NON-OPTIMISTIC: UI never updates before server 200!) ---

  const handleConfirmKeep = async (event: WorkEventDetailResponse) => {
    if (inFlightAction !== null || bulkRunningLockRef.current) return;
    lastMutationEventIdRef.current = event.event_id;
    setInFlightAction("confirm");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.confirmWorkEvent({
      event_id: event.event_id,
      expected_version: event.version,
      reason: "사용자가 경력 이벤트 검토 화면에서 확정 실행",
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setDetailsById((prev) => ({ ...prev, [res.data.event_id]: res.data }));
    setActionNotice(`"${res.data.title}" 이벤트를 확정했습니다.`);
    await loadList({
      preserveSelectedId: res.data.event_id,
      skipDetailRefreshForId: res.data.event_id,
    });
  };

  const handleSubmitEdit = async (params: {
    event: WorkEventDetailResponse;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
    reason: string;
  }) => {
    if (inFlightAction !== null || bulkRunningLockRef.current) return;
    lastMutationEventIdRef.current = params.event.event_id;
    setInFlightAction("edit");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.editWorkEvent({
      event_id: params.event.event_id,
      expected_version: params.event.version,
      title: params.title,
      problem: params.problem,
      action: params.action,
      outcome: params.outcome,
      reason: params.reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setDetailsById((prev) => ({ ...prev, [res.data.event_id]: res.data }));
    setActionNotice(
      "편집 내용을 저장했습니다. 변경된 내용을 확인한 뒤 다시 확정해 주세요."
    );
    await loadList({
      preserveSelectedId: res.data.event_id,
      skipDetailRefreshForId: res.data.event_id,
    });
  };

  const handleConfirmExclude = async (params: {
    event: WorkEventDetailResponse;
    reason: string;
  }) => {
    if (inFlightAction !== null || bulkRunningLockRef.current) return;
    lastMutationEventIdRef.current = params.event.event_id;
    setInFlightAction("reject");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.rejectWorkEvent({
      event_id: params.event.event_id,
      expected_version: params.event.version,
      reason: params.reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setDetailsById((prev) => ({ ...prev, [res.data.event_id]: res.data }));
    setActionNotice(
      `"${res.data.title}" 활동을 검토 대상에서 제외했습니다. GitHub 원본 기록은 삭제되지 않습니다.`
    );
    await loadList({
      preserveSelectedId: res.data.event_id,
      skipDetailRefreshForId: res.data.event_id,
    });
  };

  const handleConfirmSplit = async (params: {
    partitions: SplitPartitionInput[];
    reason: string;
  }) => {
    if (inFlightAction !== null || bulkRunningLockRef.current || !selectedDetail)
      return;
    lastMutationEventIdRef.current = selectedDetail.event_id;
    setInFlightAction("split");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.splitWorkEvent({
      event_id: selectedDetail.event_id,
      expected_version: selectedDetail.version,
      partitions: params.partitions,
      reason: params.reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setIsSplitModalOpen(false);
      setActiveError(res.error);
      return;
    }

    setIsSplitModalOpen(false);
    const firstSegment = res.data.created_segments[0];
    setDetailsById((prev) => {
      const next = { ...prev };
      next[res.data.superseded_parent.event_id] = res.data.superseded_parent;
      for (const seg of res.data.created_segments) {
        next[seg.event_id] = seg;
      }
      return next;
    });
    setActionNotice(
      `활동을 ${res.data.created_segments.length}개의 범위로 나누었습니다. 원래 활동은 통합·대체됨 이력에 보관됩니다.`
    );
    await loadList({
      preserveSelectedId: firstSegment?.event_id ?? null,
      skipDetailRefreshForId: firstSegment?.event_id ?? null,
    });
  };

  const handleConfirmMerge = async (params: {
    title: string;
    reason: string;
  }) => {
    if (
      inFlightAction !== null ||
      bulkRunningLockRef.current ||
      !mergeValidation.valid
    ) {
      return;
    }
    setInFlightAction("merge");
    setActiveError(null);
    setActionNotice(null);

    // Non-optimistic: list & counts stay untouched until server returns 200!
    const res = await adapter.mergeWorkEvents({
      members: selectedForMerge.map((m) => ({
        event_id: m.event_id,
        expected_version: m.version,
      })),
      title: params.title,
      reason: params.reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setIsMergeModalOpen(false);
      setActiveError(res.error);
      return;
    }

    setIsMergeModalOpen(false);
    setCheckedForMergeIds([]);
    const composite = res.data.composite_event;
    setDetailsById((prev) => ({
      ...prev,
      [composite.event_id]: composite,
    }));
    setActionNotice(
      `${res.data.superseded_member_ids.length}건의 활동을 하나의 경력 이벤트로 통합했습니다.`
    );
    await loadList({
      preserveSelectedId: composite.event_id,
      skipDetailRefreshForId: composite.event_id,
    });
  };

  const handleConfirmDissolve = async (reason: string) => {
    if (inFlightAction !== null || bulkRunningLockRef.current || !selectedDetail)
      return;
    lastMutationEventIdRef.current = selectedDetail.event_id;
    setInFlightAction("dissolve");
    setActiveError(null);
    setActionNotice(null);

    // Non-optimistic: composite stays active until server 200 arrives!
    const res = await adapter.dissolveWorkEvent({
      event_id: selectedDetail.event_id,
      expected_version: selectedDetail.version,
      reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setIsDissolveModalOpen(false);
      setActiveError(res.error);
      return;
    }

    setIsDissolveModalOpen(false);
    setDetailsById((prev) => {
      const next = { ...prev };
      next[res.data.dissolved_composite.event_id] =
        res.data.dissolved_composite;
      for (const member of res.data.restored_members) {
        next[member.event_id] = member;
      }
      return next;
    });
    const firstRestored = res.data.restored_members[0];
    setActionNotice(
      `통합을 해제해 ${res.data.restored_members.length}건의 개별 활동을 복원했습니다. 기존 성과 문장은 재확인이 필요합니다.`
    );
    await loadList({
      preserveSelectedId: firstRestored?.event_id ?? null,
      skipDetailRefreshForId: firstRestored?.event_id ?? null,
    });
  };

  // --- Bulk Confirm (C2: chunked 50 items, non-optimistic, retry failed) ---

  const handleProceedToClaimsStep = async () => {
    if (
      !onProceedToClaims ||
      inFlightAction !== null ||
      bulkRunningLockRef.current ||
      isProceedingToClaims
    ) {
      return;
    }

    const checkedEvents = items.filter((i) =>
      checkedForMergeIds.includes(i.event_id)
    );
    const confirmedInList = items.filter((i) => i.status === "CONFIRMED");

    // Determine target events: explicit user checkboxes > already confirmed > confirm all loaded candidates
    let candidatesToConfirm: WorkEventSummaryItem[] = [];
    let alreadyConfirmedIds: string[] = [];

    if (checkedEvents.length > 0) {
      candidatesToConfirm = checkedEvents.filter(
        (i) => i.status === "CANDIDATE" && isEventBulkConfirmable(i)
      );
      alreadyConfirmedIds = checkedEvents
        .filter((i) => i.status === "CONFIRMED")
        .map((i) => i.event_id);
    } else if (confirmedInList.length > 0) {
      alreadyConfirmedIds = confirmedInList.map((i) => i.event_id);
    } else {
      candidatesToConfirm = items.filter(
        (i) => i.status === "CANDIDATE" && isEventBulkConfirmable(i)
      );
    }

    if (candidatesToConfirm.length === 0) {
      if (alreadyConfirmedIds.length > 0) {
        onProceedToClaims(alreadyConfirmedIds);
      }
      return;
    }

    setIsProceedingToClaims(true);
    setActiveError(null);
    setActionNotice(null);

    const newlyConfirmedIds: string[] = [];
    let failedCount = 0;
    const chunks = chunkItems(candidatesToConfirm, BULK_CONFIRM_CHUNK_SIZE);

    for (const chunk of chunks) {
      const res = await adapter.bulkConfirmWorkEvents({
        items: chunk.map((ev) => ({
          event_id: ev.event_id,
          expected_version: ev.version,
        })),
      });
      if (!isMountedRef.current) return;
      if (!res.ok) {
        setIsProceedingToClaims(false);
        setActiveError(res.error);
        return;
      }
      for (const entry of res.data.results) {
        if (
          entry.outcome === "CONFIRMED" ||
          entry.outcome === "ALREADY_CONFIRMED"
        ) {
          newlyConfirmedIds.push(entry.event_id);
        } else if (entry.outcome === "FAILED" || entry.outcome === "CONFLICT") {
          failedCount += 1;
        }
      }
    }

    const handoffIds = Array.from(
      new Set([...alreadyConfirmedIds, ...newlyConfirmedIds])
    );

    if (failedCount > 0 && handoffIds.length === 0) {
      setIsProceedingToClaims(false);
      setActionNotice(
        `일부 활동(${failedCount}건) 확정에 실패했습니다. 목록을 새로고침한 뒤 다시 시도해 주세요.`
      );
      await loadList({ clearError: false });
      return;
    }

    setIsProceedingToClaims(false);
    onProceedToClaims(handoffIds);
  };

  const openBulkConfirmSelected = () => {
    if (
      confirmableSelected.length === 0 ||
      inFlightAction !== null ||
      bulkRunningLockRef.current
    ) {
      return;
    }
    const targets: BulkConfirmTarget[] = confirmableSelected.map((item) => ({
      event_id: item.event_id,
      expected_version: item.version,
      title: item.title,
    }));
    setBulkModalMode("selected");
    setBulkTargets(targets);
    setIsLoadingBulkTargets(false);
    setBulkModalPhase("confirm");
    setBulkProcessedCount(0);
    setBulkTotalCount(targets.length);
    setBulkChunkIndex(0);
    setBulkTotalChunks(Math.ceil(targets.length / BULK_CONFIRM_CHUNK_SIZE));
    setIsBulkModalOpen(true);
  };

  const openBulkConfirmAllCandidates = async () => {
    if (inFlightAction !== null || bulkRunningLockRef.current) return;
    setBulkModalMode("all_candidates");
    setBulkModalPhase("confirm");
    setBulkProcessedCount(0);
    setBulkChunkIndex(0);
    setIsBulkModalOpen(true);

    // If current view already has all candidates without pagination, use them directly
    if (
      (statusFilter === "CANDIDATE" || statusFilter === "ACTIVE") &&
      !listHasMore
    ) {
      const localCandidates = items
        .filter((item) => item.status === "CANDIDATE" && isEventBulkConfirmable(item))
        .map((item) => ({
          event_id: item.event_id,
          expected_version: item.version,
          title: item.title,
        }));
      setBulkTargets(localCandidates);
      setBulkTotalCount(localCandidates.length);
      setBulkTotalChunks(
        Math.ceil(localCandidates.length / BULK_CONFIRM_CHUNK_SIZE)
      );
      setIsLoadingBulkTargets(false);
      return;
    }

    // Otherwise paginate all CANDIDATE items from server
    setIsLoadingBulkTargets(true);
    setBulkTargets([]);
    const collected: BulkConfirmTarget[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let pageIdx = 0; pageIdx < MAX_CANDIDATE_FETCH_PAGES; pageIdx += 1) {
      const res = await adapter.listWorkEvents({
        limit: 50,
        status: "CANDIDATE",
        source_resource_id: sourceResourceId,
        cursor,
      });
      if (!isMountedRef.current) return;
      if (!res.ok) {
        setIsLoadingBulkTargets(false);
        setIsBulkModalOpen(false);
        setActiveError(res.error);
        return;
      }
      for (const item of res.data.items) {
        if (!seen.has(item.event_id) && isEventBulkConfirmable(item)) {
          seen.add(item.event_id);
          collected.push({
            event_id: item.event_id,
            expected_version: item.version,
            title: item.title,
          });
        }
      }
      if (!res.data.page?.has_more || !res.data.page?.next_cursor) {
        break;
      }
      cursor = res.data.page.next_cursor;
    }

    if (!isMountedRef.current) return;
    setBulkTargets(collected);
    setBulkTotalCount(collected.length);
    setBulkTotalChunks(Math.ceil(collected.length / BULK_CONFIRM_CHUNK_SIZE));
    setIsLoadingBulkTargets(false);
  };

  const executeBulkConfirm = async (targetsToRun: BulkConfirmTarget[]) => {
    if (
      targetsToRun.length === 0 ||
      inFlightAction !== null ||
      bulkRunningLockRef.current
    ) {
      return;
    }

    bulkRunningLockRef.current = true;
    const chunks = chunkItems(targetsToRun, BULK_CONFIRM_CHUNK_SIZE);
    setBulkTargets(targetsToRun);
    setBulkModalPhase("running");
    setBulkProcessedCount(0);
    setBulkTotalCount(targetsToRun.length);
    setBulkChunkIndex(0);
    setBulkTotalChunks(chunks.length);
    setActiveError(null);
    setActionNotice(null);

    const titleById = new Map(
      targetsToRun.map((t) => [t.event_id, t.title] as const)
    );
    const allResults: BulkConfirmResultEntry[] = [];
    const confirmedIds = new Set<string>();
    let usedFallback = false;
    let processedSoFar = 0;

    try {
      for (let idx = 0; idx < chunks.length; idx += 1) {
        if (!isMountedRef.current) return;
        setBulkChunkIndex(idx);
        const chunk = chunks[idx];

        const res = await adapter.bulkConfirmWorkEvents({
          items: chunk.map((t) => ({
            event_id: t.event_id,
            expected_version: t.expected_version,
          })),
          reason:
            bulkModalMode === "all_candidates"
              ? "검토 대기 활동 전체 일괄 확정"
              : "선택한 활동 일괄 확정",
        });

        if (!isMountedRef.current) return;

        if (res.ok) {
          if (res.data.used_fallback) {
            usedFallback = true;
          }

          const confirmedVersionById = new Map<string, number | null>();
          for (const entry of res.data.results) {
            allResults.push({
              event_id: entry.event_id,
              title: titleById.get(entry.event_id) ?? entry.event_id,
              outcome: entry.outcome,
              version: entry.version,
              error_code: entry.error_code,
            });
            if (
              entry.outcome === "CONFIRMED" ||
              entry.outcome === "ALREADY_CONFIRMED"
            ) {
              confirmedIds.add(entry.event_id);
              confirmedVersionById.set(entry.event_id, entry.version);
            }
          }

          // Non-optimistic: ONLY update local state for items confirmed by server response
          if (confirmedVersionById.size > 0) {
            setItems((prev) =>
              prev.map((item) => {
                if (!confirmedVersionById.has(item.event_id)) return item;
                const nextVersion =
                  confirmedVersionById.get(item.event_id) ?? item.version;
                return {
                  ...item,
                  status: "CONFIRMED",
                  version: nextVersion,
                  etag: `"v${nextVersion}"`,
                };
              })
            );
            setDetailsById((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const [id, ver] of confirmedVersionById.entries()) {
                const existing = prev[id];
                if (existing) {
                  changed = true;
                  const nextVersion = ver ?? existing.version;
                  next[id] = {
                    ...existing,
                    status: "CONFIRMED",
                    version: nextVersion,
                    etag: `"v${nextVersion}"`,
                  };
                }
              }
              return changed ? next : prev;
            });
          }
        } else {
          // Do NOT auto-retry on 504/network/server error; mark chunk items as FAILED
          for (const target of chunk) {
            allResults.push({
              event_id: target.event_id,
              title: target.title,
              outcome: "FAILED",
              version: null,
              error_code: res.error.code,
            });
          }
        }

        processedSoFar += chunk.length;
        setBulkProcessedCount(processedSoFar);
      }

      const confirmedCount = allResults.filter(
        (r) => r.outcome === "CONFIRMED"
      ).length;
      const skippedCount = allResults.filter(
        (r) => r.outcome === "ALREADY_CONFIRMED" || r.outcome === "SKIPPED"
      ).length;
      const failedCount = allResults.filter(
        (r) => r.outcome === "CONFLICT" || r.outcome === "FAILED"
      ).length;

      const summary: BulkConfirmRunSummary = {
        totalCount: targetsToRun.length,
        confirmedCount,
        skippedCount,
        failedCount,
        results: allResults,
        usedFallback,
      };

      setBulkRunSummary(summary);
      setCheckedForMergeIds((prev) => prev.filter((id) => !confirmedIds.has(id)));

      // Refresh authoritative server list & counts
      await loadList({ preserveSelectedId: selectedEventIdRef.current });
      if (!isMountedRef.current) return;

      setBulkModalPhase("completed");
    } finally {
      bulkRunningLockRef.current = false;
    }
  };

  const handleRetryFailedBulkConfirm = async (failedEventIds: string[]) => {
    if (
      failedEventIds.length === 0 ||
      inFlightAction !== null ||
      bulkRunningLockRef.current
    ) {
      return;
    }

    // Resolve fresh expected_version from current list/details (or fetch detail if missing)
    const freshTargets: BulkConfirmTarget[] = [];
    for (const id of failedEventIds) {
      const fromList = items.find((i) => i.event_id === id);
      const fromDetail = detailsById[id];
      if (fromList) {
        freshTargets.push({
          event_id: fromList.event_id,
          expected_version: fromList.version,
          title: fromList.title,
        });
      } else if (fromDetail) {
        freshTargets.push({
          event_id: fromDetail.event_id,
          expected_version: fromDetail.version,
          title: fromDetail.title,
        });
      } else {
        const res = await loadDetail(id, { silent: true });
        if (res.ok) {
          freshTargets.push({
            event_id: res.data.event_id,
            expected_version: res.data.version,
            title: res.data.title,
          });
        }
      }
    }

    if (!isMountedRef.current || freshTargets.length === 0) return;
    setIsBulkModalOpen(true);
    await executeBulkConfirm(freshTargets);
  };

  // ER-004: Explicit safe reload after 409 EVENT_VERSION_CONFLICT (ZERO auto-POST!)
  const handleReloadAfterConflict = async () => {
    const conflictEventId =
      activeError?.conflictDetails?.event_id ?? selectedEventId;
    setActiveError(null);
    setActionNotice(
      "서버에서 최신 상태를 다시 불러왔습니다. 변경 사항을 확인한 뒤 다시 적용해 주세요."
    );
    await loadList({
      preserveSelectedId: conflictEventId,
      clearError: true,
    });
  };

  // Round 3: Read-only verification after 504/network timeout (ZERO auto-POST!)
  const handleCheckMutationStatus = async () => {
    const targetEventId =
      lastMutationEventIdRef.current ?? selectedEventIdRef.current;
    setActiveError(null);
    setActionNotice(
      "서버에서 최신 상태를 다시 조회해 처리 여부를 확인했습니다."
    );
    await loadList({
      preserveSelectedId: targetEventId,
      clearError: true,
    });
  };

  const handleScenarioChange = (nextScenario: EventReviewScenarioId) => {
    if (!harness) return;
    harness.setScenario(nextScenario);
    setScenarioId(nextScenario);
    setCheckedForMergeIds([]);
    setDetailsById({});
    preloadedAttemptedRef.current.clear();
    inFlightDetailRef.current.clear();
    setBulkRunSummary(null);
    setActionNotice(null);
    setActiveError(null);
    setStatusFilter("ACTIVE");
    void loadList({
      filter: "ACTIVE",
      preserveSelectedId: null,
      clearError: true,
    });
  };

  const handleSimulateConcurrentUpdate = () => {
    if (!harness || !selectedEventId) return;
    harness.simulateConcurrentUpdate(selectedEventId);
    setActionNotice(
      "시뮬레이션 준비 완료: 서버 측 버전이 업데이트되었습니다. 지금 확정·편집·제외·해제를 누르면 동시 수정 충돌 복구 흐름을 확인할 수 있습니다."
    );
  };

  const handleReset = () => {
    if (!harness) return;
    harness.reset();
    setCheckedForMergeIds([]);
    setDetailsById({});
    preloadedAttemptedRef.current.clear();
    inFlightDetailRef.current.clear();
    setBulkRunSummary(null);
    setActionNotice(null);
    setActiveError(null);
    setStatusFilter("ACTIVE");
    void loadList({
      filter: "ACTIVE",
      preserveSelectedId: null,
      clearError: true,
    });
  };

  const isGlobalPolicyBlocked =
    inboxState === "POLICY_BLOCKED" ||
    (items.length > 0 &&
      items.every((item) => item.policy_state.status === "POLICY_BLOCKED"));
  const isGlobalDeletionPending =
    inboxState === "DELETION_PENDING" ||
    (items.length > 0 &&
      items.every((item) => item.policy_state.status === "DELETION_PENDING"));

  const isAnyMutating = inFlightAction !== null || isBulkRunning;
  const candidateCount = countsByStatus.CANDIDATE ?? 0;
  const isTimeoutOrNetworkError = isUnconfirmedTimeoutOrNetworkError(activeError);

  const bodyContent = (
    <div className="event-inbox-shell" data-testid="event-inbox-root">
      {/* Top Overview & Active Logical Event Count (EV-010) */}
      <section aria-labelledby="event-inbox-heading">
        <Card>
          <CardContent>
            <div className="event-inbox-topbar">
              <div>
                <div className="section-header__title-wrap">
                  <h2 id="event-inbox-heading" className="section-title">
                    감지된 활동 묶음
                  </h2>
                  <Badge tone="neutral">{repositoryLabel}</Badge>
                  <InfoTooltip
                    testId="event-inbox-overview-tooltip"
                    label="활동 집계 방식 안내"
                    content="직접 묶은 활동은 1개의 경력 이벤트로 집계되며, 통합된 이전 개별 활동은 '통합·대체됨' 탭에 이력으로 보관됩니다."
                  />
                </div>
                <p className="section-subtitle">
                  검토를 마치고 확정한 활동만 성과 문장 생성과 경력 검색에
                  반영됩니다.
                </p>
              </div>
              <div className="event-inbox-counters">
                <div className="counter-chip" data-testid="active-event-count">
                  <span className="counter-chip__label">활성 이벤트</span>
                  <strong className="counter-chip__value mono">
                    {activeTopLevelTotal}건
                  </strong>
                </div>
                <div
                  className="counter-chip"
                  data-testid="candidate-event-count"
                >
                  <span className="counter-chip__label">검토 대기</span>
                  <strong className="counter-chip__value mono">
                    {candidateCount}건
                  </strong>
                </div>
                <div
                  className="counter-chip"
                  data-testid="confirmed-event-count"
                >
                  <span className="counter-chip__label">확정됨</span>
                  <strong className="counter-chip__value mono">
                    {countsByStatus.CONFIRMED ?? 0}건
                  </strong>
                </div>
              </div>
            </div>

            {/* Status Filter Tabs + Bulk Confirm All Candidates CTA */}
            {/* Guided Step 2 -> Step 3 Next-Step Bar */}
            {onProceedToClaims && (
              <div
                data-testid="event-next-step-bar"
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  padding: "12px 14px",
                  marginBottom: 12,
                  borderRadius: "var(--radius-md)",
                  background: "var(--tone-info-bg)",
                  border: "1px solid var(--border-strong)",
                }}
              >
                <div style={{ minWidth: 220, flex: 1 }}>
                  <strong style={{ fontSize: "0.875rem", display: "block" }}>
                    다음 단계로 넘길 경력 활동을 선택하세요
                  </strong>
                  <p className="field-help" style={{ margin: "2px 0 0 0" }}>
                    {checkedForMergeIds.length > 0
                      ? `체크한 ${checkedForMergeIds.length}건(미확정 ${confirmableSelected.length}건 포함)을 한 번에 확정하고 성과 문장 생성으로 넘어갑니다.`
                      : (countsByStatus.CONFIRMED ?? 0) > 0
                        ? `원하는 항목만 체크하거나, 바로 확정된 ${countsByStatus.CONFIRMED ?? 0}건 전체로 성과 문장 생성 단계로 넘어갈 수 있습니다.`
                        : `원하는 항목을 체크하거나 아래 버튼으로 검토 대기 ${candidateCount}건을 한 번에 확정해 다음 단계로 넘어가세요.`}
                  </p>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="proceed-to-claims-button"
                  disabled={
                    isProceedingToClaims ||
                    isAnyMutating ||
                    isGlobalPolicyBlocked ||
                    isGlobalDeletionPending ||
                    (checkedForMergeIds.length === 0 &&
                      (countsByStatus.CONFIRMED ?? 0) === 0 &&
                      candidateCount === 0)
                  }
                  onClick={() => void handleProceedToClaimsStep()}
                >
                  {isProceedingToClaims
                    ? "확정 후 이동 중..."
                    : checkedForMergeIds.length > 0
                      ? confirmableSelected.length > 0
                        ? `선택한 ${checkedForMergeIds.length}건 확정 후 다음 단계로`
                        : `선택한 ${checkedForMergeIds.length}건으로 다음 단계로`
                      : (countsByStatus.CONFIRMED ?? 0) > 0
                        ? `확정된 ${countsByStatus.CONFIRMED ?? 0}건으로 다음 단계로`
                        : `검토 대기 ${candidateCount}건 확정 후 다음 단계로`}
                  <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                </Button>
              </div>
            )}

            <div className={styles.filterBarRow}>
              <div
                className="filter-tab-row"
                role="tablist"
                aria-label="경력 이벤트 상태 필터"
                data-testid="event-status-filters"
              >
                {(
                  [
                    {
                      value: "ACTIVE",
                      label: `활성 목록 (${activeTopLevelTotal})`,
                    },
                    {
                      value: "CANDIDATE",
                      label: `검토 대기 (${candidateCount})`,
                    },
                    {
                      value: "CONFIRMED",
                      label: `확정됨 (${countsByStatus.CONFIRMED ?? 0})`,
                    },
                    {
                      value: "REJECTED",
                      label: `제외됨 (${countsByStatus.REJECTED ?? 0})`,
                    },
                    {
                      value: "STALE",
                      label: `재확인 필요 (${countsByStatus.STALE ?? 0})`,
                    },
                    {
                      value: "SUPERSEDED",
                      label: `통합·대체됨 (${countsByStatus.SUPERSEDED ?? 0})`,
                    },
                  ] as const
                ).map((tab) => (
                  <Button
                    key={tab.value}
                    role="tab"
                    aria-selected={statusFilter === tab.value}
                    data-testid={`filter-tab-${tab.value}`}
                    variant={statusFilter === tab.value ? "primary" : "ghost"}
                    size="sm"
                    onClick={() => setStatusFilter(tab.value)}
                  >
                    {tab.label}
                  </Button>
                ))}
              </div>

              {(candidateCount > 0 || statusFilter === "CANDIDATE") && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="bulk-confirm-all-candidates-button"
                  disabled={
                    candidateCount === 0 ||
                    isAnyMutating ||
                    isGlobalPolicyBlocked ||
                    isGlobalDeletionPending
                  }
                  onClick={() => void openBulkConfirmAllCandidates()}
                >
                  <CheckCheck className="ui-icon-xs" aria-hidden="true" />
                  검토 대기 전체 확정 ({candidateCount})
                </Button>
              )}
            </div>

            {/* Persistent Post-Bulk-Confirm Summary Banner (when modal closed) */}
            {bulkRunSummary && !isBulkModalOpen && (
              <div
                className={`${styles.bulkSummaryBanner} ${
                  bulkRunSummary.failedCount > 0
                    ? styles.bulkSummaryBannerWarning
                    : ""
                }`}
                role="status"
                aria-live="polite"
                data-testid="bulk-confirm-summary-banner"
              >
                <div>
                  <strong>
                    일괄 확정 결과: 확정 {bulkRunSummary.confirmedCount}건 ·
                    건너뜀 {bulkRunSummary.skippedCount}건 · 실패{" "}
                    {bulkRunSummary.failedCount}건
                  </strong>
                  <p className="field-help">
                    {bulkRunSummary.failedCount > 0
                      ? "실패한 항목은 최신 상태를 기준으로 다시 시도할 수 있습니다."
                      : "확정한 활동으로 성과 문장 검토를 이어갈 수 있습니다."}
                  </p>
                </div>
                <div className="action-row">
                  {bulkRunSummary.failedCount > 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="bulk-banner-retry-failed-button"
                      disabled={isAnyMutating}
                      onClick={() =>
                        void handleRetryFailedBulkConfirm(
                          bulkRunSummary.results
                            .filter(
                              (r) =>
                                r.outcome === "CONFLICT" ||
                                r.outcome === "FAILED"
                            )
                            .map((r) => r.event_id)
                        )
                      }
                    >
                      <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                      실패 항목 재시도
                    </Button>
                  )}
                  <Button asChild variant="primary" size="sm">
                    <a
                      href="/claim-review"
                      data-testid="bulk-banner-go-claim-review-link"
                    >
                      성과 문장 검토로 이동
                      <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                    </a>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setBulkRunSummary(null)}
                  >
                    닫기
                  </Button>
                </div>
              </div>
            )}

            {/* Non-optimistic In-Flight Mutation Banner */}
            {inFlightAction && (
              <div
                className="status-banner status-banner--info"
                role="status"
                aria-live="polite"
                data-testid="event-mutation-pending-banner"
                data-action={inFlightAction}
              >
                <p className="status-banner__headline">
                  {inFlightAction === "merge"
                    ? "활동 통합을 저장하고 있습니다..."
                    : inFlightAction === "dissolve"
                      ? "통합 해제를 처리하고 있습니다..."
                      : inFlightAction === "split"
                        ? "범위 나누기를 저장하고 있습니다..."
                        : inFlightAction === "confirm"
                          ? "이벤트 확정을 저장하고 있습니다..."
                          : inFlightAction === "edit"
                            ? "편집 내용을 저장하고 있습니다..."
                            : "검토 제외를 처리하고 있습니다..."}
                </p>
                <p className="status-banner__detail">
                  서버 저장이 완료된 뒤 목록과 상태가 안전하게 갱신됩니다.
                </p>
                {isSlowMutation && (
                  <p
                    className={styles.slowNotice}
                    data-testid="slow-mutation-notice"
                  >
                    처리 중입니다. 서버 응답이 평소보다 지연되고 있으니 잠시만
                    기다려 주세요.
                  </p>
                )}
              </div>
            )}

            {/* Action Feedback Banner */}
            {actionNotice && !activeError && (
              <div
                className="inline-alert inline-alert--info"
                role="status"
                aria-live="polite"
                data-testid="event-action-notice"
              >
                {actionNotice}
              </div>
            )}

            {/* ER-004: 409 EVENT_VERSION_CONFLICT Recovery Banner (Zero Auto-POST!) */}
            {activeError && activeError.kind === "version_conflict" && (
              <div
                className="status-banner status-banner--warning"
                role="alert"
                aria-live="assertive"
                data-testid="version-conflict-banner"
                data-error-code={activeError.code}
              >
                <div className="status-banner__top">
                  <Badge tone="warning">동시 수정 충돌</Badge>
                  {activeError.conflictDetails && (
                    <span
                      className="mono run-id-chip"
                      data-testid="conflict-latest-meta"
                    >
                      최신 버전: v{activeError.conflictDetails.current_version}{" "}
                      · 상태:{" "}
                      {
                        formatEventStatusLabel(
                          activeError.conflictDetails.current_status
                        ).label
                      }
                    </span>
                  )}
                </div>
                <p className="status-banner__headline">
                  다른 곳에서 이 이벤트가 먼저 수정되어 자동 덮어쓰기를
                  중단했습니다
                </p>
                <p className="status-banner__detail">
                  최신 상태를 먼저 불러와 확인한 뒤 필요한 변경을 다시 적용해
                  주세요.
                </p>
                <div className="action-row">
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="reload-latest-after-conflict-button"
                    onClick={() => void handleReloadAfterConflict()}
                  >
                    <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                    최신 상태 다시 불러오기
                  </Button>
                </div>
                <DisclosureAccordion
                  title="충돌 상세 정보 보기"
                  testId="conflict-technical-details"
                  triggerTestId="conflict-technical-trigger"
                >
                  <p className="detail-box__meta mono">
                    HTTP 409 · {activeError.code}
                    {activeError.conflictDetails
                      ? ` · current_version=v${activeError.conflictDetails.current_version} · current_status=${activeError.conflictDetails.current_status} · allowed_actions=[${activeError.conflictDetails.allowed_actions.join(", ")}]`
                      : ""}
                  </p>
                  <p className="detail-box__meta">{activeError.message}</p>
                </DisclosureAccordion>
              </div>
            )}

            {/* 504 / Network Timeout Unconfirmed Error Banner (Read-Only Verify, ZERO Auto-POST!) */}
            {activeError &&
              activeError.kind !== "version_conflict" &&
              isTimeoutOrNetworkError && (
                <div
                  className="status-banner status-banner--warning"
                  role="alert"
                  aria-live="assertive"
                  data-testid="event-error-banner"
                  data-error-code={activeError.code}
                  data-unconfirmed-timeout="true"
                >
                  <div className="status-banner__top">
                    <Badge tone="warning">응답 지연 · 처리 여부 미확인</Badge>
                  </div>
                  <p className="status-banner__headline">
                    서버 응답 시간이 초과되거나 연결이 끊겨 처리 결과를 확인하지
                    못했습니다
                  </p>
                  <p className="status-banner__detail">
                    중복 반영을 방지하기 위해 자동으로 다시 전송하지 않았습니다.
                    아래 버튼으로 최신 상태를 조회해 처리 여부를 확인해 주세요.
                  </p>
                  <div className="action-row">
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid="check-mutation-status-button"
                      onClick={() => void handleCheckMutationStatus()}
                    >
                      <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                      처리 여부 확인
                    </Button>
                  </div>
                  <DisclosureAccordion
                    title="오류 코드 자세히 보기"
                    testId="event-error-technical-details"
                  >
                    <p className="detail-box__meta mono">
                      error_code: {activeError.code}
                      {activeError.httpStatus
                        ? ` · HTTP ${activeError.httpStatus}`
                        : ""}
                    </p>
                    <p className="detail-box__meta">{activeError.message}</p>
                  </DisclosureAccordion>
                </div>
              )}

            {/* Generic / CANNOT_LINK / Policy / Validation Error Banner */}
            {activeError &&
              activeError.kind !== "version_conflict" &&
              !isTimeoutOrNetworkError && (
                <div
                  className="status-banner status-banner--danger"
                  role="alert"
                  aria-live="assertive"
                  data-testid="event-error-banner"
                  data-error-code={activeError.code}
                >
                  <div className="status-banner__top">
                    <Badge tone="danger">요청 처리 불가</Badge>
                  </div>
                  <p className="status-banner__headline">
                    {activeError.message}
                  </p>
                  <DisclosureAccordion
                    title="오류 코드 자세히 보기"
                    testId="event-error-technical-details"
                  >
                    <p className="detail-box__meta mono">
                      error_code: {activeError.code}
                    </p>
                  </DisclosureAccordion>
                </div>
              )}

            {/* Global Policy Block / Deletion Pending Banner */}
            {isGlobalPolicyBlocked && (
              <div
                className="status-banner status-banner--danger"
                role="alert"
                data-testid="inbox-policy-blocked-banner"
                data-policy-status="POLICY_BLOCKED"
              >
                <div className="status-banner__top">
                  <Badge tone="danger">
                    <ShieldAlert className="ui-icon-xs" aria-hidden="true" />
                    정책 확인 필요로 변경 제한
                  </Badge>
                </div>
                <p className="status-banner__headline">
                  저장소 공개 상태 확인이 필요해 모든 편집·확정·분할·통합·해제가
                  일시 중단되었습니다
                </p>
                <p className="status-banner__detail">
                  GitHub 원본이 삭제된 것으로 분류하지 않으며, 공개 정책을 다시
                  확인한 뒤 작업을 이어갈 수 있습니다.
                </p>
              </div>
            )}

            {isGlobalDeletionPending && (
              <div
                className="status-banner status-banner--warning"
                role="alert"
                data-testid="inbox-deletion-pending-banner"
                data-policy-status="DELETION_PENDING"
              >
                <div className="status-banner__top">
                  <Badge tone="warning">
                    <ShieldAlert className="ui-icon-xs" aria-hidden="true" />
                    삭제 진행 중 잠금
                  </Badge>
                </div>
                <p className="status-banner__headline">
                  데이터 삭제 작업이 진행 중이어서 모든 검토 및 편집 액션이
                  일시 차단되었습니다
                </p>
                <p className="status-banner__detail">
                  삭제 작업이 마무리될 때까지 확정·편집·제외·분할·통합·해제를
                  실행할 수 없습니다.
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* Distinct Empty State vs UNKNOWN Incomplete Association State */}
      {!isLoadingList &&
      items.length === 0 &&
      inboxState === "ASSOCIATION_UNKNOWN_INCOMPLETE" ? (
        <section
          className="status-banner status-banner--warning"
          role="alert"
          data-testid="inbox-association-unknown-state"
          data-inbox-state="ASSOCIATION_UNKNOWN_INCOMPLETE"
        >
          <div className="status-banner__top">
            <Badge tone="warning">Pull Request 연결 확인 미완료</Badge>
          </div>
          <h3 className="status-banner__headline">
            일부 커밋의 Pull Request 연결 확인이 끝나지 않아 활동 생성이
            보류되었습니다
          </h3>
          <p className="status-banner__detail">
            검토할 활동이 없는 정상 빈 상태와 다릅니다. 연결 확인이 완료되면
            활동 목록이 자동으로 표시됩니다.
          </p>
          <DisclosureAccordion
            title="기술 상태 자세히 보기"
            testId="association-unknown-technical-details"
          >
            <p className="detail-box__meta mono">
              inbox_state: ASSOCIATION_UNKNOWN_INCOMPLETE ·
              PR_ASSOCIATION_UNKNOWN
            </p>
            {inboxNotice && <p className="detail-box__meta">{inboxNotice}</p>}
          </DisclosureAccordion>
        </section>
      ) : !isLoadingList && items.length === 0 ? (
        <section
          className="empty-state"
          data-testid="inbox-empty-eligible-state"
        >
          <p className="empty-state__title">
            {statusFilter === "ACTIVE"
              ? "검토할 활동이 없습니다"
              : "선택한 상태의 경력 이벤트가 없습니다"}
          </p>
          <p className="empty-state__body">
            {statusFilter === "ACTIVE"
              ? "불러온 기간에 해당하는 병합된 Pull Request와 기본 브랜치 커밋이 없어 정상적으로 비어 있습니다."
              : "다른 상태 탭을 선택해 활동을 확인해 보세요."}
          </p>
        </section>
      ) : (
        /* Master-Detail Event Review Split Layout */
        <div className="event-inbox-grid">
          <section
            className="card event-list-pane"
            aria-label="감지된 활동 목록"
            data-testid="event-list-pane"
          >
            <div className="subcard__header">
              <h3 className="subcard__title">활동 목록 ({items.length}건)</h3>
              <span className="field-help">선택 후 일괄 확정 또는 통합</span>
            </div>

            {/* List Top Selection Toolbar (Select All + Primary Bulk Confirm + Secondary Merge) */}
            {!isLoadingList && items.length > 0 && (
              <div
                className={`${styles.listSelectionToolbar} ${
                  checkedForMergeIds.length > 0
                    ? styles.listSelectionToolbarActive
                    : ""
                }`}
                role="region"
                aria-label="활동 선택 및 일괄 작업 도구모음"
                data-testid="merge-selection-toolbar"
              >
                <div className={styles.listSelectionRow}>
                  <label
                    className={`${styles.selectAllLabel} ${
                      selectableItems.length === 0 ||
                      isAnyMutating ||
                      isGlobalPolicyBlocked ||
                      isGlobalDeletionPending
                        ? styles.selectAllLabelDisabled
                        : ""
                    }`}
                  >
                    <input
                      ref={selectAllCheckboxRef}
                      type="checkbox"
                      aria-label="전체 선택"
                      data-testid="select-all-events-checkbox"
                      checked={allSelectableChecked}
                      disabled={
                        selectableItems.length === 0 ||
                        isAnyMutating ||
                        isGlobalPolicyBlocked ||
                        isGlobalDeletionPending
                      }
                      onChange={handleToggleSelectAll}
                    />
                    <span>전체 선택</span>
                  </label>
                  <span
                    className={styles.selectedCountText}
                    data-testid="selected-events-count"
                  >
                    {checkedForMergeIds.length > 0
                      ? `${checkedForMergeIds.length}개 선택됨`
                      : `선택 가능 ${selectableItems.length}건`}
                  </span>
                </div>

                <div className={styles.toolbarActions}>
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="bulk-confirm-selected-button"
                    disabled={
                      confirmableSelected.length === 0 ||
                      isAnyMutating ||
                      isGlobalPolicyBlocked ||
                      isGlobalDeletionPending
                    }
                    onClick={openBulkConfirmSelected}
                  >
                    <CheckCheck className="ui-icon-xs" aria-hidden="true" />
                    선택 항목 확정 ({confirmableSelected.length})
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="open-merge-modal-button"
                    disabled={
                      selectedForMerge.length < 2 ||
                      !mergeValidation.valid ||
                      isAnyMutating ||
                      isGlobalPolicyBlocked ||
                      isGlobalDeletionPending
                    }
                    onClick={() => setIsMergeModalOpen(true)}
                  >
                    <Layers className="ui-icon-xs" aria-hidden="true" />
                    통합
                  </Button>
                  {checkedForMergeIds.length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="clear-selection-button"
                      disabled={isAnyMutating}
                      onClick={() => setCheckedForMergeIds([])}
                    >
                      선택 해제
                    </Button>
                  )}
                </div>

                {selectedForMerge.length >= 2 &&
                  !mergeValidation.valid &&
                  mergeValidation.reason && (
                    <p
                      className="merge-toolbar__error"
                      role="alert"
                      data-testid="merge-validation-error"
                      data-validation-code={mergeValidation.code}
                    >
                      {mergeValidation.reason}
                    </p>
                  )}
                {selectedForMerge.length >= 2 && mergeValidation.valid && (
                  <p className="field-help">
                    같은 저장소의 활성 활동 {selectedForMerge.length}건을 하나의
                    경력 이벤트로 통합할 수 있습니다.
                  </p>
                )}
              </div>
            )}

            {isLoadingList ? (
              <p className="subcard__body">활동 목록을 불러오고 있습니다...</p>
            ) : (
              <ul className="event-list" data-testid="event-list">
                {items.map((item) => {
                  const isSelected = item.event_id === selectedEventId;
                  const isChecked = checkedForMergeIds.includes(item.event_id);
                  const summaryView = buildActivitySummaryView(item);
                  const statusBadge = formatEventStatusLabel(item.status);
                  const selectable = isEventSelectableInList(item);

                  return (
                    <li
                      key={item.event_id}
                      className={`event-list-item ${
                        isSelected ? "event-list-item--selected" : ""
                      }`}
                      data-testid={`event-list-item-${item.event_id}`}
                      data-anchor-mode={item.anchor_mode}
                      data-status={item.status}
                    >
                      <div className="event-list-item__check">
                        <input
                          type="checkbox"
                          aria-label={`${item.title} 선택`}
                          data-testid={`merge-checkbox-${item.event_id}`}
                          checked={isChecked}
                          disabled={!selectable || isAnyMutating}
                          onChange={() => handleToggleMergeCheck(item.event_id)}
                        />
                      </div>

                      <button
                        type="button"
                        className="event-list-item__body"
                        data-testid={`select-event-${item.event_id}`}
                        onClick={() => handleSelectEvent(item.event_id)}
                      >
                        <div className="status-banner__badges">
                          <Badge
                            tone={summaryView.kindTone}
                            data-testid={`list-kind-badge-${item.event_id}`}
                          >
                            {summaryView.kindLabel}
                          </Badge>
                          <Badge tone={statusBadge.tone}>
                            {statusBadge.label}
                          </Badge>
                        </div>

                        <span className="event-list-item__title">
                          {item.title}
                        </span>

                        {/* Activity summary line / metrics / paths & labels (max 3) */}
                        <div
                          data-testid={`event-list-summary-${item.event_id}`}
                        >
                          {summaryView.hasSummary ? (
                            <>
                              {summaryView.summaryLine && (
                                <span className={styles.listSummaryLine}>
                                  {summaryView.summaryLine}
                                </span>
                              )}
                              {summaryView.metricChips.length > 0 && (
                                <div className={styles.listMetricRow}>
                                  {summaryView.metricChips.map((chip) => (
                                    <span
                                      key={chip}
                                      className={`${styles.listMetricChip} mono`}
                                    >
                                      {chip}
                                    </span>
                                  ))}
                                </div>
                              )}
                              {summaryView.listPreviewChips.length > 0 && (
                                <div className={styles.listChipRow}>
                                  {summaryView.listPreviewChips.map((chip) => (
                                    <span
                                      key={`${chip.kind}-${chip.text}`}
                                      className={
                                        chip.kind === "path"
                                          ? styles.pathChip
                                          : styles.labelChip
                                      }
                                    >
                                      {chip.text}
                                    </span>
                                  ))}
                                  {summaryView.hiddenPreviewChipCount > 0 && (
                                    <span className={styles.listMetricChip}>
                                      +{summaryView.hiddenPreviewChipCount}
                                    </span>
                                  )}
                                </div>
                              )}
                            </>
                          ) : (
                            <span
                              className={styles.listSummaryEmpty}
                              data-testid={`event-list-no-summary-${item.event_id}`}
                            >
                              요약 정보 없음
                            </span>
                          )}
                        </div>

                        {item.direct_commit_badge && (
                          <span
                            className="event-list-item__sub"
                            data-testid={`list-direct-commit-meta-${item.event_id}`}
                          >
                            {item.direct_commit_badge.default_branch} 브랜치
                            직접 커밋 ({item.direct_commit_badge.abbreviated_sha}
                            ) · PR 연결 미확인
                          </span>
                        )}

                        <span className="event-list-item__meta">
                          핵심 근거 {item.evidence_count}건 · 참고 활동{" "}
                          {item.context_count}건
                          {item.anchor_mode === "USER_COMPOSITE" &&
                          item.composite_summary?.member_count
                            ? ` · 통합 활동 ${item.composite_summary.member_count}건`
                            : ""}
                        </span>

                        {item.review_flags.length > 0 && (
                          <div className="event-list-item__flags">
                            {item.review_flags.slice(0, 2).map((flag) => (
                              <Badge
                                key={flag}
                                tone={REVIEW_FLAG_CATALOG[flag].tone}
                              >
                                {REVIEW_FLAG_CATALOG[flag].label}
                              </Badge>
                            ))}
                            {item.review_flags.length > 2 && (
                              <Badge tone="neutral">
                                +{item.review_flags.length - 2}
                              </Badge>
                            )}
                          </div>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <EventDetailPanel
            event={selectedDetail}
            isLoadingDetail={isLoadingDetail}
            isMutating={isAnyMutating}
            inFlightAction={inFlightAction}
            onConfirmKeep={(ev) => void handleConfirmKeep(ev)}
            onSubmitEdit={(params) => void handleSubmitEdit(params)}
            onConfirmExclude={(params) => void handleConfirmExclude(params)}
            onOpenSplitModal={() => setIsSplitModalOpen(true)}
            onOpenDissolveModal={() => setIsDissolveModalOpen(true)}
          />
        </div>
      )}

      {/* Bottom-anchored collapsible developer simulator (does not occupy top viewport) */}
      {harness && (
        <EventReviewScenarioBar
          scenarioId={scenarioId}
          selectedEventId={selectedEventId}
          disabled={isAnyMutating || isLoadingList || isLoadingDetail}
          onScenarioChange={handleScenarioChange}
          onSimulateConcurrentUpdate={handleSimulateConcurrentUpdate}
          onReset={handleReset}
        />
      )}

      {/* Bulk Confirm Modal (Confirm -> 50-item Chunk Progress -> Summary + Retry + Next Step CTA) */}
      {isBulkModalOpen && (
        <BulkConfirmModal
          mode={bulkModalMode}
          phase={bulkModalPhase}
          targets={bulkTargets}
          isLoadingTargets={isLoadingBulkTargets}
          processedCount={bulkProcessedCount}
          totalCount={bulkTotalCount}
          currentChunkIndex={bulkChunkIndex}
          totalChunkCount={bulkTotalChunks}
          isSlow={isSlowMutation}
          summary={bulkRunSummary}
          onCancel={() => {
            if (!bulkRunningLockRef.current) {
              setIsBulkModalOpen(false);
            }
          }}
          onStartConfirm={() => void executeBulkConfirm(bulkTargets)}
          onRetryFailed={(failedIds) =>
            void handleRetryFailedBulkConfirm(failedIds)
          }
        />
      )}

      {/* Pre-Submit Merge Confirmation Modal */}
      {isMergeModalOpen && (
        <MergeConfirmModal
          selectedEvents={selectedForMerge}
          affectedImpact={mergeValidation.affectedImpact}
          isSubmitting={inFlightAction === "merge"}
          onCancel={() => setIsMergeModalOpen(false)}
          onConfirmMerge={(params) => void handleConfirmMerge(params)}
        />
      )}

      {/* Split Modal */}
      {isSplitModalOpen && selectedDetail && (
        <SplitEventModal
          event={selectedDetail}
          isSubmitting={inFlightAction === "split"}
          onCancel={() => setIsSplitModalOpen(false)}
          onConfirmSplit={(params) => void handleConfirmSplit(params)}
        />
      )}

      {/* Dissolve Modal */}
      {isDissolveModalOpen && selectedDetail && (
        <DissolveConfirmModal
          event={selectedDetail}
          isSubmitting={inFlightAction === "dissolve"}
          onCancel={() => setIsDissolveModalOpen(false)}
          onConfirmDissolve={(reason) => void handleConfirmDissolve(reason)}
        />
      )}
    </div>
  );

  if (embedded) {
    return bodyContent;
  }

  return (
    <div className="page-shell">
      <a href="#event-inbox-main" className="skip-link">
        본문으로 건너뛰기
      </a>

      <header className="page-header">
        <div className="page-header__inner page-header__inner--wide">
          <div className="page-header__nav-row">
            <div className="brand-row">
              <BrandMark />
              <div>
                <p className="brand-kicker">Career Memory</p>
                <h1 className="page-title">경력 이벤트 검토</h1>
              </div>
            </div>
            <div className="action-row">
              <Button asChild variant="outline" size="sm">
                <a href="/search" data-testid="open-memory-ops-link">
                  <Search className="ui-icon-xs" aria-hidden="true" />
                  검색 및 관리
                </a>
              </Button>
              {onBackToImport ? (
                <Button variant="ghost" size="sm" onClick={onBackToImport}>
                  <ArrowLeft className="ui-icon-xs" aria-hidden="true" />
                  프로젝트 불러오기
                </Button>
              ) : (
                <Button asChild variant="ghost" size="sm">
                  <a href="/">
                    <ArrowLeft className="ui-icon-xs" aria-hidden="true" />
                    프로젝트 불러오기
                  </a>
                </Button>
              )}
            </div>
          </div>
          <p className="page-lead">
            가져온 Pull Request와 커밋 활동을 검토해 경력 기록으로 확정하거나
            편집·분할·통합할 수 있습니다.
          </p>
        </div>
      </header>

      <main
        id="event-inbox-main"
        className="main-content main-content--wide"
        tabIndex={-1}
      >
        {bodyContent}
      </main>
    </div>
  );
}
