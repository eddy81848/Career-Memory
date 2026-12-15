"""Idempotent GitHub summary metadata & title backfill enricher for existing IMPORT_READY runs.

Targets ``work_events`` belonging to ``SUCCESS`` + ``import_ready = true`` runs whose
``summary_metadata->>'summary_version'`` is missing/outdated or whose title is still a
placeholder (``PR #<n>`` / ``Direct commit <sha> on <branch>``).

Core safety invariants:
- Never holds a PostgreSQL transaction/connection open while performing GitHub HTTP I/O.
- Strictly enforces Plan C (zero raw text bodies/diffs/patches persisted) and secret masking.
- Never overwrites user-edited titles (any non-placeholder title) or user decisions
  (``CONFIRMED``, ``REJECTED``, ``SUPERSEDED``, ``version > 1``, ``created_by = 'USER'``,
  ``PR_SEGMENT``, ``USER_COMPOSITE``).
- Bounded by per-pass event cap, GitHub request budget, monotonic deadline, and shutdown flag.
- Gracefully degrades on rate-limits (429/403) or single-item fetch errors without failing recover.
- Re-running produces identical state with zero redundant writes or GitHub requests.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import psycopg

logger = logging.getLogger(__name__)

from career_memory_api.event_candidates.flags import ReviewFlagInputs, evaluate_review_flags
from career_memory_api.event_candidates.models import ReviewFlagCode
from career_memory_api.event_candidates.postgres_builder import (
    _abbreviate_sha,
    _as_str_list,
    _is_placeholder_title,
    _optional_int,
    _parse_iso_ts,
)
from career_memory_api.event_candidates.summary_builder import (
    SUMMARY_METADATA_VERSION,
    build_direct_commit_summary_metadata,
    build_pr_summary_metadata,
    is_merge_pr_commit_subject,
    is_redundant_pr_merge_commit,
    normalize_commit_sha_for_match,
)
from career_memory_api.github_provider.import_client import HttpGitHubImportClient
from career_memory_api.github_provider.models import (
    GitHubErrorCode,
    GitHubProviderError,
    sanitize_single_line_title,
)
from career_memory_api.jobs.postgres_runtime import (
    bind_worker_workspace_context,
    is_deletion_fence_active,
)
from career_memory_api.schema_contracts.enums import (
    PrAssociationState,
    RecordOrigin,
    ResourceVisibility,
    WorkEventAnchorMode,
    WorkEventStatus,
)
from career_memory_api.schema_contracts.metadata_guard import (
    assert_no_forbidden_raw_keys,
    assert_no_forbidden_secret_keys,
)

ConnectionFactory = Callable[[], AbstractContextManager[psycopg.Connection]]

DEFAULT_MAX_EVENTS_PER_RECOVER_PASS = 50
DEFAULT_MAX_GITHUB_REQUESTS_PER_RECOVER_PASS = 100


def _normalize_uuid(value: str, field_name: str) -> str:
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError, AttributeError) as exc:
        raise ValueError(f"{field_name} must be a valid UUID.") from exc


@dataclass(frozen=True, slots=True)
class SummaryBackfillResult:
    """Structured telemetry returned by one bounded ``enrich_workspace_events`` pass."""

    workspace_id: str
    events_scanned: int = 0
    events_updated: int = 0
    events_skipped: int = 0
    github_requests_used: int = 0
    rate_limited: bool = False
    deadline_reached: bool = False


@dataclass(frozen=True, slots=True)
class _CandidateRow:
    event_id: str
    anchor_mode: WorkEventAnchorMode
    current_title: str
    current_summary_meta: dict[str, Any]
    source_object_id: str
    provider_object_id: str
    source_resource_id: str
    provider_resource_id: str
    token_secret_ref: str
    default_branch: str
    rev_metadata: dict[str, Any]
    rev_provider_updated_at: datetime | None
    commit_timestamps: tuple[datetime, ...]
    matched_commit_count: int
    linked_issue_count: int
    unit_file_paths: tuple[str, ...]
    commit_subjects: tuple[str, ...] = ()
    merge_commit_count: int = 0


class EventSummaryBackfillEnricher:
    """Idempotent metadata/title enricher for legacy IMPORT_READY work_events."""

    def __init__(
        self,
        *,
        worker_connection_factory: ConnectionFactory,
        github_client: HttpGitHubImportClient,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._worker_connection_factory = worker_connection_factory
        self._github_client = github_client
        self._clock = clock or (lambda: datetime.now(UTC))

    def enrich_workspace_events(
        self,
        *,
        workspace_id: str,
        max_events: int = DEFAULT_MAX_EVENTS_PER_RECOVER_PASS,
        max_github_requests: int = DEFAULT_MAX_GITHUB_REQUESTS_PER_RECOVER_PASS,
        deadline_monotonic: float | None = None,
        shutdown_event: threading.Event | None = None,
    ) -> SummaryBackfillResult:
        """Enrich legacy candidate work_events in ``workspace_id`` within strict time/request caps."""
        ws_uuid = _normalize_uuid(workspace_id, "workspace_id")
        event_cap = max(1, int(max_events))
        req_cap = max(0, int(max_github_requests))

        if shutdown_event is not None and shutdown_event.is_set():
            return SummaryBackfillResult(workspace_id=ws_uuid)
        if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
            return SummaryBackfillResult(workspace_id=ws_uuid, deadline_reached=True)

        # Phase 1: Short DB read transaction (ZERO HTTP I/O while connected)
        candidates = self._load_candidates_needing_enrichment(
            ws_uuid=ws_uuid,
            limit=event_cap,
        )
        if not candidates:
            return SummaryBackfillResult(workspace_id=ws_uuid)

        events_scanned = 0
        events_updated = 0
        events_skipped = 0
        requests_used = 0
        rate_limited = False
        deadline_reached = False
        last_error_code: str | None = None

        # Reserve time for batched DB commit so HTTP enrichment never starves persistence.
        http_deadline: float | None = None
        if deadline_monotonic is not None:
            remaining_total = deadline_monotonic - time.monotonic()
            reserve = min(5.0, max(1.0, remaining_total * 0.2))
            http_deadline = deadline_monotonic - reserve

        # Track stale ephemeral OAuth tokens per (provider_resource_id, token_secret_ref):
        # if a public-repo request gets HTTP 401 AUTH_REVOKED, fall back to anonymous public GET.
        fallback_anonymous_refs: set[tuple[str, str]] = set()

        def _effective_token_ref(provider_resource_id: str, raw_ref: str) -> str | None:
            if not raw_ref or (provider_resource_id, raw_ref) in fallback_anonymous_refs:
                return None
            return raw_ref

        def _call_github_with_public_fallback(
            provider_resource_id: str,
            raw_ref: str,
            fn: Callable[[str | None], Any],
        ) -> Any:
            nonlocal requests_used, rate_limited, last_error_code
            tok_ref = _effective_token_ref(provider_resource_id, raw_ref)
            requests_used += 1
            try:
                return fn(tok_ref)
            except GitHubProviderError as exc:
                last_error_code = exc.code.value
                if tok_ref is not None and exc.code is GitHubErrorCode.AUTH_REVOKED:
                    fallback_anonymous_refs.add((provider_resource_id, raw_ref))
                    if requests_used < req_cap:
                        requests_used += 1
                        try:
                            return fn(None)
                        except GitHubProviderError as retry_exc:
                            last_error_code = retry_exc.code.value
                            if retry_exc.code is GitHubErrorCode.RATE_LIMITED:
                                rate_limited = True
                            raise
                if exc.code is GitHubErrorCode.RATE_LIMITED:
                    rate_limited = True
                raise

        # Phase 2A: Batch pre-fetch up to 100 PRs per repository in 1 HTTP request ONLY for repos
        # that actually have a PR candidate still missing a real title or basic PR URL/state.
        batch_pr_meta_by_repo: dict[str, dict[int, dict[str, Any]]] = {}
        seen_pr_repos: set[str] = set()
        if hasattr(self._github_client, "fetch_pull_requests_metadata_batch_by_resource"):
            repos_needing_batch: set[str] = set()
            for cand in candidates:
                if cand.anchor_mode is not WorkEventAnchorMode.PR:
                    continue
                if (
                    _is_placeholder_title(cand.current_title)
                    or not (
                        cand.rev_metadata.get("html_url")
                        or cand.current_summary_meta.get("html_url")
                    )
                    or not (
                        cand.rev_metadata.get("merged_at")
                        or cand.rev_metadata.get("state")
                        or cand.current_summary_meta.get("pr_state")
                    )
                ):
                    repos_needing_batch.add(cand.provider_resource_id)

            for cand in candidates:
                if cand.anchor_mode is not WorkEventAnchorMode.PR:
                    continue
                if cand.provider_resource_id not in repos_needing_batch:
                    continue
                if cand.provider_resource_id in seen_pr_repos:
                    continue
                seen_pr_repos.add(cand.provider_resource_id)
                if shutdown_event is not None and shutdown_event.is_set():
                    break
                if http_deadline is not None and time.monotonic() >= http_deadline:
                    deadline_reached = True
                    break
                if rate_limited or requests_used >= req_cap:
                    break
                try:
                    batch_map = _call_github_with_public_fallback(
                        cand.provider_resource_id,
                        cand.token_secret_ref,
                        lambda ref, rid=cand.provider_resource_id: (
                            self._github_client.fetch_pull_requests_metadata_batch_by_resource(
                                provider_resource_id=rid,
                                page=1,
                                per_page=100,
                                token_secret_ref=ref,
                            )
                        ),
                    )
                    if isinstance(batch_map, dict):
                        batch_pr_meta_by_repo[cand.provider_resource_id] = batch_map
                except Exception:  # noqa: BLE001
                    pass

        pending_updates_by_resource: dict[str, list[tuple[str, str, dict[str, Any]]]] = {}

        # Phase 2B: Per-event metadata assembly + bounded optional per-PR stats/files/commits fetches
        for cand in candidates:
            if shutdown_event is not None and shutdown_event.is_set():
                break

            events_scanned += 1
            merged_source_meta = dict(cand.rev_metadata)
            # Reuse previously enriched C1 metadata already stored on work_events so targeted
            # top-up passes (e.g. missing top_paths / commit_subjects) skip redundant primary fetches.
            for src_key, dst_key in (
                ("pr_state", "state"),
                ("opened_at", "created_at"),
                ("merged_at", "merged_at"),
                ("work_commit_count", "commit_count"),
                ("changed_files", "changed_files_count"),
                ("changed_files_count", "changed_files_count"),
                ("additions", "additions"),
                ("deletions", "deletions"),
                ("top_paths", "top_paths"),
                ("file_extensions", "file_extensions"),
                ("labels", "labels"),
                ("author_login", "author_login"),
                ("html_url", "html_url"),
                ("base_ref", "base_ref"),
                ("head_ref", "head_ref"),
                ("head_sha", "head_sha"),
                ("merge_commit_sha", "merge_commit_sha"),
                ("committed_at", "committed_at"),
            ):
                if merged_source_meta.get(dst_key) is None:
                    existing_val = cand.current_summary_meta.get(src_key)
                    if existing_val is not None:
                        merged_source_meta[dst_key] = existing_val
            if (
                merged_source_meta.get("commit_count") is None
                and cand.current_summary_meta.get("merge_commit_count") is None
                and cand.current_summary_meta.get("commit_count") is not None
            ):
                merged_source_meta["commit_count"] = cand.current_summary_meta["commit_count"]

            remote_fetch_needed = False
            remote_primary_failed = False
            primary_deferred_by_budget = False
            files_deferred_by_budget = False
            commits_deferred_by_budget = False

            def _can_call_http() -> bool:
                nonlocal deadline_reached
                if http_deadline is not None and time.monotonic() >= http_deadline:
                    deadline_reached = True
                    return False
                return (
                    not rate_limited
                    and requests_used < req_cap
                    and (shutdown_event is None or not shutdown_event.is_set())
                )

            if cand.anchor_mode is WorkEventAnchorMode.PR:
                pr_num = (
                    _optional_int(merged_source_meta.get("provider_number"))
                    or _optional_int(cand.current_summary_meta.get("pr_number"))
                    or _optional_int(cand.provider_object_id)
                )
                batch_hit: dict[str, Any] | None = None
                if pr_num is not None:
                    batch_hit = batch_pr_meta_by_repo.get(cand.provider_resource_id, {}).get(pr_num)
                    if batch_hit:
                        for bk, bv in batch_hit.items():
                            if bv is not None and merged_source_meta.get(bk) is None:
                                merged_source_meta[bk] = bv
                            elif bk == "title" and bv is not None:
                                merged_source_meta[bk] = bv

                has_real_title = (
                    sanitize_single_line_title(merged_source_meta.get("title")) is not None
                    or not _is_placeholder_title(cand.current_title)
                )
                needs_stats = any(
                    merged_source_meta.get(k) is None
                    for k in ("changed_files_count", "additions", "deletions", "commit_count")
                )
                if pr_num is not None and pr_num >= 1 and (not has_real_title or needs_stats):
                    remote_fetch_needed = True
                    if _can_call_http():
                        try:
                            remote_meta = _call_github_with_public_fallback(
                                cand.provider_resource_id,
                                cand.token_secret_ref,
                                lambda ref, rid=cand.provider_resource_id, num=pr_num: (
                                    self._github_client.fetch_pull_request_metadata_by_resource(
                                        provider_resource_id=rid,
                                        pr_number=num,
                                        token_secret_ref=ref,
                                    )
                                ),
                            )
                            merged_source_meta.update(remote_meta)
                        except GitHubProviderError as exc:
                            remote_primary_failed = True
                            if exc.code is GitHubErrorCode.RATE_LIMITED:
                                primary_deferred_by_budget = True
                        except Exception:  # noqa: BLE001
                            remote_primary_failed = True
                    else:
                        remote_primary_failed = True
                        primary_deferred_by_budget = True

                # Optional PR files aggregation for top_paths & file_extensions
                known_changed_files = _optional_int(merged_source_meta.get("changed_files_count"))
                needs_files = (
                    pr_num is not None
                    and pr_num >= 1
                    and not merged_source_meta.get("top_paths")
                    and not cand.unit_file_paths
                    and known_changed_files != 0
                )
                if needs_files:
                    if _can_call_http():
                        try:
                            top_paths, file_extensions = _call_github_with_public_fallback(
                                cand.provider_resource_id,
                                cand.token_secret_ref,
                                lambda ref, rid=cand.provider_resource_id, num=pr_num: (
                                    self._github_client.fetch_pull_request_files_summary_by_resource(
                                        provider_resource_id=rid,
                                        pr_number=num,
                                        token_secret_ref=ref,
                                    )
                                ),
                            )
                            if top_paths:
                                merged_source_meta["top_paths"] = top_paths
                            if file_extensions:
                                merged_source_meta["file_extensions"] = file_extensions
                        except GitHubProviderError as exc:
                            if exc.code is GitHubErrorCode.RATE_LIMITED:
                                files_deferred_by_budget = True
                        except Exception:  # noqa: BLE001
                            pass
                    else:
                        files_deferred_by_budget = True

                resolved_commit_subjects: list[str] = [
                    s for s in cand.commit_subjects if not is_merge_pr_commit_subject(s)
                ]
                if not resolved_commit_subjects:
                    raw_existing_subjects = cand.current_summary_meta.get("commit_subjects")
                    if isinstance(raw_existing_subjects, list):
                        resolved_commit_subjects = [
                            s
                            for s in (sanitize_single_line_title(x) for x in raw_existing_subjects)
                            if s and not is_merge_pr_commit_subject(s)
                        ][:5]
                known_commit_count = _optional_int(merged_source_meta.get("commit_count"))
                needs_commits = (
                    not resolved_commit_subjects
                    and pr_num is not None
                    and pr_num >= 1
                    and known_commit_count != 0
                    and hasattr(
                        self._github_client, "fetch_pull_request_commits_subjects_by_resource"
                    )
                )
                if needs_commits:
                    if _can_call_http():
                        try:
                            fetched_subjects = _call_github_with_public_fallback(
                                cand.provider_resource_id,
                                cand.token_secret_ref,
                                lambda ref, rid=cand.provider_resource_id, num=pr_num: (
                                    self._github_client.fetch_pull_request_commits_subjects_by_resource(
                                        provider_resource_id=rid,
                                        pr_number=num,
                                        token_secret_ref=ref,
                                    )
                                ),
                            )
                            if isinstance(fetched_subjects, list):
                                resolved_commit_subjects = [
                                    s
                                    for s in (
                                        sanitize_single_line_title(x) for x in fetched_subjects
                                    )
                                    if s and not is_merge_pr_commit_subject(s)
                                ][:5]
                        except GitHubProviderError as exc:
                            if exc.code is GitHubErrorCode.RATE_LIMITED:
                                commits_deferred_by_budget = True
                        except Exception:  # noqa: BLE001
                            pass
                    else:
                        commits_deferred_by_budget = True

                desired_real_title = sanitize_single_line_title(merged_source_meta.get("title"))
                if _is_placeholder_title(cand.current_title) and desired_real_title is not None:
                    effective_title = desired_real_title
                    effective_is_placeholder = False
                else:
                    effective_title = cand.current_title
                    effective_is_placeholder = _is_placeholder_title(cand.current_title)

                existing_flags = tuple(
                    ReviewFlagCode(f)
                    for f in cand.current_summary_meta.get("review_flags", [])
                    if f in ReviewFlagCode._value2member_map_
                )
                labels = tuple(
                    dict.fromkeys(
                        _as_str_list(merged_source_meta.get("labels"))
                        + _as_str_list(cand.current_summary_meta.get("labels"))
                    )
                )
                recomputed_flags = evaluate_review_flags(
                    ReviewFlagInputs(
                        anchor_mode=WorkEventAnchorMode.PR,
                        title=effective_title,
                        is_placeholder_title=effective_is_placeholder,
                        changed_paths=cand.unit_file_paths,
                        top_level_dirs=tuple(_as_str_list(merged_source_meta.get("top_paths"))),
                        labels=labels,
                        linked_issue_keys=tuple(
                            f"issue:{idx}" for idx in range(cand.linked_issue_count)
                        ),
                        has_partial_source_skipped=(
                            ReviewFlagCode.PARTIAL_SOURCE_SKIPPED in existing_flags
                        ),
                        has_ambiguous_author_identity=(
                            ReviewFlagCode.AMBIGUOUS_AUTHOR_IDENTITY in existing_flags
                        ),
                        explicit_mixed_purpose_hint=(
                            ReviewFlagCode.MIXED_PURPOSE_SIGNALS in existing_flags
                        ),
                    )
                )

                # Never mark summary_version complete if budget/deadline/rate-limit skipped or
                # throttled primary detail, PR files, or PR commits before they could be attempted.
                deferred_by_budget_or_limit = (
                    primary_deferred_by_budget
                    or files_deferred_by_budget
                    or commits_deferred_by_budget
                )
                mark_version = not deferred_by_budget_or_limit and not (
                    remote_fetch_needed
                    and remote_primary_failed
                    and (rate_limited or effective_is_placeholder)
                )

                new_summary_meta = build_pr_summary_metadata(
                    pr_metadata=merged_source_meta,
                    provider_object_id=cand.provider_object_id,
                    default_branch=cand.default_branch,
                    pr_number=pr_num,
                    review_flags=recomputed_flags,
                    labels=labels,
                    linked_issue_count=cand.linked_issue_count,
                    commit_timestamps=cand.commit_timestamps,
                    matched_commit_count=cand.matched_commit_count,
                    merge_commit_count=cand.merge_commit_count,
                    raw_file_paths=cand.unit_file_paths,
                    commit_subjects=resolved_commit_subjects,
                    include_summary_version=mark_version,
                )

            elif cand.anchor_mode is WorkEventAnchorMode.DIRECT_COMMIT:
                commit_sha = (
                    str(
                        cand.current_summary_meta.get("commit_sha")
                        or merged_source_meta.get("head_sha")
                        or cand.provider_object_id
                    )
                    .strip()
                    .lower()
                )
                abbrev_sha = _abbreviate_sha(commit_sha)
                has_real_title = (
                    sanitize_single_line_title(
                        merged_source_meta.get("subject") or merged_source_meta.get("title")
                    )
                    is not None
                    or not _is_placeholder_title(cand.current_title)
                )
                needs_stats = any(
                    merged_source_meta.get(k) is None
                    for k in ("changed_files_count", "additions", "deletions")
                )
                if len(commit_sha) == 40 and (not has_real_title or needs_stats):
                    remote_fetch_needed = True
                    if _can_call_http():
                        try:
                            remote_meta = _call_github_with_public_fallback(
                                cand.provider_resource_id,
                                cand.token_secret_ref,
                                lambda ref, rid=cand.provider_resource_id, sha=commit_sha: (
                                    self._github_client.fetch_commit_metadata_by_resource(
                                        provider_resource_id=rid,
                                        commit_sha=sha,
                                        token_secret_ref=ref,
                                    )
                                ),
                            )
                            merged_source_meta.update(remote_meta)
                        except GitHubProviderError as exc:
                            remote_primary_failed = True
                            if exc.code is GitHubErrorCode.RATE_LIMITED:
                                primary_deferred_by_budget = True
                        except Exception:  # noqa: BLE001
                            remote_primary_failed = True
                    else:
                        remote_primary_failed = True
                        primary_deferred_by_budget = True

                desired_real_title = sanitize_single_line_title(
                    merged_source_meta.get("subject") or merged_source_meta.get("title")
                )
                if _is_placeholder_title(cand.current_title) and desired_real_title is not None:
                    effective_title = desired_real_title
                    effective_is_placeholder = False
                else:
                    effective_title = cand.current_title
                    effective_is_placeholder = _is_placeholder_title(cand.current_title)

                existing_flags = tuple(
                    ReviewFlagCode(f)
                    for f in cand.current_summary_meta.get("review_flags", [])
                    if f in ReviewFlagCode._value2member_map_
                )
                parent_count = _optional_int(cand.current_summary_meta.get("parent_count"))
                if parent_count is None:
                    parent_count = 1
                committed_at = (
                    _parse_iso_ts(merged_source_meta.get("committed_at"))
                    or _parse_iso_ts(merged_source_meta.get("updated_at"))
                    or _parse_iso_ts(cand.current_summary_meta.get("committed_at"))
                    or cand.rev_provider_updated_at
                    or _parse_iso_ts(merged_source_meta.get("created_at"))
                )
                recomputed_flags = evaluate_review_flags(
                    ReviewFlagInputs(
                        anchor_mode=WorkEventAnchorMode.DIRECT_COMMIT,
                        title=effective_title,
                        is_placeholder_title=effective_is_placeholder,
                        has_partial_source_skipped=(
                            ReviewFlagCode.PARTIAL_SOURCE_SKIPPED in existing_flags
                        ),
                        has_ambiguous_author_identity=(
                            ReviewFlagCode.AMBIGUOUS_AUTHOR_IDENTITY in existing_flags
                        ),
                        parent_count=parent_count,
                        pr_association_state=PrAssociationState.NO_MATCH_OBSERVED,
                    )
                )
                mark_version = not primary_deferred_by_budget and not (
                    remote_fetch_needed
                    and remote_primary_failed
                    and (rate_limited or effective_is_placeholder)
                )

                new_summary_meta = build_direct_commit_summary_metadata(
                    commit_metadata=merged_source_meta,
                    commit_sha=commit_sha,
                    abbreviated_sha=abbrev_sha,
                    default_branch=cand.default_branch,
                    parent_count=parent_count,
                    committed_at=committed_at,
                    review_flags=recomputed_flags,
                    raw_file_paths=cand.unit_file_paths,
                    include_summary_version=mark_version,
                )
            else:
                events_skipped += 1
                continue

            # Skip no-op writes locally before opening DB transaction
            preview_meta = dict(cand.current_summary_meta)
            preview_meta.update(new_summary_meta)
            if effective_title == cand.current_title and preview_meta == cand.current_summary_meta:
                events_skipped += 1
                continue

            pending_updates_by_resource.setdefault(cand.source_resource_id, []).append(
                (cand.event_id, effective_title, new_summary_meta)
            )

        # Phase 3: Batched DB persistence (1 short transaction per source_resource_id)
        for source_resource_id, updates in pending_updates_by_resource.items():
            if shutdown_event is not None and shutdown_event.is_set():
                break
            applied = self._apply_batch_enrichment(
                ws_uuid=ws_uuid,
                source_resource_id=source_resource_id,
                updates=updates,
            )
            events_updated += applied
            events_skipped += max(0, len(updates) - applied)

        logger.info(
            "summary_backfill_pass workspace_id=%s scanned=%d updated=%d skipped=%d "
            "github_requests=%d rate_limited=%s deadline_reached=%s anon_fallback=%s last_error=%s",
            ws_uuid,
            events_scanned,
            events_updated,
            events_skipped,
            requests_used,
            rate_limited,
            deadline_reached,
            bool(fallback_anonymous_refs),
            last_error_code or "none",
        )

        return SummaryBackfillResult(
            workspace_id=ws_uuid,
            events_scanned=events_scanned,
            events_updated=events_updated,
            events_skipped=events_skipped,
            github_requests_used=requests_used,
            rate_limited=rate_limited,
            deadline_reached=deadline_reached,
        )

    def _load_candidates_needing_enrichment(
        self,
        *,
        ws_uuid: str,
        limit: int,
    ) -> list[_CandidateRow]:
        with self._worker_connection_factory() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    bind_worker_workspace_context(cur, ws_uuid)
                    cur.execute(
                        """
                        SELECT count(*)
                        FROM public.jobs
                        WHERE workspace_id = %s::uuid
                          AND status = 'RUNNING'
                        """,
                        (ws_uuid,),
                    )
                    if int(cur.fetchone()[0]) > 0:
                        return []

                    cur.execute(
                        """
                        SELECT
                            we.id::text,
                            we.anchor_mode,
                            we.title,
                            we.summary_metadata,
                            so.id::text,
                            so.provider_object_id,
                            res.id::text,
                            res.provider_resource_id,
                            sa.token_secret_ref,
                            COALESCE(
                                NULLIF(we.summary_metadata ->> 'default_branch', ''),
                                (
                                    SELECT sr.plan_spec ->> 'default_branch'
                                    FROM public.sync_runs sr
                                    WHERE sr.workspace_id = we.workspace_id
                                      AND sr.source_resource_id = res.id
                                      AND sr.status = 'SUCCESS'
                                      AND sr.import_ready = true
                                      AND sr.is_abandoned = false
                                    ORDER BY sr.updated_at DESC
                                    LIMIT 1
                                ),
                                'main'
                            ) AS default_branch,
                            rev.normalized_metadata,
                            rev.provider_updated_at
                        FROM public.work_events we
                        JOIN public.source_objects so
                          ON so.workspace_id = we.workspace_id
                         AND so.id = we.primary_anchor_source_object_id
                        JOIN public.source_resources res
                          ON res.workspace_id = so.workspace_id
                         AND res.id = so.source_resource_id
                        JOIN public.source_accounts sa
                          ON sa.workspace_id = res.workspace_id
                         AND sa.id = res.source_account_id
                        LEFT JOIN LATERAL (
                            SELECT r.normalized_metadata, r.provider_updated_at
                            FROM public.source_object_revisions r
                            WHERE r.workspace_id = so.workspace_id
                              AND r.source_object_id = so.id
                              AND r.is_tombstone = false
                            ORDER BY r.observed_at DESC, r.id DESC
                            LIMIT 1
                        ) rev ON true
                        WHERE we.workspace_id = %s::uuid
                          AND we.created_by = 'RULE'
                          AND we.anchor_mode IN ('PR', 'DIRECT_COMMIT')
                          AND so.lifecycle_state = 'ACTIVE'
                          AND res.status = 'ACTIVE'
                          AND res.visibility = 'PUBLIC'
                          AND res.raw_storage_mode = 'NONE'
                          AND sa.status = 'ACTIVE'
                          AND EXISTS (
                              SELECT 1
                              FROM public.sync_runs sr
                              WHERE sr.workspace_id = we.workspace_id
                                AND sr.source_resource_id = res.id
                                AND sr.status = 'SUCCESS'
                                AND sr.import_ready = true
                                AND sr.is_abandoned = false
                          )
                          AND (
                              (
                                  we.status = 'CANDIDATE'
                                  AND (
                                      we.version = 1
                                      OR (
                                          we.problem IS NULL
                                          AND we.action IS NULL
                                          AND we.outcome IS NULL
                                      )
                                  )
                                  AND (
                                      COALESCE(we.summary_metadata ->> 'summary_version', '') <> %s
                                      OR we.title ~ '^PR\\s+#?\\S+$'
                                      OR we.title ~ '^Direct commit [0-9a-f]{7,40} on .+$'
                                  )
                              )
                              OR (
                                  we.status = 'CONFIRMED'
                                  AND (
                                      we.title ~ '^PR\\s+#?\\S+$'
                                      OR we.title ~ '^Direct commit [0-9a-f]{7,40} on .+$'
                                  )
                              )
                          )
                        ORDER BY we.occurred_end_at DESC NULLS LAST, we.created_at DESC, we.id ASC
                        LIMIT %s
                        """,
                        (ws_uuid, str(SUMMARY_METADATA_VERSION), limit),
                    )
                    raw_rows = cur.fetchall()
                    if not raw_rows:
                        return []

                    # Exclude resources under active deletion fence
                    fenced_cache: dict[str, bool] = {}
                    filtered_rows: list[Any] = []
                    for row in raw_rows:
                        res_id = str(row[6])
                        if res_id not in fenced_cache:
                            fenced_cache[res_id] = is_deletion_fence_active(cur, ws_uuid, res_id)
                        if not fenced_cache[res_id]:
                            filtered_rows.append(row)

                    if not filtered_rows:
                        return []

                    event_ids = [str(r[0]) for r in filtered_rows]
                    # Load linked PR commits & issue references for these events
                    cur.execute(
                        """
                        SELECT
                            em.event_id::text,
                            em.relation_type,
                            em.source_object_id::text,
                            so.provider_object_id,
                            rev.normalized_metadata,
                            rev.provider_updated_at
                        FROM public.event_memberships em
                        INNER JOIN public.source_objects so
                          ON so.workspace_id = em.workspace_id
                         AND so.id = em.source_object_id
                        LEFT JOIN LATERAL (
                            SELECT r.normalized_metadata, r.provider_updated_at
                            FROM public.source_object_revisions r
                            WHERE r.workspace_id = em.workspace_id
                              AND r.source_object_id = em.source_object_id
                              AND r.is_tombstone = false
                            ORDER BY r.observed_at DESC, r.id DESC
                            LIMIT 1
                        ) rev ON true
                        WHERE em.workspace_id = %s::uuid
                          AND em.event_id = ANY(%s::uuid[])
                          AND em.status = 'ACTIVE'
                          AND em.relation_type IN ('PR_COMMIT', 'ISSUE_REFERENCE')
                        """,
                        (ws_uuid, event_ids),
                    )
                    pr_ctx_by_event: dict[str, tuple[str, str, int | None]] = {}
                    for r in filtered_rows:
                        ev_key = str(r[0])
                        cur_meta = dict(r[3] or {})
                        rev_meta = dict(r[10] or {})
                        pr_ctx_by_event[ev_key] = (
                            normalize_commit_sha_for_match(
                                rev_meta.get("merge_commit_sha") or cur_meta.get("merge_commit_sha")
                            ),
                            normalize_commit_sha_for_match(
                                rev_meta.get("head_sha") or cur_meta.get("head_sha")
                            ),
                            _optional_int(rev_meta.get("commit_count"))
                            or _optional_int(cur_meta.get("work_commit_count"))
                            or (
                                _optional_int(cur_meta.get("commit_count"))
                                if cur_meta.get("merge_commit_count") is None
                                else None
                            ),
                        )

                    commit_ts_by_event: dict[str, list[datetime]] = {}
                    raw_commits_by_event: dict[str, list[tuple[str, str | None, int | None]]] = {}
                    commit_subjects_by_event: dict[str, list[str]] = {}
                    commit_count_by_event: dict[str, int] = {}
                    merge_commit_count_by_event: dict[str, int] = {}
                    issue_count_by_event: dict[str, int] = {}
                    obj_ids_by_event: dict[str, set[str]] = {
                        str(r[0]): {str(r[4])} for r in filtered_rows
                    }
                    all_obj_ids: set[str] = {str(r[4]) for r in filtered_rows}

                    for ev_id, rel_type, so_id, so_pid, m_meta, m_upd in cur.fetchall():
                        ev_str = str(ev_id)
                        so_str = str(so_id)
                        if rel_type == "PR_COMMIT":
                            obj_ids_by_event.setdefault(ev_str, set()).add(so_str)
                            all_obj_ids.add(so_str)
                            meta_dict = dict(m_meta or {})
                            c_sha = normalize_commit_sha_for_match(
                                meta_dict.get("head_sha") or so_pid
                            )
                            subj = sanitize_single_line_title(
                                meta_dict.get("subject") or meta_dict.get("title")
                            )
                            c_parent_count = _optional_int(meta_dict.get("parent_count"))
                            raw_commits_by_event.setdefault(ev_str, []).append(
                                (c_sha, subj, c_parent_count)
                            )
                            ts = (
                                _parse_iso_ts(meta_dict.get("committed_at"))
                                or _parse_iso_ts(meta_dict.get("updated_at"))
                                or _parse_iso_ts(meta_dict.get("created_at"))
                                or m_upd
                            )
                            if ts is not None:
                                commit_ts_by_event.setdefault(ev_str, []).append(ts)
                        elif rel_type == "ISSUE_REFERENCE":
                            issue_count_by_event[ev_str] = issue_count_by_event.get(ev_str, 0) + 1

                    for ev_str, commit_entries in raw_commits_by_event.items():
                        pr_merge_sha, pr_head_sha, reported_commits = pr_ctx_by_event.get(
                            ev_str, ("", "", None)
                        )
                        all_shas = [entry[0] for entry in commit_entries if entry[0]]
                        non_merge_cnt = 0
                        merge_cnt = 0
                        for c_sha, subj, c_parent_count in commit_entries:
                            if is_redundant_pr_merge_commit(
                                commit_sha=c_sha,
                                commit_subject=subj,
                                pr_merge_sha=pr_merge_sha,
                                pr_head_sha=pr_head_sha,
                                all_pr_commit_shas=all_shas,
                                commit_parent_count=c_parent_count,
                                reported_pr_commit_count=reported_commits,
                            ):
                                merge_cnt += 1
                                continue
                            non_merge_cnt += 1
                            if subj:
                                sub_list = commit_subjects_by_event.setdefault(ev_str, [])
                                if subj not in sub_list and len(sub_list) < 5:
                                    sub_list.append(subj)
                        commit_count_by_event[ev_str] = non_merge_cnt
                        merge_commit_count_by_event[ev_str] = merge_cnt

                    # Load any content_units anchor file_paths for these source objects
                    unit_paths_by_obj: dict[str, list[str]] = {}
                    if all_obj_ids:
                        cur.execute(
                            """
                            SELECT DISTINCT
                                rev.source_object_id::text,
                                cu.anchor ->> 'file_path'
                            FROM public.content_units cu
                            JOIN public.source_object_revisions rev
                              ON rev.workspace_id = cu.workspace_id
                             AND rev.id = cu.source_object_revision_id
                            WHERE cu.workspace_id = %s::uuid
                              AND rev.source_object_id = ANY(%s::uuid[])
                              AND cu.policy_state = 'ACTIVE'
                              AND rev.is_tombstone = false
                              AND cu.anchor ? 'file_path'
                            """,
                            (ws_uuid, sorted(all_obj_ids)),
                        )
                        for so_id, fpath in cur.fetchall():
                            if isinstance(fpath, str) and fpath.strip():
                                unit_paths_by_obj.setdefault(str(so_id), []).append(fpath.strip())

                    out: list[_CandidateRow] = []
                    for row in filtered_rows:
                        ev_id = str(row[0])
                        paths: list[str] = []
                        for oid in sorted(obj_ids_by_event.get(ev_id, ())):
                            paths.extend(unit_paths_by_obj.get(oid, ()))
                        out.append(
                            _CandidateRow(
                                event_id=ev_id,
                                anchor_mode=WorkEventAnchorMode(str(row[1])),
                                current_title=str(row[2]),
                                current_summary_meta=dict(row[3] or {}),
                                source_object_id=str(row[4]),
                                provider_object_id=str(row[5]),
                                source_resource_id=str(row[6]),
                                provider_resource_id=str(row[7]),
                                token_secret_ref=str(row[8]),
                                default_branch=str(row[9]),
                                rev_metadata=dict(row[10] or {}),
                                rev_provider_updated_at=row[11],
                                commit_timestamps=tuple(commit_ts_by_event.get(ev_id, ())),
                                matched_commit_count=commit_count_by_event.get(ev_id, 0),
                                linked_issue_count=issue_count_by_event.get(ev_id, 0),
                                unit_file_paths=tuple(sorted(set(paths))),
                                commit_subjects=tuple(commit_subjects_by_event.get(ev_id, ())),
                                merge_commit_count=merge_commit_count_by_event.get(ev_id, 0),
                            )
                        )
                    return out

    def _apply_batch_enrichment(
        self,
        *,
        ws_uuid: str,
        source_resource_id: str,
        updates: list[tuple[str, str, dict[str, Any]]],
    ) -> int:
        if not updates:
            return 0
        ts = self._clock()
        by_event_id = {ev_id: (desired_title, new_meta) for ev_id, desired_title, new_meta in updates}
        ordered_ids = sorted(by_event_id.keys())

        with self._worker_connection_factory() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    bind_worker_workspace_context(cur, ws_uuid)

                    # Re-check policy & deletion fence once for the repository right before commit
                    if is_deletion_fence_active(cur, ws_uuid, source_resource_id):
                        return 0
                    cur.execute(
                        """
                        SELECT res.status, res.visibility, res.raw_storage_mode, sa.status
                        FROM public.source_resources res
                        JOIN public.source_accounts sa
                          ON sa.workspace_id = res.workspace_id
                         AND sa.id = res.source_account_id
                        WHERE res.workspace_id = %s::uuid
                          AND res.id = %s::uuid
                        FOR KEY SHARE OF res
                        """,
                        (ws_uuid, source_resource_id),
                    )
                    res_row = cur.fetchone()
                    if (
                        res_row is None
                        or str(res_row[0]) != "ACTIVE"
                        or str(res_row[1]) != ResourceVisibility.PUBLIC.value
                        or str(res_row[2]) != "NONE"
                        or str(res_row[3]) != "ACTIVE"
                    ):
                        return 0

                    cur.execute(
                        """
                        SELECT
                            id::text, version, status, created_by, title, summary_metadata,
                            problem, action, outcome
                        FROM public.work_events
                        WHERE workspace_id = %s::uuid
                          AND id = ANY(%s::uuid[])
                        ORDER BY id ASC
                        FOR UPDATE
                        """,
                        (ws_uuid, ordered_ids),
                    )
                    locked_rows = cur.fetchall()
                    if not locked_rows:
                        return 0

                    upd_ids: list[str] = []
                    upd_titles: list[str] = []
                    upd_metas: list[str] = []
                    for ev_row in locked_rows:
                        ev_id = str(ev_row[0])
                        ev_version = int(ev_row[1])
                        ev_status = str(ev_row[2])
                        ev_created_by = str(ev_row[3])
                        ev_title = str(ev_row[4])
                        ev_meta = dict(ev_row[5] or {})
                        ev_problem = ev_row[6]
                        ev_action = ev_row[7]
                        ev_outcome = ev_row[8]

                        # Absolute user protection: never mutate user-created events, rejected/
                        # superseded decisions, or any confirmed event with a non-placeholder title.
                        is_eligible_candidate = ev_status == WorkEventStatus.CANDIDATE.value and (
                            ev_version == 1
                            or (ev_problem is None and ev_action is None and ev_outcome is None)
                        )
                        is_placeholder_confirmed = (
                            ev_status == WorkEventStatus.CONFIRMED.value
                            and _is_placeholder_title(ev_title)
                        )
                        if ev_created_by != RecordOrigin.RULE.value or not (
                            is_eligible_candidate or is_placeholder_confirmed
                        ):
                            continue

                        desired_title, new_summary_meta = by_event_id[ev_id]
                        if _is_placeholder_title(ev_title) and desired_title.strip():
                            final_title = desired_title.strip()
                        else:
                            final_title = ev_title

                        merged_meta = dict(ev_meta)
                        merged_meta.update(new_summary_meta)
                        assert_no_forbidden_raw_keys(
                            merged_meta, field_name="work_events.summary_metadata"
                        )
                        assert_no_forbidden_secret_keys(
                            merged_meta, field_name="work_events.summary_metadata"
                        )

                        if final_title == ev_title and merged_meta == ev_meta:
                            continue

                        upd_ids.append(ev_id)
                        upd_titles.append(final_title)
                        upd_metas.append(json.dumps(merged_meta, sort_keys=True))

                    if not upd_ids:
                        return 0

                    cur.execute(
                        """
                        UPDATE public.work_events AS we
                        SET title = v.title,
                            summary_metadata = v.summary_metadata,
                            updated_at = %s
                        FROM (
                            SELECT *
                            FROM unnest(%s::uuid[], %s::text[], %s::jsonb[])
                        ) AS v(id, title, summary_metadata)
                        WHERE we.workspace_id = %s::uuid
                          AND we.id = v.id
                          AND we.created_by = 'RULE'
                          AND (
                              (
                                  we.status = 'CANDIDATE'
                                  AND (
                                      we.version = 1
                                      OR (
                                          we.problem IS NULL
                                          AND we.action IS NULL
                                          AND we.outcome IS NULL
                                      )
                                  )
                              )
                              OR (
                                  we.status = 'CONFIRMED'
                                  AND (
                                      we.title ~ '^PR\\s+#?\\S+$'
                                      OR we.title ~ '^Direct commit [0-9a-f]{7,40} on .+$'
                                  )
                              )
                          )
                        """,
                        (ts, upd_ids, upd_titles, upd_metas, ws_uuid),
                    )
                    return int(cur.rowcount or 0)

    def _apply_event_enrichment(
        self,
        *,
        ws_uuid: str,
        event_id: str,
        source_resource_id: str,
        desired_title: str,
        new_summary_meta: dict[str, Any],
    ) -> bool:
        ts = self._clock()
        with self._worker_connection_factory() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    bind_worker_workspace_context(cur, ws_uuid)

                    # Re-check policy & deletion fence right before commit
                    if is_deletion_fence_active(cur, ws_uuid, source_resource_id):
                        return False
                    cur.execute(
                        """
                        SELECT res.status, res.visibility, res.raw_storage_mode, sa.status
                        FROM public.source_resources res
                        JOIN public.source_accounts sa
                          ON sa.workspace_id = res.workspace_id
                         AND sa.id = res.source_account_id
                        WHERE res.workspace_id = %s::uuid
                          AND res.id = %s::uuid
                        FOR KEY SHARE OF res
                        """,
                        (ws_uuid, source_resource_id),
                    )
                    res_row = cur.fetchone()
                    if (
                        res_row is None
                        or str(res_row[0]) != "ACTIVE"
                        or str(res_row[1]) != ResourceVisibility.PUBLIC.value
                        or str(res_row[2]) != "NONE"
                        or str(res_row[3]) != "ACTIVE"
                    ):
                        return False

                    cur.execute(
                        """
                        SELECT version, status, created_by, title, summary_metadata
                        FROM public.work_events
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        FOR UPDATE
                        """,
                        (ws_uuid, event_id),
                    )
                    ev_row = cur.fetchone()
                    if ev_row is None:
                        return False
                    ev_version = int(ev_row[0])
                    ev_status = str(ev_row[1])
                    ev_created_by = str(ev_row[2])
                    ev_title = str(ev_row[3])
                    ev_meta = dict(ev_row[4] or {})

                    # Absolute user protection: never mutate reviewed / user-owned events
                    if (
                        ev_version != 1
                        or ev_status != WorkEventStatus.CANDIDATE.value
                        or ev_created_by != RecordOrigin.RULE.value
                    ):
                        return False

                    # Replace title ONLY when current title is a placeholder
                    if _is_placeholder_title(ev_title) and desired_title.strip():
                        final_title = desired_title.strip()
                    else:
                        final_title = ev_title

                    merged_meta = dict(ev_meta)
                    merged_meta.update(new_summary_meta)
                    assert_no_forbidden_raw_keys(
                        merged_meta, field_name="work_events.summary_metadata"
                    )
                    assert_no_forbidden_secret_keys(
                        merged_meta, field_name="work_events.summary_metadata"
                    )

                    if final_title == ev_title and merged_meta == ev_meta:
                        return False

                    cur.execute(
                        """
                        UPDATE public.work_events
                        SET title = %s,
                            summary_metadata = %s::jsonb,
                            updated_at = %s
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                          AND version = 1
                          AND status = 'CANDIDATE'
                          AND created_by = 'RULE'
                        """,
                        (
                            final_title,
                            json.dumps(merged_meta, sort_keys=True),
                            ts,
                            ws_uuid,
                            event_id,
                        ),
                    )
                    return cur.rowcount > 0


__all__ = [
    "DEFAULT_MAX_EVENTS_PER_RECOVER_PASS",
    "DEFAULT_MAX_GITHUB_REQUESTS_PER_RECOVER_PASS",
    "EventSummaryBackfillEnricher",
    "SummaryBackfillResult",
]
