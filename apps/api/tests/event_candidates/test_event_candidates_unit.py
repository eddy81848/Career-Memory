"""Pure unit tests for M3 Event Candidate Builder models & deterministic review flags."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from career_memory_api.event_candidates import (
    MAX_SUMMARY_LINE_LEN,
    SUMMARY_METADATA_VERSION,
    ReviewFlagCode,
    ReviewFlagInputs,
    build_deterministic_summary_line,
    build_direct_commit_summary_metadata,
    build_pr_summary_metadata,
    evaluate_review_flags,
    extract_component_bucket,
    has_mixed_purpose_signals,
    is_generic_title,
)
from career_memory_api.event_candidates.postgres_builder import (
    _abbreviate_sha,
    _extract_first_line_title,
    _is_placeholder_title,
)
from career_memory_api.schema_contracts.enums import PrAssociationState, WorkEventAnchorMode
from career_memory_api.schema_contracts.metadata_guard import (
    assert_no_forbidden_raw_keys,
    assert_no_forbidden_secret_keys,
)


@pytest.mark.parametrize(
    "title",
    [
        "",
        "   ",
        "fix",
        "Fix",
        "update",
        "wip",
        "WIP",
        "misc",
        "chore",
        "fix: minor update",
        "chore: cleanup",
        "WIP: temp changes",
        "bugfix #123",
        "SYN-101 fix",
        "abc",
    ],
)
def test_generic_titles_are_flagged(title: str) -> None:
    assert is_generic_title(title) is True
    flags = evaluate_review_flags(
        ReviewFlagInputs(anchor_mode=WorkEventAnchorMode.PR, title=title)
    )
    assert ReviewFlagCode.GENERIC_TITLE_OR_SUMMARY in flags


@pytest.mark.parametrize(
    "title",
    [
        "Add idempotent payment retry guard",
        "Hotfix: raise circuit breaker timeout from 2s to 5s on edge router",
        "Throttle webhook burst retries for SYN-101",
        "Refactor auth header parser and add monthly CSV export",
        "Fix race condition in settlement ledger commit",
    ],
)
def test_specific_titles_are_not_flagged_as_generic(title: str) -> None:
    assert is_generic_title(title) is False
    flags = evaluate_review_flags(
        ReviewFlagInputs(anchor_mode=WorkEventAnchorMode.PR, title=title)
    )
    assert ReviewFlagCode.GENERIC_TITLE_OR_SUMMARY not in flags


def test_placeholder_titles_are_not_falsely_flagged() -> None:
    assert _is_placeholder_title("PR #101") is True
    assert _is_placeholder_title("Direct commit 201000000000 on main") is True
    assert is_generic_title("PR #101", is_placeholder=True) is False


def test_extract_component_bucket_separates_prod_and_test_companions() -> None:
    assert extract_component_bucket("src/settlement/retry_guard.py") == ("src/settlement", False)
    assert extract_component_bucket("tests/test_retry_guard.py") == ("tests", True)
    assert extract_component_bucket("src/middleware/auth_header.py") == ("src/middleware", False)
    assert extract_component_bucket("src/export/csv_stream.py") == ("src/export", False)
    assert extract_component_bucket("services/billing/proration.py") == ("services/billing", False)
    assert extract_component_bucket("infra/terraform/main.tf") == ("infra", False)


def test_ev001_single_purpose_pr_with_tests_not_flagged_mixed_purpose() -> None:
    flags = evaluate_review_flags(
        ReviewFlagInputs(
            anchor_mode=WorkEventAnchorMode.PR,
            title="Add idempotent payment retry guard",
            commit_changed_path_groups=(
                ("src/settlement/retry_guard.py",),
                ("tests/test_retry_guard.py",),
            ),
        )
    )
    assert flags == ()


def test_ev007_mixed_purpose_pr_flags_without_auto_split() -> None:
    inputs = ReviewFlagInputs(
        anchor_mode=WorkEventAnchorMode.PR,
        title="Refactor auth header parser and add monthly CSV export",
        commit_changed_path_groups=(
            ("src/middleware/auth_header.py",),
            ("src/export/csv_stream.py",),
        ),
    )
    assert has_mixed_purpose_signals(inputs) is True
    flags = evaluate_review_flags(inputs)
    assert flags == (ReviewFlagCode.MIXED_PURPOSE_SIGNALS,)


def test_mixed_purpose_triggered_by_multi_top_level_dirs_and_conflicting_labels() -> None:
    multi_dir = ReviewFlagInputs(
        anchor_mode=WorkEventAnchorMode.PR,
        title="Update billing pipeline configuration",
        changed_paths=("auth/jwt.py", "billing/invoice.py", "infra/deploy.yaml"),
    )
    assert ReviewFlagCode.MIXED_PURPOSE_SIGNALS in evaluate_review_flags(multi_dir)

    conflicting_labels = ReviewFlagInputs(
        anchor_mode=WorkEventAnchorMode.PR,
        title="Adjust cache eviction policy",
        labels=("bug", "feature"),
    )
    assert ReviewFlagCode.MIXED_PURPOSE_SIGNALS in evaluate_review_flags(conflicting_labels)


def test_multiple_linked_issues_partial_skip_and_ambiguous_author_flags() -> None:
    flags = evaluate_review_flags(
        ReviewFlagInputs(
            anchor_mode=WorkEventAnchorMode.PR,
            title="Implement batch export throttling",
            linked_issue_keys=("101", "202"),
            has_partial_source_skipped=True,
            has_ambiguous_author_identity=True,
        )
    )
    assert flags == (
        ReviewFlagCode.AMBIGUOUS_AUTHOR_IDENTITY,
        ReviewFlagCode.MULTIPLE_LINKED_ISSUES,
        ReviewFlagCode.PARTIAL_SOURCE_SKIPPED,
    )

    # Single issue (even duplicated with different casing) does NOT trigger MULTIPLE_LINKED_ISSUES
    single_issue_flags = evaluate_review_flags(
        ReviewFlagInputs(
            anchor_mode=WorkEventAnchorMode.PR,
            title="Implement batch export throttling",
            linked_issue_keys=("SYN-101", "syn-101"),
        )
    )
    assert ReviewFlagCode.MULTIPLE_LINKED_ISSUES not in single_issue_flags


def test_direct_commit_confirmation_and_multi_parent_flags() -> None:
    single_parent_flags = evaluate_review_flags(
        ReviewFlagInputs(
            anchor_mode=WorkEventAnchorMode.DIRECT_COMMIT,
            title="Hotfix: raise circuit breaker timeout from 2s to 5s on edge router",
            parent_count=1,
            pr_association_state=PrAssociationState.NO_MATCH_OBSERVED,
        )
    )
    assert single_parent_flags == (
        ReviewFlagCode.DIRECT_COMMIT_ASSOCIATION_CONFIRMATION_NEEDED,
    )

    multi_parent_flags = evaluate_review_flags(
        ReviewFlagInputs(
            anchor_mode=WorkEventAnchorMode.DIRECT_COMMIT,
            title="Merge release branch into trunk",
            parent_count=2,
            pr_association_state=PrAssociationState.NO_MATCH_OBSERVED,
        )
    )
    assert multi_parent_flags == (
        ReviewFlagCode.DIRECT_COMMIT_ASSOCIATION_CONFIRMATION_NEEDED,
        ReviewFlagCode.REVIEW_REQUIRED_MULTI_PARENT,
    )


def test_first_line_title_strips_multiline_body_and_abbreviates_sha() -> None:
    raw = "\n  Hotfix: raise timeout  \n\nCANARY_BODY_MUST_NOT_LEAK\nline 2"
    assert _extract_first_line_title(raw) == "Hotfix: raise timeout"
    assert "CANARY_BODY_MUST_NOT_LEAK" not in (_extract_first_line_title(raw) or "")
    assert _abbreviate_sha("2010000000000000000000000000000000000001") == "201000000000"
    assert 7 <= len(_abbreviate_sha("2010000000000000000000000000000000000001")) <= 12


def test_c1_pr_summary_metadata_and_summary_line_pass_plan_c_and_secret_guards() -> None:
    c1 = datetime(2026, 10, 10, 9, 0, 0, tzinfo=UTC)
    c2 = datetime(2026, 10, 11, 14, 30, 0, tzinfo=UTC)
    meta = build_pr_summary_metadata(
        pr_metadata={
            "provider_number": 86,
            "state": "closed",
            "merged": True,
            "created_at": "2026-10-10T08:00:00Z",
            "merged_at": "2026-10-11T16:00:00Z",
            "commit_count": 3,
            "changed_files_count": 8,
            "additions": 120,
            "deletions": 30,
            "author_login": "alice",
            "html_url": "https://github.com/acme/career-memory/pull/86",
            "base_ref": "main",
            "head_ref": "feat/summary",
        },
        provider_object_id="86",
        default_branch="main",
        pr_number=86,
        review_flags=(),
        labels=("backend", "ux"),
        linked_issue_count=2,
        commit_timestamps=(c1, c2),
        matched_commit_count=2,
        raw_file_paths=(
            "apps/web/src/a.tsx",
            "apps/web/src/b.tsx",
            "apps/api/src/c.py",
        ),
    )

    assert_no_forbidden_raw_keys(meta, field_name="summary_metadata")
    assert_no_forbidden_secret_keys(meta, field_name="summary_metadata")
    assert meta["activity_kind"] == "PULL_REQUEST"
    assert meta["pr_number"] == 86
    assert meta["pr_state"] == "MERGED"
    assert meta["opened_at"] == "2026-10-10T08:00:00Z"
    assert meta["merged_at"] == "2026-10-11T16:00:00Z"
    assert meta["first_commit_at"] == "2026-10-10T09:00:00Z"
    assert meta["last_commit_at"] == "2026-10-11T14:30:00Z"
    assert meta["commit_count"] == 3
    assert meta["changed_files"] == 8
    assert meta["additions"] == 120
    assert meta["deletions"] == 30
    assert meta["top_paths"] == ["apps/web", "apps/api"]
    assert meta["file_extensions"] == [".tsx", ".py"]
    assert meta["labels"] == ["backend", "ux"]
    assert meta["linked_issue_count"] == 2
    assert meta["author_login"] == "alice"
    assert meta["html_url"] == "https://github.com/acme/career-memory/pull/86"
    assert meta["summary_version"] == SUMMARY_METADATA_VERSION
    assert meta["summary_line"] == "PR #86 · 커밋 3개 · 파일 8개 변경(+120/−30) · 주요 경로 apps/web, apps/api"
    assert len(meta["summary_line"]) <= MAX_SUMMARY_LINE_LEN

    # Merge-commit PR includes merge commit in total commit_count and top-line breakdown
    meta_with_merge = build_pr_summary_metadata(
        pr_metadata={
            "provider_number": 7,
            "state": "closed",
            "merged": True,
            "commit_count": 1,
            "changed_files_count": 21,
            "additions": 7928,
            "deletions": 72,
        },
        provider_object_id="7",
        default_branch="main",
        pr_number=7,
        review_flags=(),
        labels=(),
        linked_issue_count=1,
        commit_timestamps=(c1,),
        matched_commit_count=1,
        merge_commit_count=1,
    )
    assert_no_forbidden_raw_keys(meta_with_merge, field_name="summary_metadata")
    assert meta_with_merge["commit_count"] == 2
    assert meta_with_merge["work_commit_count"] == 1
    assert meta_with_merge["merge_commit_count"] == 1
    assert meta_with_merge["summary_line"] == "PR #7 · 커밋 2개 (작업 1 + 머지 1) · 파일 21개 변경(+7928/−72)"


def test_c1_direct_commit_summary_metadata_and_partial_fallback() -> None:
    ts = datetime(2026, 10, 12, 11, 0, 0, tzinfo=UTC)
    sha = "efe2510" + "0" * 33
    meta = build_direct_commit_summary_metadata(
        commit_metadata={
            "author_login": "bob",
            "html_url": f"https://github.com/acme/app/commit/{sha}",
            "created_at": "2026-10-12T10:55:00Z",
        },
        commit_sha=sha,
        abbreviated_sha=sha[:12],
        default_branch="main",
        parent_count=1,
        committed_at=ts,
        review_flags=(ReviewFlagCode.DIRECT_COMMIT_ASSOCIATION_CONFIRMATION_NEEDED,),
    )
    assert_no_forbidden_raw_keys(meta, field_name="summary_metadata")
    assert_no_forbidden_secret_keys(meta, field_name="summary_metadata")
    assert meta["activity_kind"] == "DIRECT_COMMIT"
    assert meta["commit_count"] == 1
    assert meta["first_commit_at"] == "2026-10-12T10:55:00Z"
    assert meta["last_commit_at"] == "2026-10-12T11:00:00Z"
    assert meta["author_login"] == "bob"
    assert meta["html_url"] == f"https://github.com/acme/app/commit/{sha}"
    assert meta["summary_version"] == SUMMARY_METADATA_VERSION
    assert meta["summary_line"] == "main 직접 커밋 efe2510 · 작성자 @bob"
    assert "changed_files" not in meta
    assert "additions" not in meta

    # Verify summary_line truncates gracefully to <= 240 chars even with very long path segments
    long_line = build_deterministic_summary_line(
        activity_kind="PULL_REQUEST",
        pr_number=999,
        commit_count=12,
        changed_files=50,
        additions=1234,
        deletions=567,
        top_paths=("a" * 100, "b" * 100, "c" * 100),
    )
    assert len(long_line) <= MAX_SUMMARY_LINE_LEN

