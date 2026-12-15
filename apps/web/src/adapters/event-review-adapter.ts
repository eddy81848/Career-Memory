import type {
  BulkConfirmWorkEventsResponse,
  DissolveWorkEventResponse,
  EventReviewError,
  EventReviewScenarioId,
  MergeWorkEventsResponse,
  SplitPartitionInput,
  SplitWorkEventResponse,
  UnsplitWorkEventResponse,
  WorkEventDetailResponse,
  WorkEventListResponse,
  WorkEventStatus,
} from "@/domain/event-review-models";

/**
 * 1:1 backend wire adapter contract for M3 Event Review & Curation (T-303 / T-304).
 *
 * All mutating commands require optimistic concurrency (`expected_version` ->
 * `If-Match: "v{expected_version}"` + JSON `expected_version`) and explicit
 * `Idempotency-Key`. Keep (확정) ALWAYS maps to `confirmWorkEvent`
 * (`POST /v1/work-events/{id}/actions/confirm`) — never a separate `/keep` route.
 */

export interface EventReviewResponseMeta {
  httpStatus?: number;
  etag?: string | null;
  cacheControl?: string | null;
  requestId?: string | null;
}

export type EventReviewResult<T> =
  | {
      ok: true;
      data: T;
      meta?: EventReviewResponseMeta;
    }
  | {
      ok: false;
      error: EventReviewError;
      meta?: EventReviewResponseMeta;
    };

export interface ListWorkEventsQuery {
  limit?: number;
  status?: WorkEventStatus | "ALL" | "ACTIVE";
  source_resource_id?: string;
  cursor?: string;
}

export interface ConfirmWorkEventInput {
  event_id: string;
  expected_version: number;
  reason?: string;
  idempotency_key?: string;
}

export interface EditWorkEventInput {
  event_id: string;
  expected_version: number;
  title: string;
  problem: string | null;
  action: string | null;
  outcome: string | null;
  reason?: string;
  idempotency_key?: string;
}

export interface RejectWorkEventInput {
  event_id: string;
  expected_version: number;
  reason?: string;
  idempotency_key?: string;
}

export interface SplitWorkEventInput {
  event_id: string;
  expected_version: number;
  reason?: string;
  idempotency_key?: string;
  partitions: SplitPartitionInput[];
}

export interface UnsplitWorkEventInput {
  event_id: string;
  expected_version: number;
  reason?: string;
  idempotency_key?: string;
}

export interface MergeWorkEventsInput {
  members: Array<{
    event_id: string;
    expected_version: number;
  }>;
  title: string;
  reason?: string;
  idempotency_key?: string;
}

export interface DissolveWorkEventInput {
  event_id: string;
  expected_version: number;
  reason?: string;
  idempotency_key?: string;
}

export interface BulkConfirmWorkEventItemInput {
  event_id: string;
  expected_version: number;
}

export interface BulkConfirmWorkEventsInput {
  items: BulkConfirmWorkEventItemInput[];
  reason?: string;
  idempotency_key?: string;
}

export interface RevokeEventConstraintsInput {
  constraint_ids: string[];
  reason?: string;
  idempotency_key?: string;
}

export interface RevokeEventConstraintsResponse {
  revoked_constraint_ids: string[];
  already_revoked_constraint_ids: string[];
}

export interface RewindPipelineInput {
  source_resource_id: string;
  target_step: 1 | 2 | 3;
  reason?: string;
  idempotency_key?: string;
}

export interface RewindPipelineResponse {
  source_resource_id: string;
  target_step: 1 | 2 | 3;
  rewind_timestamp: string;
  reset_work_events_count: number;
  superseded_composite_count: number;
  superseded_segment_count: number;
  revoked_constraints_count: number;
  superseded_facts_count: number;
  superseded_claims_count: number;
  invalidated_exports_count: number;
}

export interface EventReviewAdapter {
  listWorkEvents(
    query?: ListWorkEventsQuery
  ): Promise<EventReviewResult<WorkEventListResponse>>;

  getWorkEventDetail(
    eventId: string
  ): Promise<EventReviewResult<WorkEventDetailResponse>>;

  /** Keep (확정) -> POST /v1/work-events/{id}/actions/confirm */
  confirmWorkEvent(
    input: ConfirmWorkEventInput
  ): Promise<EventReviewResult<WorkEventDetailResponse>>;

  /** Bulk confirm (일괄 확정) -> POST /v1/work-events/actions/bulk-confirm (404/405 fallback to single confirm) */
  bulkConfirmWorkEvents(
    input: BulkConfirmWorkEventsInput
  ): Promise<EventReviewResult<BulkConfirmWorkEventsResponse>>;

  /** Edit (편집) -> PATCH /v1/work-events/{id} */
  editWorkEvent(
    input: EditWorkEventInput
  ): Promise<EventReviewResult<WorkEventDetailResponse>>;

  /** Exclude (제외) -> POST /v1/work-events/{id}/actions/reject */
  rejectWorkEvent(
    input: RejectWorkEventInput
  ): Promise<EventReviewResult<WorkEventDetailResponse>>;

  /** Restore excluded (제외 복원) -> POST /v1/work-events/{id}/actions/reopen */
  reopenWorkEvent?(
    input: RejectWorkEventInput
  ): Promise<EventReviewResult<WorkEventDetailResponse>>;

  /** Split (범위 분할) -> POST /v1/work-events/{id}/actions/split */
  splitWorkEvent(
    input: SplitWorkEventInput
  ): Promise<EventReviewResult<SplitWorkEventResponse>>;

  /** Unsplit (분할 취소 · 원본 작업 복원) -> POST /v1/work-events/{id}/actions/unsplit */
  unsplitWorkEvent?(
    input: UnsplitWorkEventInput
  ): Promise<EventReviewResult<UnsplitWorkEventResponse>>;

  /** Merge (USER_COMPOSITE 수동 병합) -> POST /v1/work-events/actions/merge */
  mergeWorkEvents(
    input: MergeWorkEventsInput
  ): Promise<EventReviewResult<MergeWorkEventsResponse>>;

  /** Dissolve (USER_COMPOSITE 병합 해제) -> POST /v1/work-events/{id}/actions/dissolve */
  dissolveWorkEvent(
    input: DissolveWorkEventInput
  ): Promise<EventReviewResult<DissolveWorkEventResponse>>;

  /** Explicitly revoke SPLIT/USER pairwise CANNOT_LINK constraints (never POLICY) -> POST /v1/work-events/constraints/actions/revoke */
  revokeEventConstraints?(
    input: RevokeEventConstraintsInput
  ): Promise<EventReviewResult<RevokeEventConstraintsResponse>>;

  /** ER-012 non-destructive fresh-start rewind of downstream artifacts after target_step -> POST /v1/work-events/actions/rewind-pipeline */
  rewindPipeline?(
    input: RewindPipelineInput
  ): Promise<EventReviewResult<RewindPipelineResponse>>;
}

export interface EventReviewHarnessControls {
  setScenario(scenarioId: EventReviewScenarioId): void;
  getScenario(): EventReviewScenarioId;
  simulateConcurrentUpdate(eventId: string): void;
  reset(): void;
}
