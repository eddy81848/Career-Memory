"""PostgreSQL 18 Read Service for M3 WorkEvent Inbox & Detail API (T-303).

Executes strictly inside ``workspace_scoped_transaction`` under the least-privilege
``cm_api_app`` role (NOBYPASSRLS + FORCE RLS), never calls external GitHub APIs,
never exposes raw source text (Plan C), conceals missing/cross-workspace IDs as
404 ``RESOURCE_NOT_FOUND``, and projects live ``source_resources`` policy &
``deletion_jobs`` fence status in the same read transaction.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from contextlib import AbstractContextManager
from datetime import UTC, date, datetime, timedelta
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
    build_deterministic_summary_line,
    build_direct_commit_summary_metadata,
    build_pr_summary_metadata,
    is_merge_pr_commit_subject,
    is_redundant_pr_merge_commit,
    normalize_commit_sha_for_match,
)
from career_memory_api.github_provider.models import (
    sanitize_github_html_url,
    sanitize_single_line_title,
)
from career_memory_api.schema_contracts.enums import (
    CompositeMembershipStatus,
    ContributionRole,
    EventConstraintOrigin,
    EventConstraintStatus,
    EventConstraintType,
    EventMembershipOrigin,
    PrAssociationState,
    RecordOrigin,
    ResourceVisibility,
    ReviewActionType,
    SourceObjectType,
    WorkEventAnchorMode,
    WorkEventStatus,
)
from career_memory_api.work_events.models import (
    _DEFAULT_WORK_EVENTS_CURSOR_SECRET,
    CannotLinkSummary,
    CompositeDetail,
    CompositeMemberSnapshotItem,
    CompositeSummary,
    DirectCommitSummary,
    DownstreamImpactSummary,
    EventSourceRelationItem,
    EventVersionSnapshotItem,
    PairwiseEventConstraintItem,
    ReviewActionHistoryItem,
    WorkEventCounts,
    WorkEventCursorPayload,
    WorkEventDetailResponse,
    WorkEventError,
    WorkEventListResponse,
    WorkEventPageInfo,
    WorkEventPolicyState,
    WorkEventStatusCounts,
    WorkEventSummaryItem,
    compute_allowed_actions,
    compute_work_events_filter_hash,
    decode_and_verify_work_event_cursor,
    encode_work_event_cursor,
    extract_activity_summary,
    format_work_event_etag,
)
from career_memory_api.workspace_resources import WorkspaceResourceNotFoundError

ConnectionFactory = Callable[[], AbstractContextManager[psycopg.Connection]]


def _parse_uuid_or_none(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError, AttributeError):
        return None


def _parse_iso_datetime(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if cleaned.endswith("Z"):
        cleaned = f"{cleaned[:-1]}+00:00"
    try:
        parsed = datetime.fromisoformat(cleaned)
    except ValueError:
        return None
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def _extract_review_flags(summary_metadata: dict[str, Any]) -> list[str]:
    raw_flags = summary_metadata.get("review_flags")
    if not isinstance(raw_flags, list):
        return []
    return [str(flag) for flag in raw_flags if isinstance(flag, str) and flag.strip()]


def _safe_nonneg_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def _extract_relation_display_fields(
    *,
    object_type: SourceObjectType,
    rev_meta: dict[str, Any],
    rev_updated_at: datetime | None,
) -> dict[str, Any]:
    """Project strictly Plan-C-approved single-line display metadata for a source relation."""
    title: str | None = None
    if object_type is SourceObjectType.COMMIT:
        title = sanitize_single_line_title(rev_meta.get("subject") or rev_meta.get("title"))
    elif object_type in (SourceObjectType.PR, SourceObjectType.ISSUE):
        title = sanitize_single_line_title(rev_meta.get("title"))
    elif object_type is SourceObjectType.REVIEW:
        state_raw = str(rev_meta.get("state") or "").strip().upper()
        author_raw = str(rev_meta.get("author_login") or "").strip()
        if state_raw and author_raw:
            title = sanitize_single_line_title(f"@{author_raw} 리뷰 ({state_raw})")
        elif state_raw:
            title = sanitize_single_line_title(f"리뷰 ({state_raw})")
    elif object_type is SourceObjectType.COMMENT:
        author_raw = str(rev_meta.get("author_login") or "").strip()
        if author_raw:
            title = sanitize_single_line_title(f"@{author_raw} 코멘트")

    changed_files = _safe_nonneg_int(
        rev_meta.get("changed_files")
        if rev_meta.get("changed_files") is not None
        else rev_meta.get("changed_files_count")
    )
    additions = _safe_nonneg_int(rev_meta.get("additions"))
    deletions = _safe_nonneg_int(rev_meta.get("deletions"))
    raw_paths = rev_meta.get("top_paths")
    top_paths = (
        [str(p).strip()[:120] for p in raw_paths if isinstance(p, str) and p.strip()][:5]
        if isinstance(raw_paths, list)
        else []
    )
    author_login = (
        str(rev_meta["author_login"]).strip()[:100]
        if isinstance(rev_meta.get("author_login"), str) and rev_meta["author_login"].strip()
        else None
    )
    html_url = sanitize_github_html_url(rev_meta.get("html_url"))
    occurred_at = (
        _parse_iso_datetime(rev_meta.get("merged_at"))
        or _parse_iso_datetime(rev_meta.get("committed_at"))
        or _parse_iso_datetime(rev_meta.get("updated_at"))
        or _parse_iso_datetime(rev_meta.get("created_at"))
        or rev_updated_at
    )

    sub_parts: list[str] = []
    if changed_files is not None:
        if additions is not None and deletions is not None:
            sub_parts.append(f"파일 {changed_files}개 변경(+{additions}/−{deletions})")
        else:
            sub_parts.append(f"파일 {changed_files}개 변경")
    elif additions is not None and deletions is not None:
        sub_parts.append(f"변경 +{additions}/−{deletions}")
    if top_paths:
        sub_parts.append(", ".join(top_paths[:3]))
    if not sub_parts and author_login:
        sub_parts.append(f"@{author_login}")

    subtitle = " · ".join(sub_parts)[:240] if sub_parts else None
    return {
        "title": title,
        "subtitle": subtitle,
        "html_url": html_url,
        "top_paths": top_paths or None,
        "changed_files": changed_files,
        "additions": additions,
        "deletions": deletions,
        "author_login": author_login,
        "occurred_at": occurred_at,
    }


def _resolve_read_time_event_projection(
    *,
    anchor_mode: WorkEventAnchorMode,
    created_by: RecordOrigin,
    title: str,
    summary_metadata: dict[str, Any],
    primary_pid: str | None,
    primary_meta: dict[str, Any],
    commit_subjects: list[str],
    occurred_start_at: datetime | None,
    fallback_rule_title: str | None = None,
    fallback_rule_meta: dict[str, Any] | None = None,
    matched_commit_count: int | None = None,
    merge_commit_count: int = 0,
    total_commit_members: int = 0,
) -> tuple[str, Any]:
    """Heal placeholder RULE titles and missing C1 summaries on read from stored metadata/history."""
    effective_title = title
    if created_by is RecordOrigin.RULE and _is_placeholder_title(title):
        candidate_title: str | None = None
        if primary_meta:
            if anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
                candidate_title = sanitize_single_line_title(
                    primary_meta.get("subject") or primary_meta.get("title")
                )
            else:
                candidate_title = sanitize_single_line_title(primary_meta.get("title"))
        if (
            candidate_title is None
            and fallback_rule_title
            and not _is_placeholder_title(fallback_rule_title)
        ):
            candidate_title = sanitize_single_line_title(fallback_rule_title)
        if candidate_title is not None:
            effective_title = candidate_title

    merged_meta = dict(summary_metadata)
    if (
        fallback_rule_meta
        and created_by is RecordOrigin.RULE
        and (
            not merged_meta.get("summary_line")
            or merged_meta.get("summary_version") is None
        )
    ):
        for k, v in fallback_rule_meta.items():
            if k in ("merge_reason", "regeneration_status"):
                continue
            if v is not None and (k not in merged_meta or merged_meta[k] in (None, "", [])):
                merged_meta[k] = v
        if not merged_meta.get("summary_line") and fallback_rule_meta.get("summary_line"):
            merged_meta["summary_line"] = fallback_rule_meta["summary_line"]
        if (
            merged_meta.get("summary_version") is None
            and fallback_rule_meta.get("summary_version") is not None
        ):
            merged_meta["summary_version"] = fallback_rule_meta["summary_version"]

    if (
        primary_meta
        and anchor_mode in (WorkEventAnchorMode.PR, WorkEventAnchorMode.DIRECT_COMMIT)
        and (
            not merged_meta.get("summary_line")
            or merged_meta.get("summary_version") is None
        )
    ):
        default_branch = str(
            merged_meta.get("default_branch")
            or primary_meta.get("base_ref")
            or "main"
        ).strip() or "main"
        if anchor_mode is WorkEventAnchorMode.PR:
            pr_num = (
                _optional_int(primary_meta.get("provider_number"))
                or _optional_int(merged_meta.get("pr_number"))
                or _optional_int(primary_pid)
            )
            rebuilt = build_pr_summary_metadata(
                pr_metadata=primary_meta,
                provider_object_id=primary_pid or str(pr_num or ""),
                default_branch=default_branch,
                pr_number=pr_num,
                review_flags=(),
                labels=_as_str_list(primary_meta.get("labels")),
                linked_issue_count=int(merged_meta.get("linked_issue_count") or 0),
                commit_timestamps=(),
                matched_commit_count=(
                    matched_commit_count
                    if matched_commit_count is not None
                    else int(primary_meta.get("commit_count") or len(commit_subjects))
                ),
                merge_commit_count=merge_commit_count,
                include_summary_version=False,
            )
            for k, v in rebuilt.items():
                if k == "review_flags":
                    continue
                if v is not None and (k not in merged_meta or merged_meta[k] in (None, "", [])):
                    merged_meta[k] = v
            if not summary_metadata.get("summary_line") and rebuilt.get("summary_line"):
                merged_meta["summary_line"] = rebuilt["summary_line"]
        elif anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
            commit_sha = str(
                merged_meta.get("commit_sha")
                or primary_meta.get("head_sha")
                or primary_pid
                or ""
            ).strip().lower()
            if commit_sha:
                rebuilt = build_direct_commit_summary_metadata(
                    commit_metadata=primary_meta,
                    commit_sha=commit_sha,
                    abbreviated_sha=_abbreviate_sha(commit_sha),
                    default_branch=default_branch,
                    parent_count=int(merged_meta.get("parent_count") or 1),
                    committed_at=occurred_start_at,
                    review_flags=(),
                    include_summary_version=False,
                )
                for k, v in rebuilt.items():
                    if k == "review_flags":
                        continue
                    if v is not None and (
                        k not in merged_meta or merged_meta[k] in (None, "", [])
                    ):
                        merged_meta[k] = v
                if not summary_metadata.get("summary_line") and rebuilt.get("summary_line"):
                    merged_meta["summary_line"] = rebuilt["summary_line"]

    # Ensure PR top-line commit count & summary_line accurately include linked merge commits
    # (e.g. "PR #7 · 커밋 2개 (작업 1 + 머지 1)") for both new and already-persisted rows.
    clean_merge_cnt = max(0, int(merge_commit_count))
    if anchor_mode is WorkEventAnchorMode.PR and clean_merge_cnt > 0:
        live_work = matched_commit_count if matched_commit_count is not None else 0
        reported_primary_work = _optional_int(primary_meta.get("commit_count"))
        stored_work = _optional_int(merged_meta.get("work_commit_count"))
        legacy_enriched_work = (
            _optional_int(merged_meta.get("commit_count"))
            if (
                merged_meta.get("summary_version") is not None
                and merged_meta.get("merge_commit_count") is None
            )
            else None
        )
        work_commits = max(
            live_work,
            reported_primary_work or 0,
            stored_work or 0,
            legacy_enriched_work or 0,
        )
        desired_total_commits = work_commits + clean_merge_cnt
        current_summary_line = str(merged_meta.get("summary_line") or "")
        if (
            _optional_int(merged_meta.get("commit_count")) != desired_total_commits
            or "머지 " not in current_summary_line
        ):
            merged_meta["commit_count"] = desired_total_commits
            merged_meta["work_commit_count"] = work_commits
            merged_meta["merge_commit_count"] = clean_merge_cnt
            pr_num_heal = (
                _optional_int(merged_meta.get("pr_number"))
                or _optional_int(primary_meta.get("provider_number"))
                or _optional_int(primary_pid)
            )
            merged_meta["summary_line"] = build_deterministic_summary_line(
                activity_kind="PULL_REQUEST",
                pr_number=pr_num_heal,
                pr_state=(
                    str(merged_meta["pr_state"])
                    if isinstance(merged_meta.get("pr_state"), str)
                    else None
                ),
                default_branch=(
                    str(merged_meta["default_branch"])
                    if isinstance(merged_meta.get("default_branch"), str)
                    else None
                ),
                base_ref=(
                    str(merged_meta["base_ref"])
                    if isinstance(merged_meta.get("base_ref"), str)
                    else None
                ),
                commit_count=desired_total_commits,
                merge_commit_count=clean_merge_cnt,
                changed_files=_optional_int(merged_meta.get("changed_files")),
                additions=_optional_int(merged_meta.get("additions")),
                deletions=_optional_int(merged_meta.get("deletions")),
                top_paths=_as_str_list(merged_meta.get("top_paths")),
                labels=_as_str_list(merged_meta.get("labels")),
                author_login=(
                    str(merged_meta["author_login"])
                    if isinstance(merged_meta.get("author_login"), str)
                    else None
                ),
            )
    elif (
        anchor_mode is WorkEventAnchorMode.PR_SEGMENT
        and merged_meta.get("commit_count") is None
        and (total_commit_members > 0 or (matched_commit_count is not None and matched_commit_count > 0))
    ):
        merged_meta["commit_count"] = (
            total_commit_members
            if total_commit_members > 0
            else int(matched_commit_count or 0)
        )

    activity_summary = extract_activity_summary(
        merged_meta,
        commit_subjects=commit_subjects if commit_subjects else None,
    )
    return effective_title, activity_summary


class PostgresWorkEventsReadService:
    """Workspace-scoped PostgreSQL 18 read service for ``GET /v1/work-events*``."""

    def __init__(
        self,
        *,
        api_connection_factory: ConnectionFactory,
        cursor_secret: str = _DEFAULT_WORK_EVENTS_CURSOR_SECRET,
    ) -> None:
        self._api_connection_factory = api_connection_factory
        self._cursor_secret = cursor_secret

    def list_work_events(
        self,
        access: WorkspaceAccessContext,
        *,
        limit: int = 50,
        cursor: str | None = None,
        status: WorkEventStatus | None = None,
        source_resource_id: str | None = None,
        from_date: date | None = None,
        to_date: date | None = None,
        role: ContributionRole | None = None,
    ) -> WorkEventListResponse:
        """List workspace-scoped WorkEvents with HMAC cursor pagination and zero double-counting."""
        if limit < 1 or limit > 100:
            raise WorkEventError(
                status_code=422,
                code="INVALID_PAGINATION_LIMIT",
                message="limit must be between 1 and 100.",
            )
        if from_date is not None and to_date is not None and from_date > to_date:
            raise WorkEventError(
                status_code=422,
                code="INVALID_DATE_RANGE",
                message="'from' date must be on or before 'to' date.",
            )

        normalized_resource_id: str | None = None
        if source_resource_id is not None:
            normalized_resource_id = _parse_uuid_or_none(source_resource_id)
            if normalized_resource_id is None:
                raise WorkspaceResourceNotFoundError()

        filter_hash = compute_work_events_filter_hash(
            status=status,
            source_resource_id=normalized_resource_id,
            from_date=from_date,
            to_date=to_date,
            role=role,
        )
        decoded_cursor: WorkEventCursorPayload | None = None
        if cursor is not None:
            decoded_cursor = decode_and_verify_work_event_cursor(
                cursor,
                expected_workspace_id=access.workspace_id,
                expected_filter_hash=filter_hash,
                secret=self._cursor_secret,
            )

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                # Conceal non-existent or cross-workspace source_resource_id as 404
                if normalized_resource_id is not None:
                    cur.execute(
                        """
                        SELECT 1
                        FROM public.source_resources
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        """,
                        (access.workspace_id, normalized_resource_id),
                    )
                    if cur.fetchone() is None:
                        raise WorkspaceResourceNotFoundError()

                base_where, base_params = self._build_filter_clauses(
                    workspace_id=access.workspace_id,
                    source_resource_id=normalized_resource_id,
                    from_date=from_date,
                    to_date=to_date,
                    role=role,
                )

                # Active top-level predicate (EV-010: zero double counting)
                active_top_level_sql = """
                    we.status IN ('CANDIDATE', 'CONFIRMED', 'STALE')
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.event_composite_memberships ecm_top
                        WHERE ecm_top.workspace_id = we.workspace_id
                          AND ecm_top.member_event_id = we.id
                          AND ecm_top.status = 'ACTIVE'
                    )
                """

                # 1. Counts for active top-level events under current scope/date/role filters
                counts_sql = f"""
                    SELECT we.status, COUNT(*)::integer
                    FROM public.work_events we
                    WHERE {' AND '.join(base_where)}
                      AND ({active_top_level_sql})
                    GROUP BY we.status
                """
                cur.execute(counts_sql, tuple(base_params))
                status_counts_map: dict[str, int] = {
                    WorkEventStatus.CANDIDATE.value: 0,
                    WorkEventStatus.CONFIRMED.value: 0,
                    WorkEventStatus.STALE.value: 0,
                }
                for st_val, cnt_val in cur.fetchall():
                    if str(st_val) in status_counts_map:
                        status_counts_map[str(st_val)] = int(cnt_val)
                counts = WorkEventCounts(
                    active_top_level_total=sum(status_counts_map.values()),
                    by_status=WorkEventStatusCounts(
                        CANDIDATE=status_counts_map[WorkEventStatus.CANDIDATE.value],
                        CONFIRMED=status_counts_map[WorkEventStatus.CONFIRMED.value],
                        STALE=status_counts_map[WorkEventStatus.STALE.value],
                    ),
                )

                # 2. Fetch page of events (+1 sentinel row for has_more)
                list_where = list(base_where)
                list_params = list(base_params)
                if status is None:
                    list_where.append(f"({active_top_level_sql})")
                else:
                    list_where.append("we.status = %s")
                    list_params.append(status.value)
                    if status in (
                        WorkEventStatus.CANDIDATE,
                        WorkEventStatus.CONFIRMED,
                        WorkEventStatus.STALE,
                    ):
                        list_where.append(
                            """
                            NOT EXISTS (
                                SELECT 1
                                FROM public.event_composite_memberships ecm_mem
                                WHERE ecm_mem.workspace_id = we.workspace_id
                                  AND ecm_mem.member_event_id = we.id
                                  AND ecm_mem.status = 'ACTIVE'
                            )
                            """
                        )

                sort_expr = "COALESCE(we.occurred_end_at, we.occurred_start_at, we.created_at)"
                if decoded_cursor is not None:
                    list_where.append(f"({sort_expr}, we.id) < (%s::timestamptz, %s::uuid)")
                    list_params.extend([decoded_cursor.sort_ts, decoded_cursor.last_event_id])

                list_sql = f"""
                    SELECT
                        we.id::text,
                        we.workspace_id::text,
                        we.primary_anchor_source_object_id::text,
                        we.anchor_mode,
                        we.status,
                        we.version,
                        we.title,
                        we.problem,
                        we.action,
                        we.outcome,
                        we.summary_metadata,
                        we.created_by,
                        we.occurred_start_at,
                        we.occurred_end_at,
                        we.reviewed_at,
                        we.updated_at,
                        ({active_top_level_sql}) AS is_active_top_level,
                        we.anchor_scope,
                        {sort_expr} AS sort_ts
                    FROM public.work_events we
                    WHERE {' AND '.join(list_where)}
                    ORDER BY {sort_expr} DESC, we.id DESC
                    LIMIT %s
                """
                list_params.append(limit + 1)
                cur.execute(list_sql, tuple(list_params))
                fetched_rows = cur.fetchall()

                has_more = len(fetched_rows) > limit
                page_rows = fetched_rows[:limit]

                items = self._hydrate_summary_items_batch(
                    cur, workspace_id=access.workspace_id, rows=page_rows
                )

                next_cursor: str | None = None
                if has_more and page_rows:
                    last_row = page_rows[-1]
                    last_sort_ts = last_row[18]
                    next_cursor = encode_work_event_cursor(
                        WorkEventCursorPayload(
                            workspace_id=access.workspace_id,
                            filter_hash=filter_hash,
                            sort_ts=last_sort_ts,
                            last_event_id=str(last_row[0]),
                        ),
                        secret=self._cursor_secret,
                    )

        return WorkEventListResponse(
            items=items,
            page=WorkEventPageInfo(next_cursor=next_cursor, has_more=has_more),
            counts=counts,
        )

    def get_work_event_detail(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
    ) -> WorkEventDetailResponse:
        """Return full WorkEvent detail (including SUPERSEDED & REJECTED historical records)."""
        normalized_event_id = _parse_uuid_or_none(event_id)
        if normalized_event_id is None:
            raise WorkspaceResourceNotFoundError()

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                return self.hydrate_work_event_detail_in_tx(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=normalized_event_id,
                )

    @classmethod
    def hydrate_work_event_detail_in_tx(
        cls,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
    ) -> WorkEventDetailResponse:
        """Hydrate full WorkEventDetailResponse inside an open workspace-scoped transaction in 2 SQL round-trips."""
        # Query 1: Main WorkEvent + primary anchor & DIRECT_COMMIT fallback + top-level/superseding + downstream counts
        cur.execute(
            """
            SELECT
                we.id::text,
                we.workspace_id::text,
                we.primary_anchor_source_object_id::text,
                we.anchor_mode,
                we.status,
                we.version,
                we.title,
                we.problem,
                we.action,
                we.outcome,
                we.summary_metadata,
                we.created_by,
                we.occurred_start_at,
                we.occurred_end_at,
                we.reviewed_at,
                we.updated_at,
                (
                    we.status IN ('CANDIDATE', 'CONFIRMED', 'STALE')
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.event_composite_memberships ecm_top
                        WHERE ecm_top.workspace_id = we.workspace_id
                          AND ecm_top.member_event_id = we.id
                          AND ecm_top.status = 'ACTIVE'
                    )
                ) AS is_active_top_level,
                we.anchor_scope,
                pa_so.source_resource_id::text AS pa_resource_id,
                pa_so.provider_object_id AS pa_provider_object_id,
                pa_so.pr_association_state AS pa_pr_assoc_state,
                scpa_fb.default_branch_name AS fb_default_branch,
                scpa_fb.commit_sha AS fb_commit_sha,
                scpa_fb.reachable_at_start AS fb_reachable_start,
                scpa_fb.reachable_at_end AS fb_reachable_end,
                scpa_fb.pr_association_state AS fb_pr_assoc_state,
                (
                    SELECT ecm_sup.composite_event_id::text
                    FROM public.event_composite_memberships ecm_sup
                    WHERE ecm_sup.workspace_id = we.workspace_id
                      AND ecm_sup.member_event_id = we.id
                      AND ecm_sup.status = 'ACTIVE'
                    ORDER BY ecm_sup.created_at DESC, ecm_sup.id DESC
                    LIMIT 1
                ) AS superseded_by_composite_id,
                (
                    SELECT COUNT(*) FILTER (WHERE f.status <> 'REJECTED')::integer
                    FROM public.facts f
                    WHERE f.workspace_id = we.workspace_id
                      AND f.event_id = we.id
                ) AS fact_count,
                (
                    SELECT COUNT(*) FILTER (WHERE f.status = 'STALE')::integer
                    FROM public.facts f
                    WHERE f.workspace_id = we.workspace_id
                      AND f.event_id = we.id
                ) AS stale_fact_count,
                (
                    SELECT COUNT(*) FILTER (WHERE c.status NOT IN ('REJECTED', 'SUPERSEDED'))::integer
                    FROM public.claims c
                    WHERE c.workspace_id = we.workspace_id
                      AND c.event_id = we.id
                ) AS claim_count,
                (
                    SELECT COUNT(*) FILTER (WHERE c.status = 'STALE')::integer
                    FROM public.claims c
                    WHERE c.workspace_id = we.workspace_id
                      AND c.event_id = we.id
                ) AS stale_claim_count,
                pa_rev.normalized_metadata AS pa_rev_meta
            FROM public.work_events we
            LEFT JOIN public.source_objects pa_so
                ON pa_so.workspace_id = we.workspace_id
               AND pa_so.id = we.primary_anchor_source_object_id
            LEFT JOIN LATERAL (
                SELECT r.normalized_metadata
                FROM public.source_object_revisions r
                WHERE pa_so.id IS NOT NULL
                  AND r.workspace_id = pa_so.workspace_id
                  AND r.source_object_id = pa_so.id
                  AND r.is_tombstone = false
                ORDER BY r.observed_at DESC, r.id DESC
                LIMIT 1
            ) pa_rev ON true
            LEFT JOIN LATERAL (
                SELECT
                    s.default_branch_name,
                    s.commit_sha,
                    s.reachable_at_start,
                    s.reachable_at_end,
                    s.pr_association_state
                FROM public.sync_commit_pr_associations s
                WHERE we.anchor_mode = 'DIRECT_COMMIT'
                  AND we.primary_anchor_source_object_id IS NOT NULL
                  AND s.workspace_id = we.workspace_id
                  AND s.commit_source_object_id = we.primary_anchor_source_object_id
                ORDER BY s.observed_at DESC NULLS LAST
                LIMIT 1
            ) scpa_fb ON true
            WHERE we.workspace_id = %s::uuid
              AND we.id = %s::uuid
            """,
            (workspace_id, event_id),
        )
        row = cur.fetchone()
        if row is None:
            raise WorkspaceResourceNotFoundError()

        primary_anchor_id = str(row[2]) if row[2] is not None else None
        anchor_mode = WorkEventAnchorMode(str(row[3]))
        status = WorkEventStatus(str(row[4]))
        version = int(row[5])
        title = str(row[6])
        problem = str(row[7]) if row[7] is not None else None
        action_text = str(row[8]) if row[8] is not None else None
        outcome = str(row[9]) if row[9] is not None else None
        summary_metadata = dict(row[10] or {})
        created_by = RecordOrigin(str(row[11]))
        occurred_start_at = row[12]
        occurred_end_at = row[13]
        reviewed_at = row[14]
        updated_at = row[15]
        is_active_top_level = bool(row[16])
        anchor_scope = dict(row[17]) if row[17] is not None else None
        pa_resource_id = str(row[18]) if row[18] is not None else None
        pa_provider_object_id = str(row[19]) if row[19] is not None else None
        pa_pr_assoc_state = str(row[20]) if row[20] is not None else None
        fb_default_branch = str(row[21]) if row[21] is not None else None
        fb_commit_sha = str(row[22]) if row[22] is not None else None
        fb_reachable_start = row[23]
        fb_reachable_end = row[24]
        fb_pr_assoc_state = str(row[25]) if row[25] is not None else None
        superseded_by_composite_id = str(row[26]) if row[26] is not None else None
        fact_count = int(row[27] or 0)
        stale_fact_count = int(row[28] or 0)
        claim_count = int(row[29] or 0)
        stale_claim_count = int(row[30] or 0)
        pa_rev_meta = dict(row[31] or {})

        # Query 2: Batch-load all relations (with Plan C non-raw revision metadata & primary
        # content_unit pointer), composite snapshots, live policy, pairwise constraints,
        # version history, and review actions in ONE SQL round-trip.
        cur.execute(
            """
            WITH active_memberships AS (
                SELECT
                    em.id::text AS relation_id,
                    em.source_object_id::text AS source_object_id,
                    so.source_resource_id::text AS source_resource_id,
                    so.object_type,
                    so.provider_object_id,
                    em.relation_class,
                    em.relation_type,
                    em.origin,
                    em.rationale_code,
                    to_char(em.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
                    em.id AS sort_id,
                    rev.normalized_metadata AS rev_meta,
                    to_char(rev.provider_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS rev_updated_at,
                    cu_pick.unit_ids AS content_unit_ids
                FROM public.event_memberships em
                INNER JOIN public.source_objects so
                    ON so.workspace_id = em.workspace_id
                   AND so.id = em.source_object_id
                LEFT JOIN LATERAL (
                    SELECT r.id, r.normalized_metadata, r.provider_updated_at
                    FROM public.source_object_revisions r
                    WHERE r.workspace_id = so.workspace_id
                      AND r.source_object_id = so.id
                      AND r.is_tombstone = false
                    ORDER BY r.observed_at DESC, r.id DESC
                    LIMIT 1
                ) rev ON true
                LEFT JOIN LATERAL (
                    WITH ranked_units AS (
                        SELECT
                            cu.id,
                            cu.ordinal,
                            CASE cu.unit_type
                                WHEN 'PR_BODY_SECTION' THEN 0
                                WHEN 'COMMIT_MESSAGE' THEN 1
                                WHEN 'DIFF_HUNK' THEN 2
                                WHEN 'REVIEW_COMMENT' THEN 3
                                WHEN 'COMMENT' THEN 4
                                WHEN 'PR_TITLE' THEN 5
                                ELSE 6
                            END AS type_rank
                        FROM public.content_units cu
                        WHERE rev.id IS NOT NULL
                          AND cu.workspace_id = so.workspace_id
                          AND cu.source_object_revision_id = rev.id
                          AND cu.policy_state = 'ACTIVE'
                    ),
                    best_rank AS (
                        SELECT MIN(type_rank) AS min_rank FROM ranked_units
                    )
                    SELECT jsonb_agg(sub.id::text ORDER BY sub.ordinal ASC, sub.id ASC) AS unit_ids
                    FROM (
                        SELECT ru.id, ru.ordinal
                        FROM ranked_units ru
                        CROSS JOIN best_rank br
                        WHERE ru.type_rank = br.min_rank
                        ORDER BY ru.ordinal ASC, ru.id ASC
                        LIMIT 12
                    ) sub
                ) cu_pick ON true
                WHERE em.workspace_id = %s::uuid
                  AND em.event_id = %s::uuid
                  AND em.status = 'ACTIVE'
            ),
            all_comp_res AS (
                SELECT DISTINCT so.source_resource_id::text AS source_resource_id
                FROM public.event_composite_memberships ecm
                INNER JOIN public.work_events m_we
                    ON m_we.workspace_id = ecm.workspace_id
                   AND m_we.id = ecm.member_event_id
                INNER JOIN public.source_objects so
                    ON so.workspace_id = m_we.workspace_id
                   AND so.id = m_we.primary_anchor_source_object_id
                WHERE ecm.workspace_id = %s::uuid
                  AND ecm.composite_event_id = %s::uuid
            ),
            linked_res_ids AS (
                SELECT %s::uuid AS resource_id WHERE %s::uuid IS NOT NULL
                UNION
                SELECT am.source_resource_id::uuid
                FROM active_memberships am
                WHERE am.relation_class = 'MUST_LINK'
                  AND am.source_resource_id IS NOT NULL
                UNION
                SELECT acr.source_resource_id::uuid
                FROM all_comp_res acr
                WHERE acr.source_resource_id IS NOT NULL
            ),
            latest_comp_ver AS (
                SELECT COALESCE(MAX(ecm2.composite_event_version), %s) AS max_ver
                FROM public.event_composite_memberships ecm2
                WHERE ecm2.workspace_id = %s::uuid
                  AND ecm2.composite_event_id = %s::uuid
            )
            SELECT
                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'relation_id', am.relation_id,
                                'source_object_id', am.source_object_id,
                                'source_resource_id', am.source_resource_id,
                                'object_type', am.object_type,
                                'provider_object_id', am.provider_object_id,
                                'relation_class', am.relation_class,
                                'relation_type', am.relation_type,
                                'origin', am.origin,
                                'rationale_code', am.rationale_code,
                                'created_at', am.created_at,
                                'rev_meta', am.rev_meta,
                                'rev_updated_at', am.rev_updated_at,
                                'content_unit_ids', am.content_unit_ids
                            )
                            ORDER BY
                                CASE WHEN am.relation_type = 'PRIMARY_ANCHOR' THEN 0 ELSE 1 END ASC,
                                am.relation_type ASC,
                                am.provider_object_id ASC,
                                am.sort_id ASC
                        )
                        FROM active_memberships am
                    ),
                    '[]'::jsonb
                ) AS memberships_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(acr.source_resource_id ORDER BY acr.source_resource_id ASC)
                        FROM all_comp_res acr
                    ),
                    '[]'::jsonb
                ) AS composite_res_ids_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'id', sr.id::text,
                                'visibility', sr.visibility,
                                'status', sr.status,
                                'account_status', sa.status,
                                'has_deletion_fence', EXISTS (
                                    SELECT 1
                                    FROM public.deletion_jobs dj
                                    WHERE dj.workspace_id = sr.workspace_id
                                      AND dj.source_resource_id = sr.id
                                      AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                                )
                            )
                        )
                        FROM linked_res_ids lr
                        INNER JOIN public.source_resources sr
                            ON sr.workspace_id = %s::uuid
                           AND sr.id = lr.resource_id
                        INNER JOIN public.source_accounts sa
                            ON sa.workspace_id = sr.workspace_id
                           AND sa.id = sr.source_account_id
                    ),
                    '[]'::jsonb
                ) AS policy_rows_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'constraint_id', ec.id::text,
                                'peer_event_id', CASE
                                    WHEN ec.left_event_id = %s::uuid THEN ec.right_event_id::text
                                    ELSE ec.left_event_id::text
                                END,
                                'constraint_type', ec.constraint_type,
                                'origin', ec.origin,
                                'status', ec.status,
                                'rationale_code', ec.rationale_code,
                                'created_by_review_action_id', ec.created_by_review_action_id::text,
                                'created_at', to_char(ec.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                            )
                            ORDER BY
                                (CASE WHEN ec.left_event_id = %s::uuid THEN ec.right_event_id::text ELSE ec.left_event_id::text END) ASC,
                                ec.created_at ASC,
                                ec.id ASC
                        )
                        FROM public.event_constraints ec
                        WHERE ec.workspace_id = %s::uuid
                          AND ec.status = 'ACTIVE'
                          AND ec.constraint_type = 'CANNOT_LINK'
                          AND (ec.left_event_id = %s::uuid OR ec.right_event_id = %s::uuid)
                    ),
                    '[]'::jsonb
                ) AS constraints_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'member_event_id', ecm.member_event_id::text,
                                'member_event_version', ecm.member_event_version,
                                'ordinal', ecm.ordinal,
                                'status', ecm.status,
                                'snap_title', wev.title,
                                'snap_anchor_mode', wev.anchor_mode,
                                'status_at_version', wev.status,
                                'occurred_start_at', to_char(wev.occurred_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                                'occurred_end_at', to_char(wev.occurred_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                                'membership_snapshot', wev.membership_snapshot,
                                'current_status', m_we.status,
                                'current_title', m_we.title,
                                'current_anchor_mode', m_we.anchor_mode
                            )
                            ORDER BY ecm.ordinal ASC, ecm.member_event_id ASC
                        )
                        FROM public.event_composite_memberships ecm
                        CROSS JOIN latest_comp_ver lcv
                        LEFT JOIN public.work_event_versions wev
                            ON wev.workspace_id = ecm.workspace_id
                           AND wev.event_id = ecm.member_event_id
                           AND wev.version = ecm.member_event_version
                        LEFT JOIN public.work_events m_we
                            ON m_we.workspace_id = ecm.workspace_id
                           AND m_we.id = ecm.member_event_id
                        WHERE %s = 'USER_COMPOSITE'
                          AND ecm.workspace_id = %s::uuid
                          AND ecm.composite_event_id = %s::uuid
                          AND ecm.composite_event_version = lcv.max_ver
                    ),
                    '[]'::jsonb
                ) AS composite_members_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(ecm_act.member_event_id::text ORDER BY ecm_act.ordinal ASC, ecm_act.member_event_id ASC)
                        FROM public.event_composite_memberships ecm_act
                        WHERE %s = 'USER_COMPOSITE'
                          AND ecm_act.workspace_id = %s::uuid
                          AND ecm_act.composite_event_id = %s::uuid
                          AND ecm_act.status = 'ACTIVE'
                    ),
                    '[]'::jsonb
                ) AS composite_active_member_ids_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'version_id', v.id::text,
                                'event_id', v.event_id::text,
                                'version', v.version,
                                'anchor_mode', v.anchor_mode,
                                'primary_anchor_source_object_id', v.primary_anchor_source_object_id::text,
                                'anchor_scope', v.anchor_scope,
                                'title', v.title,
                                'problem', v.problem,
                                'action', v.action,
                                'outcome', v.outcome,
                                'summary_metadata', v.summary_metadata,
                                'status', v.status,
                                'created_by', v.created_by,
                                'created_by_review_action_id', v.created_by_review_action_id::text,
                                'membership_snapshot', v.membership_snapshot,
                                'occurred_start_at', to_char(v.occurred_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                                'occurred_end_at', to_char(v.occurred_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                                'created_at', to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                            )
                            ORDER BY v.version ASC, v.created_at ASC, v.id ASC
                        )
                        FROM public.work_event_versions v
                        WHERE v.workspace_id = %s::uuid
                          AND v.event_id = %s::uuid
                    ),
                    '[]'::jsonb
                ) AS versions_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'review_action_id', ra.id::text,
                                'action', ra.action,
                                'actor_user_id', ra.actor_user_id::text,
                                'from_version', ra.from_version,
                                'to_version', ra.to_version,
                                'reason', ra.reason,
                                'idempotency_key', ra.idempotency_key,
                                'action_metadata', ra.action_metadata,
                                'created_at', to_char(ra.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                            )
                            ORDER BY ra.created_at ASC, ra.id ASC
                        )
                        FROM public.review_actions ra
                        WHERE ra.workspace_id = %s::uuid
                          AND ra.target_type = 'WORK_EVENT'
                          AND ra.target_id = %s::uuid
                    ),
                    '[]'::jsonb
                ) AS review_actions_json
            """,
            (
                workspace_id,
                event_id,
                workspace_id,
                event_id,
                pa_resource_id,
                pa_resource_id,
                version,
                workspace_id,
                event_id,
                workspace_id,
                event_id,
                event_id,
                workspace_id,
                event_id,
                event_id,
                anchor_mode.value,
                workspace_id,
                event_id,
                anchor_mode.value,
                workspace_id,
                event_id,
                workspace_id,
                event_id,
                workspace_id,
                event_id,
            ),
        )
        agg_row = cur.fetchone()
        assert agg_row is not None
        memberships_raw = list(agg_row[0] or [])
        comp_res_ids = [str(r) for r in (agg_row[1] or []) if r is not None]
        policy_rows_raw = list(agg_row[2] or [])
        constraints_raw = list(agg_row[3] or [])
        comp_members_raw = list(agg_row[4] or [])
        comp_active_ids = [str(m) for m in (agg_row[5] or [])]
        versions_raw = list(agg_row[6] or [])
        review_actions_raw = list(agg_row[7] or [])

        evidence_memberships: list[EventSourceRelationItem] = []
        context_relations_unsorted: list[tuple[tuple[str, str, str], EventSourceRelationItem]] = []
        cannot_link_so_ids_set: set[str] = set()
        must_link_res_set: set[str] = set()

        pr_merge_sha = normalize_commit_sha_for_match(
            pa_rev_meta.get("merge_commit_sha") or summary_metadata.get("merge_commit_sha")
        )
        pr_head_sha = normalize_commit_sha_for_match(
            pa_rev_meta.get("head_sha") or summary_metadata.get("head_sha")
        )
        reported_pr_commits = (
            _optional_int(pa_rev_meta.get("commit_count"))
            or _optional_int(summary_metadata.get("work_commit_count"))
            or (
                _optional_int(summary_metadata.get("commit_count"))
                if summary_metadata.get("merge_commit_count") is None
                else None
            )
        )
        all_must_link_commit_shas: list[str] = []
        for m in memberships_raw:
            if (
                str(m.get("relation_class")) == "MUST_LINK"
                and str(m.get("object_type")) == SourceObjectType.COMMIT.value
            ):
                m_rev = m.get("rev_meta") if isinstance(m.get("rev_meta"), dict) else {}
                c_sha = normalize_commit_sha_for_match(
                    m_rev.get("head_sha") or m.get("provider_object_id")
                )
                if c_sha:
                    all_must_link_commit_shas.append(c_sha)

        detail_commit_subjects: list[str] = []
        seen_detail_subjects: set[str] = set()
        detail_non_merge_commit_count = 0
        detail_merge_commit_count = 0
        for m in memberships_raw:
            rel_class = str(m["relation_class"])
            if rel_class == "CANNOT_LINK":
                cannot_link_so_ids_set.add(str(m["source_object_id"]))
                continue
            created_dt = _parse_iso_datetime(m.get("created_at"))
            assert created_dt is not None
            obj_type = SourceObjectType(str(m["object_type"]))
            rev_meta_dict = dict(m.get("rev_meta") or {}) if isinstance(m.get("rev_meta"), dict) else {}
            rev_upd_dt = _parse_iso_datetime(m.get("rev_updated_at"))
            disp = _extract_relation_display_fields(
                object_type=obj_type,
                rev_meta=rev_meta_dict,
                rev_updated_at=rev_upd_dt,
            )
            raw_cu_ids = m.get("content_unit_ids")
            cu_ids = (
                [str(cid) for cid in raw_cu_ids if isinstance(cid, str) and cid.strip()][:12]
                if isinstance(raw_cu_ids, list)
                else []
            )
            is_merge_commit = False
            if (
                rel_class == "MUST_LINK"
                and obj_type is SourceObjectType.COMMIT
                and anchor_mode in (WorkEventAnchorMode.PR, WorkEventAnchorMode.PR_SEGMENT)
            ):
                c_sha = normalize_commit_sha_for_match(
                    rev_meta_dict.get("head_sha") or m.get("provider_object_id")
                )
                is_merge_commit = is_redundant_pr_merge_commit(
                    commit_sha=c_sha,
                    commit_subject=disp["title"],
                    pr_merge_sha=pr_merge_sha,
                    pr_head_sha=pr_head_sha,
                    all_pr_commit_shas=all_must_link_commit_shas,
                    commit_parent_count=_optional_int(rev_meta_dict.get("parent_count")),
                    reported_pr_commit_count=reported_pr_commits,
                )
            item = EventSourceRelationItem(
                relation_id=str(m["relation_id"]),
                source_object_id=str(m["source_object_id"]),
                object_type=obj_type,
                provider_object_id=str(m["provider_object_id"]),
                relation_type=str(m["relation_type"]),
                origin=EventMembershipOrigin(str(m["origin"])),
                rationale_code=str(m["rationale_code"]) if m.get("rationale_code") is not None else None,
                created_at=created_dt,
                title=disp["title"],
                subtitle=disp["subtitle"],
                html_url=disp["html_url"],
                top_paths=disp["top_paths"],
                changed_files=disp["changed_files"],
                additions=disp["additions"],
                deletions=disp["deletions"],
                author_login=disp["author_login"],
                occurred_at=disp["occurred_at"],
                content_unit_id=cu_ids[0] if cu_ids else None,
                content_unit_ids=cu_ids or None,
                is_merge_commit=is_merge_commit,
            )
            if rel_class == "MUST_LINK":
                evidence_memberships.append(item)
                if obj_type is SourceObjectType.COMMIT:
                    if is_merge_commit:
                        detail_merge_commit_count += 1
                    else:
                        detail_non_merge_commit_count += 1
                        if (
                            item.title
                            and not is_merge_pr_commit_subject(item.title)
                            and item.title not in seen_detail_subjects
                            and len(detail_commit_subjects) < 5
                        ):
                            seen_detail_subjects.add(item.title)
                            detail_commit_subjects.append(item.title)
                if m.get("source_resource_id") is not None:
                    must_link_res_set.add(str(m["source_resource_id"]))
            elif rel_class == "CONTEXT_ONLY":
                context_relations_unsorted.append(
                    ((item.relation_type, item.provider_object_id, item.relation_id), item)
                )

        context_relations_unsorted.sort(key=lambda pair: pair[0])
        context_relations = [pair[1] for pair in context_relations_unsorted]
        cannot_link_so_ids = sorted(cannot_link_so_ids_set)

        # Linked resource IDs in exact canonical order: primary_anchor -> sorted MUST_LINK -> sorted composite
        linked_resource_ids: list[str] = []
        if pa_resource_id is not None:
            linked_resource_ids.append(pa_resource_id)
        for rid in sorted(must_link_res_set):
            if rid not in linked_resource_ids:
                linked_resource_ids.append(rid)
        for rid in sorted(comp_res_ids):
            if rid not in linked_resource_ids:
                linked_resource_ids.append(rid)
        primary_resource_id = linked_resource_ids[0] if linked_resource_ids else None

        # Evaluate live policy state from policy_rows_raw
        policy_by_rid: dict[str, dict[str, Any]] = {
            str(pr["id"]): pr for pr in policy_rows_raw if pr.get("id") is not None
        }
        policy_state = cls._evaluate_policy_from_map(linked_resource_ids, policy_by_rid)

        # DIRECT_COMMIT badge (using already-fetched fallback columns — zero extra queries!)
        direct_commit_badge: DirectCommitSummary | None = None
        if anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
            direct_commit_badge = cls._build_direct_commit_badge_from_fallback(
                summary_metadata=summary_metadata,
                occurred_start_at=occurred_start_at,
                fb_provider_object_id=pa_provider_object_id,
                fb_so_pr_assoc_state=pa_pr_assoc_state,
                fb_default_branch=fb_default_branch,
                fb_commit_sha=fb_commit_sha,
                fb_reachable_start=fb_reachable_start,
                fb_reachable_end=fb_reachable_end,
                fb_scpa_pr_assoc_state=fb_pr_assoc_state,
            )

        # USER_COMPOSITE summary & details
        composite_summary: CompositeSummary | None = None
        composite_details: CompositeDetail | None = None
        if anchor_mode is WorkEventAnchorMode.USER_COMPOSITE:
            raw_merge_reason = summary_metadata.get("merge_reason")
            raw_regen_status = summary_metadata.get("regeneration_status")
            composite_summary = CompositeSummary(
                member_count=len(comp_active_ids),
                merge_reason=str(raw_merge_reason) if raw_merge_reason is not None else None,
                regeneration_status=str(raw_regen_status) if raw_regen_status is not None else None,
                member_event_ids=comp_active_ids,
            )
            members: list[CompositeMemberSnapshotItem] = []
            for m in comp_members_raw:
                snap_title = m.get("snap_title")
                snap_available = snap_title is not None
                snap_dict = dict(m.get("membership_snapshot") or {}) if snap_available else {}
                must_ids = snap_dict.get("must_link_source_object_ids")
                ev_cnt = len(must_ids) if isinstance(must_ids, list) else 0
                snap_mode = m.get("snap_anchor_mode")
                curr_mode = m.get("current_anchor_mode")
                members.append(
                    CompositeMemberSnapshotItem(
                        member_event_id=str(m["member_event_id"]),
                        member_event_version=int(m["member_event_version"]),
                        ordinal=int(m["ordinal"]),
                        membership_status=CompositeMembershipStatus(str(m["status"])),
                        title=(
                            str(snap_title)
                            if snap_title is not None
                            else (str(m["current_title"]) if m.get("current_title") is not None else None)
                        ),
                        anchor_mode=(
                            WorkEventAnchorMode(str(snap_mode))
                            if snap_mode is not None
                            else (WorkEventAnchorMode(str(curr_mode)) if curr_mode is not None else None)
                        ),
                        status_at_version=(
                            WorkEventStatus(str(m["status_at_version"]))
                            if m.get("status_at_version") is not None
                            else None
                        ),
                        current_status=(
                            WorkEventStatus(str(m["current_status"]))
                            if m.get("current_status") is not None
                            else None
                        ),
                        occurred_start_at=_parse_iso_datetime(m.get("occurred_start_at")),
                        occurred_end_at=_parse_iso_datetime(m.get("occurred_end_at")),
                        evidence_count=ev_cnt,
                        snapshot_available=snap_available,
                    )
                )
            active_count = sum(
                1 for mem in members if mem.membership_status is CompositeMembershipStatus.ACTIVE
            )
            composite_details = CompositeDetail(
                member_count=active_count,
                merge_reason=str(raw_merge_reason) if raw_merge_reason is not None else None,
                regeneration_status=str(raw_regen_status) if raw_regen_status is not None else None,
                superseded_by_composite_id=None,
                members=members,
            )
        elif superseded_by_composite_id is not None:
            composite_details = CompositeDetail(
                member_count=0,
                merge_reason=None,
                regeneration_status=None,
                superseded_by_composite_id=superseded_by_composite_id,
                members=[],
            )

        # Pairwise constraints
        pairwise_constraints: list[PairwiseEventConstraintItem] = []
        for c in constraints_raw:
            c_dt = _parse_iso_datetime(c.get("created_at"))
            assert c_dt is not None
            pairwise_constraints.append(
                PairwiseEventConstraintItem(
                    constraint_id=str(c["constraint_id"]),
                    peer_event_id=str(c["peer_event_id"]),
                    constraint_type=EventConstraintType(str(c["constraint_type"])),
                    origin=EventConstraintOrigin(str(c["origin"])),
                    status=EventConstraintStatus(str(c["status"])),
                    rationale_code=str(c["rationale_code"]) if c.get("rationale_code") is not None else None,
                    created_by_review_action_id=(
                        str(c["created_by_review_action_id"])
                        if c.get("created_by_review_action_id") is not None
                        else None
                    ),
                    created_at=c_dt,
                )
            )
        cannot_link_constraints = CannotLinkSummary(
            source_object_ids=cannot_link_so_ids,
            peer_event_ids=sorted({item.peer_event_id for item in pairwise_constraints}),
            constraints=pairwise_constraints,
        )

        # Downstream impact
        if policy_state is WorkEventPolicyState.DELETION_PENDING:
            processing_status = "DELETION_PENDING"
        elif policy_state is WorkEventPolicyState.POLICY_BLOCKED:
            processing_status = "POLICY_BLOCKED"
        elif status is WorkEventStatus.STALE or stale_fact_count > 0 or stale_claim_count > 0:
            processing_status = "STALE_REGENERATION_REQUIRED"
        elif fact_count > 0 or claim_count > 0:
            processing_status = "READY"
        else:
            processing_status = "NOT_STARTED"

        export_count = 0
        if claim_count > 0:
            cur.execute("SELECT to_regclass('public.exports') IS NOT NULL")
            has_exp_tbl = cur.fetchone()
            if has_exp_tbl and bool(has_exp_tbl[0]):
                cur.execute(
                    """
                    SELECT COUNT(DISTINCT e.id)::integer
                    FROM public.exports e
                    JOIN public.export_claims ec
                      ON ec.workspace_id = e.workspace_id
                     AND ec.export_id = e.id
                    JOIN public.claims c
                      ON c.workspace_id = ec.workspace_id
                     AND c.id = ec.claim_id
                    WHERE e.workspace_id = %s::uuid
                      AND e.status IN ('PENDING', 'READY')
                      AND c.event_id = %s::uuid
                    """,
                    (workspace_id, event_id),
                )
                exp_row = cur.fetchone()
                export_count = int(exp_row[0]) if exp_row is not None else 0

        downstream_impact = DownstreamImpactSummary(
            fact_count=fact_count,
            claim_count=claim_count,
            export_count=export_count,
            stale_fact_count=stale_fact_count,
            stale_claim_count=stale_claim_count,
            processing_status=processing_status,
        )

        # Immutable version history
        version_history: list[EventVersionSnapshotItem] = []
        for v in versions_raw:
            v_dt = _parse_iso_datetime(v.get("created_at"))
            assert v_dt is not None
            version_history.append(
                EventVersionSnapshotItem(
                    version_id=str(v["version_id"]),
                    event_id=str(v["event_id"]),
                    version=int(v["version"]),
                    anchor_mode=WorkEventAnchorMode(str(v["anchor_mode"])),
                    primary_anchor_source_object_id=(
                        str(v["primary_anchor_source_object_id"])
                        if v.get("primary_anchor_source_object_id") is not None
                        else None
                    ),
                    anchor_scope=dict(v["anchor_scope"]) if v.get("anchor_scope") is not None else None,
                    title=str(v["title"]),
                    problem=str(v["problem"]) if v.get("problem") is not None else None,
                    action=str(v["action"]) if v.get("action") is not None else None,
                    outcome=str(v["outcome"]) if v.get("outcome") is not None else None,
                    summary_metadata=dict(v.get("summary_metadata") or {}),
                    status=WorkEventStatus(str(v["status"])),
                    created_by=RecordOrigin(str(v["created_by"])),
                    created_by_review_action_id=(
                        str(v["created_by_review_action_id"])
                        if v.get("created_by_review_action_id") is not None
                        else None
                    ),
                    membership_snapshot=dict(v.get("membership_snapshot") or {}),
                    occurred_start_at=_parse_iso_datetime(v.get("occurred_start_at")),
                    occurred_end_at=_parse_iso_datetime(v.get("occurred_end_at")),
                    created_at=v_dt,
                )
            )

        # Review actions history
        review_actions: list[ReviewActionHistoryItem] = []
        for ra in review_actions_raw:
            ra_dt = _parse_iso_datetime(ra.get("created_at"))
            assert ra_dt is not None
            action_meta = dict(ra.get("action_metadata") or {})
            origin_val = str(action_meta.get("origin") or "USER").strip() or "USER"
            review_actions.append(
                ReviewActionHistoryItem(
                    review_action_id=str(ra["review_action_id"]),
                    action=ReviewActionType(str(ra["action"])),
                    actor_user_id=(
                        str(ra["actor_user_id"]) if ra.get("actor_user_id") is not None else None
                    ),
                    origin=origin_val,
                    from_version=(
                        int(ra["from_version"]) if ra.get("from_version") is not None else None
                    ),
                    to_version=(
                        int(ra["to_version"]) if ra.get("to_version") is not None else None
                    ),
                    reason=str(ra["reason"]) if ra.get("reason") is not None else None,
                    idempotency_key=str(ra["idempotency_key"]),
                    action_metadata=action_meta,
                    created_at=ra_dt,
                )
            )

        allowed_actions = compute_allowed_actions(
            anchor_mode=anchor_mode,
            status=status,
            policy_state=policy_state,
            is_active_top_level=is_active_top_level,
            anchor_scope=anchor_scope,
        )

        detail_hist_rule_title: str | None = None
        detail_hist_rule_meta: dict[str, Any] = {}
        if created_by is RecordOrigin.RULE and (
            _is_placeholder_title(title)
            or not summary_metadata.get("summary_line")
            or summary_metadata.get("summary_version") is None
        ):
            for v in versions_raw:
                if str(v.get("created_by")) != RecordOrigin.RULE.value:
                    continue
                v_t = str(v.get("title") or "")
                v_m = dict(v.get("summary_metadata") or {}) if isinstance(v.get("summary_metadata"), dict) else {}
                if v_t and not _is_placeholder_title(v_t):
                    detail_hist_rule_title = v_t
                if v_m.get("summary_version") is not None or v_m.get("summary_line"):
                    detail_hist_rule_meta = v_m

        effective_title, effective_activity_summary = _resolve_read_time_event_projection(
            anchor_mode=anchor_mode,
            created_by=created_by,
            title=title,
            summary_metadata=summary_metadata,
            primary_pid=pa_provider_object_id,
            primary_meta=pa_rev_meta,
            commit_subjects=detail_commit_subjects,
            occurred_start_at=occurred_start_at,
            fallback_rule_title=detail_hist_rule_title,
            fallback_rule_meta=detail_hist_rule_meta or None,
            matched_commit_count=detail_non_merge_commit_count,
            merge_commit_count=detail_merge_commit_count,
            total_commit_members=len(all_must_link_commit_shas),
        )

        # Backfill missing legacy revision titles/subtitles on PRIMARY_ANCHOR, sole non-merge COMMIT,
        # and redundant merge COMMITs so Step 2 detail/drawer clearly distinguish real work vs merge commits.
        fallback_url = (
            effective_activity_summary.html_url
            if effective_activity_summary is not None
            else None
        )
        resolved_pr_num = (
            (
                effective_activity_summary.pr_number
                if effective_activity_summary is not None
                else None
            )
            or _optional_int(pa_rev_meta.get("provider_number"))
            or _optional_int(summary_metadata.get("pr_number"))
            or _optional_int(pa_provider_object_id)
        )
        non_merge_commits = [
            em
            for em in evidence_memberships
            if em.object_type is SourceObjectType.COMMIT and not em.is_merge_commit
        ]
        resolved_subjects = (
            list(effective_activity_summary.commit_subjects or [])
            if effective_activity_summary is not None
            else []
        )
        single_commit_subject_fallback: str | None = (
            resolved_subjects[0][:200]
            if (
                len(non_merge_commits) == 1
                and non_merge_commits[0].title is None
                and len(resolved_subjects) >= 1
                and (
                    len(resolved_subjects) == 1
                    or (
                        effective_activity_summary is not None
                        and effective_activity_summary.commit_count == 1
                    )
                )
            )
            else None
        )
        has_real_event_title = bool(effective_title and not _is_placeholder_title(effective_title))

        updated_evidence: list[EventSourceRelationItem] = []
        for em in evidence_memberships:
            updates: dict[str, Any] = {}
            if (
                em.relation_type == "PRIMARY_ANCHOR"
                and has_real_event_title
                and (em.title is None or em.html_url is None)
            ):
                if em.title is None:
                    updates["title"] = effective_title[:200]
                if em.html_url is None and fallback_url is not None:
                    updates["html_url"] = fallback_url
            elif em.is_merge_commit:
                if em.title is None:
                    updates["title"] = (
                        f"PR #{resolved_pr_num} 머지 커밋"
                        if resolved_pr_num is not None
                        else "PR 머지 커밋"
                    )
                if not em.subtitle:
                    updates["subtitle"] = "GitHub 자동 병합 커밋"
                elif "자동 병합" not in em.subtitle:
                    updates["subtitle"] = f"GitHub 자동 병합 커밋 · {em.subtitle}"[:240]
            elif (
                em.object_type is SourceObjectType.COMMIT
                and not em.is_merge_commit
                and em.title is None
                and single_commit_subject_fallback is not None
            ):
                updates["title"] = single_commit_subject_fallback
            updated_evidence.append(em.model_copy(update=updates) if updates else em)

        def _evidence_sort_rank(item: EventSourceRelationItem) -> int:
            if item.relation_type == "PRIMARY_ANCHOR":
                return 0
            if item.object_type is SourceObjectType.COMMIT and not item.is_merge_commit:
                return 1
            if item.object_type is SourceObjectType.COMMIT and item.is_merge_commit:
                return 2
            return 3

        evidence_memberships = sorted(updated_evidence, key=_evidence_sort_rank)

        return WorkEventDetailResponse(
            event_id=event_id,
            workspace_id=workspace_id,
            source_resource_id=primary_resource_id,
            anchor_mode=anchor_mode,
            status=status,
            version=version,
            etag=format_work_event_etag(version),
            is_active_top_level=is_active_top_level,
            title=effective_title,
            problem=problem,
            action=action_text,
            outcome=outcome,
            created_by=created_by,
            occurred_start_at=occurred_start_at,
            occurred_end_at=occurred_end_at,
            reviewed_at=reviewed_at,
            updated_at=updated_at,
            review_flags=_extract_review_flags(summary_metadata),
            allowed_actions=allowed_actions,
            evidence_count=len(evidence_memberships),
            context_count=len(context_relations),
            direct_commit_badge=direct_commit_badge,
            composite_summary=composite_summary,
            activity_summary=effective_activity_summary,
            split_parent_event_id=(
                str(summary_metadata["parent_event_id"]).strip()
                if isinstance(summary_metadata.get("parent_event_id"), str)
                and str(summary_metadata["parent_event_id"]).strip()
                else None
            ),
            policy_state=policy_state,
            primary_anchor_source_object_id=primary_anchor_id,
            anchor_scope=anchor_scope,
            evidence_memberships=evidence_memberships,
            context_relations=context_relations,
            cannot_link_constraints=cannot_link_constraints,
            composite_details=composite_details,
            downstream_impact=downstream_impact,
            version_history=version_history,
            review_actions=review_actions,
        )

    # =========================================================================
    # Internal Hydration & Policy Projection Helpers
    # =========================================================================
    @staticmethod
    def _build_filter_clauses(
        *,
        workspace_id: str,
        source_resource_id: str | None,
        from_date: date | None,
        to_date: date | None,
        role: ContributionRole | None,
    ) -> tuple[list[str], list[Any]]:
        where: list[str] = ["we.workspace_id = %s::uuid"]
        params: list[Any] = [workspace_id]

        if source_resource_id is not None:
            where.append(
                """
                (
                    EXISTS (
                        SELECT 1
                        FROM public.source_objects so_pa
                        WHERE so_pa.workspace_id = we.workspace_id
                          AND so_pa.id = we.primary_anchor_source_object_id
                          AND so_pa.source_resource_id = %s::uuid
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.event_memberships em_sr
                        INNER JOIN public.source_objects so_em
                            ON so_em.workspace_id = em_sr.workspace_id
                           AND so_em.id = em_sr.source_object_id
                        WHERE em_sr.workspace_id = we.workspace_id
                          AND em_sr.event_id = we.id
                          AND em_sr.status = 'ACTIVE'
                          AND em_sr.relation_class = 'MUST_LINK'
                          AND so_em.source_resource_id = %s::uuid
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.event_composite_memberships ecm_sr
                        INNER JOIN public.work_events m_we
                            ON m_we.workspace_id = ecm_sr.workspace_id
                           AND m_we.id = ecm_sr.member_event_id
                        INNER JOIN public.source_objects so_m
                            ON so_m.workspace_id = m_we.workspace_id
                           AND so_m.id = m_we.primary_anchor_source_object_id
                        WHERE ecm_sr.workspace_id = we.workspace_id
                          AND ecm_sr.composite_event_id = we.id
                          AND ecm_sr.status = 'ACTIVE'
                          AND so_m.source_resource_id = %s::uuid
                    )
                )
                """
            )
            params.extend([source_resource_id, source_resource_id, source_resource_id])

        if from_date is not None:
            from_dt = datetime(from_date.year, from_date.month, from_date.day, tzinfo=UTC)
            where.append(
                "COALESCE(we.occurred_end_at, we.occurred_start_at, we.created_at) >= %s::timestamptz"
            )
            params.append(from_dt)

        if to_date is not None:
            next_day = to_date + timedelta(days=1)
            to_exclusive_dt = datetime(next_day.year, next_day.month, next_day.day, tzinfo=UTC)
            where.append(
                "COALESCE(we.occurred_start_at, we.occurred_end_at, we.created_at) < %s::timestamptz"
            )
            params.append(to_exclusive_dt)

        if role is not None:
            where.append(
                """
                EXISTS (
                    SELECT 1
                    FROM public.contributions c
                    WHERE c.workspace_id = we.workspace_id
                      AND c.event_id = we.id
                      AND c.role = %s
                      AND c.status <> 'REJECTED'
                )
                """
            )
            params.append(role.value)

        return where, params

    @classmethod
    def _hydrate_summary_items_batch(
        cls,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        rows: list[tuple[Any, ...]],
    ) -> list[WorkEventSummaryItem]:
        """Batch-hydrate a page of WorkEventSummaryItems in O(1) SQL round-trips (eliminating N+1)."""
        if not rows:
            return []

        event_ids = [str(r[0]) for r in rows]
        primary_anchor_ids = list({str(r[2]) for r in rows if r[2] is not None})

        # 1. Batch evidence & context counts across all page events
        counts_by_event: dict[str, tuple[int, int]] = {}
        cur.execute(
            """
            SELECT
                event_id::text,
                COUNT(*) FILTER (WHERE relation_class = 'MUST_LINK')::integer AS evidence_count,
                COUNT(*) FILTER (WHERE relation_class = 'CONTEXT_ONLY')::integer AS context_count
            FROM public.event_memberships
            WHERE workspace_id = %s::uuid
              AND event_id = ANY(%s::uuid[])
              AND status = 'ACTIVE'
            GROUP BY event_id
            """,
            (workspace_id, event_ids),
        )
        for ev_id, ev_cnt, ctx_cnt in cur.fetchall():
            counts_by_event[str(ev_id)] = (int(ev_cnt), int(ctx_cnt))

        # 2. Batch primary_anchor -> (source_resource_id, provider_object_id, latest rev meta)
        anchor_resource_by_obj: dict[str, str] = {}
        anchor_pid_by_obj: dict[str, str] = {}
        anchor_rev_meta_by_obj: dict[str, dict[str, Any]] = {}
        if primary_anchor_ids:
            cur.execute(
                """
                SELECT
                    so.id::text,
                    so.source_resource_id::text,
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
                (workspace_id, primary_anchor_ids),
            )
            for obj_id, res_id, pid, rev_meta in cur.fetchall():
                oid_s = str(obj_id)
                if res_id is not None:
                    anchor_resource_by_obj[oid_s] = str(res_id)
                if pid is not None:
                    anchor_pid_by_obj[oid_s] = str(pid)
                if isinstance(rev_meta, dict) and rev_meta:
                    anchor_rev_meta_by_obj[oid_s] = dict(rev_meta)

        # 3. Batch MUST_LINK membership source_resource_ids + COMMIT subjects/counts per event (0 extra SQL)
        row_pr_ctx_by_event: dict[str, tuple[WorkEventAnchorMode, str, str, int | None]] = {}
        for r in rows:
            ev_s = str(r[0])
            pa_id = str(r[2]) if r[2] is not None else None
            am = WorkEventAnchorMode(str(r[3]))
            s_meta = dict(r[10] or {})
            p_meta = anchor_rev_meta_by_obj.get(pa_id, {}) if pa_id else {}
            row_pr_ctx_by_event[ev_s] = (
                am,
                normalize_commit_sha_for_match(
                    p_meta.get("merge_commit_sha") or s_meta.get("merge_commit_sha")
                ),
                normalize_commit_sha_for_match(
                    p_meta.get("head_sha") or s_meta.get("head_sha")
                ),
                _optional_int(p_meta.get("commit_count"))
                or _optional_int(s_meta.get("work_commit_count"))
                or (
                    _optional_int(s_meta.get("commit_count"))
                    if s_meta.get("merge_commit_count") is None
                    else None
                ),
            )

        must_link_res_sets: dict[str, set[str]] = {}
        raw_commits_by_event: dict[str, list[tuple[str, str | None, int | None]]] = {}
        cur.execute(
            """
            SELECT
                em.event_id::text,
                so.source_resource_id::text,
                so.object_type,
                so.provider_object_id,
                rev.normalized_metadata ->> 'subject' AS commit_subject,
                rev.normalized_metadata ->> 'head_sha' AS commit_head_sha,
                rev.normalized_metadata ->> 'parent_count' AS commit_parent_count
            FROM public.event_memberships em
            INNER JOIN public.source_objects so
                ON so.workspace_id = em.workspace_id
               AND so.id = em.source_object_id
            LEFT JOIN LATERAL (
                SELECT r.normalized_metadata, r.provider_updated_at
                FROM public.source_object_revisions r
                WHERE so.object_type = 'COMMIT'
                  AND r.workspace_id = so.workspace_id
                  AND r.source_object_id = so.id
                  AND r.is_tombstone = false
                ORDER BY r.observed_at DESC, r.id DESC
                LIMIT 1
            ) rev ON true
            WHERE em.workspace_id = %s::uuid
              AND em.event_id = ANY(%s::uuid[])
              AND em.status = 'ACTIVE'
              AND em.relation_class = 'MUST_LINK'
            ORDER BY
                em.event_id ASC,
                COALESCE(rev.provider_updated_at, em.created_at) DESC,
                so.provider_object_id ASC
            """,
            (workspace_id, event_ids),
        )
        for ev_id, res_id, obj_type_raw, so_pid, raw_subject, raw_head_sha, raw_parent_cnt in cur.fetchall():
            ev_s = str(ev_id)
            if res_id is not None:
                must_link_res_sets.setdefault(ev_s, set()).add(str(res_id))
            if str(obj_type_raw) == SourceObjectType.COMMIT.value:
                c_sha = normalize_commit_sha_for_match(raw_head_sha or so_pid)
                clean_subj = sanitize_single_line_title(raw_subject) if raw_subject else None
                raw_commits_by_event.setdefault(ev_s, []).append(
                    (c_sha, clean_subj, _optional_int(raw_parent_cnt))
                )

        commit_subjects_by_event: dict[str, list[str]] = {}
        non_merge_commit_count_by_event: dict[str, int] = {}
        merge_commit_count_by_event: dict[str, int] = {}
        total_commit_count_by_event: dict[str, int] = {}
        for ev_s, commit_entries in raw_commits_by_event.items():
            am, pr_merge_sha, pr_head_sha, reported_commits = row_pr_ctx_by_event.get(
                ev_s, (WorkEventAnchorMode.PR, "", "", None)
            )
            all_shas = [entry[0] for entry in commit_entries if entry[0]]
            total_commit_count_by_event[ev_s] = len(commit_entries)
            non_merge_cnt = 0
            merge_cnt = 0
            seen_s: set[str] = set()
            bucket_s: list[str] = []
            for c_sha, clean_subj, c_parent_count in commit_entries:
                is_merge = (
                    am in (WorkEventAnchorMode.PR, WorkEventAnchorMode.PR_SEGMENT)
                    and is_redundant_pr_merge_commit(
                        commit_sha=c_sha,
                        commit_subject=clean_subj,
                        pr_merge_sha=pr_merge_sha,
                        pr_head_sha=pr_head_sha,
                        all_pr_commit_shas=all_shas,
                        commit_parent_count=c_parent_count,
                        reported_pr_commit_count=reported_commits,
                    )
                )
                if is_merge:
                    merge_cnt += 1
                    continue
                non_merge_cnt += 1
                if (
                    clean_subj
                    and not is_merge_pr_commit_subject(clean_subj)
                    and clean_subj not in seen_s
                    and len(bucket_s) < 5
                ):
                    seen_s.add(clean_subj)
                    bucket_s.append(clean_subj)
            if bucket_s:
                commit_subjects_by_event[ev_s] = bucket_s
            non_merge_commit_count_by_event[ev_s] = non_merge_cnt
            merge_commit_count_by_event[ev_s] = merge_cnt

        must_link_res_by_event: dict[str, list[str]] = {
            ev_s: sorted(rids) for ev_s, rids in must_link_res_sets.items()
        }

        # 4. Batch composite memberships (both active member_event_ids & member source_resource_ids)
        comp_active_members_by_event: dict[str, list[str]] = {}
        comp_res_by_event: dict[str, list[str]] = {}
        cur.execute(
            """
            SELECT
                ecm.composite_event_id::text,
                ecm.member_event_id::text,
                ecm.status,
                so.source_resource_id::text
            FROM public.event_composite_memberships ecm
            INNER JOIN public.work_events m_we
                ON m_we.workspace_id = ecm.workspace_id
               AND m_we.id = ecm.member_event_id
            LEFT JOIN public.source_objects so
                ON so.workspace_id = m_we.workspace_id
               AND so.id = m_we.primary_anchor_source_object_id
            WHERE ecm.workspace_id = %s::uuid
              AND ecm.composite_event_id = ANY(%s::uuid[])
            ORDER BY ecm.ordinal ASC, ecm.member_event_id ASC
            """,
            (workspace_id, event_ids),
        )
        for comp_id, mem_id, mem_status, res_id in cur.fetchall():
            cid = str(comp_id)
            if str(mem_status) == "ACTIVE":
                comp_active_members_by_event.setdefault(cid, []).append(str(mem_id))
            if res_id is not None:
                rid = str(res_id)
                bucket = comp_res_by_event.setdefault(cid, [])
                if rid not in bucket:
                    bucket.append(rid)

        # 5. Collect all referenced source_resource_ids across the page & batch live policy lookup
        linked_res_by_event: dict[str, list[str]] = {}
        all_resource_ids: set[str] = set()
        for row in rows:
            ev_id = str(row[0])
            pa_id = str(row[2]) if row[2] is not None else None
            res_list: list[str] = []
            if pa_id is not None and pa_id in anchor_resource_by_obj:
                res_list.append(anchor_resource_by_obj[pa_id])
            for rid in must_link_res_by_event.get(ev_id, ()):
                if rid not in res_list:
                    res_list.append(rid)
            for rid in sorted(comp_res_by_event.get(ev_id, ())):
                if rid not in res_list:
                    res_list.append(rid)
            linked_res_by_event[ev_id] = res_list
            all_resource_ids.update(res_list)

        res_policy_info: dict[str, tuple[str, str, str, bool]] = {}
        if all_resource_ids:
            cur.execute(
                """
                SELECT
                    sr.id::text,
                    sr.visibility,
                    sr.status,
                    sa.status AS account_status,
                    EXISTS (
                        SELECT 1
                        FROM public.deletion_jobs dj
                        WHERE dj.workspace_id = sr.workspace_id
                          AND dj.source_resource_id = sr.id
                          AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                    ) AS has_deletion_fence
                FROM public.source_resources sr
                INNER JOIN public.source_accounts sa
                    ON sa.workspace_id = sr.workspace_id
                   AND sa.id = sr.source_account_id
                WHERE sr.workspace_id = %s::uuid
                  AND sr.id = ANY(%s::uuid[])
                """,
                (workspace_id, list(all_resource_ids)),
            )
            for rid, vis, r_stat, a_stat, has_fence in cur.fetchall():
                res_policy_info[str(rid)] = (
                    str(vis),
                    str(r_stat),
                    str(a_stat),
                    bool(has_fence),
                )

        def _eval_cached_policy(rids: list[str]) -> WorkEventPolicyState:
            if not rids:
                return WorkEventPolicyState.ALLOWED
            policy_blocked = False
            for rid in rids:
                info = res_policy_info.get(rid)
                if info is None:
                    return WorkEventPolicyState.DELETION_PENDING
                vis, r_stat, a_stat, has_fence = info
                if r_stat == "DELETED" or has_fence:
                    return WorkEventPolicyState.DELETION_PENDING
                if (
                    vis != ResourceVisibility.PUBLIC.value
                    or r_stat in ("PAUSED", "POLICY_REVIEW_REQUIRED")
                    or a_stat != "ACTIVE"
                ):
                    policy_blocked = True
            return (
                WorkEventPolicyState.POLICY_BLOCKED
                if policy_blocked
                else WorkEventPolicyState.ALLOWED
            )

        # 6. Batch DIRECT_COMMIT fallback lookup ONLY for rows missing metadata fields
        dc_fallback_anchor_ids: list[str] = []
        for row in rows:
            if WorkEventAnchorMode(str(row[3])) is WorkEventAnchorMode.DIRECT_COMMIT and row[2] is not None:
                sm = dict(row[10] or {})
                if (
                    not str(sm.get("default_branch") or "").strip()
                    or not str(sm.get("abbreviated_sha") or "").strip()
                    or sm.get("pr_association_state") is None
                ):
                    dc_fallback_anchor_ids.append(str(row[2]))

        dc_fallback_by_anchor: dict[str, tuple[Any, ...]] = {}
        if dc_fallback_anchor_ids:
            cur.execute(
                """
                SELECT
                    so.id::text,
                    so.provider_object_id,
                    so.pr_association_state,
                    scpa.default_branch_name,
                    scpa.commit_sha,
                    scpa.reachable_at_start,
                    scpa.reachable_at_end,
                    scpa.pr_association_state
                FROM public.source_objects so
                LEFT JOIN LATERAL (
                    SELECT
                        s.default_branch_name,
                        s.commit_sha,
                        s.reachable_at_start,
                        s.reachable_at_end,
                        s.pr_association_state
                    FROM public.sync_commit_pr_associations s
                    WHERE s.workspace_id = so.workspace_id
                      AND s.commit_source_object_id = so.id
                    ORDER BY s.observed_at DESC NULLS LAST
                    LIMIT 1
                ) scpa ON true
                WHERE so.workspace_id = %s::uuid
                  AND so.id = ANY(%s::uuid[])
                """,
                (workspace_id, list(set(dc_fallback_anchor_ids))),
            )
            for fb_row in cur.fetchall():
                dc_fallback_by_anchor[str(fb_row[0])] = fb_row

        # 7. Conditional batched recovery from work_event_versions ONLY for RULE rows whose
        # title is still a placeholder or missing summary_line when primary_meta is absent.
        # Executes 0 SQL queries on normal enriched pages.
        needing_history_ids: list[str] = []
        for row in rows:
            ev_id = str(row[0])
            pa_id = str(row[2]) if row[2] is not None else None
            r_mode = WorkEventAnchorMode(str(row[3]))
            r_title = str(row[6])
            r_meta = dict(row[10] or {})
            r_cb = RecordOrigin(str(row[11]))
            if (
                r_cb is RecordOrigin.RULE
                and r_mode in (WorkEventAnchorMode.PR, WorkEventAnchorMode.DIRECT_COMMIT)
                and (
                    _is_placeholder_title(r_title)
                    or (
                        not r_meta.get("summary_line")
                        and r_meta.get("summary_version") is None
                        and (pa_id is None or not anchor_rev_meta_by_obj.get(pa_id))
                    )
                )
            ):
                needing_history_ids.append(ev_id)

        hist_rule_by_event: dict[str, tuple[str | None, dict[str, Any]]] = {}
        if needing_history_ids:
            cur.execute(
                """
                SELECT event_id::text, title, summary_metadata
                FROM public.work_event_versions
                WHERE workspace_id = %s::uuid
                  AND event_id = ANY(%s::uuid[])
                  AND created_by = 'RULE'
                ORDER BY event_id ASC, version ASC
                """,
                (workspace_id, needing_history_ids),
            )
            for h_eid, h_title, h_meta in cur.fetchall():
                eid_s = str(h_eid)
                ht_s = str(h_title or "")
                hm_d = dict(h_meta or {}) if isinstance(h_meta, dict) else {}
                prev_t, prev_m = hist_rule_by_event.get(eid_s, (None, {}))
                next_t = ht_s if (ht_s and not _is_placeholder_title(ht_s)) else prev_t
                next_m = (
                    hm_d
                    if (hm_d.get("summary_version") is not None or hm_d.get("summary_line"))
                    else prev_m
                )
                if next_t is not None or next_m:
                    hist_rule_by_event[eid_s] = (next_t, next_m)

        results: list[WorkEventSummaryItem] = []
        for row in rows:
            event_id = str(row[0])
            primary_anchor_id = str(row[2]) if row[2] is not None else None
            anchor_mode = WorkEventAnchorMode(str(row[3]))
            status = WorkEventStatus(str(row[4]))
            version = int(row[5])
            title = str(row[6])
            problem = str(row[7]) if row[7] is not None else None
            action_text = str(row[8]) if row[8] is not None else None
            outcome = str(row[9]) if row[9] is not None else None
            summary_metadata = dict(row[10] or {})
            created_by = RecordOrigin(str(row[11]))
            occurred_start_at = row[12]
            occurred_end_at = row[13]
            reviewed_at = row[14]
            updated_at = row[15]
            is_active_top_level = bool(row[16])
            anchor_scope = dict(row[17]) if len(row) > 17 and isinstance(row[17], dict) else None

            evidence_count, context_count = counts_by_event.get(event_id, (0, 0))
            linked_rids = linked_res_by_event.get(event_id, [])
            primary_resource_id = linked_rids[0] if linked_rids else None
            policy_state = _eval_cached_policy(linked_rids)

            direct_commit_badge: DirectCommitSummary | None = None
            if anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
                fb_row = dc_fallback_by_anchor.get(primary_anchor_id) if primary_anchor_id else None
                direct_commit_badge = cls._build_direct_commit_badge_from_fallback(
                    summary_metadata=summary_metadata,
                    occurred_start_at=occurred_start_at,
                    fb_provider_object_id=str(fb_row[1]) if fb_row and fb_row[1] is not None else None,
                    fb_so_pr_assoc_state=str(fb_row[2]) if fb_row and fb_row[2] is not None else None,
                    fb_default_branch=str(fb_row[3]) if fb_row and fb_row[3] is not None else None,
                    fb_commit_sha=str(fb_row[4]) if fb_row and fb_row[4] is not None else None,
                    fb_reachable_start=fb_row[5] if fb_row else None,
                    fb_reachable_end=fb_row[6] if fb_row else None,
                    fb_scpa_pr_assoc_state=str(fb_row[7]) if fb_row and fb_row[7] is not None else None,
                )

            composite_summary: CompositeSummary | None = None
            if anchor_mode is WorkEventAnchorMode.USER_COMPOSITE:
                member_ids = comp_active_members_by_event.get(event_id, [])
                raw_merge_reason = summary_metadata.get("merge_reason")
                raw_regen_status = summary_metadata.get("regeneration_status")
                composite_summary = CompositeSummary(
                    member_count=len(member_ids),
                    merge_reason=str(raw_merge_reason) if raw_merge_reason is not None else None,
                    regeneration_status=str(raw_regen_status) if raw_regen_status is not None else None,
                    member_event_ids=member_ids,
                )

            allowed_actions = compute_allowed_actions(
                anchor_mode=anchor_mode,
                status=status,
                policy_state=policy_state,
                is_active_top_level=is_active_top_level,
                anchor_scope=anchor_scope,
            )

            hist_t, hist_m = hist_rule_by_event.get(event_id, (None, {}))
            effective_title, effective_activity_summary = _resolve_read_time_event_projection(
                anchor_mode=anchor_mode,
                created_by=created_by,
                title=title,
                summary_metadata=summary_metadata,
                primary_pid=anchor_pid_by_obj.get(primary_anchor_id) if primary_anchor_id else None,
                primary_meta=(
                    anchor_rev_meta_by_obj.get(primary_anchor_id, {})
                    if primary_anchor_id
                    else {}
                ),
                commit_subjects=commit_subjects_by_event.get(event_id, []),
                occurred_start_at=occurred_start_at,
                fallback_rule_title=hist_t,
                fallback_rule_meta=hist_m or None,
                matched_commit_count=non_merge_commit_count_by_event.get(event_id),
                merge_commit_count=merge_commit_count_by_event.get(event_id, 0),
                total_commit_members=total_commit_count_by_event.get(event_id, 0),
            )

            results.append(
                WorkEventSummaryItem(
                    event_id=event_id,
                    workspace_id=workspace_id,
                    source_resource_id=primary_resource_id,
                    anchor_mode=anchor_mode,
                    status=status,
                    version=version,
                    etag=format_work_event_etag(version),
                    is_active_top_level=is_active_top_level,
                    title=effective_title,
                    problem=problem,
                    action=action_text,
                    outcome=outcome,
                    created_by=created_by,
                    occurred_start_at=occurred_start_at,
                    occurred_end_at=occurred_end_at,
                    reviewed_at=reviewed_at,
                    updated_at=updated_at,
                    review_flags=_extract_review_flags(summary_metadata),
                    allowed_actions=allowed_actions,
                    evidence_count=evidence_count,
                    context_count=context_count,
                    direct_commit_badge=direct_commit_badge,
                    composite_summary=composite_summary,
                    activity_summary=effective_activity_summary,
                    split_parent_event_id=(
                        str(summary_metadata["parent_event_id"]).strip()
                        if isinstance(summary_metadata.get("parent_event_id"), str)
                        and str(summary_metadata["parent_event_id"]).strip()
                        else None
                    ),
                    policy_state=policy_state,
                )
            )
        return results

    @classmethod
    def _hydrate_summary_item(
        cls,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        row: tuple[Any, ...],
    ) -> WorkEventSummaryItem:
        event_id = str(row[0])
        primary_anchor_id = str(row[2]) if row[2] is not None else None
        anchor_mode = WorkEventAnchorMode(str(row[3]))
        status = WorkEventStatus(str(row[4]))
        version = int(row[5])
        title = str(row[6])
        problem = str(row[7]) if row[7] is not None else None
        action_text = str(row[8]) if row[8] is not None else None
        outcome = str(row[9]) if row[9] is not None else None
        summary_metadata = dict(row[10] or {})
        created_by = RecordOrigin(str(row[11]))
        occurred_start_at = row[12]
        occurred_end_at = row[13]
        reviewed_at = row[14]
        updated_at = row[15]
        is_active_top_level = bool(row[16])
        anchor_scope = dict(row[17]) if len(row) > 17 and isinstance(row[17], dict) else None

        # Evidence count (STRICTLY MUST_LINK + ACTIVE) & Context count (STRICTLY CONTEXT_ONLY + ACTIVE)
        cur.execute(
            """
            SELECT
                COUNT(*) FILTER (WHERE relation_class = 'MUST_LINK')::integer AS evidence_count,
                COUNT(*) FILTER (WHERE relation_class = 'CONTEXT_ONLY')::integer AS context_count
            FROM public.event_memberships
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
              AND status = 'ACTIVE'
            """,
            (workspace_id, event_id),
        )
        cnt_row = cur.fetchone()
        evidence_count = int(cnt_row[0]) if cnt_row is not None else 0
        context_count = int(cnt_row[1]) if cnt_row is not None else 0

        # Resolve linked source_resource_ids & real-time policy/deletion state
        linked_resource_ids = cls._resolve_linked_source_resource_ids(
            cur,
            workspace_id=workspace_id,
            event_id=event_id,
            primary_anchor_source_object_id=primary_anchor_id,
        )
        primary_resource_id = linked_resource_ids[0] if linked_resource_ids else None
        policy_state = cls._evaluate_live_policy_state(
            cur,
            workspace_id=workspace_id,
            resource_ids=linked_resource_ids,
        )

        # DIRECT_COMMIT badge
        direct_commit_badge: DirectCommitSummary | None = None
        if anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
            direct_commit_badge = cls._build_direct_commit_badge(
                cur,
                workspace_id=workspace_id,
                primary_anchor_source_object_id=primary_anchor_id,
                summary_metadata=summary_metadata,
                occurred_start_at=occurred_start_at,
            )

        # USER_COMPOSITE summary
        composite_summary: CompositeSummary | None = None
        if anchor_mode is WorkEventAnchorMode.USER_COMPOSITE:
            cur.execute(
                """
                SELECT member_event_id::text
                FROM public.event_composite_memberships
                WHERE workspace_id = %s::uuid
                  AND composite_event_id = %s::uuid
                  AND status = 'ACTIVE'
                ORDER BY ordinal ASC, member_event_id ASC
                """,
                (workspace_id, event_id),
            )
            member_ids = [str(r[0]) for r in cur.fetchall()]
            raw_merge_reason = summary_metadata.get("merge_reason")
            raw_regen_status = summary_metadata.get("regeneration_status")
            composite_summary = CompositeSummary(
                member_count=len(member_ids),
                merge_reason=str(raw_merge_reason) if raw_merge_reason is not None else None,
                regeneration_status=str(raw_regen_status) if raw_regen_status is not None else None,
                member_event_ids=member_ids,
            )

        allowed_actions = compute_allowed_actions(
            anchor_mode=anchor_mode,
            status=status,
            policy_state=policy_state,
            is_active_top_level=is_active_top_level,
            anchor_scope=anchor_scope,
        )

        return WorkEventSummaryItem(
            event_id=event_id,
            workspace_id=workspace_id,
            source_resource_id=primary_resource_id,
            anchor_mode=anchor_mode,
            status=status,
            version=version,
            etag=format_work_event_etag(version),
            is_active_top_level=is_active_top_level,
            title=title,
            problem=problem,
            action=action_text,
            outcome=outcome,
            created_by=created_by,
            occurred_start_at=occurred_start_at,
            occurred_end_at=occurred_end_at,
            reviewed_at=reviewed_at,
            updated_at=updated_at,
            review_flags=_extract_review_flags(summary_metadata),
            allowed_actions=allowed_actions,
            evidence_count=evidence_count,
            context_count=context_count,
            direct_commit_badge=direct_commit_badge,
            composite_summary=composite_summary,
            activity_summary=extract_activity_summary(summary_metadata),
            split_parent_event_id=(
                str(summary_metadata["parent_event_id"]).strip()
                if isinstance(summary_metadata.get("parent_event_id"), str)
                and str(summary_metadata["parent_event_id"]).strip()
                else None
            ),
            policy_state=policy_state,
        )

    @staticmethod
    def _evaluate_policy_from_map(
        linked_resource_ids: list[str],
        policy_by_rid: dict[str, dict[str, Any]],
    ) -> WorkEventPolicyState:
        if not linked_resource_ids:
            return WorkEventPolicyState.ALLOWED
        policy_blocked = False
        for rid in linked_resource_ids:
            info = policy_by_rid.get(rid)
            if info is None:
                return WorkEventPolicyState.DELETION_PENDING
            if str(info.get("status")) == "DELETED" or bool(info.get("has_deletion_fence")):
                return WorkEventPolicyState.DELETION_PENDING
            if (
                str(info.get("visibility")) != ResourceVisibility.PUBLIC.value
                or str(info.get("status")) in ("PAUSED", "POLICY_REVIEW_REQUIRED")
                or str(info.get("account_status")) != "ACTIVE"
            ):
                policy_blocked = True
        return (
            WorkEventPolicyState.POLICY_BLOCKED
            if policy_blocked
            else WorkEventPolicyState.ALLOWED
        )

    @classmethod
    def _evaluate_live_policy_for_events_batch(
        cls,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_specs: list[tuple[str, str | None, str | None]],
    ) -> dict[str, WorkEventPolicyState]:
        """Resolve linked resources and evaluate live policy/deletion fence for N events in ONE SQL query.

        Each item in ``event_specs`` is ``(event_id, primary_anchor_source_object_id, fallback_meta_resource_id)``.
        """
        if not event_specs:
            return {}
        event_ids = [spec[0] for spec in event_specs]
        anchor_ids = [spec[1] for spec in event_specs if spec[1] is not None]
        meta_rids = [spec[2] for spec in event_specs if spec[2] is not None]

        cur.execute(
            """
            WITH ev_links AS (
                SELECT we.id::text AS event_id, so.source_resource_id::text AS resource_id
                FROM public.work_events we
                INNER JOIN public.source_objects so
                    ON so.workspace_id = we.workspace_id
                   AND so.id = we.primary_anchor_source_object_id
                WHERE we.workspace_id = %s::uuid
                  AND we.id = ANY(%s::uuid[])
                  AND we.primary_anchor_source_object_id IS NOT NULL
                UNION
                SELECT em.event_id::text AS event_id, so.source_resource_id::text AS resource_id
                FROM public.event_memberships em
                INNER JOIN public.source_objects so
                    ON so.workspace_id = em.workspace_id
                   AND so.id = em.source_object_id
                WHERE em.workspace_id = %s::uuid
                  AND em.event_id = ANY(%s::uuid[])
                  AND em.status = 'ACTIVE'
                  AND em.relation_class = 'MUST_LINK'
                UNION
                SELECT ecm.composite_event_id::text AS event_id, so.source_resource_id::text AS resource_id
                FROM public.event_composite_memberships ecm
                INNER JOIN public.work_events m_we
                    ON m_we.workspace_id = ecm.workspace_id
                   AND m_we.id = ecm.member_event_id
                INNER JOIN public.source_objects so
                    ON so.workspace_id = m_we.workspace_id
                   AND so.id = m_we.primary_anchor_source_object_id
                WHERE ecm.workspace_id = %s::uuid
                  AND ecm.composite_event_id = ANY(%s::uuid[])
            ),
            all_rids AS (
                SELECT DISTINCT resource_id::uuid AS rid
                FROM ev_links
                WHERE resource_id IS NOT NULL
                UNION
                SELECT unnest(%s::uuid[]) AS rid
            )
            SELECT
                COALESCE(
                    (
                        SELECT jsonb_agg(jsonb_build_object('event_id', l.event_id, 'resource_id', l.resource_id))
                        FROM ev_links l
                        WHERE l.resource_id IS NOT NULL
                    ),
                    '[]'::jsonb
                ) AS links_json,
                COALESCE(
                    (
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'id', sr.id::text,
                                'visibility', sr.visibility,
                                'status', sr.status,
                                'account_status', sa.status,
                                'has_deletion_fence', EXISTS (
                                    SELECT 1
                                    FROM public.deletion_jobs dj
                                    WHERE dj.workspace_id = sr.workspace_id
                                      AND dj.source_resource_id = sr.id
                                      AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                                )
                            )
                        )
                        FROM all_rids ar
                        INNER JOIN public.source_resources sr
                            ON sr.workspace_id = %s::uuid
                           AND sr.id = ar.rid
                        INNER JOIN public.source_accounts sa
                            ON sa.workspace_id = sr.workspace_id
                           AND sa.id = sr.source_account_id
                    ),
                    '[]'::jsonb
                ) AS policy_rows_json
            """,
            (
                workspace_id,
                event_ids,
                workspace_id,
                event_ids,
                workspace_id,
                event_ids,
                meta_rids,
                workspace_id,
            ),
        )
        del anchor_ids
        row = cur.fetchone()
        assert row is not None
        links_by_ev: dict[str, list[str]] = {}
        for link in (row[0] or []):
            eid = str(link["event_id"])
            rid = str(link["resource_id"])
            bucket = links_by_ev.setdefault(eid, [])
            if rid not in bucket:
                bucket.append(rid)

        policy_by_rid: dict[str, dict[str, Any]] = {
            str(pr["id"]): pr for pr in (row[1] or []) if pr.get("id") is not None
        }

        result: dict[str, WorkEventPolicyState] = {}
        for eid, _anchor_id, meta_rid in event_specs:
            rids = links_by_ev.get(eid, [])
            if not rids and meta_rid is not None:
                rids = [meta_rid]
            result[eid] = cls._evaluate_policy_from_map(rids, policy_by_rid)
        return result

    @staticmethod
    def _build_direct_commit_badge_from_fallback(
        *,
        summary_metadata: dict[str, Any],
        occurred_start_at: datetime | None,
        fb_provider_object_id: str | None = None,
        fb_so_pr_assoc_state: str | None = None,
        fb_default_branch: str | None = None,
        fb_commit_sha: str | None = None,
        fb_reachable_start: Any = None,
        fb_reachable_end: Any = None,
        fb_scpa_pr_assoc_state: str | None = None,
    ) -> DirectCommitSummary:
        default_branch = str(summary_metadata.get("default_branch") or "").strip()
        abbreviated_sha = str(summary_metadata.get("abbreviated_sha") or "").strip()
        commit_sha = str(summary_metadata.get("commit_sha") or "").strip()
        committed_at = _parse_iso_datetime(summary_metadata.get("committed_at")) or occurred_start_at
        reachable = summary_metadata.get("default_branch_reachable")
        raw_assoc_state = summary_metadata.get("pr_association_state")
        requires_conf = summary_metadata.get("requires_user_confirmation")

        if not default_branch and fb_default_branch:
            default_branch = fb_default_branch.strip()
        if not commit_sha and (fb_commit_sha or fb_provider_object_id):
            commit_sha = str(fb_commit_sha or fb_provider_object_id or "").strip().lower()
        if not abbreviated_sha and commit_sha:
            abbreviated_sha = commit_sha[:12]
        if raw_assoc_state is None:
            raw_assoc_state = fb_scpa_pr_assoc_state or fb_so_pr_assoc_state
        if reachable is None and fb_reachable_start is not None and fb_reachable_end is not None:
            reachable = bool(fb_reachable_start) and bool(fb_reachable_end)

        if not abbreviated_sha:
            abbreviated_sha = commit_sha[:12] if commit_sha else "0000000"
        if len(abbreviated_sha) < 7:
            abbreviated_sha = abbreviated_sha.ljust(7, "0")
        if not default_branch:
            default_branch = "unknown"

        assoc_state = (
            PrAssociationState(str(raw_assoc_state))
            if raw_assoc_state in PrAssociationState._value2member_map_
            else PrAssociationState.NO_MATCH_OBSERVED
        )
        return DirectCommitSummary(
            default_branch=default_branch,
            abbreviated_sha=abbreviated_sha,
            committed_at=committed_at,
            default_branch_reachable=True if reachable is None else bool(reachable),
            pr_association_state=assoc_state,
            requires_user_confirmation=True if requires_conf is None else bool(requires_conf),
        )

    @staticmethod
    def _resolve_linked_source_resource_ids(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        primary_anchor_source_object_id: str | None,
    ) -> list[str]:
        resource_ids: list[str] = []

        if primary_anchor_source_object_id is not None:
            cur.execute(
                """
                SELECT source_resource_id::text
                FROM public.source_objects
                WHERE workspace_id = %s::uuid
                  AND id = %s::uuid
                """,
                (workspace_id, primary_anchor_source_object_id),
            )
            row = cur.fetchone()
            if row is not None and row[0] is not None:
                resource_ids.append(str(row[0]))

        cur.execute(
            """
            SELECT DISTINCT so.source_resource_id::text
            FROM public.event_memberships em
            INNER JOIN public.source_objects so
                ON so.workspace_id = em.workspace_id
               AND so.id = em.source_object_id
            WHERE em.workspace_id = %s::uuid
              AND em.event_id = %s::uuid
              AND em.status = 'ACTIVE'
              AND em.relation_class = 'MUST_LINK'
            ORDER BY so.source_resource_id::text ASC
            """,
            (workspace_id, event_id),
        )
        for (rid,) in cur.fetchall():
            rid_str = str(rid)
            if rid_str not in resource_ids:
                resource_ids.append(rid_str)

        # For USER_COMPOSITE (or any event with composite members), inspect member events' resources
        cur.execute(
            """
            SELECT DISTINCT so.source_resource_id::text
            FROM public.event_composite_memberships ecm
            INNER JOIN public.work_events m_we
                ON m_we.workspace_id = ecm.workspace_id
               AND m_we.id = ecm.member_event_id
            INNER JOIN public.source_objects so
                ON so.workspace_id = m_we.workspace_id
               AND so.id = m_we.primary_anchor_source_object_id
            WHERE ecm.workspace_id = %s::uuid
              AND ecm.composite_event_id = %s::uuid
            ORDER BY so.source_resource_id::text ASC
            """,
            (workspace_id, event_id),
        )
        for (rid,) in cur.fetchall():
            rid_str = str(rid)
            if rid_str not in resource_ids:
                resource_ids.append(rid_str)

        return resource_ids

    @staticmethod
    def _evaluate_live_policy_state(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        resource_ids: list[str],
    ) -> WorkEventPolicyState:
        if not resource_ids:
            return WorkEventPolicyState.ALLOWED

        cur.execute(
            """
            SELECT
                sr.id::text,
                sr.visibility,
                sr.status,
                sa.status AS account_status,
                EXISTS (
                    SELECT 1
                    FROM public.deletion_jobs dj
                    WHERE dj.workspace_id = sr.workspace_id
                      AND dj.source_resource_id = sr.id
                      AND dj.status IN ('PENDING', 'RUNNING', 'PARTIAL', 'SUCCEEDED')
                ) AS has_deletion_fence
            FROM public.source_resources sr
            INNER JOIN public.source_accounts sa
                ON sa.workspace_id = sr.workspace_id
               AND sa.id = sr.source_account_id
            WHERE sr.workspace_id = %s::uuid
              AND sr.id = ANY(%s::uuid[])
            """,
            (workspace_id, resource_ids),
        )
        rows = cur.fetchall()
        if len(rows) < len(resource_ids):
            # Missing resource row implies deleted/purged
            return WorkEventPolicyState.DELETION_PENDING

        policy_blocked = False
        for _, visibility, res_status, acct_status, has_fence in rows:
            if str(res_status) == "DELETED" or bool(has_fence):
                return WorkEventPolicyState.DELETION_PENDING
            if (
                str(visibility) != ResourceVisibility.PUBLIC.value
                or str(res_status) in ("PAUSED", "POLICY_REVIEW_REQUIRED")
                or str(acct_status) != "ACTIVE"
            ):
                policy_blocked = True

        return (
            WorkEventPolicyState.POLICY_BLOCKED
            if policy_blocked
            else WorkEventPolicyState.ALLOWED
        )

    @staticmethod
    def _build_direct_commit_badge(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        primary_anchor_source_object_id: str | None,
        summary_metadata: dict[str, Any],
        occurred_start_at: datetime | None,
    ) -> DirectCommitSummary:
        default_branch = str(summary_metadata.get("default_branch") or "").strip()
        abbreviated_sha = str(summary_metadata.get("abbreviated_sha") or "").strip()
        commit_sha = str(summary_metadata.get("commit_sha") or "").strip()
        committed_at = _parse_iso_datetime(summary_metadata.get("committed_at")) or occurred_start_at
        reachable = summary_metadata.get("default_branch_reachable")
        raw_assoc_state = summary_metadata.get("pr_association_state")
        requires_conf = summary_metadata.get("requires_user_confirmation")

        # Fall back to persisted source_objects / sync_commit_pr_associations if any field missing
        if primary_anchor_source_object_id is not None and (
            not default_branch or not abbreviated_sha or raw_assoc_state is None
        ):
            cur.execute(
                """
                SELECT
                    so.provider_object_id,
                    so.pr_association_state,
                    scpa.default_branch_name,
                    scpa.commit_sha,
                    scpa.reachable_at_start,
                    scpa.reachable_at_end,
                    scpa.pr_association_state
                FROM public.source_objects so
                LEFT JOIN public.sync_commit_pr_associations scpa
                    ON scpa.workspace_id = so.workspace_id
                   AND scpa.commit_source_object_id = so.id
                WHERE so.workspace_id = %s::uuid
                  AND so.id = %s::uuid
                ORDER BY scpa.observed_at DESC NULLS LAST
                LIMIT 1
                """,
                (workspace_id, primary_anchor_source_object_id),
            )
            fb_row = cur.fetchone()
            if fb_row is not None:
                if not default_branch and fb_row[2]:
                    default_branch = str(fb_row[2]).strip()
                if not commit_sha:
                    commit_sha = str(fb_row[3] or fb_row[0] or "").strip().lower()
                if not abbreviated_sha and commit_sha:
                    abbreviated_sha = commit_sha[:12]
                if raw_assoc_state is None:
                    raw_assoc_state = fb_row[6] or fb_row[1]
                if reachable is None and fb_row[4] is not None and fb_row[5] is not None:
                    reachable = bool(fb_row[4]) and bool(fb_row[5])

        if not abbreviated_sha:
            abbreviated_sha = (commit_sha[:12] if commit_sha else "0000000")
        if len(abbreviated_sha) < 7:
            abbreviated_sha = abbreviated_sha.ljust(7, "0")
        if not default_branch:
            default_branch = "unknown"

        assoc_state = (
            PrAssociationState(str(raw_assoc_state))
            if raw_assoc_state in PrAssociationState._value2member_map_
            else PrAssociationState.NO_MATCH_OBSERVED
        )
        return DirectCommitSummary(
            default_branch=default_branch,
            abbreviated_sha=abbreviated_sha,
            committed_at=committed_at,
            default_branch_reachable=True if reachable is None else bool(reachable),
            pr_association_state=assoc_state,
            requires_user_confirmation=True if requires_conf is None else bool(requires_conf),
        )

    @staticmethod
    def _load_composite_details(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        anchor_mode: WorkEventAnchorMode,
        event_version: int,
        summary_metadata: dict[str, Any],
    ) -> CompositeDetail | None:
        if anchor_mode is WorkEventAnchorMode.USER_COMPOSITE:
            cur.execute(
                """
                SELECT
                    ecm.member_event_id::text,
                    ecm.member_event_version,
                    ecm.ordinal,
                    ecm.status,
                    wev.title,
                    wev.anchor_mode,
                    wev.status AS status_at_version,
                    wev.occurred_start_at,
                    wev.occurred_end_at,
                    wev.membership_snapshot,
                    we.status AS current_status,
                    we.title AS current_title,
                    we.anchor_mode AS current_anchor_mode
                FROM public.event_composite_memberships ecm
                LEFT JOIN public.work_event_versions wev
                    ON wev.workspace_id = ecm.workspace_id
                   AND wev.event_id = ecm.member_event_id
                   AND wev.version = ecm.member_event_version
                LEFT JOIN public.work_events we
                    ON we.workspace_id = ecm.workspace_id
                   AND we.id = ecm.member_event_id
                WHERE ecm.workspace_id = %s::uuid
                  AND ecm.composite_event_id = %s::uuid
                  AND ecm.composite_event_version = (
                      SELECT COALESCE(MAX(ecm2.composite_event_version), %s)
                      FROM public.event_composite_memberships ecm2
                      WHERE ecm2.workspace_id = %s::uuid
                        AND ecm2.composite_event_id = %s::uuid
                  )
                ORDER BY ecm.ordinal ASC, ecm.member_event_id ASC
                """,
                (workspace_id, event_id, event_version, workspace_id, event_id),
            )
            member_rows = cur.fetchall()
            members: list[CompositeMemberSnapshotItem] = []
            for r in member_rows:
                snap_available = r[4] is not None
                snap_dict = dict(r[9] or {}) if snap_available else {}
                must_ids = snap_dict.get("must_link_source_object_ids")
                ev_cnt = len(must_ids) if isinstance(must_ids, list) else 0
                members.append(
                    CompositeMemberSnapshotItem(
                        member_event_id=str(r[0]),
                        member_event_version=int(r[1]),
                        ordinal=int(r[2]),
                        membership_status=CompositeMembershipStatus(str(r[3])),
                        title=str(r[4]) if r[4] is not None else (str(r[11]) if r[11] is not None else None),
                        anchor_mode=(
                            WorkEventAnchorMode(str(r[5]))
                            if r[5] is not None
                            else (WorkEventAnchorMode(str(r[12])) if r[12] is not None else None)
                        ),
                        status_at_version=WorkEventStatus(str(r[6])) if r[6] is not None else None,
                        current_status=WorkEventStatus(str(r[10])) if r[10] is not None else None,
                        occurred_start_at=r[7],
                        occurred_end_at=r[8],
                        evidence_count=ev_cnt,
                        snapshot_available=snap_available,
                    )
                )
            active_count = sum(
                1 for m in members if m.membership_status is CompositeMembershipStatus.ACTIVE
            )
            raw_merge_reason = summary_metadata.get("merge_reason")
            raw_regen_status = summary_metadata.get("regeneration_status")
            return CompositeDetail(
                member_count=active_count,
                merge_reason=str(raw_merge_reason) if raw_merge_reason is not None else None,
                regeneration_status=str(raw_regen_status) if raw_regen_status is not None else None,
                superseded_by_composite_id=None,
                members=members,
            )

        # For a non-composite event that is currently superseded by an active USER_COMPOSITE,
        # expose the superseding composite ID for traceability (EV-010 / EV-011).
        cur.execute(
            """
            SELECT composite_event_id::text
            FROM public.event_composite_memberships
            WHERE workspace_id = %s::uuid
              AND member_event_id = %s::uuid
              AND status = 'ACTIVE'
            ORDER BY created_at DESC, id DESC
            LIMIT 1
            """,
            (workspace_id, event_id),
        )
        sup_row = cur.fetchone()
        if sup_row is not None:
            return CompositeDetail(
                member_count=0,
                merge_reason=None,
                regeneration_status=None,
                superseded_by_composite_id=str(sup_row[0]),
                members=[],
            )
        return None

    @staticmethod
    def _load_downstream_impact(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        event_status: WorkEventStatus,
        policy_state: WorkEventPolicyState,
    ) -> DownstreamImpactSummary:
        cur.execute(
            """
            SELECT
                COUNT(*) FILTER (WHERE status <> 'REJECTED')::integer,
                COUNT(*) FILTER (WHERE status = 'STALE')::integer
            FROM public.facts
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
            """,
            (workspace_id, event_id),
        )
        f_row = cur.fetchone()
        fact_count = int(f_row[0]) if f_row is not None else 0
        stale_fact_count = int(f_row[1]) if f_row is not None else 0

        cur.execute(
            """
            SELECT
                COUNT(*) FILTER (WHERE status NOT IN ('REJECTED', 'SUPERSEDED'))::integer,
                COUNT(*) FILTER (WHERE status = 'STALE')::integer
            FROM public.claims
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
            """,
            (workspace_id, event_id),
        )
        c_row = cur.fetchone()
        claim_count = int(c_row[0]) if c_row is not None else 0
        stale_claim_count = int(c_row[1]) if c_row is not None else 0

        if policy_state is WorkEventPolicyState.DELETION_PENDING:
            processing_status = "DELETION_PENDING"
        elif policy_state is WorkEventPolicyState.POLICY_BLOCKED:
            processing_status = "POLICY_BLOCKED"
        elif (
            event_status is WorkEventStatus.STALE
            or stale_fact_count > 0
            or stale_claim_count > 0
        ):
            processing_status = "STALE_REGENERATION_REQUIRED"
        elif fact_count > 0 or claim_count > 0:
            processing_status = "READY"
        else:
            processing_status = "NOT_STARTED"

        export_count = 0
        if claim_count > 0:
            cur.execute("SELECT to_regclass('public.exports') IS NOT NULL")
            has_exp_tbl = cur.fetchone()
            if has_exp_tbl and bool(has_exp_tbl[0]):
                cur.execute(
                    """
                    SELECT COUNT(DISTINCT e.id)::integer
                    FROM public.exports e
                    JOIN public.export_claims ec
                      ON ec.workspace_id = e.workspace_id
                     AND ec.export_id = e.id
                    JOIN public.claims c
                      ON c.workspace_id = ec.workspace_id
                     AND c.id = ec.claim_id
                    WHERE e.workspace_id = %s::uuid
                      AND e.status IN ('PENDING', 'READY')
                      AND c.event_id = %s::uuid
                    """,
                    (workspace_id, event_id),
                )
                exp_row = cur.fetchone()
                export_count = int(exp_row[0]) if exp_row is not None else 0

        return DownstreamImpactSummary(
            fact_count=fact_count,
            claim_count=claim_count,
            export_count=export_count,
            stale_fact_count=stale_fact_count,
            stale_claim_count=stale_claim_count,
            processing_status=processing_status,
        )


__all__ = [
    "ConnectionFactory",
    "PostgresWorkEventsReadService",
]
