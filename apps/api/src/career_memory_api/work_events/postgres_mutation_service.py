"""PostgreSQL 18 Atomic Event Review & Curation Mutation Service (T-304 · T-304A · T-304B).

Executes every mutation strictly inside ``workspace_scoped_transaction`` under the
least-privilege ``cm_api_app`` role (NOBYPASSRLS + FORCE RLS) with:
1. Deterministic UUID-ascending row locking (``ORDER BY id ASC FOR UPDATE``) to prevent deadlocks.
2. In-transaction re-verification of live ``source_resources`` policy & ``deletion_jobs`` fences
   (``403 SOURCE_POLICY_BLOCKED`` / ``409 DELETION_PENDING`` with zero side effects).
3. Request-fingerprint idempotency via append-only ``public.review_actions`` (exact replay returns
   stored outcome without duplicate transitions; conflicting key reuse raises ``409 IDEMPOTENCY_CONFLICT``).
4. Optimistic concurrency via ``expected_version`` and optional ``If-Match`` header
   (``409 EVENT_VERSION_CONFLICT`` carrying current_version/current_status/etag/allowed_actions).
5. Append-only ``public.work_event_versions`` snapshots, ``public.event_constraints`` pairwise
   ``CANNOT_LINK`` guards, ``public.outbox_events`` downstream invalidation/regeneration intents,
   ``public.audit_events`` records, and Plan C non-raw JSONB enforcement throughout.
6. Optional ``before_commit_hook`` for deterministic concurrency barriers and rollback testing.
"""

from __future__ import annotations

import hashlib
import inspect
import json
import uuid
from collections.abc import Callable, Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import psycopg

from career_memory_api.auth.postgres_guard import workspace_scoped_transaction
from career_memory_api.authz import WorkspaceAccessContext
from career_memory_api.event_candidates.postgres_builder import (
    _abbreviate_sha,
    _as_str_list,
    _is_placeholder_title,
    _optional_int,
)
from career_memory_api.event_candidates.summary_builder import (
    build_direct_commit_summary_metadata,
    build_pr_summary_metadata,
)
from career_memory_api.github_provider.models import sanitize_single_line_title
from career_memory_api.jobs.models import AuditActorType
from career_memory_api.schema_contracts.enums import (
    EventConstraintOrigin,
    EventConstraintStatus,
    EventConstraintType,
    EventMembershipOrigin,
    EventMembershipRelationClass,
    PrAssociationState,
    RecordOrigin,
    ResourceVisibility,
    ReviewActionType,
    ReviewTargetType,
    SourceObjectLifecycleState,
    SourceObjectType,
    WorkEventAnchorMode,
    WorkEventStatus,
)
from career_memory_api.schema_contracts.metadata_guard import assert_no_forbidden_raw_keys
from career_memory_api.work_events.history import (
    append_event_version_snapshot,
    insert_event_version_snapshot_single_sql,
    record_work_event_review_action,
)
from career_memory_api.work_events.models import (
    AffectedDownstreamImpact,
    BulkConfirmResultItem,
    BulkConfirmWorkEventsRequest,
    BulkConfirmWorkEventsResponse,
    ConfirmWorkEventRequest,
    DissolveWorkEventRequest,
    DissolveWorkEventResponse,
    EditWorkEventRequest,
    MergeWorkEventsRequest,
    MergeWorkEventsResponse,
    RejectWorkEventRequest,
    ReopenWorkEventRequest,
    RevokeEventConstraintsRequest,
    RevokeEventConstraintsResponse,
    RewindPipelineRequest,
    RewindPipelineResponse,
    SplitPairwiseConstraintItem,
    SplitWorkEventRequest,
    SplitWorkEventResponse,
    StaleDownstreamImpact,
    UnsplitWorkEventRequest,
    UnsplitWorkEventResponse,
    WorkEventDetailResponse,
    WorkEventError,
    WorkEventPolicyState,
    compute_allowed_actions,
    format_work_event_etag,
    has_non_empty_anchor_scope,
    parse_if_match_version,
    resolve_idempotency_key,
)
from career_memory_api.work_events.postgres_read_service import PostgresWorkEventsReadService
from career_memory_api.work_events.relations import (
    check_merge_cannot_link_conflicts,
    record_pairwise_cannot_link,
    record_source_relation,
)
from career_memory_api.workspace_resources import WorkspaceResourceNotFoundError

ConnectionFactory = Callable[[], AbstractContextManager[psycopg.Connection]]
BeforeCommitHook = Callable[..., None]


@dataclass(frozen=True, slots=True)
class _LockedWorkEvent:
    event_id: str
    primary_anchor_source_object_id: str | None
    anchor_mode: WorkEventAnchorMode
    anchor_scope: dict[str, Any] | None
    version: int
    title: str
    problem: str | None
    action: str | None
    outcome: str | None
    summary_metadata: dict[str, Any]
    status: WorkEventStatus
    created_by: RecordOrigin
    occurred_start_at: datetime | None
    occurred_end_at: datetime | None
    is_active_composite_member: bool = False
    has_current_version_snapshot: bool = False


@dataclass(frozen=True, slots=True)
class _NormalizedPartition:
    title: str
    problem: str | None
    action: str | None
    outcome: str | None
    source_object_ids: list[str]
    file_paths: list[str]
    diff_hunks: list[str]
    review_thread_ids: list[str]
    content_unit_ids: list[str]


def _parse_uuid_or_none(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError, AttributeError):
        return None


def _dedupe_clean_strings(items: Sequence[str]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for raw in items:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return result


def _compute_request_fingerprint(payload: dict[str, Any]) -> str:
    canonical = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return f"sha256:{hashlib.sha256(canonical.encode('utf-8')).hexdigest()}"


def _invoke_before_commit_hook(
    hook: BeforeCommitHook | None,
    *,
    action: str,
    cur: psycopg.Cursor,
) -> None:
    if hook is None:
        return
    sig = inspect.signature(hook)
    params = [
        p
        for p in sig.parameters.values()
        if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in sig.parameters.values())
    if has_varargs or len(params) >= 2:
        hook(action, cur)
    elif len(params) == 1:
        hook(action)
    else:
        hook()


class PostgresWorkEventMutationService:
    """Transactional PG18 domain service implementing all 6 WorkEvent curation commands."""

    def __init__(
        self,
        *,
        api_connection_factory: ConnectionFactory,
        before_commit_hook: BeforeCommitHook | None = None,
        search_indexer: Any | None = None,
        now_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self._api_connection_factory = api_connection_factory
        self._before_commit_hook = before_commit_hook
        self._search_indexer = search_indexer
        self._now_fn = now_fn or (lambda: datetime.now(UTC))

    def _sync_search_events_if_configured(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_ids: Sequence[str],
        now: datetime,
    ) -> None:
        if self._search_indexer is None or not event_ids:
            return
        if len(event_ids) > 1 and hasattr(self._search_indexer, "sync_work_events_batch_in_tx"):
            self._search_indexer.sync_work_events_batch_in_tx(
                cur, workspace_id=workspace_id, event_ids=list(event_ids), now=now
            )
            return
        for eid in event_ids:
            self._search_indexer.sync_work_event_in_tx(
                cur, workspace_id=workspace_id, event_id=eid, now=now
            )

    # =========================================================================
    # 1. CONFIRM (POST /v1/work-events/{id}/actions/confirm, UI Keep)
    # =========================================================================
    def confirm_work_event(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        request: ConfirmWorkEventRequest,
        idempotency_key_header: str | None = None,
        if_match_header: str | None = None,
    ) -> WorkEventDetailResponse:
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )
        self._assert_if_match_matches(if_match_header, request.expected_version)

        ev_uuid = _parse_uuid_or_none(event_id)
        if ev_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_request_fingerprint(
            {
                "action": ReviewActionType.CONFIRM.value,
                "event_id": ev_uuid,
                "expected_version": request.expected_version,
                "reason": request.reason,
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid]
                )
                ev = locked.get(ev_uuid)
                if ev is None:
                    raise WorkspaceResourceNotFoundError()

                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )

                replay = self._check_idempotency_replay(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.CONFIRM,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                    expected_target_id=ev_uuid,
                )
                if replay is not None:
                    return PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                        cur, workspace_id=access.workspace_id, event_id=ev_uuid
                    )

                is_active_top = self._is_active_top_level_from_locked(ev)
                self._assert_expected_version(
                    ev, expected_version=request.expected_version, is_active_top_level=is_active_top
                )

                if ev.status is WorkEventStatus.CONFIRMED and is_active_top:
                    raise WorkEventError(
                        status_code=409,
                        code="EVENT_ALREADY_CONFIRMED",
                        message="WorkEvent is already CONFIRMED.",
                    )
                if not is_active_top or ev.status not in (
                    WorkEventStatus.CANDIDATE,
                    WorkEventStatus.STALE,
                ):
                    raise WorkEventError(
                        status_code=409,
                        code="EVENT_NOT_ACTIVE",
                        message=f"WorkEvent in status {ev.status.value} cannot be confirmed.",
                    )

                now = self._now_fn()
                self._ensure_version_snapshot_exists(
                    cur, workspace_id=access.workspace_id, event=ev, created_at=now
                )

                next_version = ev.version + 1
                action_meta = {
                    "origin": "USER",
                    "request_fingerprint": fingerprint,
                    "expected_version": request.expected_version,
                    "result_event_id": ev_uuid,
                    "result_version": next_version,
                }
                review_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=ev_uuid,
                    action=ReviewActionType.CONFIRM,
                    actor_user_id=access.user.user_id,
                    from_version=ev.version,
                    to_version=next_version,
                    idempotency_key=idem_key,
                    reason=request.reason,
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                cur.execute(
                    """
                    UPDATE public.work_events
                    SET status = 'CONFIRMED',
                        version = %s,
                        reviewed_at = %s,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (next_version, now, now, access.workspace_id, ev_uuid),
                )

                insert_event_version_snapshot_single_sql(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    version=next_version,
                    anchor_mode=ev.anchor_mode.value,
                    primary_anchor_source_object_id=ev.primary_anchor_source_object_id,
                    anchor_scope=ev.anchor_scope,
                    title=ev.title,
                    problem=ev.problem,
                    action=ev.action,
                    outcome=ev.outcome,
                    summary_metadata=ev.summary_metadata,
                    status=WorkEventStatus.CONFIRMED.value,
                    created_by=ev.created_by.value,
                    created_by_review_action_id=review_action.review_action_id,
                    occurred_start_at=ev.occurred_start_at,
                    occurred_end_at=ev.occurred_end_at,
                    created_at=now,
                )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_CONFIRMED",
                    target_id=ev_uuid,
                    metadata={
                        "from_version": ev.version,
                        "to_version": next_version,
                        "from_status": ev.status.value,
                        "to_status": WorkEventStatus.CONFIRMED.value,
                        "review_action_id": review_action.review_action_id,
                    },
                    created_at=now,
                )

                self._sync_search_events_if_configured(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid], now=now
                )
                detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=ev_uuid
                )
                _invoke_before_commit_hook(self._before_commit_hook, action="CONFIRM", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )
                return detail

    # =========================================================================
    # 1B. BULK CONFIRM (POST /v1/work-events/actions/bulk-confirm, C2)
    # =========================================================================
    def bulk_confirm_work_events(
        self,
        access: WorkspaceAccessContext,
        *,
        request: BulkConfirmWorkEventsRequest,
        idempotency_key_header: str | None = None,
    ) -> BulkConfirmWorkEventsResponse:
        """Confirm 1..100 WorkEvents in one transaction with per-item SAVEPOINT isolation (C2)."""
        if not request.items or len(request.items) > 100:
            raise WorkEventError(
                status_code=422,
                code="INVALID_BULK_CONFIRM_REQUEST",
                message="items must contain between 1 and 100 entries.",
            )

        normalized_items: list[tuple[str, str | None, int]] = []
        seen_ids: set[str] = set()
        valid_uuids: list[str] = []
        for item in request.items:
            raw_id = item.event_id.strip()
            parsed_uuid = _parse_uuid_or_none(raw_id)
            dedupe_key = parsed_uuid if parsed_uuid is not None else raw_id.lower()
            if dedupe_key in seen_ids:
                raise WorkEventError(
                    status_code=422,
                    code="DUPLICATE_BULK_CONFIRM_EVENT_ID",
                    message=f"Duplicate event_id in bulk-confirm request: {raw_id}.",
                )
            seen_ids.add(dedupe_key)
            normalized_items.append((parsed_uuid or raw_id, parsed_uuid, item.expected_version))
            if parsed_uuid is not None:
                valid_uuids.append(parsed_uuid)

        clean_reason = request.reason.strip() if isinstance(request.reason, str) and request.reason.strip() else None
        batch_key_prefix = (
            idempotency_key_header.strip()[:120]
            if isinstance(idempotency_key_header, str) and idempotency_key_header.strip()
            else f"bulk-confirm:{uuid.uuid4()}"
        )
        now = self._now_fn()

        results: list[BulkConfirmResultItem] = []
        confirmed_count = 0
        skipped_count = 0
        failed_count = 0
        confirmed_events: list[_LockedWorkEvent] = []

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                locked = (
                    self._lock_events_ordered(
                        cur, workspace_id=access.workspace_id, event_ids=valid_uuids
                    )
                    if valid_uuids
                    else {}
                )
                policy_by_event = self._evaluate_live_policy_map(
                    cur, workspace_id=access.workspace_id, events=list(locked.values())
                )

                for display_id, ev_uuid, expected_version in normalized_items:
                    ev = locked.get(ev_uuid) if ev_uuid is not None else None
                    if ev is None:
                        # Conceal missing, malformed, and cross-workspace IDs identically (no leak).
                        results.append(
                            BulkConfirmResultItem(
                                event_id=display_id,
                                outcome="SKIPPED",
                                version=None,
                                error_code="RESOURCE_NOT_FOUND",
                            )
                        )
                        skipped_count += 1
                        continue

                    policy_state = policy_by_event.get(ev.event_id, WorkEventPolicyState.ALLOWED)
                    if policy_state is WorkEventPolicyState.DELETION_PENDING:
                        results.append(
                            BulkConfirmResultItem(
                                event_id=ev.event_id,
                                outcome="SKIPPED",
                                version=None,
                                error_code="DELETION_PENDING",
                            )
                        )
                        skipped_count += 1
                        continue
                    if policy_state is WorkEventPolicyState.POLICY_BLOCKED:
                        results.append(
                            BulkConfirmResultItem(
                                event_id=ev.event_id,
                                outcome="SKIPPED",
                                version=None,
                                error_code="SOURCE_POLICY_BLOCKED",
                            )
                        )
                        skipped_count += 1
                        continue

                    item_idem_key = f"{batch_key_prefix}:{ev.event_id}"[:256]
                    item_fp = _compute_request_fingerprint(
                        {
                            "action": ReviewActionType.CONFIRM.value,
                            "event_id": ev.event_id,
                            "expected_version": expected_version,
                            "reason": clean_reason,
                            "bulk_confirm": True,
                        }
                    )
                    item_replay = self._check_idempotency_replay(
                        cur,
                        workspace_id=access.workspace_id,
                        action=ReviewActionType.CONFIRM,
                        idempotency_key=item_idem_key,
                        fingerprint=item_fp,
                        expected_target_id=ev.event_id,
                    )
                    if item_replay is not None:
                        results.append(
                            BulkConfirmResultItem(
                                event_id=ev.event_id,
                                outcome="CONFIRMED",
                                version=item_replay.to_version or ev.version,
                                error_code=None,
                            )
                        )
                        confirmed_count += 1
                        continue

                    is_active_top = self._is_active_top_level_from_locked(ev)
                    if ev.status is WorkEventStatus.CONFIRMED and is_active_top:
                        if ev.version == expected_version:
                            results.append(
                                BulkConfirmResultItem(
                                    event_id=ev.event_id,
                                    outcome="ALREADY_CONFIRMED",
                                    version=ev.version,
                                    error_code=None,
                                )
                            )
                            skipped_count += 1
                        else:
                            results.append(
                                BulkConfirmResultItem(
                                    event_id=ev.event_id,
                                    outcome="CONFLICT",
                                    version=ev.version,
                                    error_code="EVENT_VERSION_CONFLICT",
                                )
                            )
                            failed_count += 1
                        continue

                    if not is_active_top or ev.status not in (
                        WorkEventStatus.CANDIDATE,
                        WorkEventStatus.STALE,
                    ):
                        results.append(
                            BulkConfirmResultItem(
                                event_id=ev.event_id,
                                outcome="SKIPPED",
                                version=ev.version,
                                error_code="EVENT_NOT_ACTIVE",
                            )
                        )
                        skipped_count += 1
                        continue

                    if ev.version != expected_version:
                        results.append(
                            BulkConfirmResultItem(
                                event_id=ev.event_id,
                                outcome="CONFLICT",
                                version=ev.version,
                                error_code="EVENT_VERSION_CONFLICT",
                            )
                        )
                        failed_count += 1
                        continue

                    # Per-item SAVEPOINT: failure on one item never rolls back other items.
                    next_version = ev.version + 1
                    try:
                        with conn.transaction():
                            self._ensure_version_snapshot_exists(
                                cur, workspace_id=access.workspace_id, event=ev, created_at=now
                            )
                            action_meta = {
                                "origin": "USER",
                                "request_fingerprint": item_fp,
                                "expected_version": expected_version,
                                "result_event_id": ev.event_id,
                                "result_version": next_version,
                                "bulk_confirm": True,
                            }
                            review_action = record_work_event_review_action(
                                cur,
                                workspace_id=access.workspace_id,
                                target_event_id=ev.event_id,
                                action=ReviewActionType.CONFIRM,
                                actor_user_id=access.user.user_id,
                                from_version=ev.version,
                                to_version=next_version,
                                idempotency_key=item_idem_key,
                                reason=clean_reason,
                                origin="USER",
                                action_metadata=action_meta,
                                created_at=now,
                            )
                            cur.execute(
                                """
                                UPDATE public.work_events
                                SET status = 'CONFIRMED',
                                    version = %s,
                                    reviewed_at = %s,
                                    updated_at = %s
                                WHERE workspace_id = %s::uuid
                                  AND id = %s::uuid
                                """,
                                (next_version, now, now, access.workspace_id, ev.event_id),
                            )
                            insert_event_version_snapshot_single_sql(
                                cur,
                                workspace_id=access.workspace_id,
                                event_id=ev.event_id,
                                version=next_version,
                                anchor_mode=ev.anchor_mode.value,
                                primary_anchor_source_object_id=ev.primary_anchor_source_object_id,
                                anchor_scope=ev.anchor_scope,
                                title=ev.title,
                                problem=ev.problem,
                                action=ev.action,
                                outcome=ev.outcome,
                                summary_metadata=ev.summary_metadata,
                                status=WorkEventStatus.CONFIRMED.value,
                                created_by=ev.created_by.value,
                                created_by_review_action_id=review_action.review_action_id,
                                occurred_start_at=ev.occurred_start_at,
                                occurred_end_at=ev.occurred_end_at,
                                created_at=now,
                            )
                            self._record_audit_event(
                                cur,
                                workspace_id=access.workspace_id,
                                actor_user_id=access.user.user_id,
                                action="WORK_EVENT_CONFIRMED",
                                target_id=ev.event_id,
                                metadata={
                                    "from_version": ev.version,
                                    "to_version": next_version,
                                    "from_status": ev.status.value,
                                    "to_status": WorkEventStatus.CONFIRMED.value,
                                    "review_action_id": review_action.review_action_id,
                                    "bulk_confirm": True,
                                },
                                created_at=now,
                            )
                            if self._before_commit_hook is not None:
                                _invoke_before_commit_hook(
                                    self._before_commit_hook,
                                    action=f"BULK_CONFIRM:{ev.event_id}",
                                    cur=cur,
                                )
                                self._enforce_live_policy_and_deletion_fence(
                                    cur, workspace_id=access.workspace_id, events=[ev]
                                )
                    except WorkEventError as exc:
                        if exc.code in ("DELETION_PENDING", "SOURCE_POLICY_BLOCKED", "EVENT_NOT_ACTIVE"):
                            results.append(
                                BulkConfirmResultItem(
                                    event_id=ev.event_id,
                                    outcome="SKIPPED",
                                    version=None if exc.code in ("DELETION_PENDING", "SOURCE_POLICY_BLOCKED") else ev.version,
                                    error_code=exc.code,
                                )
                            )
                            skipped_count += 1
                        elif exc.code == "EVENT_VERSION_CONFLICT":
                            results.append(
                                BulkConfirmResultItem(
                                    event_id=ev.event_id,
                                    outcome="CONFLICT",
                                    version=ev.version,
                                    error_code=exc.code,
                                )
                            )
                            failed_count += 1
                        else:
                            results.append(
                                BulkConfirmResultItem(
                                    event_id=ev.event_id,
                                    outcome="FAILED",
                                    version=None,
                                    error_code=exc.code,
                                )
                            )
                            failed_count += 1
                        continue
                    except Exception:  # noqa: BLE001
                        results.append(
                            BulkConfirmResultItem(
                                event_id=ev.event_id,
                                outcome="FAILED",
                                version=None,
                                error_code="CONFIRM_FAILED",
                            )
                        )
                        failed_count += 1
                        continue

                    confirmed_events.append(ev)
                    confirmed_count += 1
                    results.append(
                        BulkConfirmResultItem(
                            event_id=ev.event_id,
                            outcome="CONFIRMED",
                            version=next_version,
                            error_code=None,
                        )
                    )

                if confirmed_events:
                    self._sync_search_events_if_configured(
                        cur,
                        workspace_id=access.workspace_id,
                        event_ids=[e.event_id for e in confirmed_events],
                        now=now,
                    )

        return BulkConfirmWorkEventsResponse(
            results=results,
            confirmed_count=confirmed_count,
            skipped_count=skipped_count,
            failed_count=failed_count,
        )

    # =========================================================================
    # 2. EDIT (PATCH /v1/work-events/{id})
    # =========================================================================
    def edit_work_event(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        request: EditWorkEventRequest,
        idempotency_key_header: str | None = None,
        if_match_header: str | None = None,
    ) -> WorkEventDetailResponse:
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )
        self._assert_if_match_matches(if_match_header, request.expected_version)

        clean_title = request.title.strip()
        if not clean_title:
            raise WorkEventError(
                status_code=422,
                code="INVALID_EDIT_REQUEST",
                message="title must be a non-empty string.",
            )

        ev_uuid = _parse_uuid_or_none(event_id)
        if ev_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_request_fingerprint(
            {
                "action": ReviewActionType.EDIT.value,
                "event_id": ev_uuid,
                "expected_version": request.expected_version,
                "title": clean_title,
                "problem": request.problem,
                "action_text": request.action,
                "outcome": request.outcome,
                "reason": request.reason,
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid]
                )
                ev = locked.get(ev_uuid)
                if ev is None:
                    raise WorkspaceResourceNotFoundError()

                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )

                replay = self._check_idempotency_replay(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.EDIT,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                    expected_target_id=ev_uuid,
                )
                if replay is not None:
                    return PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                        cur, workspace_id=access.workspace_id, event_id=ev_uuid
                    )

                is_active_top = self._is_active_top_level(
                    cur, workspace_id=access.workspace_id, event=ev
                )
                self._assert_expected_version(
                    ev, expected_version=request.expected_version, is_active_top_level=is_active_top
                )

                if not is_active_top or ev.status not in (
                    WorkEventStatus.CANDIDATE,
                    WorkEventStatus.CONFIRMED,
                    WorkEventStatus.STALE,
                ):
                    raise WorkEventError(
                        status_code=409,
                        code="EVENT_NOT_ACTIVE",
                        message=f"WorkEvent in status {ev.status.value} cannot be edited.",
                    )

                now = self._now_fn()
                self._ensure_version_snapshot_exists(
                    cur, workspace_id=access.workspace_id, event=ev, created_at=now
                )

                next_version = ev.version + 1
                stale_facts, stale_claims, stale_exports = self._mark_downstream_stale(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid], now=now
                )

                action_meta = {
                    "origin": "USER",
                    "request_fingerprint": fingerprint,
                    "expected_version": request.expected_version,
                    "result_event_id": ev_uuid,
                    "result_version": next_version,
                    "stale_fact_count": stale_facts,
                    "stale_claim_count": stale_claims,
                    "stale_export_count": stale_exports,
                }
                review_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=ev_uuid,
                    action=ReviewActionType.EDIT,
                    actor_user_id=access.user.user_id,
                    from_version=ev.version,
                    to_version=next_version,
                    idempotency_key=idem_key,
                    reason=request.reason,
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                cur.execute(
                    """
                    UPDATE public.work_events
                    SET title = %s,
                        problem = %s,
                        action = %s,
                        outcome = %s,
                        status = 'CANDIDATE',
                        version = %s,
                        created_by = 'USER',
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (
                        clean_title,
                        request.problem,
                        request.action,
                        request.outcome,
                        next_version,
                        now,
                        access.workspace_id,
                        ev_uuid,
                    ),
                )

                append_event_version_snapshot(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    version=next_version,
                    created_by_review_action_id=review_action.review_action_id,
                    created_at=now,
                )

                if stale_facts > 0 or stale_claims > 0:
                    self._record_outbox_event(
                        cur,
                        workspace_id=access.workspace_id,
                        event_type="WORK_EVENT_EDITED",
                        aggregate_id=ev_uuid,
                        dedupe_key=f"work_event:edit:{ev_uuid}:v{next_version}",
                        payload={
                            "event_id": ev_uuid,
                            "from_version": ev.version,
                            "to_version": next_version,
                            "stale_fact_count": stale_facts,
                            "stale_claim_count": stale_claims,
                            "invalidation_required": True,
                        },
                        created_at=now,
                    )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_EDITED",
                    target_id=ev_uuid,
                    metadata={
                        "from_version": ev.version,
                        "to_version": next_version,
                        "from_status": ev.status.value,
                        "to_status": WorkEventStatus.CANDIDATE.value,
                        "review_action_id": review_action.review_action_id,
                        "stale_fact_count": stale_facts,
                        "stale_claim_count": stale_claims,
                    },
                    created_at=now,
                )

                self._sync_search_events_if_configured(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid], now=now
                )
                detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=ev_uuid
                )
                _invoke_before_commit_hook(self._before_commit_hook, action="EDIT", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )
                return detail

    # =========================================================================
    # 3. REJECT (POST /v1/work-events/{id}/actions/reject, UI Exclude)
    # =========================================================================
    def reject_work_event(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        request: RejectWorkEventRequest,
        idempotency_key_header: str | None = None,
        if_match_header: str | None = None,
    ) -> WorkEventDetailResponse:
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )
        self._assert_if_match_matches(if_match_header, request.expected_version)

        ev_uuid = _parse_uuid_or_none(event_id)
        if ev_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_request_fingerprint(
            {
                "action": ReviewActionType.REJECT.value,
                "event_id": ev_uuid,
                "expected_version": request.expected_version,
                "reason": request.reason,
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid]
                )
                ev = locked.get(ev_uuid)
                if ev is None:
                    raise WorkspaceResourceNotFoundError()

                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )

                replay = self._check_idempotency_replay(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.REJECT,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                    expected_target_id=ev_uuid,
                )
                if replay is not None:
                    return PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                        cur, workspace_id=access.workspace_id, event_id=ev_uuid
                    )

                is_active_top = self._is_active_top_level(
                    cur, workspace_id=access.workspace_id, event=ev
                )
                self._assert_expected_version(
                    ev, expected_version=request.expected_version, is_active_top_level=is_active_top
                )

                if ev.anchor_mode is WorkEventAnchorMode.USER_COMPOSITE:
                    raise WorkEventError(
                        status_code=409,
                        code="USER_COMPOSITE_REJECT_REQUIRES_DISSOLVE",
                        message=(
                            "USER_COMPOSITE WorkEvents cannot be rejected directly; "
                            "use POST /v1/work-events/{id}/actions/dissolve instead."
                        ),
                    )
                if not is_active_top or ev.status not in (
                    WorkEventStatus.CANDIDATE,
                    WorkEventStatus.CONFIRMED,
                    WorkEventStatus.STALE,
                ):
                    raise WorkEventError(
                        status_code=409,
                        code="EVENT_NOT_ACTIVE",
                        message=f"WorkEvent in status {ev.status.value} cannot be rejected.",
                    )

                now = self._now_fn()
                self._ensure_version_snapshot_exists(
                    cur, workspace_id=access.workspace_id, event=ev, created_at=now
                )

                next_version = ev.version + 1
                stale_facts, stale_claims, stale_exports = self._mark_downstream_stale(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid], now=now
                )

                action_meta = {
                    "origin": "USER",
                    "request_fingerprint": fingerprint,
                    "expected_version": request.expected_version,
                    "result_event_id": ev_uuid,
                    "result_version": next_version,
                    "stale_fact_count": stale_facts,
                    "stale_claim_count": stale_claims,
                    "stale_export_count": stale_exports,
                }
                review_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=ev_uuid,
                    action=ReviewActionType.REJECT,
                    actor_user_id=access.user.user_id,
                    from_version=ev.version,
                    to_version=next_version,
                    idempotency_key=idem_key,
                    reason=request.reason,
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                # EV-011: Never touch/delete source_objects, source_object_revisions, or content_units
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET status = 'REJECTED',
                        version = %s,
                        reviewed_at = %s,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (next_version, now, now, access.workspace_id, ev_uuid),
                )

                append_event_version_snapshot(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    version=next_version,
                    created_by_review_action_id=review_action.review_action_id,
                    created_at=now,
                )

                if stale_facts > 0 or stale_claims > 0:
                    self._record_outbox_event(
                        cur,
                        workspace_id=access.workspace_id,
                        event_type="WORK_EVENT_REJECTED",
                        aggregate_id=ev_uuid,
                        dedupe_key=f"work_event:reject:{ev_uuid}:v{next_version}",
                        payload={
                            "event_id": ev_uuid,
                            "from_version": ev.version,
                            "to_version": next_version,
                            "stale_fact_count": stale_facts,
                            "stale_claim_count": stale_claims,
                        },
                        created_at=now,
                    )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_REJECTED",
                    target_id=ev_uuid,
                    metadata={
                        "from_version": ev.version,
                        "to_version": next_version,
                        "from_status": ev.status.value,
                        "to_status": WorkEventStatus.REJECTED.value,
                        "review_action_id": review_action.review_action_id,
                    },
                    created_at=now,
                )

                self._sync_search_events_if_configured(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid], now=now
                )
                detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=ev_uuid
                )
                _invoke_before_commit_hook(self._before_commit_hook, action="REJECT", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )
                return detail

    # =========================================================================
    # 3B. REOPEN (POST /v1/work-events/{id}/actions/reopen, UI Restore Excluded)
    # =========================================================================
    def reopen_work_event(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        request: ReopenWorkEventRequest,
        idempotency_key_header: str | None = None,
        if_match_header: str | None = None,
    ) -> WorkEventDetailResponse:
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )
        self._assert_if_match_matches(if_match_header, request.expected_version)

        ev_uuid = _parse_uuid_or_none(event_id)
        if ev_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_request_fingerprint(
            {
                "action": ReviewActionType.REOPEN.value,
                "event_id": ev_uuid,
                "expected_version": request.expected_version,
                "reason": request.reason,
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid]
                )
                ev = locked.get(ev_uuid)
                if ev is None:
                    raise WorkspaceResourceNotFoundError()

                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )

                replay = self._check_idempotency_replay(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.REOPEN,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                    expected_target_id=ev_uuid,
                )
                if replay is not None:
                    return PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                        cur, workspace_id=access.workspace_id, event_id=ev_uuid
                    )

                self._assert_expected_version(
                    ev,
                    expected_version=request.expected_version,
                    is_active_top_level=self._is_active_top_level_from_locked(ev),
                )

                if ev.status is not WorkEventStatus.REJECTED:
                    raise WorkEventError(
                        status_code=409,
                        code="EVENT_NOT_REJECTED",
                        message=(
                            f"Only REJECTED WorkEvents can be reopened; current status is {ev.status.value}."
                        ),
                    )

                now = self._now_fn()
                self._ensure_version_snapshot_exists(
                    cur, workspace_id=access.workspace_id, event=ev, created_at=now
                )

                next_version = ev.version + 1
                action_meta = {
                    "origin": "USER",
                    "request_fingerprint": fingerprint,
                    "expected_version": request.expected_version,
                    "result_event_id": ev_uuid,
                    "result_version": next_version,
                }
                review_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=ev_uuid,
                    action=ReviewActionType.REOPEN,
                    actor_user_id=access.user.user_id,
                    from_version=ev.version,
                    to_version=next_version,
                    idempotency_key=idem_key,
                    reason=request.reason,
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                cur.execute(
                    """
                    UPDATE public.work_events
                    SET status = 'CANDIDATE',
                        version = %s,
                        reviewed_at = %s,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (next_version, now, now, access.workspace_id, ev_uuid),
                )

                append_event_version_snapshot(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    version=next_version,
                    created_by_review_action_id=review_action.review_action_id,
                    created_at=now,
                )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_REOPENED",
                    target_id=ev_uuid,
                    metadata={
                        "from_version": ev.version,
                        "to_version": next_version,
                        "from_status": ev.status.value,
                        "to_status": WorkEventStatus.CANDIDATE.value,
                        "review_action_id": review_action.review_action_id,
                    },
                    created_at=now,
                )

                self._sync_search_events_if_configured(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid], now=now
                )
                detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=ev_uuid
                )
                _invoke_before_commit_hook(self._before_commit_hook, action="REOPEN", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[ev]
                )
                return detail

    # =========================================================================
    # 4. SPLIT (POST /v1/work-events/{id}/actions/split, T-304A, EV-008)
    # =========================================================================
    def split_work_event(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        request: SplitWorkEventRequest,
        idempotency_key_header: str | None = None,
        if_match_header: str | None = None,
    ) -> SplitWorkEventResponse:
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )
        self._assert_if_match_matches(if_match_header, request.expected_version)

        normalized_partitions = self._validate_and_normalize_split_partitions(request.partitions)

        ev_uuid = _parse_uuid_or_none(event_id)
        if ev_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_request_fingerprint(
            {
                "action": ReviewActionType.SPLIT.value,
                "event_id": ev_uuid,
                "expected_version": request.expected_version,
                "reason": request.reason,
                "partitions": [
                    {
                        "title": p.title,
                        "problem": p.problem,
                        "action": p.action,
                        "outcome": p.outcome,
                        "source_object_ids": p.source_object_ids,
                        "file_paths": p.file_paths,
                        "diff_hunks": p.diff_hunks,
                        "review_thread_ids": p.review_thread_ids,
                        "content_unit_ids": p.content_unit_ids,
                    }
                    for p in normalized_partitions
                ],
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid]
                )
                parent = locked.get(ev_uuid)
                if parent is None:
                    raise WorkspaceResourceNotFoundError()

                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[parent]
                )

                replay = self._check_idempotency_replay(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.SPLIT,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                    expected_target_id=ev_uuid,
                )
                if replay is not None:
                    return self._hydrate_split_response_from_metadata(
                        cur,
                        workspace_id=access.workspace_id,
                        parent_event_id=ev_uuid,
                        action_metadata=replay,
                    )

                is_active_top = self._is_active_top_level(
                    cur, workspace_id=access.workspace_id, event=parent
                )
                self._assert_expected_version(
                    parent,
                    expected_version=request.expected_version,
                    is_active_top_level=is_active_top,
                )

                if not is_active_top or parent.status not in (
                    WorkEventStatus.CANDIDATE,
                    WorkEventStatus.CONFIRMED,
                    WorkEventStatus.STALE,
                ):
                    raise WorkEventError(
                        status_code=409,
                        code="EVENT_NOT_ACTIVE",
                        message=f"WorkEvent in status {parent.status.value} cannot be split.",
                    )

                if parent.anchor_mode is WorkEventAnchorMode.PR:
                    child_anchor_mode = WorkEventAnchorMode.PR_SEGMENT
                elif parent.anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
                    if has_non_empty_anchor_scope(parent.anchor_scope):
                        raise WorkEventError(
                            status_code=409,
                            code="SPLIT_NOT_ALLOWED",
                            message="Already scope-split DIRECT_COMMIT cannot be split again.",
                        )
                    child_anchor_mode = WorkEventAnchorMode.DIRECT_COMMIT
                else:
                    raise WorkEventError(
                        status_code=409,
                        code="SPLIT_NOT_ALLOWED",
                        message=(
                            f"WorkEvent with anchor_mode {parent.anchor_mode.value} "
                            "does not support SPLIT."
                        ),
                    )

                if parent.primary_anchor_source_object_id is None:
                    raise WorkEventError(
                        status_code=422,
                        code="INVALID_SPLIT_SCOPE",
                        message="Split target must have a primary anchor source object.",
                    )

                # Verify partition source_object_ids & content_unit_ids belong to parent
                parent_must_links = self._load_parent_active_memberships(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    relation_class=EventMembershipRelationClass.MUST_LINK,
                )
                parent_context_links = self._load_parent_active_memberships(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    relation_class=EventMembershipRelationClass.CONTEXT_ONLY,
                )

                allowed_parent_source_ids: set[str] = {parent.primary_anchor_source_object_id}
                allowed_parent_source_ids.update(parent_must_links.keys())

                all_requested_source_ids: set[str] = set()
                all_requested_cu_ids: set[str] = set()
                for part in normalized_partitions:
                    all_requested_source_ids.update(part.source_object_ids)
                    all_requested_cu_ids.update(part.content_unit_ids)

                invalid_sources = sorted(all_requested_source_ids - allowed_parent_source_ids)
                if invalid_sources:
                    raise WorkEventError(
                        status_code=422,
                        code="INVALID_SPLIT_SCOPE",
                        message="Split partition references source_object_id outside parent event scope.",
                        details={"invalid_source_object_ids": invalid_sources},
                    )

                if all_requested_cu_ids:
                    cur.execute(
                        """
                        SELECT cu.id::text, rev.source_object_id::text
                        FROM public.content_units cu
                        INNER JOIN public.source_object_revisions rev
                            ON rev.workspace_id = cu.workspace_id
                           AND rev.id = cu.source_object_revision_id
                        WHERE cu.workspace_id = %s::uuid
                          AND cu.id = ANY(%s::uuid[])
                        """,
                        (access.workspace_id, sorted(all_requested_cu_ids)),
                    )
                    cu_owner_map = {str(r[0]): str(r[1]) for r in cur.fetchall()}
                    invalid_cus = sorted(
                        cu_id
                        for cu_id in all_requested_cu_ids
                        if cu_owner_map.get(cu_id) not in allowed_parent_source_ids
                    )
                    if invalid_cus:
                        raise WorkEventError(
                            status_code=422,
                            code="INVALID_SPLIT_SCOPE",
                            message="Split partition references content_unit_id outside parent event scope.",
                            details={"invalid_content_unit_ids": invalid_cus},
                        )

                now = self._now_fn()
                self._ensure_version_snapshot_exists(
                    cur, workspace_id=access.workspace_id, event=parent, created_at=now
                )

                segment_ids = [str(uuid.uuid4()) for _ in normalized_partitions]
                next_parent_version = parent.version + 1
                stale_facts, stale_claims, stale_exports = self._mark_downstream_stale(
                    cur, workspace_id=access.workspace_id, event_ids=[ev_uuid], now=now
                )

                linked_res_ids = PostgresWorkEventsReadService._resolve_linked_source_resource_ids(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    primary_anchor_source_object_id=parent.primary_anchor_source_object_id,
                )
                primary_res_id = linked_res_ids[0] if linked_res_ids else None

                action_meta = {
                    "origin": "USER",
                    "request_fingerprint": fingerprint,
                    "expected_version": request.expected_version,
                    "created_segment_ids": segment_ids,
                    "stale_fact_count": stale_facts,
                    "stale_claim_count": stale_claims,
                    "stale_export_count": stale_exports,
                }
                split_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=ev_uuid,
                    action=ReviewActionType.SPLIT,
                    actor_user_id=access.user.user_id,
                    from_version=parent.version,
                    to_version=next_parent_version,
                    idempotency_key=idem_key,
                    reason=request.reason,
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                # 1. Supersede parent & append parent SUPERSEDED snapshot
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET status = 'SUPERSEDED',
                        version = %s,
                        reviewed_at = %s,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (next_parent_version, now, now, access.workspace_id, ev_uuid),
                )
                append_event_version_snapshot(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=ev_uuid,
                    version=next_parent_version,
                    created_by_review_action_id=split_action.review_action_id,
                    created_at=now,
                )

                # 2. Create child segments + memberships + v1 snapshots
                for idx, (seg_id, part) in enumerate(
                    zip(segment_ids, normalized_partitions, strict=True)
                ):
                    child_scope: dict[str, Any] = {"kind": child_anchor_mode.value}
                    if part.file_paths:
                        child_scope["file_paths"] = part.file_paths
                    if part.diff_hunks:
                        child_scope["diff_hunks"] = part.diff_hunks
                        child_scope["hunk_ranges"] = part.diff_hunks
                    if part.review_thread_ids:
                        child_scope["review_thread_ids"] = part.review_thread_ids
                    if part.content_unit_ids:
                        child_scope["content_unit_ids"] = part.content_unit_ids
                    if part.source_object_ids and not (
                        part.file_paths
                        or part.diff_hunks
                        or part.review_thread_ids
                        or part.content_unit_ids
                    ):
                        child_scope["source_object_ids"] = part.source_object_ids
                    assert_no_forbidden_raw_keys(child_scope, field_name="work_events.anchor_scope")

                    child_meta: dict[str, Any] = {
                        "parent_event_id": ev_uuid,
                        "parent_version": parent.version,
                        "split_ordinal": idx,
                    }
                    if primary_res_id is not None:
                        child_meta["source_resource_id"] = primary_res_id
                    # Preserve non-raw parent activity_summary metadata (PR number, URL, labels, etc.)
                    # so split PR_SEGMENT / scoped DIRECT_COMMIT children keep badges, links, and searchability.
                    for shared_meta_key in (
                        "activity_kind",
                        "pr_number",
                        "pr_state",
                        "html_url",
                        "author_login",
                        "labels",
                        "opened_at",
                        "merged_at",
                        "file_extensions",
                        "head_sha",
                        "merge_commit_sha",
                        "summary_version",
                    ):
                        if shared_meta_key in parent.summary_metadata:
                            child_meta[shared_meta_key] = parent.summary_metadata[shared_meta_key]
                    if part.file_paths:
                        child_meta["top_paths"] = list(part.file_paths[:5])
                    elif "top_paths" in parent.summary_metadata:
                        child_meta["top_paths"] = parent.summary_metadata["top_paths"]
                    if child_anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
                        for dc_key in (
                            "default_branch",
                            "abbreviated_sha",
                            "commit_sha",
                            "committed_at",
                            "default_branch_reachable",
                            "pr_association_state",
                            "requires_user_confirmation",
                        ):
                            if dc_key in parent.summary_metadata:
                                child_meta[dc_key] = parent.summary_metadata[dc_key]
                    assert_no_forbidden_raw_keys(
                        child_meta, field_name="work_events.summary_metadata"
                    )

                    cur.execute(
                        """
                        INSERT INTO public.work_events (
                            id,
                            workspace_id,
                            primary_anchor_source_object_id,
                            anchor_mode,
                            anchor_scope,
                            version,
                            title,
                            problem,
                            action,
                            outcome,
                            summary_metadata,
                            status,
                            created_by,
                            occurred_start_at,
                            occurred_end_at,
                            created_at,
                            reviewed_at,
                            updated_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s, %s::jsonb,
                            1, %s, %s, %s, %s, %s::jsonb,
                            'CANDIDATE', 'USER', %s, %s, %s, NULL, %s
                        )
                        """,
                        (
                            seg_id,
                            access.workspace_id,
                            parent.primary_anchor_source_object_id,
                            child_anchor_mode.value,
                            json.dumps(child_scope, sort_keys=True),
                            part.title,
                            part.problem,
                            part.action,
                            part.outcome,
                            json.dumps(child_meta, sort_keys=True),
                            parent.occurred_start_at,
                            parent.occurred_end_at,
                            now,
                            now,
                        ),
                    )

                    # Primary anchor MUST_LINK
                    record_source_relation(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=seg_id,
                        source_object_id=parent.primary_anchor_source_object_id,
                        relation_class=EventMembershipRelationClass.MUST_LINK,
                        relation_type="PRIMARY_ANCHOR",
                        origin=EventMembershipOrigin.USER,
                        rationale_code="SPLIT_PRIMARY_ANCHOR",
                        created_at=now,
                    )

                    # Partition-scoped MUST_LINK evidence
                    for src_id in part.source_object_ids:
                        if src_id == parent.primary_anchor_source_object_id:
                            continue
                        rel_type, _orig, _rat = parent_must_links.get(
                            src_id, ("SPLIT_EVIDENCE", EventMembershipOrigin.USER, None)
                        )
                        if rel_type == "PRIMARY_ANCHOR":
                            rel_type = "SPLIT_EVIDENCE"
                        record_source_relation(
                            cur,
                            workspace_id=access.workspace_id,
                            event_id=seg_id,
                            source_object_id=src_id,
                            relation_class=EventMembershipRelationClass.MUST_LINK,
                            relation_type=rel_type,
                            origin=EventMembershipOrigin.USER,
                            rationale_code="SPLIT_PARTITION_EVIDENCE",
                            created_at=now,
                        )

                    # Inherited CONTEXT_ONLY relations (never promoted to MUST_LINK!)
                    for ctx_src_id, (ctx_rel_type, _orig, _rat) in parent_context_links.items():
                        record_source_relation(
                            cur,
                            workspace_id=access.workspace_id,
                            event_id=seg_id,
                            source_object_id=ctx_src_id,
                            relation_class=EventMembershipRelationClass.CONTEXT_ONLY,
                            relation_type=ctx_rel_type,
                            origin=EventMembershipOrigin.RULE,
                            rationale_code="INHERITED_FROM_SPLIT_PARENT",
                            created_at=now,
                        )

                    append_event_version_snapshot(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=seg_id,
                        version=1,
                        created_by_review_action_id=split_action.review_action_id,
                        created_at=now,
                    )

                # 3. Record pairwise CANNOT_LINK between all created sibling pairs (OD-007)
                pairwise_items: list[SplitPairwiseConstraintItem] = []
                for i in range(len(segment_ids)):
                    for j in range(i + 1, len(segment_ids)):
                        rec = record_pairwise_cannot_link(
                            cur,
                            workspace_id=access.workspace_id,
                            event_a_id=segment_ids[i],
                            event_b_id=segment_ids[j],
                            origin=EventConstraintOrigin.SPLIT,
                            rationale_code="SPLIT_SIBLING_CANNOT_LINK",
                            review_action_id=split_action.review_action_id,
                            metadata={
                                "parent_event_id": ev_uuid,
                                "parent_version": parent.version,
                            },
                            created_at=now,
                        )
                        pairwise_items.append(
                            SplitPairwiseConstraintItem(
                                constraint_id=rec.constraint_id,
                                left_event_id=rec.left_event_id,
                                right_event_id=rec.right_event_id,
                                constraint_type=rec.constraint_type,
                                origin=rec.origin,
                                status=rec.status,
                                rationale_code=rec.rationale_code,
                                created_by_review_action_id=rec.created_by_review_action_id,
                                created_at=rec.created_at,
                            )
                        )

                self._record_outbox_event(
                    cur,
                    workspace_id=access.workspace_id,
                    event_type="WORK_EVENT_SPLIT",
                    aggregate_id=ev_uuid,
                    dedupe_key=f"work_event:split:{ev_uuid}:v{next_parent_version}",
                    payload={
                        "parent_event_id": ev_uuid,
                        "parent_version": next_parent_version,
                        "created_segment_ids": segment_ids,
                        "stale_fact_count": stale_facts,
                        "stale_claim_count": stale_claims,
                    },
                    created_at=now,
                )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_SPLIT",
                    target_id=ev_uuid,
                    metadata={
                        "from_version": parent.version,
                        "to_version": next_parent_version,
                        "created_segment_ids": segment_ids,
                        "pairwise_constraint_count": len(pairwise_items),
                        "review_action_id": split_action.review_action_id,
                    },
                    created_at=now,
                )

                self._sync_search_events_if_configured(
                    cur,
                    workspace_id=access.workspace_id,
                    event_ids=[ev_uuid, *segment_ids],
                    now=now,
                )
                superseded_parent = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=ev_uuid
                )
                created_segments = [
                    PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                        cur, workspace_id=access.workspace_id, event_id=seg_id
                    )
                    for seg_id in segment_ids
                ]
                _invoke_before_commit_hook(self._before_commit_hook, action="SPLIT", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=[parent]
                )
                return SplitWorkEventResponse(
                    superseded_parent=superseded_parent,
                    created_segments=created_segments,
                    pairwise_constraints_created=pairwise_items,
                )

    # =========================================================================
    # 4B. UNSPLIT (POST /v1/work-events/{id}/actions/unsplit)
    # =========================================================================
    def unsplit_work_event(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        request: UnsplitWorkEventRequest,
        idempotency_key_header: str | None = None,
        if_match_header: str | None = None,
    ) -> UnsplitWorkEventResponse:
        """Atomically collapse split sibling segments and restore the original parent WorkEvent."""
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )
        self._assert_if_match_matches(if_match_header, request.expected_version)

        seg_uuid = _parse_uuid_or_none(event_id)
        if seg_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_request_fingerprint(
            {
                "action": "UNSPLIT",
                "event_id": seg_uuid,
                "expected_version": request.expected_version,
                "reason": request.reason,
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                # 1. Check idempotency replay first before lock-order expansion
                replay = self._check_idempotency_replay(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.REOPEN,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                    expected_target_id=seg_uuid,
                )
                if replay is not None:
                    return self._hydrate_unsplit_response_from_metadata(
                        cur,
                        workspace_id=access.workspace_id,
                        action_metadata=replay,
                    )

                # 2. Discover parent_event_id and active/non-superseded sibling segments
                cur.execute(
                    """
                    SELECT
                        id::text,
                        anchor_mode,
                        anchor_scope,
                        summary_metadata
                    FROM public.work_events
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (access.workspace_id, seg_uuid),
                )
                probe_row = cur.fetchone()
                if probe_row is None:
                    raise WorkspaceResourceNotFoundError()

                probe_mode = WorkEventAnchorMode(str(probe_row[1]))
                probe_scope = dict(probe_row[2]) if isinstance(probe_row[2], dict) else None
                probe_meta = dict(probe_row[3] or {})
                raw_parent_id = probe_meta.get("parent_event_id")
                parent_uuid = (
                    _parse_uuid_or_none(str(raw_parent_id))
                    if isinstance(raw_parent_id, str)
                    else None
                )
                is_split_child = (
                    probe_mode is WorkEventAnchorMode.PR_SEGMENT
                    or (
                        probe_mode is WorkEventAnchorMode.DIRECT_COMMIT
                        and has_non_empty_anchor_scope(probe_scope)
                    )
                )
                if not is_split_child or parent_uuid is None:
                    raise WorkEventError(
                        status_code=409,
                        code="UNSPLIT_NOT_ALLOWED",
                        message="Only a split segment with a recorded parent WorkEvent can be unsplit.",
                    )

                cur.execute(
                    """
                    SELECT id::text
                    FROM public.work_events
                    WHERE workspace_id = %s::uuid
                      AND status <> 'SUPERSEDED'
                      AND summary_metadata->>'parent_event_id' = %s
                    ORDER BY id ASC
                    """,
                    (access.workspace_id, parent_uuid),
                )
                sibling_ids = [str(r[0]) for r in cur.fetchall()]
                if seg_uuid not in sibling_ids:
                    sibling_ids.append(seg_uuid)
                sibling_ids = sorted(set(sibling_ids))

                lock_ids = sorted({parent_uuid, *sibling_ids})
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=lock_ids
                )
                target = locked.get(seg_uuid)
                parent = locked.get(parent_uuid)
                if target is None or parent is None:
                    raise WorkspaceResourceNotFoundError()

                # Re-query non-superseded siblings after lock to prevent concurrent drift
                cur.execute(
                    """
                    SELECT id::text
                    FROM public.work_events
                    WHERE workspace_id = %s::uuid
                      AND status <> 'SUPERSEDED'
                      AND summary_metadata->>'parent_event_id' = %s
                    ORDER BY id ASC
                    """,
                    (access.workspace_id, parent_uuid),
                )
                live_sibling_ids = sorted({str(r[0]) for r in cur.fetchall()} | {seg_uuid})
                extra_missing = [sid for sid in live_sibling_ids if sid not in locked]
                if extra_missing:
                    locked.update(
                        self._lock_events_ordered(
                            cur, workspace_id=access.workspace_id, event_ids=extra_missing
                        )
                    )

                sibling_events = [locked[sid] for sid in live_sibling_ids if sid in locked]
                self._enforce_live_policy_and_deletion_fence(
                    cur,
                    workspace_id=access.workspace_id,
                    events=[parent, *sibling_events],
                )

                is_active_top = self._is_active_top_level(
                    cur, workspace_id=access.workspace_id, event=target
                )
                self._assert_expected_version(
                    target,
                    expected_version=request.expected_version,
                    is_active_top_level=is_active_top,
                )

                if target.status is WorkEventStatus.SUPERSEDED:
                    raise WorkEventError(
                        status_code=409,
                        code="EVENT_NOT_ACTIVE",
                        message="Superseded split segment cannot be unsplit.",
                    )

                if parent.status is not WorkEventStatus.SUPERSEDED:
                    raise WorkEventError(
                        status_code=409,
                        code="UNSPLIT_NOT_ALLOWED",
                        message="Original parent WorkEvent is already active.",
                    )

                # Reject if ANY sibling segment of this parent (even SUPERSEDED by an active merge)
                # is currently inside an active USER_COMPOSITE.
                cur.execute(
                    """
                    SELECT ecm.member_event_id::text, ecm.composite_event_id::text
                    FROM public.event_composite_memberships ecm
                    JOIN public.work_events member_ev
                      ON member_ev.workspace_id = ecm.workspace_id
                     AND member_ev.id = ecm.member_event_id
                    WHERE ecm.workspace_id = %s::uuid
                      AND ecm.status = 'ACTIVE'
                      AND (
                          ecm.member_event_id = ANY(%s::uuid[])
                          OR member_ev.summary_metadata->>'parent_event_id' = %s
                      )
                    ORDER BY ecm.member_event_id ASC
                    LIMIT 1
                    """,
                    (access.workspace_id, live_sibling_ids, parent_uuid),
                )
                composed_row = cur.fetchone()
                if composed_row is not None:
                    raise WorkEventError(
                        status_code=409,
                        code="SEGMENT_IN_ACTIVE_COMPOSITE",
                        message=(
                            "분할된 파트 중 하나 이상이 현재 병합된 작업(USER_COMPOSITE)에 포함되어 있습니다. "
                            "먼저 '병합 해제'를 실행한 뒤 분할 취소를 진행해 주세요."
                        ),
                        details={
                            "member_event_id": str(composed_row[0]),
                            "composite_event_id": str(composed_row[1]),
                        },
                    )

                now = self._now_fn()
                self._ensure_version_snapshot_exists(
                    cur, workspace_id=access.workspace_id, event=parent, created_at=now
                )
                for seg_ev in sibling_events:
                    self._ensure_version_snapshot_exists(
                        cur, workspace_id=access.workspace_id, event=seg_ev, created_at=now
                    )

                stale_facts, stale_claims, stale_exports = self._mark_downstream_stale(
                    cur,
                    workspace_id=access.workspace_id,
                    event_ids=live_sibling_ids,
                    now=now,
                )
                invalidated_total = stale_facts + stale_claims + stale_exports

                # Revoke active SPLIT-origin pairwise CANNOT_LINK constraints among these siblings
                revoked_constraint_ids: list[str] = []
                if len(live_sibling_ids) >= 2:
                    cur.execute(
                        """
                        UPDATE public.event_constraints
                        SET status = 'REVOKED',
                            revoked_at = %s
                        WHERE workspace_id = %s::uuid
                          AND status = 'ACTIVE'
                          AND origin = 'SPLIT'
                          AND left_event_id = ANY(%s::uuid[])
                          AND right_event_id = ANY(%s::uuid[])
                        RETURNING id::text
                        """,
                        (now, access.workspace_id, live_sibling_ids, live_sibling_ids),
                    )
                    revoked_constraint_ids = sorted(str(r[0]) for r in cur.fetchall())

                next_target_version = target.version + 1
                next_parent_version = parent.version + 1
                action_meta = {
                    "origin": "USER",
                    "sub_action": "UNSPLIT",
                    "request_fingerprint": fingerprint,
                    "expected_version": request.expected_version,
                    "restored_parent_event_id": parent_uuid,
                    "restored_parent_version": next_parent_version,
                    "superseded_segment_ids": live_sibling_ids,
                    "revoked_constraint_ids": revoked_constraint_ids,
                    "invalidated_downstream_count": invalidated_total,
                    "stale_downstream_impact": {
                        "stale_fact_count": stale_facts,
                        "stale_claim_count": stale_claims,
                        "stale_export_count": stale_exports,
                    },
                }
                unsplit_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=seg_uuid,
                    action=ReviewActionType.REOPEN,
                    actor_user_id=access.user.user_id,
                    from_version=target.version,
                    to_version=next_target_version,
                    idempotency_key=idem_key,
                    reason=request.reason or "User restored original WorkEvent from split segments",
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                # Supersede all sibling segments + append snapshots
                for seg_ev in sibling_events:
                    next_seg_ver = seg_ev.version + 1
                    cur.execute(
                        """
                        UPDATE public.work_events
                        SET status = 'SUPERSEDED',
                            version = %s,
                            reviewed_at = %s,
                            updated_at = %s
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        """,
                        (next_seg_ver, now, now, access.workspace_id, seg_ev.event_id),
                    )
                    append_event_version_snapshot(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=seg_ev.event_id,
                        version=next_seg_ver,
                        created_by_review_action_id=unsplit_action.review_action_id,
                        created_at=now,
                    )

                # Restore original parent WorkEvent to CANDIDATE + append snapshot
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET status = 'CANDIDATE',
                        version = %s,
                        reviewed_at = %s,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (next_parent_version, now, now, access.workspace_id, parent_uuid),
                )
                append_event_version_snapshot(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=parent_uuid,
                    version=next_parent_version,
                    created_by_review_action_id=unsplit_action.review_action_id,
                    created_at=now,
                )

                self._record_outbox_event(
                    cur,
                    workspace_id=access.workspace_id,
                    event_type="WORK_EVENT_UNSPLIT",
                    aggregate_id=parent_uuid,
                    dedupe_key=f"work_event:unsplit:{parent_uuid}:v{next_parent_version}",
                    payload={
                        "parent_event_id": parent_uuid,
                        "parent_version": next_parent_version,
                        "superseded_segment_ids": live_sibling_ids,
                        "revoked_constraint_ids": revoked_constraint_ids,
                        "stale_fact_count": stale_facts,
                        "stale_claim_count": stale_claims,
                    },
                    created_at=now,
                )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_UNSPLIT",
                    target_id=parent_uuid,
                    metadata={
                        "from_version": parent.version,
                        "to_version": next_parent_version,
                        "triggered_by_segment_id": seg_uuid,
                        "superseded_segment_ids": live_sibling_ids,
                        "revoked_constraint_ids": revoked_constraint_ids,
                        "invalidated_downstream_count": invalidated_total,
                        "review_action_id": unsplit_action.review_action_id,
                    },
                    created_at=now,
                )

                self._sync_search_events_if_configured(
                    cur,
                    workspace_id=access.workspace_id,
                    event_ids=[parent_uuid, *live_sibling_ids],
                    now=now,
                )
                restored_parent = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=parent_uuid
                )
                _invoke_before_commit_hook(self._before_commit_hook, action="UNSPLIT", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur,
                    workspace_id=access.workspace_id,
                    events=[parent, *sibling_events],
                )
                return UnsplitWorkEventResponse(
                    restored_parent=restored_parent,
                    superseded_segment_ids=live_sibling_ids,
                    revoked_constraint_ids=revoked_constraint_ids,
                    invalidated_downstream_count=invalidated_total,
                    stale_downstream_impact=StaleDownstreamImpact(
                        stale_fact_count=stale_facts,
                        stale_claim_count=stale_claims,
                        stale_export_count=stale_exports,
                    ),
                )

    # =========================================================================
    # 5. MERGE (POST /v1/work-events/actions/merge, T-304B, EV-009..016, EV-021)
    # =========================================================================
    def merge_work_events(
        self,
        access: WorkspaceAccessContext,
        *,
        request: MergeWorkEventsRequest,
        idempotency_key_header: str | None = None,
        conceal_missing_as_not_found: bool = True,
    ) -> MergeWorkEventsResponse:
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )

        if len(request.members) < 2:
            raise WorkEventError(
                status_code=422,
                code="INVALID_MERGE_REQUEST",
                message="Manual merge requires at least 2 member events.",
            )

        resolved_title = (request.title or request.composite_title or "").strip()
        if not resolved_title:
            raise WorkEventError(
                status_code=422,
                code="INVALID_MERGE_REQUEST",
                message="title (or composite_title) must be a non-empty string.",
            )

        # 1. Duplicate member check (before DB lock)
        seen_raw: set[str] = set()
        seen_uuids: set[str] = set()
        ordered_member_refs: list[tuple[str, int]] = []
        for member in request.members:
            raw_id = member.event_id.strip()
            norm_uuid = _parse_uuid_or_none(raw_id)
            if raw_id in seen_raw or (norm_uuid is not None and norm_uuid in seen_uuids):
                raise WorkEventError(
                    status_code=409,
                    code="DUPLICATE_COMPOSITE_MEMBER",
                    message=f"Duplicate member event_id {raw_id!r} in merge request.",
                    details={"event_id": norm_uuid or raw_id},
                )
            seen_raw.add(raw_id)
            if norm_uuid is not None:
                seen_uuids.add(norm_uuid)
            ordered_member_refs.append((norm_uuid or raw_id, member.expected_version))

        # Non-UUID member IDs cannot exist in work_events or source_objects
        for ref_id, _ in ordered_member_refs:
            if _parse_uuid_or_none(ref_id) is None:
                if conceal_missing_as_not_found:
                    raise WorkspaceResourceNotFoundError()
                raise WorkEventError(
                    status_code=403,
                    code="CROSS_WORKSPACE_MEMBER",
                    message="Member event is outside the active workspace or does not exist.",
                )

        ordered_member_ids = [ref_id for ref_id, _ in ordered_member_refs]
        fingerprint = _compute_request_fingerprint(
            {
                "action": ReviewActionType.MERGE.value,
                "members": [
                    {"event_id": eid, "expected_version": ver}
                    for eid, ver in ordered_member_refs
                ],
                "title": resolved_title,
                "problem": request.problem,
                "action_text": request.action,
                "outcome": request.outcome,
                "reason": request.reason,
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                # Lock all member work_events deterministically in UUID ascending order
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=ordered_member_ids
                )

                # 2. Check missing member IDs (EV-013 non-event / UNKNOWN commit vs EV-016 missing/cross-workspace)
                missing_ids = [eid for eid in ordered_member_ids if eid not in locked]
                if missing_ids:
                    cur.execute(
                        """
                        SELECT id::text, object_type, pr_association_state
                        FROM public.source_objects
                        WHERE workspace_id = %s::uuid
                          AND id = ANY(%s::uuid[])
                        """,
                        (access.workspace_id, missing_ids),
                    )
                    src_rows = {str(r[0]): (str(r[1]), r[2]) for r in cur.fetchall()}
                    for mid in missing_ids:
                        if mid in src_rows:
                            obj_type, assoc_state = src_rows[mid]
                            if (
                                obj_type == SourceObjectType.COMMIT.value
                                and assoc_state == PrAssociationState.UNKNOWN.value
                            ):
                                raise WorkEventError(
                                    status_code=409,
                                    code="PR_ASSOCIATION_INCOMPLETE",
                                    message=(
                                        "Unpromoted commit with UNKNOWN PR association cannot be merged "
                                        "until association verification completes."
                                    ),
                                    details={"source_object_id": mid},
                                )
                            raise WorkEventError(
                                status_code=422,
                                code="NON_EVENT_MEMBER_NOT_ALLOWED",
                                message=(
                                    f"Source object {mid} (type={obj_type}) is not a WorkEvent and "
                                    "cannot be merged as a composite member."
                                ),
                                details={"source_object_id": mid, "object_type": obj_type},
                            )
                    if conceal_missing_as_not_found:
                        raise WorkspaceResourceNotFoundError()
                    raise WorkEventError(
                        status_code=403,
                        code="CROSS_WORKSPACE_MEMBER",
                        message="One or more member events do not belong to the active workspace.",
                    )

                ordered_events = [locked[eid] for eid in ordered_member_ids]

                # 3. Re-verify live policy & deletion fence across all members
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=ordered_events
                )

                # 4. Idempotency replay check (before status/version checks!)
                replay_row = self._check_idempotency_replay_with_target(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.MERGE,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                )
                if replay_row is not None:
                    composite_id, replay_meta = replay_row
                    return self._hydrate_merge_response_from_metadata(
                        cur,
                        workspace_id=access.workspace_id,
                        composite_event_id=composite_id,
                        action_metadata=replay_meta,
                    )

                # 5. Same repository (source_resource_id) check (EV-016)
                distinct_resource_ids: set[str] = set()
                for ev in ordered_events:
                    res_ids = PostgresWorkEventsReadService._resolve_linked_source_resource_ids(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=ev.event_id,
                        primary_anchor_source_object_id=ev.primary_anchor_source_object_id,
                    )
                    if not res_ids and isinstance(ev.summary_metadata.get("source_resource_id"), str):
                        res_ids = [str(ev.summary_metadata["source_resource_id"])]
                    distinct_resource_ids.update(res_ids)

                if len(distinct_resource_ids) > 1:
                    raise WorkEventError(
                        status_code=409,
                        code="CROSS_REPOSITORY_MEMBER",
                        message="All composite members must belong to the same source repository.",
                        details={"source_resource_ids": sorted(distinct_resource_ids)},
                    )
                shared_resource_id = next(iter(distinct_resource_ids), None)

                # 6. Nested USER_COMPOSITE prohibition (EV-014)
                for ev in ordered_events:
                    if ev.anchor_mode is WorkEventAnchorMode.USER_COMPOSITE:
                        raise WorkEventError(
                            status_code=409,
                            code="NESTED_COMPOSITE_NOT_ALLOWED",
                            message="Nested USER_COMPOSITE merge is strictly prohibited.",
                            details={"event_id": ev.event_id},
                        )

                # 7. Already composed member prohibition (EV-014)
                cur.execute(
                    """
                    SELECT member_event_id::text, composite_event_id::text
                    FROM public.event_composite_memberships
                    WHERE workspace_id = %s::uuid
                      AND member_event_id = ANY(%s::uuid[])
                      AND status = 'ACTIVE'
                    ORDER BY member_event_id ASC
                    """,
                    (access.workspace_id, ordered_member_ids),
                )
                composed_row = cur.fetchone()
                if composed_row is not None:
                    raise WorkEventError(
                        status_code=409,
                        code="MEMBER_ALREADY_COMPOSED",
                        message="Member event already belongs to an active USER_COMPOSITE.",
                        details={
                            "member_event_id": str(composed_row[0]),
                            "composite_event_id": str(composed_row[1]),
                        },
                    )

                # 8. Active status check: strictly CANDIDATE or CONFIRMED (EV-014)
                for ev in ordered_events:
                    if ev.status not in (WorkEventStatus.CANDIDATE, WorkEventStatus.CONFIRMED):
                        raise WorkEventError(
                            status_code=409,
                            code="MEMBER_NOT_ACTIVE",
                            message=(
                                f"Member event {ev.event_id} in status {ev.status.value} "
                                "is not eligible for merge."
                            ),
                            details={
                                "event_id": ev.event_id,
                                "current_status": ev.status.value,
                            },
                        )

                # 9. Optimistic concurrency expected_version check per member (ER-004 / EVENT-09)
                for ev, (_, expected_ver) in zip(ordered_events, ordered_member_refs, strict=True):
                    self._assert_expected_version(
                        ev, expected_version=expected_ver, is_active_top_level=True
                    )

                # 10. Pairwise & source-level CANNOT_LINK conflict check (CAND-EV-021 / SPLIT siblings)
                conflicts = check_merge_cannot_link_conflicts(
                    cur,
                    workspace_id=access.workspace_id,
                    member_event_ids=ordered_member_ids,
                )
                if conflicts:
                    raise WorkEventError(
                        status_code=409,
                        code="CANNOT_LINK_CONFLICT",
                        message=(
                            "Selected events have active CANNOT_LINK constraints and cannot be merged."
                        ),
                        details={
                            "conflicts": [c.model_dump(mode="json") for c in conflicts],
                        },
                    )

                # =============================================================
                # Atomic 7-Step Merge Execution (T-304B)
                # =============================================================
                now = self._now_fn()

                # Step 1: Ensure pre-merge version snapshot exists for every member
                for ev in ordered_events:
                    self._ensure_version_snapshot_exists(
                        cur, workspace_id=access.workspace_id, event=ev, created_at=now
                    )

                # Step 2: Insert new USER_COMPOSITE work_events row (NO MUST_LINK rows!)
                composite_id = str(uuid.uuid4())
                starts = [ev.occurred_start_at for ev in ordered_events if ev.occurred_start_at is not None]
                ends = [ev.occurred_end_at for ev in ordered_events if ev.occurred_end_at is not None]
                comp_start = min(starts) if starts else None
                comp_end = max(ends) if ends else None
                if comp_start is not None and comp_end is not None and comp_end < comp_start:
                    comp_end = comp_start

                comp_meta: dict[str, Any] = {
                    "merge_origin": "USER_MANUAL_MERGE",
                    "regeneration_status": "PENDING",
                }
                if shared_resource_id is not None:
                    comp_meta["source_resource_id"] = shared_resource_id
                if request.reason is not None:
                    comp_meta["merge_reason"] = request.reason
                assert_no_forbidden_raw_keys(comp_meta, field_name="work_events.summary_metadata")

                cur.execute(
                    """
                    INSERT INTO public.work_events (
                        id,
                        workspace_id,
                        primary_anchor_source_object_id,
                        anchor_mode,
                        anchor_scope,
                        version,
                        title,
                        problem,
                        action,
                        outcome,
                        summary_metadata,
                        status,
                        created_by,
                        occurred_start_at,
                        occurred_end_at,
                        created_at,
                        reviewed_at,
                        updated_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, NULL, 'USER_COMPOSITE', NULL,
                        1, %s, %s, %s, %s, %s::jsonb,
                        'CANDIDATE', 'USER', %s, %s, %s, NULL, %s
                    )
                    """,
                    (
                        composite_id,
                        access.workspace_id,
                        resolved_title,
                        request.problem,
                        request.action,
                        request.outcome,
                        json.dumps(comp_meta, sort_keys=True),
                        comp_start,
                        comp_end,
                        now,
                        now,
                    ),
                )

                # Step 6 (pre-count & invalidate member downstream facts/claims/exports; NEVER copy to composite!)
                affected_facts, affected_claims, affected_exports = self._mark_downstream_stale(
                    cur,
                    workspace_id=access.workspace_id,
                    event_ids=ordered_member_ids,
                    now=now,
                )
                invalidated_total = affected_facts + affected_claims + affected_exports

                # Step 3: Record MERGE review_action & audit_event
                action_meta = {
                    "origin": "USER",
                    "request_fingerprint": fingerprint,
                    "superseded_member_ids": ordered_member_ids,
                    "invalidated_downstream_count": invalidated_total,
                    "affected_downstream_impact": {
                        "fact_count": affected_facts,
                        "claim_count": affected_claims,
                        "export_count": affected_exports,
                    },
                    "regeneration_job_status": "PENDING",
                }
                merge_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=composite_id,
                    action=ReviewActionType.MERGE,
                    actor_user_id=access.user.user_id,
                    from_version=None,
                    to_version=1,
                    idempotency_key=idem_key,
                    reason=request.reason,
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_COMPOSITE_MERGED",
                    target_id=composite_id,
                    metadata={
                        "member_event_ids": ordered_member_ids,
                        "source_resource_id": shared_resource_id,
                        "invalidated_downstream_count": invalidated_total,
                        "review_action_id": merge_action.review_action_id,
                    },
                    created_at=now,
                )

                # Step 4 & Step 5: Insert event_composite_memberships & supersede each member
                for ordinal, ev in enumerate(ordered_events):
                    cur.execute(
                        """
                        INSERT INTO public.event_composite_memberships (
                            id,
                            workspace_id,
                            composite_event_id,
                            composite_event_version,
                            member_event_id,
                            member_event_version,
                            ordinal,
                            status,
                            added_by_review_action_id,
                            created_at,
                            removed_at
                        )
                        VALUES (
                            %s::uuid, %s::uuid, %s::uuid, 1,
                            %s::uuid, %s, %s, 'ACTIVE', %s::uuid, %s, NULL
                        )
                        """,
                        (
                            str(uuid.uuid4()),
                            access.workspace_id,
                            composite_id,
                            ev.event_id,
                            ev.version,
                            ordinal,
                            merge_action.review_action_id,
                            now,
                        ),
                    )
                    next_member_ver = ev.version + 1
                    cur.execute(
                        """
                        UPDATE public.work_events
                        SET status = 'SUPERSEDED',
                            version = %s,
                            updated_at = %s
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        """,
                        (next_member_ver, now, access.workspace_id, ev.event_id),
                    )
                    append_event_version_snapshot(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=ev.event_id,
                        version=next_member_ver,
                        created_by_review_action_id=merge_action.review_action_id,
                        created_at=now,
                    )

                # Step 6b: Record outbox regeneration intent in same transaction
                self._record_outbox_event(
                    cur,
                    workspace_id=access.workspace_id,
                    event_type="WORK_EVENT_COMPOSITE_MERGED",
                    aggregate_id=composite_id,
                    dedupe_key=f"work_event:merge:{composite_id}:v1",
                    payload={
                        "composite_event_id": composite_id,
                        "composite_version": 1,
                        "member_event_ids": ordered_member_ids,
                        "source_resource_id": shared_resource_id,
                        "invalidated_downstream_count": invalidated_total,
                        "regeneration_required": True,
                    },
                    created_at=now,
                )

                # Step 7: Append composite v1 snapshot (after composite memberships exist!)
                append_event_version_snapshot(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=composite_id,
                    version=1,
                    created_by_review_action_id=merge_action.review_action_id,
                    created_at=now,
                )

                self._sync_search_events_if_configured(
                    cur,
                    workspace_id=access.workspace_id,
                    event_ids=[composite_id, *ordered_member_ids],
                    now=now,
                )
                composite_detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=composite_id
                )
                _invoke_before_commit_hook(self._before_commit_hook, action="MERGE", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=ordered_events
                )
                return MergeWorkEventsResponse(
                    composite_event=composite_detail,
                    superseded_member_ids=ordered_member_ids,
                    invalidated_downstream_count=invalidated_total,
                    affected_downstream_impact=AffectedDownstreamImpact(
                        fact_count=affected_facts,
                        claim_count=affected_claims,
                        export_count=affected_exports,
                    ),
                    regeneration_job_status="PENDING",
                )

    # =========================================================================
    # 6. DISSOLVE (POST /v1/work-events/{id}/actions/dissolve, T-304B, EV-012)
    # =========================================================================
    def dissolve_work_event(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        request: DissolveWorkEventRequest,
        idempotency_key_header: str | None = None,
        if_match_header: str | None = None,
    ) -> DissolveWorkEventResponse:
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header,
            body_key=request.idempotency_key,
        )
        self._assert_if_match_matches(if_match_header, request.expected_version)

        comp_uuid = _parse_uuid_or_none(event_id)
        if comp_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_request_fingerprint(
            {
                "action": ReviewActionType.DISSOLVE.value,
                "event_id": comp_uuid,
                "expected_version": request.expected_version,
                "reason": request.reason,
            }
        )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                # Read active member IDs first so we lock composite + all members in UUID ASC order
                cur.execute(
                    """
                    SELECT member_event_id::text, member_event_version, ordinal
                    FROM public.event_composite_memberships
                    WHERE workspace_id = %s::uuid
                      AND composite_event_id = %s::uuid
                      AND status = 'ACTIVE'
                    ORDER BY ordinal ASC, member_event_id ASC
                    """,
                    (access.workspace_id, comp_uuid),
                )
                active_member_rows = [(str(r[0]), int(r[1]), int(r[2])) for r in cur.fetchall()]
                lock_ids = [comp_uuid, *[m_id for m_id, _, _ in active_member_rows]]
                locked = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=lock_ids
                )

                comp = locked.get(comp_uuid)
                if comp is None:
                    raise WorkspaceResourceNotFoundError()

                # Re-query active members after locking to guard against concurrent transitions
                cur.execute(
                    """
                    SELECT member_event_id::text, member_event_version, ordinal
                    FROM public.event_composite_memberships
                    WHERE workspace_id = %s::uuid
                      AND composite_event_id = %s::uuid
                      AND status = 'ACTIVE'
                    ORDER BY ordinal ASC, member_event_id ASC
                    """,
                    (access.workspace_id, comp_uuid),
                )
                active_member_rows = [(str(r[0]), int(r[1]), int(r[2])) for r in cur.fetchall()]
                missing_lock_members = [
                    m_id for m_id, _, _ in active_member_rows if m_id not in locked
                ]
                if missing_lock_members:
                    extra_locked = self._lock_events_ordered(
                        cur, workspace_id=access.workspace_id, event_ids=missing_lock_members
                    )
                    locked.update(extra_locked)

                member_events_to_check = [
                    locked[m_id] for m_id, _, _ in active_member_rows if m_id in locked
                ]
                self._enforce_live_policy_and_deletion_fence(
                    cur,
                    workspace_id=access.workspace_id,
                    events=[comp, *member_events_to_check],
                )

                replay = self._check_idempotency_replay(
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.DISSOLVE,
                    idempotency_key=idem_key,
                    fingerprint=fingerprint,
                    expected_target_id=comp_uuid,
                )
                if replay is not None:
                    return self._hydrate_dissolve_response_from_metadata(
                        cur,
                        workspace_id=access.workspace_id,
                        composite_event_id=comp_uuid,
                        action_metadata=replay,
                    )

                is_active_top = self._is_active_top_level(
                    cur, workspace_id=access.workspace_id, event=comp
                )
                self._assert_expected_version(
                    comp,
                    expected_version=request.expected_version,
                    is_active_top_level=is_active_top,
                )

                if (
                    comp.anchor_mode is not WorkEventAnchorMode.USER_COMPOSITE
                    or not is_active_top
                    or comp.status
                    not in (
                        WorkEventStatus.CANDIDATE,
                        WorkEventStatus.CONFIRMED,
                        WorkEventStatus.STALE,
                    )
                ):
                    raise WorkEventError(
                        status_code=409,
                        code="NOT_ACTIVE_USER_COMPOSITE",
                        message="Only an active top-level USER_COMPOSITE WorkEvent can be dissolved.",
                    )

                now = self._now_fn()
                self._ensure_version_snapshot_exists(
                    cur, workspace_id=access.workspace_id, event=comp, created_at=now
                )

                next_comp_version = comp.version + 1
                stale_facts, stale_claims, stale_exports = self._mark_downstream_stale(
                    cur, workspace_id=access.workspace_id, event_ids=[comp_uuid], now=now
                )
                invalidated_total = stale_facts + stale_claims + stale_exports
                restored_member_ids = [m_id for m_id, _, _ in active_member_rows if m_id in locked]

                action_meta = {
                    "origin": "USER",
                    "request_fingerprint": fingerprint,
                    "expected_version": request.expected_version,
                    "restored_member_ids": restored_member_ids,
                    "invalidated_downstream_count": invalidated_total,
                    "stale_downstream_impact": {
                        "stale_fact_count": stale_facts,
                        "stale_claim_count": stale_claims,
                        "stale_export_count": stale_exports,
                    },
                    "cleanup_job_status": "PENDING",
                }
                dissolve_action = record_work_event_review_action(
                    cur,
                    workspace_id=access.workspace_id,
                    target_event_id=comp_uuid,
                    action=ReviewActionType.DISSOLVE,
                    actor_user_id=access.user.user_id,
                    from_version=comp.version,
                    to_version=next_comp_version,
                    idempotency_key=idem_key,
                    reason=request.reason,
                    origin="USER",
                    action_metadata=action_meta,
                    created_at=now,
                )

                # 1. Mark composite SUPERSEDED & remove active composite memberships
                cur.execute(
                    """
                    UPDATE public.work_events
                    SET status = 'SUPERSEDED',
                        version = %s,
                        reviewed_at = %s,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (next_comp_version, now, now, access.workspace_id, comp_uuid),
                )
                cur.execute(
                    """
                    UPDATE public.event_composite_memberships
                    SET status = 'REMOVED',
                        removed_at = %s
                    WHERE workspace_id = %s::uuid
                      AND composite_event_id = %s::uuid
                      AND status = 'ACTIVE'
                    """,
                    (now, access.workspace_id, comp_uuid),
                )

                # 2. Re-evaluate each member's restoration status (CANDIDATE / CONFIRMED / STALE)
                restored_statuses: dict[str, str] = {}
                for m_id, pre_merge_ver, _ordinal in active_member_rows:
                    member_ev = locked.get(m_id)
                    if member_ev is None:
                        continue
                    restored_status = self._evaluate_dissolve_member_restoration_status(
                        cur,
                        workspace_id=access.workspace_id,
                        member=member_ev,
                        pre_merge_version=pre_merge_ver,
                    )
                    restored_statuses[m_id] = restored_status.value
                    next_member_ver = member_ev.version + 1
                    cur.execute(
                        """
                        UPDATE public.work_events
                        SET status = %s,
                            version = %s,
                            updated_at = %s
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        """,
                        (restored_status.value, next_member_ver, now, access.workspace_id, m_id),
                    )
                    append_event_version_snapshot(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=m_id,
                        version=next_member_ver,
                        created_by_review_action_id=dissolve_action.review_action_id,
                        created_at=now,
                    )

                # 3. Append composite SUPERSEDED snapshot + outbox cleanup intent + audit_event
                append_event_version_snapshot(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=comp_uuid,
                    version=next_comp_version,
                    created_by_review_action_id=dissolve_action.review_action_id,
                    created_at=now,
                )

                self._record_outbox_event(
                    cur,
                    workspace_id=access.workspace_id,
                    event_type="WORK_EVENT_COMPOSITE_DISSOLVED",
                    aggregate_id=comp_uuid,
                    dedupe_key=f"work_event:dissolve:{comp_uuid}:v{next_comp_version}",
                    payload={
                        "composite_event_id": comp_uuid,
                        "composite_version": next_comp_version,
                        "restored_member_ids": restored_member_ids,
                        "restored_statuses": restored_statuses,
                        "invalidated_downstream_count": invalidated_total,
                        "cleanup_required": True,
                    },
                    created_at=now,
                )

                self._record_audit_event(
                    cur,
                    workspace_id=access.workspace_id,
                    actor_user_id=access.user.user_id,
                    action="WORK_EVENT_COMPOSITE_DISSOLVED",
                    target_id=comp_uuid,
                    metadata={
                        "from_version": comp.version,
                        "to_version": next_comp_version,
                        "restored_member_ids": restored_member_ids,
                        "restored_statuses": restored_statuses,
                        "invalidated_downstream_count": invalidated_total,
                        "review_action_id": dissolve_action.review_action_id,
                    },
                    created_at=now,
                )

                comp_detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=comp_uuid
                )
                self._sync_search_events_if_configured(
                    cur,
                    workspace_id=access.workspace_id,
                    event_ids=[comp_uuid, *restored_member_ids],
                    now=now,
                )
                restored_details = [
                    PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                        cur, workspace_id=access.workspace_id, event_id=m_id
                    )
                    for m_id in restored_member_ids
                ]
                _invoke_before_commit_hook(self._before_commit_hook, action="DISSOLVE", cur=cur)
                self._enforce_live_policy_and_deletion_fence(
                    cur,
                    workspace_id=access.workspace_id,
                    events=[comp, *member_events_to_check],
                )
                return DissolveWorkEventResponse(
                    dissolved_composite=comp_detail,
                    superseded_composite=comp_detail,
                    restored_members=restored_details,
                    invalidated_downstream_count=invalidated_total,
                    stale_downstream_impact=StaleDownstreamImpact(
                        stale_fact_count=stale_facts,
                        stale_claim_count=stale_claims,
                        stale_export_count=stale_exports,
                    ),
                    cleanup_job_status="PENDING",
                )

    # =========================================================================
    # 7B. REVOKE PAIRWISE CANNOT_LINK CONSTRAINTS (OD-007 Explicit User Revoke)
    # =========================================================================
    def revoke_event_constraints(
        self,
        access: WorkspaceAccessContext,
        *,
        request: RevokeEventConstraintsRequest,
        idempotency_key_header: str | None = None,
    ) -> RevokeEventConstraintsResponse:
        """Explicitly revoke SPLIT/USER pairwise CANNOT_LINK constraints (never POLICY)."""
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header, body_key=request.idempotency_key
        )
        normalized_ids: list[str] = []
        seen_ids: set[str] = set()
        for raw_cid in request.constraint_ids:
            cid = _parse_uuid_or_none(raw_cid)
            if cid is None:
                raise WorkEventError(
                    status_code=422,
                    code="INVALID_CONSTRAINT_ID",
                    message=f"Invalid constraint UUID: {raw_cid!r}.",
                )
            if cid not in seen_ids:
                seen_ids.add(cid)
                normalized_ids.append(cid)
        normalized_ids.sort()
        reason = (request.reason or "User explicitly revoked SPLIT/USER CANNOT_LINK constraint").strip()[:500]

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                cur.execute(
                    """
                    SELECT id::text, left_event_id::text, right_event_id::text, origin, status
                    FROM public.event_constraints
                    WHERE workspace_id = %s::uuid
                      AND id = ANY(%s::uuid[])
                    ORDER BY id ASC
                    FOR UPDATE
                    """,
                    (access.workspace_id, normalized_ids),
                )
                rows = cur.fetchall()
                if len(rows) != len(normalized_ids):
                    raise WorkspaceResourceNotFoundError()

                referenced_event_ids = sorted(
                    {str(r[1]) for r in rows} | {str(r[2]) for r in rows}
                )
                locked_events = self._lock_events_ordered(
                    cur, workspace_id=access.workspace_id, event_ids=referenced_event_ids
                )
                self._enforce_live_policy_and_deletion_fence(
                    cur, workspace_id=access.workspace_id, events=list(locked_events.values())
                )

                for r in rows:
                    if str(r[3]) == EventConstraintOrigin.POLICY.value:
                        raise WorkEventError(
                            status_code=403,
                            code="POLICY_CONSTRAINT_IMMUTABLE",
                            message="Policy-originated CANNOT_LINK constraints cannot be revoked.",
                            details={"constraint_id": str(r[0]), "origin": str(r[3])},
                        )

                now = self._now_fn()
                revoked_ids: list[str] = []
                already_revoked_ids: list[str] = []
                for r in rows:
                    cid = str(r[0])
                    if str(r[4]) == EventConstraintStatus.REVOKED.value:
                        already_revoked_ids.append(cid)
                        continue
                    cur.execute(
                        """
                        UPDATE public.event_constraints
                        SET status = 'REVOKED',
                            revoked_at = %s
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        """,
                        (now, access.workspace_id, cid),
                    )
                    revoked_ids.append(cid)

                if revoked_ids:
                    self._record_audit_event(
                        cur,
                        workspace_id=access.workspace_id,
                        actor_user_id=access.user_id,
                        action="WORK_EVENT_CONSTRAINT_REVOKED",
                        target_id=referenced_event_ids[0],
                        metadata={
                            "revoked_constraint_ids": revoked_ids,
                            "already_revoked_constraint_ids": already_revoked_ids,
                            "idempotency_key": idem_key,
                            "reason": reason,
                        },
                        created_at=now,
                    )

                return RevokeEventConstraintsResponse(
                    revoked_constraint_ids=revoked_ids,
                    already_revoked_constraint_ids=already_revoked_ids,
                )

    # =========================================================================
    # 7C. REWIND PIPELINE ROUND (ER-012 Non-Destructive Fresh-Start Rollback)
    # =========================================================================
    def rewind_pipeline(
        self,
        access: WorkspaceAccessContext,
        *,
        request: RewindPipelineRequest,
        idempotency_key_header: str | None = None,
    ) -> RewindPipelineResponse:
        """Atomically supersede downstream artifacts after ``target_step`` for a repository.

        Strictly obeys ER-012 append-only history (zero hard deletes on domain/audit tables):
        - ``target_step == 1``: Dissolves active composites, supersedes split segments, revokes
          non-POLICY ``CANNOT_LINK`` constraints, resets base WorkEvents to v1 ``CANDIDATE``
          baseline (preserving full ``work_event_versions`` history), supersedes prior
          ``facts`` & ``claims``, and invalidates prior ``exports``.
        - ``target_step == 2``: Preserves Step 2 ``work_events`` for re-curation while
          superseding prior ``facts`` & ``claims`` and invalidating prior ``exports``.
        - ``target_step == 3``: Preserves Step 2 & Step 3 while invalidating prior ``exports``.
        """
        idem_key = resolve_idempotency_key(
            header_key=idempotency_key_header, body_key=request.idempotency_key
        )
        res_uuid = _parse_uuid_or_none(request.source_resource_id)
        if res_uuid is None:
            raise WorkspaceResourceNotFoundError()
        reason = (
            request.reason or f"User rewound pipeline to Step {request.target_step}"
        ).strip()[:500]

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                # 1. Verify source_resource exists in this workspace & check live deletion fence
                cur.execute(
                    """
                    SELECT
                        sr.id::text,
                        EXISTS (
                            SELECT 1
                            FROM public.deletion_jobs dj
                            WHERE dj.workspace_id = sr.workspace_id
                              AND dj.source_resource_id = sr.id
                              AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                        ) AS has_deletion_fence
                    FROM public.source_resources sr
                    WHERE sr.workspace_id = %s::uuid
                      AND sr.id = %s::uuid
                    FOR SHARE
                    """,
                    (access.workspace_id, res_uuid),
                )
                sr_row = cur.fetchone()
                if sr_row is None:
                    raise WorkspaceResourceNotFoundError()
                if bool(sr_row[1]):
                    raise WorkEventError(
                        status_code=409,
                        code="DELETION_PENDING",
                        message="Deletion is pending or completed for this repository; pipeline rewind is blocked.",
                    )

                # 2. Collect ALL WorkEvents linked to this repository (direct, membership, or composite)
                cur.execute(
                    """
                    SELECT DISTINCT we.id::text
                    FROM public.work_events we
                    WHERE we.workspace_id = %s::uuid
                      AND (
                          EXISTS (
                              SELECT 1
                              FROM public.source_objects so_pa
                              WHERE so_pa.workspace_id = we.workspace_id
                                AND so_pa.id = we.primary_anchor_source_object_id
                                AND so_pa.source_resource_id = %s::uuid
                          )
                          OR EXISTS (
                              SELECT 1
                              FROM public.event_memberships em
                              INNER JOIN public.source_objects so_em
                                  ON so_em.workspace_id = em.workspace_id
                                 AND so_em.id = em.source_object_id
                              WHERE em.workspace_id = we.workspace_id
                                AND em.event_id = we.id
                                AND so_em.source_resource_id = %s::uuid
                          )
                          OR EXISTS (
                              SELECT 1
                              FROM public.event_composite_memberships ecm
                              INNER JOIN public.work_events member_we
                                  ON member_we.workspace_id = ecm.workspace_id
                                 AND member_we.id = ecm.member_event_id
                              INNER JOIN public.source_objects so_m
                                  ON so_m.workspace_id = member_we.workspace_id
                                 AND so_m.id = member_we.primary_anchor_source_object_id
                              WHERE ecm.workspace_id = we.workspace_id
                                AND ecm.composite_event_id = we.id
                                AND so_m.source_resource_id = %s::uuid
                          )
                      )
                    ORDER BY we.id::text ASC
                    """,
                    (access.workspace_id, res_uuid, res_uuid, res_uuid),
                )
                repo_event_ids = [str(r[0]) for r in cur.fetchall()]

                now = self._now_fn()
                reset_work_events_count = 0
                superseded_composite_count = 0
                superseded_segment_count = 0
                revoked_constraints_count = 0
                superseded_facts_count = 0
                superseded_claims_count = 0
                invalidated_exports_count = 0
                touched_event_ids: list[str] = []

                if repo_event_ids:
                    locked = self._lock_events_ordered(
                        cur, workspace_id=access.workspace_id, event_ids=repo_event_ids
                    )

                    # 3. Step 1 rollback -> reset Step 2 work_events cleanly to v1 CANDIDATE baseline
                    if request.target_step == 1:
                        cur.execute(
                            """
                            SELECT DISTINCT work_event_id::text
                            FROM public.sync_run_event_promotions
                            WHERE workspace_id = %s::uuid
                              AND work_event_id = ANY(%s::uuid[])
                            """,
                            (access.workspace_id, repo_event_ids),
                        )
                        promoted_base_ids = {str(r[0]) for r in cur.fetchall()}

                        # Load immutable v1 snapshots AND latest enriched RULE snapshots so
                        # legacy placeholder v1 rows ("PR #86") never wipe real titles/summaries
                        cur.execute(
                            """
                            SELECT
                                event_id::text,
                                version,
                                title,
                                problem,
                                action,
                                outcome,
                                summary_metadata,
                                created_by
                            FROM public.work_event_versions
                            WHERE workspace_id = %s::uuid
                              AND event_id = ANY(%s::uuid[])
                              AND (
                                  version = 1
                                  OR created_by = 'RULE'
                              )
                            ORDER BY event_id ASC, version ASC
                            """,
                            (access.workspace_id, repo_event_ids),
                        )
                        v1_by_event: dict[
                            str, tuple[str, str | None, str | None, str | None, dict[str, Any], str]
                        ] = {}
                        enriched_rule_by_event: dict[str, tuple[str | None, dict[str, Any]]] = {}
                        for r in cur.fetchall():
                            r_eid = str(r[0])
                            r_ver = int(r[1])
                            r_title = str(r[2])
                            r_prob = str(r[3]) if r[3] is not None else None
                            r_act = str(r[4]) if r[4] is not None else None
                            r_out = str(r[5]) if r[5] is not None else None
                            r_meta = dict(r[6] or {})
                            r_cb = str(r[7])
                            if r_ver == 1:
                                v1_by_event[r_eid] = (
                                    r_title,
                                    r_prob,
                                    r_act,
                                    r_out,
                                    r_meta,
                                    r_cb,
                                )
                            if r_cb == RecordOrigin.RULE.value:
                                prev_t, prev_m = enriched_rule_by_event.get(r_eid, (None, {}))
                                next_t = (
                                    r_title
                                    if not _is_placeholder_title(r_title)
                                    else prev_t
                                )
                                next_m = (
                                    r_meta
                                    if (
                                        r_meta.get("summary_version") is not None
                                        or r_meta.get("summary_line")
                                    )
                                    else prev_m
                                )
                                if next_t is not None or next_m:
                                    enriched_rule_by_event[r_eid] = (next_t, next_m)

                        # 3a. Dissolve/supersede active USER_COMPOSITE events first
                        composite_ids_to_supersede = [
                            eid
                            for eid, ev in locked.items()
                            if ev.anchor_mode is WorkEventAnchorMode.USER_COMPOSITE
                            and ev.status is not WorkEventStatus.SUPERSEDED
                        ]
                        if composite_ids_to_supersede:
                            for comp_id in composite_ids_to_supersede:
                                comp_ev = locked[comp_id]
                                self._ensure_version_snapshot_exists(
                                    cur,
                                    workspace_id=access.workspace_id,
                                    event=comp_ev,
                                    created_at=now,
                                )
                            cur.execute(
                                """
                                UPDATE public.event_composite_memberships
                                SET status = 'REMOVED',
                                    removed_at = %s
                                WHERE workspace_id = %s::uuid
                                  AND composite_event_id = ANY(%s::uuid[])
                                  AND status = 'ACTIVE'
                                """,
                                (now, access.workspace_id, composite_ids_to_supersede),
                            )
                            for comp_id in composite_ids_to_supersede:
                                comp_ev = locked[comp_id]
                                next_ver = comp_ev.version + 1
                                cur.execute(
                                    """
                                    UPDATE public.work_events
                                    SET status = 'SUPERSEDED',
                                        version = %s,
                                        reviewed_at = %s,
                                        updated_at = %s
                                    WHERE workspace_id = %s::uuid
                                      AND id = %s::uuid
                                    """,
                                    (next_ver, now, now, access.workspace_id, comp_id),
                                )
                                insert_event_version_snapshot_single_sql(
                                    cur,
                                    workspace_id=access.workspace_id,
                                    event_id=comp_id,
                                    version=next_ver,
                                    anchor_mode=comp_ev.anchor_mode.value,
                                    primary_anchor_source_object_id=comp_ev.primary_anchor_source_object_id,
                                    anchor_scope=comp_ev.anchor_scope,
                                    title=comp_ev.title,
                                    problem=comp_ev.problem,
                                    action=comp_ev.action,
                                    outcome=comp_ev.outcome,
                                    summary_metadata=comp_ev.summary_metadata,
                                    status=WorkEventStatus.SUPERSEDED.value,
                                    created_by=comp_ev.created_by.value,
                                    created_by_review_action_id=None,
                                    occurred_start_at=comp_ev.occurred_start_at,
                                    occurred_end_at=comp_ev.occurred_end_at,
                                    created_at=now,
                                )
                                superseded_composite_count += 1
                                touched_event_ids.append(comp_id)

                        # 3b. Supersede user-split segments (PR_SEGMENT or scoped DIRECT_COMMIT)
                        segment_ids_to_supersede = [
                            eid
                            for eid, ev in locked.items()
                            if ev.anchor_mode is not WorkEventAnchorMode.USER_COMPOSITE
                            and (
                                ev.anchor_mode is WorkEventAnchorMode.PR_SEGMENT
                                or (
                                    ev.anchor_scope is not None
                                    and eid not in promoted_base_ids
                                )
                            )
                            and ev.status is not WorkEventStatus.SUPERSEDED
                        ]
                        for seg_id in segment_ids_to_supersede:
                            seg_ev = locked[seg_id]
                            self._ensure_version_snapshot_exists(
                                cur,
                                workspace_id=access.workspace_id,
                                event=seg_ev,
                                created_at=now,
                            )
                            next_ver = seg_ev.version + 1
                            cur.execute(
                                """
                                UPDATE public.work_events
                                SET status = 'SUPERSEDED',
                                    version = %s,
                                    reviewed_at = %s,
                                    updated_at = %s
                                WHERE workspace_id = %s::uuid
                                  AND id = %s::uuid
                                """,
                                (next_ver, now, now, access.workspace_id, seg_id),
                            )
                            insert_event_version_snapshot_single_sql(
                                cur,
                                workspace_id=access.workspace_id,
                                event_id=seg_id,
                                version=next_ver,
                                anchor_mode=seg_ev.anchor_mode.value,
                                primary_anchor_source_object_id=seg_ev.primary_anchor_source_object_id,
                                anchor_scope=seg_ev.anchor_scope,
                                title=seg_ev.title,
                                problem=seg_ev.problem,
                                action=seg_ev.action,
                                outcome=seg_ev.outcome,
                                summary_metadata=seg_ev.summary_metadata,
                                status=WorkEventStatus.SUPERSEDED.value,
                                created_by=seg_ev.created_by.value,
                                created_by_review_action_id=None,
                                occurred_start_at=seg_ev.occurred_start_at,
                                occurred_end_at=seg_ev.occurred_end_at,
                                created_at=now,
                            )
                            superseded_segment_count += 1
                            touched_event_ids.append(seg_id)

                        # 3c. Revoke active SPLIT/USER pairwise CANNOT_LINK constraints (never POLICY)
                        cur.execute(
                            """
                            UPDATE public.event_constraints
                            SET status = 'REVOKED',
                                revoked_at = %s
                            WHERE workspace_id = %s::uuid
                              AND status = 'ACTIVE'
                              AND origin IN ('SPLIT', 'USER')
                              AND (
                                  left_event_id = ANY(%s::uuid[])
                                  OR right_event_id = ANY(%s::uuid[])
                              )
                            RETURNING id::text
                            """,
                            (now, access.workspace_id, repo_event_ids, repo_event_ids),
                        )
                        revoked_constraints_count = len(cur.fetchall())

                        # 3d. Reset base events back to clean v1 CANDIDATE state (ER-012 versioned)
                        segment_or_composite_ids = {
                            eid
                            for eid, ev in locked.items()
                            if ev.anchor_mode in (
                                WorkEventAnchorMode.USER_COMPOSITE,
                                WorkEventAnchorMode.PR_SEGMENT,
                            )
                            or (
                                ev.anchor_scope is not None
                                and eid not in promoted_base_ids
                            )
                        }

                        # Load latest non-tombstone primary anchor metadata so legacy placeholder
                        # v1 snapshots ("PR #86" / missing summary_line) never overwrite authentic
                        # GitHub titles or enriched C1 activity summaries on rewind.
                        base_anchor_ids = sorted(
                            {
                                ev.primary_anchor_source_object_id
                                for eid, ev in locked.items()
                                if eid not in segment_or_composite_ids
                                and ev.primary_anchor_source_object_id is not None
                            }
                        )
                        primary_rev_by_so_id: dict[str, tuple[str, dict[str, Any]]] = {}
                        if base_anchor_ids:
                            cur.execute(
                                """
                                SELECT
                                    so.id::text,
                                    so.provider_object_id,
                                    rev.normalized_metadata
                                FROM public.source_objects so
                                LEFT JOIN LATERAL (
                                    SELECT r.normalized_metadata
                                    FROM public.source_object_revisions r
                                    WHERE r.workspace_id = so.workspace_id
                                      AND r.source_object_id = so.id
                                      AND r.is_tombstone = false
                                    ORDER BY r.observed_at DESC, r.id DESC
                                    LIMIT 1
                                ) rev ON true
                                WHERE so.workspace_id = %s::uuid
                                  AND so.id = ANY(%s::uuid[])
                                """,
                                (access.workspace_id, base_anchor_ids),
                            )
                            for so_id, pid, raw_meta in cur.fetchall():
                                primary_rev_by_so_id[str(so_id)] = (
                                    str(pid or ""),
                                    dict(raw_meta or {}),
                                )

                        for eid, ev in locked.items():
                            if eid in segment_or_composite_ids:
                                continue
                            v1 = v1_by_event.get(eid)
                            v1_title = v1[0] if v1 is not None else None
                            base_problem = v1[1] if v1 is not None else None
                            base_action = v1[2] if v1 is not None else None
                            base_outcome = v1[3] if v1 is not None else None
                            v1_meta = dict(v1[4]) if v1 is not None else {}
                            base_created_by = (
                                v1[5] if v1 is not None else RecordOrigin.RULE.value
                            )

                            primary_pid = ""
                            primary_meta: dict[str, Any] = {}
                            if (
                                ev.primary_anchor_source_object_id is not None
                                and ev.primary_anchor_source_object_id in primary_rev_by_so_id
                            ):
                                primary_pid, primary_meta = primary_rev_by_so_id[
                                    ev.primary_anchor_source_object_id
                                ]

                            if ev.anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
                                provider_title = sanitize_single_line_title(
                                    primary_meta.get("subject") or primary_meta.get("title")
                                )
                            else:
                                provider_title = sanitize_single_line_title(
                                    primary_meta.get("title")
                                )

                            hist_rule_title, hist_rule_meta = enriched_rule_by_event.get(
                                eid, (None, {})
                            )

                            if v1_title is not None and not _is_placeholder_title(v1_title):
                                base_title = v1_title
                            elif provider_title is not None:
                                base_title = provider_title
                            elif (
                                ev.created_by is RecordOrigin.RULE
                                and not _is_placeholder_title(ev.title)
                            ):
                                base_title = ev.title
                            elif hist_rule_title is not None:
                                base_title = hist_rule_title
                            else:
                                base_title = v1_title if v1_title is not None else ev.title

                            base_meta = dict(v1_meta)
                            base_meta.pop("merge_reason", None)
                            base_meta.pop("regeneration_status", None)

                            # Preserve C1 activity metadata enriched in-place after v1 was written
                            if (
                                base_meta.get("summary_version") is None
                                or not base_meta.get("summary_line")
                            ):
                                source_enriched_meta = (
                                    ev.summary_metadata
                                    if (
                                        ev.summary_metadata.get("summary_version") is not None
                                        or ev.summary_metadata.get("summary_line")
                                    )
                                    else (
                                        hist_rule_meta
                                        if (
                                            hist_rule_meta.get("summary_version") is not None
                                            or hist_rule_meta.get("summary_line")
                                        )
                                        else None
                                    )
                                )
                                if source_enriched_meta is not None:
                                    for k, v in source_enriched_meta.items():
                                        if k in ("merge_reason", "regeneration_status"):
                                            continue
                                        if v is not None and (
                                            k not in base_meta or base_meta[k] in (None, "", [])
                                        ):
                                            base_meta[k] = v
                                    if source_enriched_meta.get("summary_line"):
                                        base_meta["summary_line"] = source_enriched_meta[
                                            "summary_line"
                                        ]
                                    if source_enriched_meta.get("summary_version") is not None:
                                        base_meta["summary_version"] = source_enriched_meta[
                                            "summary_version"
                                        ]
                                elif primary_meta:
                                    default_branch = str(
                                        base_meta.get("default_branch")
                                        or ev.summary_metadata.get("default_branch")
                                        or primary_meta.get("base_ref")
                                        or "main"
                                    ).strip() or "main"
                                    if ev.anchor_mode is WorkEventAnchorMode.PR:
                                        pr_num = (
                                            _optional_int(primary_meta.get("provider_number"))
                                            or _optional_int(base_meta.get("pr_number"))
                                            or _optional_int(primary_pid)
                                        )
                                        rebuilt = build_pr_summary_metadata(
                                            pr_metadata=primary_meta,
                                            provider_object_id=primary_pid or str(pr_num or ""),
                                            default_branch=default_branch,
                                            pr_number=pr_num,
                                            review_flags=(),
                                            labels=_as_str_list(primary_meta.get("labels")),
                                            linked_issue_count=int(
                                                base_meta.get("linked_issue_count") or 0
                                            ),
                                            commit_timestamps=(),
                                            matched_commit_count=int(
                                                primary_meta.get("commit_count") or 0
                                            ),
                                            include_summary_version=False,
                                        )
                                        for k, v in rebuilt.items():
                                            if k == "review_flags" and base_meta.get("review_flags"):
                                                continue
                                            if v is not None:
                                                base_meta[k] = v
                                    elif ev.anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
                                        commit_sha = str(
                                            base_meta.get("commit_sha")
                                            or primary_meta.get("head_sha")
                                            or primary_pid
                                        ).strip().lower()
                                        if commit_sha:
                                            rebuilt = build_direct_commit_summary_metadata(
                                                commit_metadata=primary_meta,
                                                commit_sha=commit_sha,
                                                abbreviated_sha=_abbreviate_sha(commit_sha),
                                                default_branch=default_branch,
                                                parent_count=int(
                                                    base_meta.get("parent_count") or 1
                                                ),
                                                committed_at=ev.occurred_start_at,
                                                review_flags=(),
                                                include_summary_version=False,
                                            )
                                            for k, v in rebuilt.items():
                                                if k == "review_flags" and base_meta.get(
                                                    "review_flags"
                                                ):
                                                    continue
                                                if v is not None:
                                                    base_meta[k] = v

                            assert_no_forbidden_raw_keys(
                                base_meta, field_name="work_events.summary_metadata"
                            )

                            needs_reset = (
                                ev.status is not WorkEventStatus.CANDIDATE
                                or ev.title != base_title
                                or ev.problem != base_problem
                                or ev.action != base_action
                                or ev.outcome != base_outcome
                                or ev.created_by.value != base_created_by
                                or (
                                    base_meta != ev.summary_metadata
                                    and (
                                        base_meta.get("summary_version") is not None
                                        or bool(base_meta.get("summary_line"))
                                    )
                                )
                            )
                            if not needs_reset:
                                continue
                            self._ensure_version_snapshot_exists(
                                cur,
                                workspace_id=access.workspace_id,
                                event=ev,
                                created_at=now,
                            )
                            next_ver = ev.version + 1
                            cur.execute(
                                """
                                UPDATE public.work_events
                                SET status = 'CANDIDATE',
                                    title = %s,
                                    problem = %s,
                                    action = %s,
                                    outcome = %s,
                                    summary_metadata = %s::jsonb,
                                    created_by = %s,
                                    reviewed_at = NULL,
                                    version = %s,
                                    updated_at = %s
                                WHERE workspace_id = %s::uuid
                                  AND id = %s::uuid
                                """,
                                (
                                    base_title,
                                    base_problem,
                                    base_action,
                                    base_outcome,
                                    json.dumps(base_meta, sort_keys=True),
                                    base_created_by,
                                    next_ver,
                                    now,
                                    access.workspace_id,
                                    eid,
                                ),
                            )
                            insert_event_version_snapshot_single_sql(
                                cur,
                                workspace_id=access.workspace_id,
                                event_id=eid,
                                version=next_ver,
                                anchor_mode=ev.anchor_mode.value,
                                primary_anchor_source_object_id=ev.primary_anchor_source_object_id,
                                anchor_scope=ev.anchor_scope,
                                title=base_title,
                                problem=base_problem,
                                action=base_action,
                                outcome=base_outcome,
                                summary_metadata=base_meta,
                                status=WorkEventStatus.CANDIDATE.value,
                                created_by=base_created_by,
                                created_by_review_action_id=None,
                                occurred_start_at=ev.occurred_start_at,
                                occurred_end_at=ev.occurred_end_at,
                                created_at=now,
                            )
                            reset_work_events_count += 1
                            touched_event_ids.append(eid)

                        if touched_event_ids:
                            self._sync_search_events_if_configured(
                                cur,
                                workspace_id=access.workspace_id,
                                event_ids=touched_event_ids,
                                now=now,
                            )

                    # 4. Step 1 or Step 2 rollback -> supersede all prior Step 3 facts & claims
                    if request.target_step <= 2:
                        cur.execute(
                            """
                            UPDATE public.facts
                            SET status = 'SUPERSEDED',
                                updated_at = %s
                            WHERE workspace_id = %s::uuid
                              AND event_id = ANY(%s::uuid[])
                              AND status <> 'SUPERSEDED'
                            RETURNING id::text
                            """,
                            (now, access.workspace_id, repo_event_ids),
                        )
                        superseded_fact_ids = [str(r[0]) for r in cur.fetchall()]
                        superseded_facts_count = len(superseded_fact_ids)

                        cur.execute(
                            """
                            UPDATE public.claims
                            SET status = 'SUPERSEDED',
                                updated_at = %s
                            WHERE workspace_id = %s::uuid
                              AND event_id = ANY(%s::uuid[])
                              AND status <> 'SUPERSEDED'
                            RETURNING id::text
                            """,
                            (now, access.workspace_id, repo_event_ids),
                        )
                        superseded_claim_ids = [str(r[0]) for r in cur.fetchall()]
                        superseded_claims_count = len(superseded_claim_ids)

                        if (superseded_fact_ids or superseded_claim_ids) and (
                            self._search_indexer is not None
                            and not getattr(self._search_indexer, "skip_index_update", False)
                        ):
                            cur.execute("SELECT to_regclass('public.search_entries') IS NOT NULL")
                            has_search_entries = cur.fetchone()
                            if has_search_entries and bool(has_search_entries[0]):
                                if superseded_fact_ids:
                                    cur.execute(
                                        """
                                        DELETE FROM public.search_entries
                                        WHERE workspace_id = %s::uuid
                                          AND entity_type = 'FACT'
                                          AND entity_id = ANY(%s::uuid[])
                                        """,
                                        (access.workspace_id, superseded_fact_ids),
                                    )
                                if superseded_claim_ids:
                                    cur.execute(
                                        """
                                        DELETE FROM public.search_entries
                                        WHERE workspace_id = %s::uuid
                                          AND entity_type = 'CLAIM'
                                          AND entity_id = ANY(%s::uuid[])
                                        """,
                                        (access.workspace_id, superseded_claim_ids),
                                    )

                # 5. Step 1, 2, or 3 rollback -> invalidate prior Step 4 exports
                cur.execute("SELECT to_regclass('public.exports') IS NOT NULL")
                has_exports = cur.fetchone()
                if has_exports and bool(has_exports[0]):
                    if repo_event_ids:
                        cur.execute(
                            """
                            UPDATE public.exports e
                            SET status = 'INVALIDATED',
                                invalidation_reason = COALESCE(invalidation_reason, 'PIPELINE_REWIND'),
                                invalidated_at = COALESCE(invalidated_at, %s),
                                artifact_payload = NULL,
                                updated_at = %s
                            WHERE e.workspace_id = %s::uuid
                              AND e.status IN ('PENDING', 'READY')
                              AND (
                                  e.source_resource_id = %s::uuid
                                  OR EXISTS (
                                      SELECT 1
                                      FROM public.export_claims ec
                                      INNER JOIN public.claims c
                                          ON c.workspace_id = ec.workspace_id
                                         AND c.id = ec.claim_id
                                      WHERE ec.workspace_id = e.workspace_id
                                        AND ec.export_id = e.id
                                        AND c.event_id = ANY(%s::uuid[])
                                  )
                              )
                            RETURNING e.id::text
                            """,
                            (now, now, access.workspace_id, res_uuid, repo_event_ids),
                        )
                    else:
                        cur.execute(
                            """
                            UPDATE public.exports e
                            SET status = 'INVALIDATED',
                                invalidation_reason = COALESCE(invalidation_reason, 'PIPELINE_REWIND'),
                                invalidated_at = COALESCE(invalidated_at, %s),
                                artifact_payload = NULL,
                                updated_at = %s
                            WHERE e.workspace_id = %s::uuid
                              AND e.status IN ('PENDING', 'READY')
                              AND e.source_resource_id = %s::uuid
                            RETURNING e.id::text
                            """,
                            (now, now, access.workspace_id, res_uuid),
                        )
                    invalidated_exports_count = len(cur.fetchall())

                # 5b. Step 1 rollback -> abandon prior terminal SyncRuns (and cancel any zombie
                # PENDING/RUNNING SyncRuns with no live job lease) so Step 1 re-analysis triggers
                # a fresh GitHub snapshot collecting all newly merged PRs and commits.
                if request.target_step == 1:
                    cur.execute(
                        """
                        UPDATE public.sync_runs
                        SET is_abandoned = true,
                            retry_allowed = false,
                            run_version = run_version + 1,
                            updated_at = %s
                        WHERE workspace_id = %s::uuid
                          AND source_resource_id = %s::uuid
                          AND is_abandoned = false
                          AND status IN ('SUCCESS', 'PARTIAL', 'PARTIAL_WITH_LIMIT', 'FAILED')
                        """,
                        (now, access.workspace_id, res_uuid),
                    )
                    cur.execute(
                        """
                        UPDATE public.sync_runs sr
                        SET status = 'CANCELED',
                            import_ready = false,
                            processing_status = 'NOT_STARTED',
                            retry_allowed = false,
                            failure_reason_code = NULL,
                            source_drift = false,
                            is_abandoned = true,
                            run_version = sr.run_version + 1,
                            last_terminal_transition_at = %s,
                            updated_at = %s
                        WHERE sr.workspace_id = %s::uuid
                          AND sr.source_resource_id = %s::uuid
                          AND sr.status IN ('PENDING', 'RUNNING')
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.jobs j
                              WHERE j.workspace_id = sr.workspace_id
                                AND j.target_sync_run_id = sr.id
                                AND (
                                    j.status IN ('PENDING', 'RETRY_WAIT')
                                    OR (j.status = 'RUNNING' AND j.lease_until > %s)
                                )
                          )
                        """,
                        (now, now, access.workspace_id, res_uuid, now),
                    )

                audit_meta = {
                    "target_step": request.target_step,
                    "idempotency_key": idem_key,
                    "reason": reason,
                    "reset_work_events_count": reset_work_events_count,
                    "superseded_composite_count": superseded_composite_count,
                    "superseded_segment_count": superseded_segment_count,
                    "revoked_constraints_count": revoked_constraints_count,
                    "superseded_facts_count": superseded_facts_count,
                    "superseded_claims_count": superseded_claims_count,
                    "invalidated_exports_count": invalidated_exports_count,
                }
                assert_no_forbidden_raw_keys(audit_meta, field_name="audit_events.redacted_metadata")
                cur.execute(
                    """
                    INSERT INTO public.audit_events (
                        id,
                        workspace_id,
                        actor_type,
                        actor_id,
                        action,
                        target_type,
                        target_id,
                        redacted_metadata,
                        created_at
                    )
                    VALUES (
                        %s::uuid, %s::uuid, %s, %s::uuid,
                        'PIPELINE_REWIND', 'SOURCE_RESOURCE', %s::uuid,
                        %s::jsonb, %s
                    )
                    """,
                    (
                        str(uuid.uuid4()),
                        access.workspace_id,
                        AuditActorType.USER.value,
                        access.user.user_id,
                        res_uuid,
                        json.dumps(audit_meta, sort_keys=True),
                        now,
                    ),
                )

                return RewindPipelineResponse(
                    source_resource_id=res_uuid,
                    target_step=request.target_step,
                    rewind_timestamp=now,
                    reset_work_events_count=reset_work_events_count,
                    superseded_composite_count=superseded_composite_count,
                    superseded_segment_count=superseded_segment_count,
                    revoked_constraints_count=revoked_constraints_count,
                    superseded_facts_count=superseded_facts_count,
                    superseded_claims_count=superseded_claims_count,
                    invalidated_exports_count=invalidated_exports_count,
                )

    # =========================================================================
    # Shared Internal Helpers (Locking, Policy, Idempotency, Concurrency, Split)
    # =========================================================================
    @staticmethod
    def _assert_if_match_matches(if_match_header: str | None, expected_version: int) -> None:
        if_match_ver = parse_if_match_version(if_match_header)
        if if_match_ver is not None and if_match_ver != expected_version:
            raise WorkEventError(
                status_code=422,
                code="VERSION_EXPECTATION_MISMATCH",
                message=(
                    f"If-Match version v{if_match_ver} does not match body "
                    f"expected_version {expected_version}."
                ),
            )

    @staticmethod
    def _lock_events_ordered(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_ids: Sequence[str],
    ) -> dict[str, _LockedWorkEvent]:
        ordered_ids = sorted(set(event_ids))
        if not ordered_ids:
            return {}
        cur.execute(
            """
            SELECT
                we.id::text,
                we.primary_anchor_source_object_id::text,
                we.anchor_mode,
                we.anchor_scope,
                we.version,
                we.title,
                we.problem,
                we.action,
                we.outcome,
                we.summary_metadata,
                we.status,
                we.created_by,
                we.occurred_start_at,
                we.occurred_end_at,
                EXISTS (
                    SELECT 1
                    FROM public.event_composite_memberships ecm
                    WHERE ecm.workspace_id = we.workspace_id
                      AND ecm.member_event_id = we.id
                      AND ecm.status = 'ACTIVE'
                ) AS is_active_composite_member,
                EXISTS (
                    SELECT 1
                    FROM public.work_event_versions wev
                    WHERE wev.workspace_id = we.workspace_id
                      AND wev.event_id = we.id
                      AND wev.version = we.version
                ) AS has_current_version_snapshot
            FROM public.work_events we
            WHERE we.workspace_id = %s::uuid
              AND we.id = ANY(%s::uuid[])
            ORDER BY we.id ASC
            FOR UPDATE OF we
            """,
            (workspace_id, ordered_ids),
        )
        locked: dict[str, _LockedWorkEvent] = {}
        for row in cur.fetchall():
            ev_id = str(row[0])
            locked[ev_id] = _LockedWorkEvent(
                event_id=ev_id,
                primary_anchor_source_object_id=str(row[1]) if row[1] is not None else None,
                anchor_mode=WorkEventAnchorMode(str(row[2])),
                anchor_scope=dict(row[3]) if row[3] is not None else None,
                version=int(row[4]),
                title=str(row[5]),
                problem=str(row[6]) if row[6] is not None else None,
                action=str(row[7]) if row[7] is not None else None,
                outcome=str(row[8]) if row[8] is not None else None,
                summary_metadata=dict(row[9] or {}),
                status=WorkEventStatus(str(row[10])),
                created_by=RecordOrigin(str(row[11])),
                occurred_start_at=row[12],
                occurred_end_at=row[13],
                is_active_composite_member=bool(row[14]),
                has_current_version_snapshot=bool(row[15]),
            )
        return locked

    @staticmethod
    def _evaluate_live_policy_map(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        events: Sequence[_LockedWorkEvent],
    ) -> dict[str, WorkEventPolicyState]:
        if not events:
            return {}
        specs: list[tuple[str, str | None, str | None]] = []
        for ev in events:
            meta_rid: str | None = None
            raw_meta_rid = ev.summary_metadata.get("source_resource_id")
            if isinstance(raw_meta_rid, str):
                meta_rid = _parse_uuid_or_none(raw_meta_rid)
            specs.append((ev.event_id, ev.primary_anchor_source_object_id, meta_rid))
        return PostgresWorkEventsReadService._evaluate_live_policy_for_events_batch(
            cur, workspace_id=workspace_id, event_specs=specs
        )

    @classmethod
    def _enforce_live_policy_and_deletion_fence(
        cls,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        events: Sequence[_LockedWorkEvent],
    ) -> None:
        policy_map = cls._evaluate_live_policy_map(
            cur, workspace_id=workspace_id, events=events
        )
        policy_blocked = False
        for state in policy_map.values():
            if state is WorkEventPolicyState.DELETION_PENDING:
                raise WorkEventError(
                    status_code=409,
                    code="DELETION_PENDING",
                    message="Mutation blocked because an active deletion fence exists for the source resource.",
                )
            if state is WorkEventPolicyState.POLICY_BLOCKED:
                policy_blocked = True
        if policy_blocked:
            raise WorkEventError(
                status_code=403,
                code="SOURCE_POLICY_BLOCKED",
                message="Mutation blocked because the source resource is not PUBLIC/ACTIVE.",
            )

    @staticmethod
    def _is_active_top_level_from_locked(event: _LockedWorkEvent) -> bool:
        if event.status not in (
            WorkEventStatus.CANDIDATE,
            WorkEventStatus.CONFIRMED,
            WorkEventStatus.STALE,
        ):
            return False
        return not event.is_active_composite_member

    @staticmethod
    def _is_active_top_level(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event: _LockedWorkEvent,
    ) -> bool:
        del cur, workspace_id
        return PostgresWorkEventMutationService._is_active_top_level_from_locked(event)

    @staticmethod
    def _assert_expected_version(
        event: _LockedWorkEvent,
        *,
        expected_version: int,
        is_active_top_level: bool,
    ) -> None:
        if event.version != expected_version:
            allowed = compute_allowed_actions(
                anchor_mode=event.anchor_mode,
                status=event.status,
                policy_state=WorkEventPolicyState.ALLOWED,
                is_active_top_level=is_active_top_level,
                anchor_scope=event.anchor_scope,
            )
            raise WorkEventError(
                status_code=409,
                code="EVENT_VERSION_CONFLICT",
                message=(
                    f"Version conflict on WorkEvent {event.event_id}: "
                    f"expected v{expected_version}, current is v{event.version}."
                ),
                retryable=False,
                details={
                    "event_id": event.event_id,
                    "expected_version": expected_version,
                    "current_version": event.version,
                    "current_status": event.status.value,
                    "etag": format_work_event_etag(event.version),
                    "allowed_actions": allowed,
                },
            )

    @staticmethod
    def _check_idempotency_replay(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        action: ReviewActionType,
        idempotency_key: str,
        fingerprint: str,
        expected_target_id: str,
    ) -> dict[str, Any] | None:
        cur.execute(
            """
            SELECT action, target_id::text, action_metadata
            FROM public.review_actions
            WHERE workspace_id = %s::uuid
              AND target_type = %s
              AND idempotency_key = %s
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            """,
            (workspace_id, ReviewTargetType.WORK_EVENT.value, idempotency_key),
        )
        row = cur.fetchone()
        if row is None:
            return None
        existing_action = str(row[0])
        existing_target = str(row[1])
        existing_meta = dict(row[2] or {})
        existing_fp = existing_meta.get("request_fingerprint")
        if (
            existing_action == action.value
            and existing_target == expected_target_id
            and existing_fp == fingerprint
        ):
            return existing_meta
        raise WorkEventError(
            status_code=409,
            code="IDEMPOTENCY_CONFLICT",
            message=(
                "Idempotency-Key was already used with a different action, target, "
                "expected_version, or parameters."
            ),
        )

    @staticmethod
    def _check_idempotency_replay_with_target(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        action: ReviewActionType,
        idempotency_key: str,
        fingerprint: str,
    ) -> tuple[str, dict[str, Any]] | None:
        cur.execute(
            """
            SELECT action, target_id::text, action_metadata
            FROM public.review_actions
            WHERE workspace_id = %s::uuid
              AND target_type = %s
              AND idempotency_key = %s
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            """,
            (workspace_id, ReviewTargetType.WORK_EVENT.value, idempotency_key),
        )
        row = cur.fetchone()
        if row is None:
            return None
        existing_action = str(row[0])
        existing_target = str(row[1])
        existing_meta = dict(row[2] or {})
        existing_fp = existing_meta.get("request_fingerprint")
        if existing_action == action.value and existing_fp == fingerprint:
            return existing_target, existing_meta
        raise WorkEventError(
            status_code=409,
            code="IDEMPOTENCY_CONFLICT",
            message=(
                "Idempotency-Key was already used with a different action, target, "
                "expected_version, or parameters."
            ),
        )

    @staticmethod
    def _ensure_version_snapshot_exists(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event: _LockedWorkEvent,
        created_at: datetime,
    ) -> None:
        if event.has_current_version_snapshot:
            return
        insert_event_version_snapshot_single_sql(
            cur,
            workspace_id=workspace_id,
            event_id=event.event_id,
            version=event.version,
            anchor_mode=event.anchor_mode.value,
            primary_anchor_source_object_id=event.primary_anchor_source_object_id,
            anchor_scope=event.anchor_scope,
            title=event.title,
            problem=event.problem,
            action=event.action,
            outcome=event.outcome,
            summary_metadata=event.summary_metadata,
            status=event.status.value,
            created_by=event.created_by.value,
            created_by_review_action_id=None,
            occurred_start_at=event.occurred_start_at,
            occurred_end_at=event.occurred_end_at,
            created_at=created_at,
        )

    @staticmethod
    def _mark_downstream_stale(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_ids: Sequence[str],
        now: datetime,
    ) -> tuple[int, int, int]:
        ids = sorted(set(event_ids))
        if not ids:
            return 0, 0, 0

        cur.execute(
            """
            SELECT COUNT(*)::integer
            FROM public.facts
            WHERE workspace_id = %s::uuid
              AND event_id = ANY(%s::uuid[])
              AND status <> 'REJECTED'
            """,
            (workspace_id, ids),
        )
        f_row = cur.fetchone()
        fact_count = int(f_row[0]) if f_row is not None else 0

        cur.execute(
            """
            UPDATE public.facts
            SET status = 'STALE',
                updated_at = %s
            WHERE workspace_id = %s::uuid
              AND event_id = ANY(%s::uuid[])
              AND status NOT IN ('REJECTED', 'STALE')
            """,
            (now, workspace_id, ids),
        )

        cur.execute(
            """
            SELECT id::text
            FROM public.claims
            WHERE workspace_id = %s::uuid
              AND event_id = ANY(%s::uuid[])
              AND status NOT IN ('REJECTED', 'SUPERSEDED')
            """,
            (workspace_id, ids),
        )
        affected_claim_ids = [str(r[0]) for r in cur.fetchall()]
        claim_count = len(affected_claim_ids)

        cur.execute(
            """
            UPDATE public.claims
            SET status = 'STALE',
                updated_at = %s
            WHERE workspace_id = %s::uuid
              AND event_id = ANY(%s::uuid[])
              AND status NOT IN ('REJECTED', 'SUPERSEDED', 'STALE')
            """,
            (now, workspace_id, ids),
        )

        cur.execute(
            """
            UPDATE public.claim_atoms ca
            SET status = 'STALE'
            FROM public.claims c
            WHERE ca.workspace_id = %s::uuid
              AND c.workspace_id = ca.workspace_id
              AND c.id = ca.claim_id
              AND c.event_id = ANY(%s::uuid[])
              AND c.status = 'STALE'
              AND ca.status <> 'STALE'
            """,
            (workspace_id, ids),
        )

        # Cascade INVALIDATED to dependent PENDING/READY exports (UML 01 UC-03 / UML 04 DYN-03 / MVP API §5)
        invalidated_export_count = 0
        if affected_claim_ids:
            cur.execute("SELECT to_regclass('public.exports') IS NOT NULL")
            has_exports = cur.fetchone()
            if has_exports and bool(has_exports[0]):
                cur.execute(
                    """
                    UPDATE public.exports
                    SET status = 'INVALIDATED',
                        invalidation_reason = 'WORK_EVENT_STALE_CASCADE',
                        invalidated_at = %s,
                        artifact_payload = NULL,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND status IN ('PENDING', 'READY')
                      AND id IN (
                          SELECT ec.export_id
                          FROM public.export_claims ec
                          WHERE ec.workspace_id = %s::uuid
                            AND ec.claim_id = ANY(%s::uuid[])
                      )
                    RETURNING id::text
                    """,
                    (now, now, workspace_id, workspace_id, affected_claim_ids),
                )
                invalidated_export_count = len(cur.fetchall())

        return fact_count, claim_count, invalidated_export_count

    @staticmethod
    def _record_outbox_event(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_type: str,
        aggregate_id: str,
        dedupe_key: str,
        payload: dict[str, Any],
        created_at: datetime,
    ) -> None:
        assert_no_forbidden_raw_keys(payload, field_name="outbox_events.payload")
        cur.execute(
            """
            INSERT INTO public.outbox_events (
                id,
                workspace_id,
                event_type,
                aggregate_type,
                aggregate_id,
                dedupe_key,
                payload,
                status,
                attempt,
                max_attempts,
                next_attempt_at,
                created_at
            )
            VALUES (
                %s::uuid, %s::uuid, %s, 'WORK_EVENT', %s::uuid,
                %s, %s::jsonb, 'PENDING', 0, 5, %s, %s
            )
            ON CONFLICT (workspace_id, dedupe_key) DO NOTHING
            """,
            (
                str(uuid.uuid4()),
                workspace_id,
                event_type,
                aggregate_id,
                dedupe_key,
                json.dumps(payload, sort_keys=True),
                created_at,
                created_at,
            ),
        )

    @staticmethod
    def _record_audit_event(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        actor_user_id: str | None,
        action: str,
        target_id: str,
        metadata: dict[str, Any],
        created_at: datetime,
    ) -> None:
        assert_no_forbidden_raw_keys(metadata, field_name="audit_events.redacted_metadata")
        cur.execute(
            """
            INSERT INTO public.audit_events (
                id,
                workspace_id,
                actor_type,
                actor_id,
                action,
                target_type,
                target_id,
                redacted_metadata,
                created_at
            )
            VALUES (
                %s::uuid, %s::uuid, %s, %s::uuid,
                %s, 'WORK_EVENT', %s::uuid, %s::jsonb, %s
            )
            """,
            (
                str(uuid.uuid4()),
                workspace_id,
                AuditActorType.USER.value,
                actor_user_id,
                action,
                target_id,
                json.dumps(metadata, sort_keys=True),
                created_at,
            ),
        )

    @staticmethod
    def _validate_and_normalize_split_partitions(
        partitions: Sequence[Any],
    ) -> list[_NormalizedPartition]:
        if len(partitions) < 2:
            raise WorkEventError(
                status_code=422,
                code="INVALID_SPLIT_SCOPE",
                message="SPLIT requires at least 2 partitions.",
            )

        normalized: list[_NormalizedPartition] = []
        seen_file_paths: set[str] = set()
        seen_diff_hunks: set[str] = set()
        seen_review_threads: set[str] = set()
        seen_content_units: set[str] = set()
        seen_unscoped_sources: set[str] = set()

        for idx, part in enumerate(partitions):
            clean_title = (part.title or "").strip()
            if not clean_title:
                raise WorkEventError(
                    status_code=422,
                    code="INVALID_SPLIT_SCOPE",
                    message=f"Partition {idx} title must be non-empty.",
                )

            norm_source_ids: list[str] = []
            seen_part_src: set[str] = set()
            for raw_sid in part.source_object_ids:
                sid = _parse_uuid_or_none(raw_sid)
                if sid is None:
                    raise WorkEventError(
                        status_code=422,
                        code="INVALID_SPLIT_SCOPE",
                        message=f"Partition {idx} contains invalid source_object_id {raw_sid!r}.",
                    )
                if sid not in seen_part_src:
                    seen_part_src.add(sid)
                    norm_source_ids.append(sid)

            scope = part.anchor_scope
            file_paths = _dedupe_clean_strings(scope.file_paths) if scope else []
            diff_hunks = (
                _dedupe_clean_strings([*scope.diff_hunks, *scope.hunk_ranges]) if scope else []
            )
            review_thread_ids = _dedupe_clean_strings(scope.review_thread_ids) if scope else []
            raw_cu_ids = _dedupe_clean_strings(scope.content_unit_ids) if scope else []
            content_unit_ids: list[str] = []
            for raw_cu in raw_cu_ids:
                cu_uuid = _parse_uuid_or_none(raw_cu)
                if cu_uuid is None:
                    raise WorkEventError(
                        status_code=422,
                        code="INVALID_SPLIT_SCOPE",
                        message=f"Partition {idx} contains invalid content_unit_id {raw_cu!r}.",
                    )
                if cu_uuid not in content_unit_ids:
                    content_unit_ids.append(cu_uuid)

            has_explicit_scope = bool(
                file_paths or diff_hunks or review_thread_ids or content_unit_ids
            )
            if not has_explicit_scope:
                overlap_unscoped = sorted(set(norm_source_ids) & seen_unscoped_sources)
                if not norm_source_ids or overlap_unscoped:
                    raise WorkEventError(
                        status_code=422,
                        code="INVALID_SPLIT_SCOPE",
                        message=(
                            f"Partition {idx} must declare a non-empty anchor_scope "
                            "(file_paths, diff_hunks/hunk_ranges, review_thread_ids, or content_unit_ids) "
                            "or mutually disjoint source_object_ids."
                        ),
                    )
                seen_unscoped_sources.update(norm_source_ids)

            # Mutual exclusivity (non-overlap) checks across partitions
            overlap_files = sorted(set(file_paths) & seen_file_paths)
            overlap_hunks = sorted(set(diff_hunks) & seen_diff_hunks)
            overlap_threads = sorted(set(review_thread_ids) & seen_review_threads)
            overlap_cus = sorted(set(content_unit_ids) & seen_content_units)
            if overlap_files or overlap_hunks or overlap_threads or overlap_cus:
                raise WorkEventError(
                    status_code=422,
                    code="SPLIT_SCOPE_OVERLAP",
                    message="Split partitions must have mutually disjoint anchor scopes.",
                    details={
                        "overlapping_file_paths": overlap_files,
                        "overlapping_diff_hunks": overlap_hunks,
                        "overlapping_review_thread_ids": overlap_threads,
                        "overlapping_content_unit_ids": overlap_cus,
                    },
                )

            seen_file_paths.update(file_paths)
            seen_diff_hunks.update(diff_hunks)
            seen_review_threads.update(review_thread_ids)
            seen_content_units.update(content_unit_ids)

            normalized.append(
                _NormalizedPartition(
                    title=clean_title,
                    problem=part.problem,
                    action=part.action,
                    outcome=part.outcome,
                    source_object_ids=norm_source_ids,
                    file_paths=file_paths,
                    diff_hunks=diff_hunks,
                    review_thread_ids=review_thread_ids,
                    content_unit_ids=content_unit_ids,
                )
            )

        return normalized

    @staticmethod
    def _load_parent_active_memberships(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        relation_class: EventMembershipRelationClass,
    ) -> dict[str, tuple[str, EventMembershipOrigin, str | None]]:
        cur.execute(
            """
            SELECT source_object_id::text, relation_type, origin, rationale_code
            FROM public.event_memberships
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
              AND relation_class = %s
              AND status = 'ACTIVE'
            ORDER BY id ASC
            """,
            (workspace_id, event_id, relation_class.value),
        )
        result: dict[str, tuple[str, EventMembershipOrigin, str | None]] = {}
        for sid, rtype, orig, rat in cur.fetchall():
            sid_s = str(sid)
            if sid_s not in result:
                result[sid_s] = (
                    str(rtype),
                    EventMembershipOrigin(str(orig)),
                    str(rat) if rat is not None else None,
                )
        return result

    @staticmethod
    def _evaluate_dissolve_member_restoration_status(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        member: _LockedWorkEvent,
        pre_merge_version: int,
    ) -> WorkEventStatus:
        """Re-evaluate member status on DISSOLVE: STALE if source invalid, else CONFIRMED/CANDIDATE."""
        source_obj_ids: list[str] = []
        if member.primary_anchor_source_object_id is not None:
            source_obj_ids.append(member.primary_anchor_source_object_id)

        cur.execute(
            """
            SELECT DISTINCT source_object_id::text
            FROM public.event_memberships
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
              AND relation_class = 'MUST_LINK'
              AND status = 'ACTIVE'
            ORDER BY source_object_id::text ASC
            """,
            (workspace_id, member.event_id),
        )
        for (sid,) in cur.fetchall():
            sid_s = str(sid)
            if sid_s not in source_obj_ids:
                source_obj_ids.append(sid_s)

        if not source_obj_ids:
            return WorkEventStatus.STALE

        cur.execute(
            """
            SELECT
                so.id::text,
                so.lifecycle_state,
                sr.visibility,
                sr.status AS resource_status,
                sa.status AS account_status,
                COALESCE(latest_rev.is_tombstone, false) AS latest_is_tombstone,
                EXISTS (
                    SELECT 1
                    FROM public.deletion_jobs dj
                    WHERE dj.workspace_id = sr.workspace_id
                      AND dj.source_resource_id = sr.id
                      AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                ) AS has_deletion_fence,
                EXISTS (
                    SELECT 1
                    FROM public.content_units cu
                    WHERE cu.workspace_id = so.workspace_id
                      AND cu.source_object_revision_id = latest_rev.id
                      AND cu.policy_state IN ('PURGED', 'BLOCKED')
                ) AS has_invalid_unit
            FROM public.source_objects so
            INNER JOIN public.source_resources sr
                ON sr.workspace_id = so.workspace_id
               AND sr.id = so.source_resource_id
            INNER JOIN public.source_accounts sa
                ON sa.workspace_id = sr.workspace_id
               AND sa.id = sr.source_account_id
            LEFT JOIN LATERAL (
                SELECT r.id, r.is_tombstone
                FROM public.source_object_revisions r
                WHERE r.workspace_id = so.workspace_id
                  AND r.source_object_id = so.id
                ORDER BY r.observed_at DESC, r.id DESC
                LIMIT 1
            ) latest_rev ON true
            WHERE so.workspace_id = %s::uuid
              AND so.id = ANY(%s::uuid[])
            """,
            (workspace_id, source_obj_ids),
        )
        rows = cur.fetchall()
        if len(rows) < len(source_obj_ids):
            return WorkEventStatus.STALE

        for (
            _so_id,
            lifecycle,
            visibility,
            res_status,
            acct_status,
            is_tombstone,
            has_fence,
            has_invalid_unit,
        ) in rows:
            if (
                str(lifecycle) != SourceObjectLifecycleState.ACTIVE.value
                or str(visibility) != ResourceVisibility.PUBLIC.value
                or str(res_status) != "ACTIVE"
                or str(acct_status) != "ACTIVE"
                or bool(is_tombstone)
                or bool(has_fence)
                or bool(has_invalid_unit)
            ):
                return WorkEventStatus.STALE

        # Source is valid -> check pre-merge version snapshot in work_event_versions
        cur.execute(
            """
            SELECT status
            FROM public.work_event_versions
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
              AND version = %s
            LIMIT 1
            """,
            (workspace_id, member.event_id, pre_merge_version),
        )
        snap_row = cur.fetchone()
        if snap_row is not None and str(snap_row[0]) == WorkEventStatus.CONFIRMED.value:
            return WorkEventStatus.CONFIRMED
        return WorkEventStatus.CANDIDATE

    @staticmethod
    def _hydrate_split_response_from_metadata(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        parent_event_id: str,
        action_metadata: dict[str, Any],
    ) -> SplitWorkEventResponse:
        segment_ids = [str(s) for s in (action_metadata.get("created_segment_ids") or [])]
        superseded_parent = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
            cur, workspace_id=workspace_id, event_id=parent_event_id
        )
        created_segments = [
            PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                cur, workspace_id=workspace_id, event_id=seg_id
            )
            for seg_id in segment_ids
        ]
        pairwise_items: list[SplitPairwiseConstraintItem] = []
        if len(segment_ids) >= 2:
            cur.execute(
                """
                SELECT
                    id::text,
                    left_event_id::text,
                    right_event_id::text,
                    constraint_type,
                    origin,
                    status,
                    rationale_code,
                    created_by_review_action_id::text,
                    created_at
                FROM public.event_constraints
                WHERE workspace_id = %s::uuid
                  AND left_event_id = ANY(%s::uuid[])
                  AND right_event_id = ANY(%s::uuid[])
                  AND status = 'ACTIVE'
                ORDER BY left_event_id ASC, right_event_id ASC, id ASC
                """,
                (workspace_id, segment_ids, segment_ids),
            )
            for r in cur.fetchall():
                pairwise_items.append(
                    SplitPairwiseConstraintItem(
                        constraint_id=str(r[0]),
                        left_event_id=str(r[1]),
                        right_event_id=str(r[2]),
                        constraint_type=EventConstraintType(str(r[3])),
                        origin=EventConstraintOrigin(str(r[4])),
                        status=EventConstraintStatus(str(r[5])),
                        rationale_code=str(r[6]) if r[6] is not None else None,
                        created_by_review_action_id=str(r[7]) if r[7] is not None else None,
                        created_at=r[8],
                    )
                )
        return SplitWorkEventResponse(
            superseded_parent=superseded_parent,
            created_segments=created_segments,
            pairwise_constraints_created=pairwise_items,
        )

    @staticmethod
    def _hydrate_unsplit_response_from_metadata(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        action_metadata: dict[str, Any],
    ) -> UnsplitWorkEventResponse:
        parent_id = str(action_metadata.get("restored_parent_event_id") or "")
        restored_parent = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
            cur, workspace_id=workspace_id, event_id=parent_id
        )
        superseded_segment_ids = [
            str(s) for s in (action_metadata.get("superseded_segment_ids") or [])
        ]
        revoked_constraint_ids = [
            str(c) for c in (action_metadata.get("revoked_constraint_ids") or [])
        ]
        raw_impact = dict(action_metadata.get("stale_downstream_impact") or {})
        impact = StaleDownstreamImpact(
            stale_fact_count=int(raw_impact.get("stale_fact_count", 0)),
            stale_claim_count=int(raw_impact.get("stale_claim_count", 0)),
            stale_export_count=int(raw_impact.get("stale_export_count", 0)),
        )
        invalidated_total = int(
            action_metadata.get(
                "invalidated_downstream_count",
                impact.stale_fact_count + impact.stale_claim_count + impact.stale_export_count,
            )
        )
        return UnsplitWorkEventResponse(
            restored_parent=restored_parent,
            superseded_segment_ids=superseded_segment_ids,
            revoked_constraint_ids=revoked_constraint_ids,
            invalidated_downstream_count=invalidated_total,
            stale_downstream_impact=impact,
        )

    @staticmethod
    def _hydrate_merge_response_from_metadata(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        composite_event_id: str,
        action_metadata: dict[str, Any],
    ) -> MergeWorkEventsResponse:
        composite_detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
            cur, workspace_id=workspace_id, event_id=composite_event_id
        )
        superseded_member_ids = [
            str(m) for m in (action_metadata.get("superseded_member_ids") or [])
        ]
        raw_impact = dict(action_metadata.get("affected_downstream_impact") or {})
        impact = AffectedDownstreamImpact(
            fact_count=int(raw_impact.get("fact_count", 0)),
            claim_count=int(raw_impact.get("claim_count", 0)),
            export_count=int(raw_impact.get("export_count", 0)),
        )
        invalidated_total = int(
            action_metadata.get(
                "invalidated_downstream_count", impact.fact_count + impact.claim_count
            )
        )
        regen_status = str(action_metadata.get("regeneration_job_status") or "PENDING")
        return MergeWorkEventsResponse(
            composite_event=composite_detail,
            superseded_member_ids=superseded_member_ids,
            invalidated_downstream_count=invalidated_total,
            affected_downstream_impact=impact,
            regeneration_job_status=regen_status,
        )

    @staticmethod
    def _hydrate_dissolve_response_from_metadata(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        composite_event_id: str,
        action_metadata: dict[str, Any],
    ) -> DissolveWorkEventResponse:
        comp_detail = PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
            cur, workspace_id=workspace_id, event_id=composite_event_id
        )
        restored_ids = [str(m) for m in (action_metadata.get("restored_member_ids") or [])]
        restored_details = [
            PostgresWorkEventsReadService.hydrate_work_event_detail_in_tx(
                cur, workspace_id=workspace_id, event_id=m_id
            )
            for m_id in restored_ids
        ]
        raw_impact = dict(action_metadata.get("stale_downstream_impact") or {})
        impact = StaleDownstreamImpact(
            stale_fact_count=int(raw_impact.get("stale_fact_count", 0)),
            stale_claim_count=int(raw_impact.get("stale_claim_count", 0)),
            stale_export_count=int(raw_impact.get("stale_export_count", 0)),
        )
        invalidated_total = int(
            action_metadata.get(
                "invalidated_downstream_count",
                impact.stale_fact_count + impact.stale_claim_count,
            )
        )
        cleanup_status = str(action_metadata.get("cleanup_job_status") or "PENDING")
        return DissolveWorkEventResponse(
            dissolved_composite=comp_detail,
            superseded_composite=comp_detail,
            restored_members=restored_details,
            invalidated_downstream_count=invalidated_total,
            stale_downstream_impact=impact,
            cleanup_job_status=cleanup_status,
        )


__all__ = [
    "BeforeCommitHook",
    "ConnectionFactory",
    "PostgresWorkEventMutationService",
]
