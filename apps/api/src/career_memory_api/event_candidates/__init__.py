"""M3 Event Candidate Builder (`T-301` + `T-301A`).

Source-anchored ``PR`` and 1:1 ``DIRECT_COMMIT`` candidate builder, source
relation linker (``MUST_LINK`` / ``CONTEXT_ONLY`` / ``CANNOT_LINK`` precedence),
and deterministic review-flag evaluator operating strictly on Plan C metadata.
"""

from __future__ import annotations

from career_memory_api.event_candidates.flags import (
    ReviewFlagInputs,
    evaluate_review_flags,
    extract_component_bucket,
    has_mixed_purpose_signals,
    is_generic_title,
)
from career_memory_api.event_candidates.models import (
    DIRECT_COMMIT_ASSOCIATION_NOTE,
    DIRECT_COMMIT_BADGE_CODE,
    BuiltCandidateSummary,
    BuiltMembershipSummary,
    CandidateBuildErrorCode,
    CandidateBuildRequest,
    CandidateBuildResult,
    CandidateBuildStatus,
    EventRelationType,
    ReviewFlagCode,
)
from career_memory_api.event_candidates.postgres_builder import (
    BeforeCommitHook,
    ConnectionFactory,
    PostgresEventCandidateBuilder,
)
from career_memory_api.event_candidates.summary_builder import (
    MAX_SUMMARY_LINE_LEN,
    SUMMARY_METADATA_VERSION,
    build_deterministic_summary_line,
    build_direct_commit_summary_metadata,
    build_pr_summary_metadata,
    derive_pr_state,
    resolve_top_paths_and_extensions,
)
from career_memory_api.event_candidates.summary_enricher import (
    DEFAULT_MAX_EVENTS_PER_RECOVER_PASS,
    DEFAULT_MAX_GITHUB_REQUESTS_PER_RECOVER_PASS,
    EventSummaryBackfillEnricher,
    SummaryBackfillResult,
)

__all__ = [
    "BeforeCommitHook",
    "BuiltCandidateSummary",
    "BuiltMembershipSummary",
    "CandidateBuildErrorCode",
    "CandidateBuildRequest",
    "CandidateBuildResult",
    "CandidateBuildStatus",
    "ConnectionFactory",
    "DEFAULT_MAX_EVENTS_PER_RECOVER_PASS",
    "DEFAULT_MAX_GITHUB_REQUESTS_PER_RECOVER_PASS",
    "DIRECT_COMMIT_ASSOCIATION_NOTE",
    "DIRECT_COMMIT_BADGE_CODE",
    "EventRelationType",
    "EventSummaryBackfillEnricher",
    "MAX_SUMMARY_LINE_LEN",
    "PostgresEventCandidateBuilder",
    "ReviewFlagCode",
    "ReviewFlagInputs",
    "SUMMARY_METADATA_VERSION",
    "SummaryBackfillResult",
    "build_deterministic_summary_line",
    "build_direct_commit_summary_metadata",
    "build_pr_summary_metadata",
    "derive_pr_state",
    "evaluate_review_flags",
    "extract_component_bucket",
    "has_mixed_purpose_signals",
    "is_generic_title",
    "resolve_top_paths_and_extensions",
]
