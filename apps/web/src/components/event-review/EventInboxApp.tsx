"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Layers,
  RefreshCw,
  Search,
  ShieldAlert,
} from "lucide-react";
import type {
  EventReviewAdapter,
  EventReviewHarnessControls,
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
  computeActiveTopLevelCount,
  formatAnchorModeBadge,
  formatEventStatusLabel,
  isEventMutationBlockedByPolicyOrDeletion,
  REVIEW_FLAG_CATALOG,
  validateMergeSelection,
} from "@/domain/event-review-presenter";
import { DissolveConfirmModal } from "./DissolveConfirmModal";
import { EventDetailPanel } from "./EventDetailPanel";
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
}

type StatusFilterValue = "ACTIVE" | WorkEventStatus;

export function EventInboxApp({
  adapter: injectedAdapter,
  harness: injectedHarness,
  sourceResourceId,
  repositoryLabel = "seoyeon-lab-demo/ledger-engine",
  embedded = false,
  onBackToImport,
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
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [activeError, setActiveError] = useState<EventReviewError | null>(null);

  const [isMergeModalOpen, setIsMergeModalOpen] = useState(false);
  const [isSplitModalOpen, setIsSplitModalOpen] = useState(false);
  const [isDissolveModalOpen, setIsDissolveModalOpen] = useState(false);

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadDetail = useCallback(
    async (eventId: string) => {
      setIsLoadingDetail(true);
      const res = await adapter.getWorkEventDetail(eventId);
      if (!isMountedRef.current) return;
      setIsLoadingDetail(false);
      if (res.ok) {
        setDetailsById((prev) => ({ ...prev, [eventId]: res.data }));
      } else {
        setActiveError(res.error);
      }
    },
    [adapter]
  );

  const loadList = useCallback(
    async (options?: {
      filter?: StatusFilterValue;
      preserveSelectedId?: string | null;
      clearError?: boolean;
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
          : selectedEventId;

      const nextSelected =
        candidateId && listData.items.some((i) => i.event_id === candidateId)
          ? candidateId
          : listData.items[0]?.event_id ?? null;

      setSelectedEventId(nextSelected);
      setCheckedForMergeIds((prev) =>
        prev.filter((id) => listData.items.some((i) => i.event_id === id))
      );

      if (nextSelected) {
        await loadDetail(nextSelected);
      }
    },
    [adapter, loadDetail, selectedEventId, sourceResourceId, statusFilter]
  );

  useEffect(() => {
    void loadList({ filter: statusFilter, clearError: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, sourceResourceId, adapter]);

  // Preload details for merge-checked items so CANNOT_LINK constraints & downstream impact are exact
  useEffect(() => {
    for (const id of checkedForMergeIds) {
      if (!detailsById[id]) {
        void loadDetail(id);
      }
    }
  }, [checkedForMergeIds, detailsById, loadDetail]);

  const selectedDetail = selectedEventId
    ? detailsById[selectedEventId] ?? null
    : null;

  const selectedForMerge = useMemo(
    () => items.filter((item) => checkedForMergeIds.includes(item.event_id)),
    [items, checkedForMergeIds]
  );

  const mergeValidation = useMemo(
    () => validateMergeSelection(selectedForMerge, detailsById),
    [selectedForMerge, detailsById]
  );

  const handleSelectEvent = (eventId: string) => {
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

  // --- 6 Curation Actions (STRICTLY NON-OPTIMISTIC: UI never updates before server 200!) ---

  const handleConfirmKeep = async (event: WorkEventDetailResponse) => {
    if (inFlightAction !== null) return;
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
    await loadList({ preserveSelectedId: res.data.event_id });
  };

  const handleSubmitEdit = async (params: {
    event: WorkEventDetailResponse;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
    reason: string;
  }) => {
    if (inFlightAction !== null) return;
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
    await loadList({ preserveSelectedId: res.data.event_id });
  };

  const handleConfirmExclude = async (params: {
    event: WorkEventDetailResponse;
    reason: string;
  }) => {
    if (inFlightAction !== null) return;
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
    await loadList({ preserveSelectedId: res.data.event_id });
  };

  const handleConfirmSplit = async (params: {
    partitions: SplitPartitionInput[];
    reason: string;
  }) => {
    if (inFlightAction !== null || !selectedDetail) return;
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
    await loadList({ preserveSelectedId: firstSegment?.event_id ?? null });
  };

  const handleConfirmMerge = async (params: {
    title: string;
    reason: string;
  }) => {
    if (inFlightAction !== null || !mergeValidation.valid) return;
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
    await loadList({ preserveSelectedId: composite.event_id });
  };

  const handleConfirmDissolve = async (reason: string) => {
    if (inFlightAction !== null || !selectedDetail) return;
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
    await loadList({ preserveSelectedId: firstRestored?.event_id ?? null });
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

  const handleScenarioChange = (nextScenario: EventReviewScenarioId) => {
    if (!harness) return;
    harness.setScenario(nextScenario);
    setScenarioId(nextScenario);
    setCheckedForMergeIds([]);
    setDetailsById({});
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
                    {countsByStatus.CANDIDATE ?? 0}건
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

            {/* Status Filter Tabs */}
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
                    label: `검토 대기 (${countsByStatus.CANDIDATE ?? 0})`,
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

            {/* Generic / CANNOT_LINK / Policy / Validation Error Banner */}
            {activeError && activeError.kind !== "version_conflict" && (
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
                <p className="status-banner__headline">{activeError.message}</p>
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

            {/* Merge Selection Toolbar */}
            {checkedForMergeIds.length > 0 && (
              <div
                className="merge-toolbar"
                role="region"
                aria-label="활동 통합 선택 도구모음"
                data-testid="merge-selection-toolbar"
              >
                <div className="merge-toolbar__info">
                  <strong>{checkedForMergeIds.length}개 활동 선택됨</strong>
                  {!mergeValidation.valid && mergeValidation.reason && (
                    <p
                      className="merge-toolbar__error"
                      role="alert"
                      data-testid="merge-validation-error"
                      data-validation-code={mergeValidation.code}
                    >
                      {mergeValidation.reason}
                    </p>
                  )}
                  {mergeValidation.valid && (
                    <p className="field-help">
                      같은 저장소의 활성 활동 {selectedForMerge.length}건을
                      하나의 경력 이벤트로 통합할 수 있습니다.
                    </p>
                  )}
                </div>
                <div className="action-row">
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="open-merge-modal-button"
                    disabled={
                      !mergeValidation.valid ||
                      inFlightAction !== null ||
                      isGlobalPolicyBlocked ||
                      isGlobalDeletionPending
                    }
                    onClick={() => setIsMergeModalOpen(true)}
                  >
                    <Layers className="ui-icon-xs" aria-hidden="true" />
                    선택한 활동 통합하기
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setCheckedForMergeIds([])}
                  >
                    선택 해제
                  </Button>
                </div>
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
              <span className="field-help">통합할 항목 선택</span>
            </div>

            {isLoadingList ? (
              <p className="subcard__body">활동 목록을 불러오고 있습니다...</p>
            ) : (
              <ul className="event-list" data-testid="event-list">
                {items.map((item) => {
                  const isSelected = item.event_id === selectedEventId;
                  const isChecked = checkedForMergeIds.includes(item.event_id);
                  const anchorBadge = formatAnchorModeBadge(item);
                  const statusBadge = formatEventStatusLabel(item.status);
                  const itemBlocked =
                    isEventMutationBlockedByPolicyOrDeletion(item);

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
                          aria-label={`${item.title} 통합 대상 선택`}
                          data-testid={`merge-checkbox-${item.event_id}`}
                          checked={isChecked}
                          disabled={
                            itemBlocked ||
                            inFlightAction !== null ||
                            item.status === "SUPERSEDED"
                          }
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
                          <Badge tone={anchorBadge.tone}>
                            {anchorBadge.label}
                          </Badge>
                          <Badge tone={statusBadge.tone}>
                            {statusBadge.label}
                          </Badge>
                        </div>

                        <span className="event-list-item__title">
                          {item.title}
                        </span>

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
            isMutating={inFlightAction !== null}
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
          disabled={inFlightAction !== null || isLoadingList || isLoadingDetail}
          onScenarioChange={handleScenarioChange}
          onSimulateConcurrentUpdate={handleSimulateConcurrentUpdate}
          onReset={handleReset}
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
              <span className="brand-mark" aria-hidden="true">
                CM
              </span>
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
