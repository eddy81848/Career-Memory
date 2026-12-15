"""Unit tests for C1 WorkEventActivitySummary permissive parsing and sanitization."""

from __future__ import annotations

from career_memory_api.event_candidates.summary_builder import (
    is_merge_pr_commit_subject,
    is_redundant_pr_merge_commit,
    normalize_commit_sha_for_match,
)
from career_memory_api.work_events.models import (
    WorkEventActivitySummary,
    extract_activity_summary,
)


def test_extract_activity_summary_returns_none_for_missing_or_empty_metadata() -> None:
    assert extract_activity_summary(None) is None
    assert extract_activity_summary({}) is None
    assert extract_activity_summary({"review_flags": ["DIRECT_COMMIT_UNVERIFIED"]}) is None


def test_extract_activity_summary_parses_full_pr_and_direct_commit_payloads() -> None:
    pr_meta = {
        "activity_kind": "PULL_REQUEST",
        "pr_number": 42,
        "pr_state": "MERGED",
        "opened_at": "2026-10-01T10:00:00Z",
        "merged_at": "2026-10-02T14:30:00Z",
        "first_commit_at": "2026-10-01T09:50:00Z",
        "last_commit_at": "2026-10-02T14:00:00Z",
        "commit_count": 7,
        "changed_files": 12,
        "additions": 340,
        "deletions": 85,
        "top_paths": ["apps/api/src/router.py", "apps/api/tests/test_router.py"],
        "file_extensions": [".py", ".sql"],
        "labels": ["perf", "backend"],
        "linked_issue_count": 2,
        "author_login": "seoyeon-dev",
        "html_url": "https://github.com/seoyeon-dev/ledger-engine/pull/42",
        "summary_line": "이벤트 상세·확정 경로 SQL 배치화로 504 타임아웃 해소",
        "summary_version": 1,
    }
    parsed = extract_activity_summary(pr_meta)
    assert isinstance(parsed, WorkEventActivitySummary)
    assert parsed.activity_kind == "PULL_REQUEST"
    assert parsed.pr_number == 42
    assert parsed.pr_state == "MERGED"
    assert parsed.opened_at == "2026-10-01T10:00:00Z"
    assert parsed.merged_at == "2026-10-02T14:30:00Z"
    assert parsed.commit_count == 7
    assert parsed.changed_files == 12
    assert parsed.additions == 340
    assert parsed.deletions == 85
    assert parsed.top_paths == ["apps/api/src/router.py", "apps/api/tests/test_router.py"]
    assert parsed.file_extensions == [".py", ".sql"]
    assert parsed.labels == ["perf", "backend"]
    assert parsed.linked_issue_count == 2
    assert parsed.author_login == "seoyeon-dev"
    assert parsed.html_url == "https://github.com/seoyeon-dev/ledger-engine/pull/42"
    assert parsed.summary_line == "이벤트 상세·확정 경로 SQL 배치화로 504 타임아웃 해소"
    assert parsed.summary_version == 1

    dc_parsed = extract_activity_summary(
        {
            "activity_kind": "direct_commit",
            "first_commit_at": "2026-10-03T12:00:00+00:00",
            "last_commit_at": "2026-10-03T12:00:00+00:00",
            "commit_count": 1,
            "html_url": "https://github.com/seoyeon-dev/ledger-engine/commit/abcdef1234567",
            "summary_line": "단일 커밋 요약",
        }
    )
    assert dc_parsed is not None
    assert dc_parsed.activity_kind == "DIRECT_COMMIT"
    assert dc_parsed.pr_number is None
    assert dc_parsed.commit_count == 1
    assert dc_parsed.html_url == "https://github.com/seoyeon-dev/ledger-engine/commit/abcdef1234567"


def test_extract_activity_summary_tolerates_malformed_types_non_github_urls_and_caps() -> None:
    malformed = {
        "activity_kind": "NOT_A_KIND",
        "pr_number": "42",
        "pr_state": 123,
        "opened_at": "not-a-date",
        "merged_at": 999999,
        "commit_count": True,  # bool must be rejected for int
        "changed_files": -3,
        "additions": 10.5,
        "deletions": 0,
        "top_paths": [f"dir/file_{i}.py" for i in range(10)],
        "file_extensions": [".py", ".ts", ".tsx", ".sql", ".md", ".json", 42],
        "labels": "not-a-list",
        "linked_issue_count": -1,
        "author_login": "  " + "a" * 150,
        "html_url": "https://evil.example.com/owner/repo/pull/1",
        "summary_line": "가" * 300,
        "summary_version": 0,
    }
    parsed = extract_activity_summary(malformed)
    assert parsed is not None
    assert parsed.activity_kind is None
    assert parsed.pr_number is None
    assert parsed.pr_state is None
    assert parsed.opened_at is None
    assert parsed.merged_at is None
    assert parsed.commit_count is None
    assert parsed.changed_files is None
    assert parsed.additions is None
    assert parsed.deletions == 0
    assert parsed.top_paths == [f"dir/file_{i}.py" for i in range(5)]
    assert parsed.file_extensions == [".py", ".ts", ".tsx", ".sql", ".md"]
    assert parsed.labels is None
    assert parsed.linked_issue_count is None
    assert parsed.author_login == "a" * 100
    assert parsed.html_url is None
    assert parsed.summary_line == "가" * 240
    assert parsed.summary_version is None

    # Non-GitHub URL alone (no other valid fields) collapses to None
    for bad_url in (
        "http://github.com/owner/repo/pull/1",
        "https://github.com.evil.test/owner/repo/pull/1",
        "javascript:alert(1)",
        "https://github.com/owner/repo\nX-Injected: 1",
    ):
        assert extract_activity_summary({"html_url": bad_url}) is None


def test_is_redundant_pr_merge_commit_distinguishes_merge_squash_rebase_and_ff() -> None:
    head_sha = "c9634093f56e8ab906332248a89143949c00fb7e"
    merge_sha = "1343536808df52ffad6a38a271f5a7b9fd9b6647"

    # 1. Legacy merge-commit PR (missing subject & parent_count): head_sha + merge_commit_sha both present
    assert normalize_commit_sha_for_match(f"commit:{merge_sha.upper()}") == merge_sha
    assert is_redundant_pr_merge_commit(
        commit_sha=merge_sha,
        commit_subject=None,
        pr_merge_sha=merge_sha,
        pr_head_sha=head_sha,
        all_pr_commit_shas=[head_sha, merge_sha],
        reported_pr_commit_count=1,
    )
    assert not is_redundant_pr_merge_commit(
        commit_sha=head_sha,
        commit_subject=None,
        pr_merge_sha=merge_sha,
        pr_head_sha=head_sha,
        all_pr_commit_shas=[head_sha, merge_sha],
        reported_pr_commit_count=1,
    )

    # 2. Explicit GitHub merge subject or 2-parent merge commit
    assert is_merge_pr_commit_subject("Merge pull request #4 from eddy81848/feat/m3")
    assert is_redundant_pr_merge_commit(
        commit_sha="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        commit_subject="Merge pull request #4 from eddy81848/feat/m3",
        pr_merge_sha=None,
        pr_head_sha=None,
        all_pr_commit_shas=["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    )
    assert is_redundant_pr_merge_commit(
        commit_sha=merge_sha,
        commit_subject=None,
        pr_merge_sha=merge_sha,
        pr_head_sha=head_sha,
        all_pr_commit_shas=[merge_sha],
        commit_parent_count=2,
    )

    # 3. Squash-merge PR (2 branch commits squashed into 1 main commit = merge_commit_sha)
    squash_sha = "e980c1c7a9d47fa184d769ce59a0d6d2f7fc6a8f"
    assert not is_redundant_pr_merge_commit(
        commit_sha=squash_sha,
        commit_subject="perf(api,db,web): full-stack latency optimization (#110)",
        pr_merge_sha=squash_sha,
        pr_head_sha="2e130fe111111111111111111111111111111111",
        all_pr_commit_shas=[squash_sha],
        commit_parent_count=1,
        reported_pr_commit_count=2,
    )

    # 4. Rebase-merge PR (2 branch commits rebased to 2 new SHAs; merge_commit_sha == last rebased commit)
    rebased_1 = "1111111111111111111111111111111111111111"
    rebased_2 = "2222222222222222222222222222222222222222"
    orig_head = "9999999999999999999999999999999999999999"
    assert not is_redundant_pr_merge_commit(
        commit_sha=rebased_2,
        commit_subject="feat: second rebased commit",
        pr_merge_sha=rebased_2,
        pr_head_sha=orig_head,
        all_pr_commit_shas=[rebased_1, rebased_2],
        commit_parent_count=1,
        reported_pr_commit_count=2,
    )

    # 5. Fast-forward PR (merge_commit_sha == head_sha)
    assert not is_redundant_pr_merge_commit(
        commit_sha=head_sha,
        commit_subject="feat: fast forward",
        pr_merge_sha=head_sha,
        pr_head_sha=head_sha,
        all_pr_commit_shas=[head_sha, rebased_1],
    )


def test_extract_activity_summary_filters_merge_pull_request_subjects_for_pr() -> None:
    parsed = extract_activity_summary(
        {
            "activity_kind": "PULL_REQUEST",
            "pr_number": 4,
            "commit_count": 1,
            "commit_subjects": [
                "Merge pull request #4 from eddy81848/feat/m3",
                "feat(m3): implement builder",
            ],
        }
    )
    assert parsed is not None
    assert parsed.commit_subjects == ["feat(m3): implement builder"]
