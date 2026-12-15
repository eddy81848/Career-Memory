"""Deterministic rule-based C1 summary_metadata & Korean summary_line builders (Plan C safe).

Zero LLM calls, zero raw-body persistence, strict forbidden-key & secret-redaction enforcement.
Shared by ``PostgresEventCandidateBuilder`` and ``EventSummaryBackfillEnricher``.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Collection, Mapping, Sequence
from datetime import UTC, datetime
from typing import Any

from career_memory_api.auth.redaction import redact_text
from career_memory_api.event_candidates.models import (
    DIRECT_COMMIT_ASSOCIATION_NOTE,
    DIRECT_COMMIT_BADGE_CODE,
    ReviewFlagCode,
)
from career_memory_api.github_provider.models import (
    MAX_FILE_EXTENSIONS,
    MAX_PATH_DEPTH,
    MAX_TOP_PATHS,
    aggregate_changed_paths,
    sanitize_github_html_url,
)
from career_memory_api.schema_contracts.enums import PrAssociationState, WorkEventAnchorMode
from career_memory_api.schema_contracts.metadata_guard import (
    assert_no_forbidden_raw_keys,
    assert_no_forbidden_secret_keys,
)

SUMMARY_METADATA_VERSION = 2
MAX_SUMMARY_LINE_LEN = 240
_WHITESPACE_RUN_RE = re.compile(r"\s+")
_EXT_SAFE_RE = re.compile(r"^\.[a-z0-9][a-z0-9_-]{0,14}$")


def normalize_commit_sha_for_match(raw: Any) -> str:
    """Normalize a commit SHA or ``commit:<sha>`` provider_object_id for exact comparison."""
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip().lower()
    if cleaned.startswith("commit:"):
        cleaned = cleaned[7:].strip()
    return cleaned


def is_merge_pr_commit_subject(raw: Any) -> bool:
    """Return True if a commit subject is GitHub's auto-generated PR merge commit headline."""
    if not isinstance(raw, str):
        return False
    return raw.strip().lower().startswith("merge pull request #")


def is_redundant_pr_merge_commit(
    *,
    commit_sha: str | None,
    commit_subject: str | None,
    pr_merge_sha: str | None,
    pr_head_sha: str | None,
    all_pr_commit_shas: Collection[str],
    commit_parent_count: int | None = None,
    reported_pr_commit_count: int | None = None,
) -> bool:
    """Identify GitHub's auto-generated merge commit wrapper among a PR's linked COMMITs.

    Preserves squash commits (sole commit on default branch, ``parent_count == 1``) and
    rebase-merged commits (original ``head_sha`` absent & matched commit count == PR commits)
    as genuine work commits while flagging ``Merge pull request #N`` wrappers.
    """
    if is_merge_pr_commit_subject(commit_subject):
        return True

    sha = normalize_commit_sha_for_match(commit_sha)
    merge_sha = normalize_commit_sha_for_match(pr_merge_sha)
    if not sha or not merge_sha or sha != merge_sha:
        return False

    head_sha = normalize_commit_sha_for_match(pr_head_sha)
    if head_sha and merge_sha == head_sha:
        return False

    if commit_parent_count is not None and commit_parent_count >= 2:
        return True

    norm_shas = {
        s
        for raw_s in all_pr_commit_shas
        if (s := normalize_commit_sha_for_match(raw_s))
    }
    total_commits = len(norm_shas)
    if total_commits < 2:
        return False

    if head_sha and head_sha in norm_shas:
        return True
    if (
        reported_pr_commit_count is not None
        and reported_pr_commit_count >= 1
        and total_commits == reported_pr_commit_count + 1
    ):
        return True
    return False


def _format_utc_iso(ts: datetime | None) -> str | None:
    if ts is None:
        return None
    utc_ts = ts.replace(tzinfo=UTC) if ts.tzinfo is None else ts.astimezone(UTC)
    return utc_ts.isoformat().replace("+00:00", "Z")


def _parse_iso_ts(value: Any) -> datetime | None:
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


def _optional_non_neg_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def _clean_single_line_text(raw: str, *, max_len: int) -> str:
    cleaned_chars = [
        " " if ch in ("\t", "\r", "\n") else ch
        for ch in raw
        if unicodedata.category(ch) not in ("Cc", "Cf") or ch in ("\t", "\r", "\n")
    ]
    collapsed = _WHITESPACE_RUN_RE.sub(" ", "".join(cleaned_chars)).strip()
    masked = redact_text(collapsed)
    if len(masked) <= max_len:
        return masked
    return masked[: max_len - 1].rstrip(" ·,/") + "…"


def _sanitize_preaggregated_top_paths(
    raw_paths: Any,
    *,
    max_paths: int = MAX_TOP_PATHS,
    max_depth: int = MAX_PATH_DEPTH,
) -> list[str]:
    if not isinstance(raw_paths, (list, tuple)):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw_paths:
        if not isinstance(item, str):
            continue
        cleaned = "".join(
            ch for ch in item.strip() if unicodedata.category(ch) not in ("Cc", "Cf")
        )
        normalized = cleaned.replace("\\", "/").strip("/")
        if not normalized:
            continue
        segments = [seg for seg in normalized.split("/") if seg and seg != "."]
        if not segments or any(seg == ".." for seg in segments):
            continue
        prefix = "/".join(segments[:max_depth])
        if prefix and len(prefix) <= 120 and prefix not in seen:
            seen.add(prefix)
            out.append(prefix)
            if len(out) >= max_paths:
                break
    return out


def _sanitize_preaggregated_extensions(
    raw_exts: Any,
    *,
    max_extensions: int = MAX_FILE_EXTENSIONS,
) -> list[str]:
    if not isinstance(raw_exts, (list, tuple)):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw_exts:
        if not isinstance(item, str):
            continue
        cleaned = item.strip().lower()
        if not cleaned:
            continue
        if not cleaned.startswith("."):
            cleaned = f".{cleaned}"
        if _EXT_SAFE_RE.match(cleaned) and cleaned not in seen:
            seen.add(cleaned)
            out.append(cleaned)
            if len(out) >= max_extensions:
                break
    return out


def resolve_top_paths_and_extensions(
    *,
    metadata: Mapping[str, Any],
    raw_file_paths: Sequence[str] = (),
) -> tuple[list[str], list[str]]:
    """Resolve Plan C safe top_paths (depth <= 2, <= 5) and file_extensions (<= 5)."""
    top_paths = _sanitize_preaggregated_top_paths(metadata.get("top_paths"))
    file_extensions = _sanitize_preaggregated_extensions(metadata.get("file_extensions"))

    if (not top_paths or not file_extensions) and raw_file_paths:
        agg_paths, agg_exts = aggregate_changed_paths(raw_file_paths)
        if not top_paths:
            top_paths = agg_paths
        if not file_extensions:
            file_extensions = agg_exts

    if not top_paths:
        prefix_fallback = metadata.get("changed_path_prefixes") or metadata.get("top_level_dirs")
        top_paths = _sanitize_preaggregated_top_paths(prefix_fallback)

    return top_paths[:MAX_TOP_PATHS], file_extensions[:MAX_FILE_EXTENSIONS]


def derive_pr_state(meta: Mapping[str, Any]) -> str | None:
    """Derive canonical C1 pr_state: 'MERGED' | 'CLOSED' | 'OPEN'."""
    if (
        meta.get("merged") is True
        or meta.get("merged_at") is not None
        or str(meta.get("state") or "").strip().upper() == "MERGED"
    ):
        return "MERGED"
    raw_state = str(meta.get("state") or "").strip().upper()
    if raw_state in ("OPEN", "CLOSED"):
        return raw_state
    return None


def build_deterministic_summary_line(
    *,
    activity_kind: str,
    pr_number: int | None = None,
    pr_state: str | None = None,
    abbreviated_sha: str | None = None,
    default_branch: str | None = None,
    base_ref: str | None = None,
    commit_count: int | None = None,
    merge_commit_count: int = 0,
    changed_files: int | None = None,
    additions: int | None = None,
    deletions: int | None = None,
    top_paths: Sequence[str] = (),
    labels: Sequence[str] = (),
    author_login: str | None = None,
) -> str:
    """Build a deterministic Korean single-line activity summary (<= 240 chars)."""
    parts: list[str] = []

    if activity_kind == "PULL_REQUEST":
        parts.append(f"PR #{pr_number}" if pr_number is not None else "PR")
        if commit_count is not None and commit_count > 0:
            clean_merge = max(0, int(merge_commit_count))
            if clean_merge > 0:
                work_commits = max(0, commit_count - clean_merge)
                if work_commits > 0:
                    parts.append(f"커밋 {commit_count}개 (작업 {work_commits} + 머지 {clean_merge})")
                else:
                    parts.append(f"커밋 {commit_count}개 (머지 {clean_merge})")
            else:
                parts.append(f"커밋 {commit_count}개")
    else:
        short_sha = (abbreviated_sha or "")[:7]
        branch = (default_branch or "").strip()
        if branch and short_sha:
            parts.append(f"{branch} 직접 커밋 {short_sha}")
        elif short_sha:
            parts.append(f"직접 커밋 {short_sha}")
        else:
            parts.append("직접 커밋")

    if changed_files is not None:
        if additions is not None and deletions is not None:
            parts.append(f"파일 {changed_files}개 변경(+{additions}/−{deletions})")
        else:
            parts.append(f"파일 {changed_files}개 변경")
    elif additions is not None and deletions is not None:
        parts.append(f"변경 +{additions}/−{deletions}")

    clean_paths = [p for p in top_paths if p][:3]
    if clean_paths:
        parts.append(f"주요 경로 {', '.join(clean_paths)}")

    # Add lightweight context if no stats or paths were available
    if len(parts) == 1:
        clean_labels = [lbl for lbl in labels if lbl][:3]
        if clean_labels:
            parts.append(f"라벨 {', '.join(clean_labels)}")
        elif activity_kind == "PULL_REQUEST":
            target_branch = (base_ref or default_branch or "").strip()
            if pr_state == "MERGED" and target_branch:
                parts.append(f"{target_branch} 병합")
            elif pr_state == "MERGED":
                parts.append("병합됨")
        elif author_login:
            parts.append(f"작성자 @{author_login}")

    return _clean_single_line_text(" · ".join(parts), max_len=MAX_SUMMARY_LINE_LEN)


def build_pr_summary_metadata(
    *,
    pr_metadata: Mapping[str, Any],
    provider_object_id: str,
    default_branch: str,
    pr_number: int | None,
    review_flags: Sequence[ReviewFlagCode],
    labels: Sequence[str],
    linked_issue_count: int,
    commit_timestamps: Sequence[datetime],
    matched_commit_count: int,
    merge_commit_count: int = 0,
    raw_file_paths: Sequence[str] = (),
    commit_subjects: Sequence[str] = (),
    include_summary_version: bool = True,
) -> dict[str, Any]:
    """Assemble Plan-C-validated C1 summary_metadata for a PR work_event."""
    pr_state = derive_pr_state(pr_metadata)
    opened_at = _format_utc_iso(_parse_iso_ts(pr_metadata.get("created_at")))
    merged_at = _format_utc_iso(_parse_iso_ts(pr_metadata.get("merged_at")))

    first_commit_at = _format_utc_iso(min(commit_timestamps)) if commit_timestamps else None
    last_commit_at = _format_utc_iso(max(commit_timestamps)) if commit_timestamps else None

    reported_work_commits = _optional_non_neg_int(pr_metadata.get("commit_count"))
    work_commit_count: int | None
    if reported_work_commits is not None and reported_work_commits > 0:
        work_commit_count = max(reported_work_commits, matched_commit_count)
    elif matched_commit_count > 0:
        work_commit_count = matched_commit_count
    else:
        work_commit_count = reported_work_commits

    clean_merge_commits = max(0, int(merge_commit_count))
    commit_count: int | None
    if work_commit_count is not None:
        commit_count = work_commit_count + clean_merge_commits
    elif clean_merge_commits > 0:
        commit_count = clean_merge_commits
    else:
        commit_count = None

    changed_files = _optional_non_neg_int(
        pr_metadata.get("changed_files")
        if pr_metadata.get("changed_files") is not None
        else pr_metadata.get("changed_files_count")
    )
    additions = _optional_non_neg_int(pr_metadata.get("additions"))
    deletions = _optional_non_neg_int(pr_metadata.get("deletions"))

    top_paths, file_extensions = resolve_top_paths_and_extensions(
        metadata=pr_metadata,
        raw_file_paths=raw_file_paths,
    )
    sorted_labels = sorted({lbl.strip() for lbl in labels if isinstance(lbl, str) and lbl.strip()})
    author_login = (
        str(pr_metadata["author_login"]).strip()
        if isinstance(pr_metadata.get("author_login"), str)
        and pr_metadata["author_login"].strip()
        else None
    )
    html_url = sanitize_github_html_url(pr_metadata.get("html_url"))

    meta: dict[str, Any] = {
        "activity_kind": "PULL_REQUEST",
        "anchor_mode": WorkEventAnchorMode.PR.value,
        "default_branch": default_branch,
        "provider_object_id": provider_object_id,
        "review_flags": [f.value for f in review_flags],
    }
    if pr_number is not None:
        meta["pr_number"] = pr_number
    if pr_state is not None:
        meta["pr_state"] = pr_state
    if opened_at is not None:
        meta["opened_at"] = opened_at
    if merged_at is not None:
        meta["merged_at"] = merged_at
    if first_commit_at is not None:
        meta["first_commit_at"] = first_commit_at
    if last_commit_at is not None:
        meta["last_commit_at"] = last_commit_at
    if commit_count is not None:
        meta["commit_count"] = commit_count
    if clean_merge_commits > 0:
        meta["merge_commit_count"] = clean_merge_commits
        if work_commit_count is not None:
            meta["work_commit_count"] = work_commit_count
    if changed_files is not None:
        meta["changed_files"] = changed_files
        meta["changed_files_count"] = changed_files
    if additions is not None:
        meta["additions"] = additions
    if deletions is not None:
        meta["deletions"] = deletions
    if top_paths:
        meta["top_paths"] = top_paths
    if file_extensions:
        meta["file_extensions"] = file_extensions
    if sorted_labels:
        meta["labels"] = sorted_labels
    if linked_issue_count > 0:
        meta["linked_issue_count"] = linked_issue_count
    if author_login is not None:
        meta["author_login"] = author_login
    if html_url is not None:
        meta["html_url"] = html_url

    clean_commit_subjects: list[str] = []
    seen_subjects: set[str] = set()
    for raw_subj in commit_subjects:
        if not isinstance(raw_subj, str):
            continue
        first_line = raw_subj.splitlines()[0] if raw_subj.splitlines() else ""
        cleaned_subj = _clean_single_line_text(first_line, max_len=200)
        if (
            cleaned_subj
            and not is_merge_pr_commit_subject(cleaned_subj)
            and cleaned_subj not in seen_subjects
        ):
            seen_subjects.add(cleaned_subj)
            clean_commit_subjects.append(cleaned_subj)
            if len(clean_commit_subjects) >= 5:
                break
    if clean_commit_subjects:
        meta["commit_subjects"] = clean_commit_subjects

    for safe_key in (
        "base_ref",
        "head_ref",
        "head_sha",
        "merge_commit_sha",
        "merge_strategy",
        "author_external_id",
    ):
        val = pr_metadata.get(safe_key)
        if val is not None:
            meta[safe_key] = val

    meta["summary_line"] = build_deterministic_summary_line(
        activity_kind="PULL_REQUEST",
        pr_number=pr_number,
        pr_state=pr_state,
        default_branch=default_branch,
        base_ref=str(pr_metadata["base_ref"]) if isinstance(pr_metadata.get("base_ref"), str) else None,
        commit_count=commit_count,
        merge_commit_count=clean_merge_commits,
        changed_files=changed_files,
        additions=additions,
        deletions=deletions,
        top_paths=top_paths,
        labels=sorted_labels,
        author_login=author_login,
    )
    if include_summary_version:
        meta["summary_version"] = SUMMARY_METADATA_VERSION

    assert_no_forbidden_raw_keys(meta, field_name="work_events.summary_metadata")
    assert_no_forbidden_secret_keys(meta, field_name="work_events.summary_metadata")
    return meta


def build_direct_commit_summary_metadata(
    *,
    commit_metadata: Mapping[str, Any],
    commit_sha: str,
    abbreviated_sha: str,
    default_branch: str,
    parent_count: int,
    committed_at: datetime | None,
    review_flags: Sequence[ReviewFlagCode],
    raw_file_paths: Sequence[str] = (),
    include_summary_version: bool = True,
) -> dict[str, Any]:
    """Assemble Plan-C-validated C1 summary_metadata for a DIRECT_COMMIT work_event."""
    committed_iso = _format_utc_iso(committed_at)
    authored_iso = _format_utc_iso(_parse_iso_ts(commit_metadata.get("created_at"))) or committed_iso
    last_commit_iso = committed_iso or authored_iso

    changed_files = _optional_non_neg_int(
        commit_metadata.get("changed_files")
        if commit_metadata.get("changed_files") is not None
        else commit_metadata.get("changed_files_count")
    )
    additions = _optional_non_neg_int(commit_metadata.get("additions"))
    deletions = _optional_non_neg_int(commit_metadata.get("deletions"))
    top_paths, file_extensions = resolve_top_paths_and_extensions(
        metadata=commit_metadata,
        raw_file_paths=raw_file_paths,
    )
    author_login = (
        str(commit_metadata["author_login"]).strip()
        if isinstance(commit_metadata.get("author_login"), str)
        and commit_metadata["author_login"].strip()
        else None
    )
    html_url = sanitize_github_html_url(commit_metadata.get("html_url"))

    meta: dict[str, Any] = {
        "activity_kind": "DIRECT_COMMIT",
        "anchor_mode": WorkEventAnchorMode.DIRECT_COMMIT.value,
        "default_branch": default_branch,
        "commit_sha": commit_sha,
        "abbreviated_sha": abbreviated_sha,
        "default_branch_reachable": True,
        "pr_association_state": PrAssociationState.NO_MATCH_OBSERVED.value,
        "no_match_observed_means_definitely_no_pr": False,
        "requires_user_confirmation": True,
        "user_review_required": True,
        "badge_code": DIRECT_COMMIT_BADGE_CODE,
        "association_note": DIRECT_COMMIT_ASSOCIATION_NOTE,
        "parent_count": parent_count,
        "commit_count": 1,
        "review_flags": [f.value for f in review_flags],
    }
    if committed_iso is not None:
        meta["committed_at"] = committed_iso
    if authored_iso is not None:
        meta["first_commit_at"] = authored_iso
    if last_commit_iso is not None:
        meta["last_commit_at"] = last_commit_iso
    if changed_files is not None:
        meta["changed_files"] = changed_files
        meta["changed_files_count"] = changed_files
    if additions is not None:
        meta["additions"] = additions
    if deletions is not None:
        meta["deletions"] = deletions
    if top_paths:
        meta["top_paths"] = top_paths
    if file_extensions:
        meta["file_extensions"] = file_extensions
    if author_login is not None:
        meta["author_login"] = author_login
    if html_url is not None:
        meta["html_url"] = html_url

    for safe_key in ("author_external_id", "committer_external_id"):
        val = commit_metadata.get(safe_key)
        if val is not None:
            meta[safe_key] = val

    meta["summary_line"] = build_deterministic_summary_line(
        activity_kind="DIRECT_COMMIT",
        abbreviated_sha=abbreviated_sha,
        default_branch=default_branch,
        commit_count=1,
        changed_files=changed_files,
        additions=additions,
        deletions=deletions,
        top_paths=top_paths,
        author_login=author_login,
    )
    if include_summary_version:
        meta["summary_version"] = SUMMARY_METADATA_VERSION

    assert_no_forbidden_raw_keys(meta, field_name="work_events.summary_metadata")
    assert_no_forbidden_secret_keys(meta, field_name="work_events.summary_metadata")
    return meta


__all__ = [
    "MAX_SUMMARY_LINE_LEN",
    "SUMMARY_METADATA_VERSION",
    "build_deterministic_summary_line",
    "build_direct_commit_summary_metadata",
    "build_pr_summary_metadata",
    "derive_pr_state",
    "resolve_top_paths_and_extensions",
]
