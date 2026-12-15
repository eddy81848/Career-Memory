import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { normalizeWorkEventDetail } from "../../../adapters/event-review-http-transport";
import type {
  WorkEventDetailResponse,
  WorkEventSummaryItem,
} from "../../../domain/event-review-models";
import { Step2EventCuration } from "./Step2EventCuration";

function makeSummary(overrides: Partial<WorkEventSummaryItem>): WorkEventSummaryItem {
  return {
    event_id: "ev-default",
    workspace_id: "ws-1",
    source_resource_id: "res-1",
    anchor_mode: "PR",
    status: "CANDIDATE",
    version: 1,
    etag: 'W/"work-event-v1"',
    is_active_top_level: true,
    title: "feat(m3-t301): implement source-anchored PR & DIRECT_COMMIT candidate builder (#3)",
    problem: null,
    action: null,
    outcome: null,
    created_by: "RULE",
    occurred_start_at: "2026-11-10T00:00:00Z",
    occurred_end_at: "2026-11-10T01:00:00Z",
    reviewed_at: null,
    updated_at: "2026-11-10T01:00:00Z",
    review_flags: [],
    allowed_actions: ["CONFIRM", "EDIT", "REJECT", "SPLIT"],
    evidence_count: 3,
    context_count: 0,
    direct_commit_badge: null,
    composite_summary: null,
    policy_state: { status: "ACTIVE" },
    ...overrides,
  };
}

describe("Step2EventCuration commit count breakdown and MERGE commit badges", () => {
  it("normalizes is_merge_commit from API detail JSON", () => {
    const normalized = normalizeWorkEventDetail({
      event_id: "ev-pr4",
      workspace_id: "ws-1",
      source_resource_id: "res-1",
      anchor_mode: "PR",
      status: "CANDIDATE",
      version: 1,
      etag: 'W/"work-event-v1"',
      is_active_top_level: true,
      title: "PR #4 title",
      created_by: "RULE",
      occurred_start_at: "2026-11-10T00:00:00Z",
      occurred_end_at: "2026-11-10T01:00:00Z",
      updated_at: "2026-11-10T01:00:00Z",
      review_flags: [],
      allowed_actions: ["CONFIRM"],
      evidence_count: 2,
      context_count: 0,
      policy_state: "ALLOWED",
      evidence_memberships: [
        {
          relation_id: "rel-work",
          source_object_id: "so-work",
          object_type: "COMMIT",
          provider_object_id: "c9634093f56e8ab906332248a89143949c00fb7e",
          relation_type: "PR_COMMIT",
          origin: "SOURCE",
          title: "feat(m3): implement builder",
          is_merge_commit: false,
          created_at: "2026-11-10T00:00:00Z",
        },
        {
          relation_id: "rel-merge",
          source_object_id: "so-merge",
          object_type: "COMMIT",
          provider_object_id: "1343536808df52ffad6a38a271f5a7b9fd9b6647",
          relation_type: "PR_COMMIT",
          origin: "SOURCE",
          title: "PR #4 머지 커밋",
          subtitle: "GitHub 자동 병합 커밋 · @eddy81848",
          is_merge_commit: true,
          created_at: "2026-11-10T00:00:00Z",
        },
      ],
      context_relations: [],
      cannot_link_constraints: {
        source_object_ids: [],
        peer_event_ids: [],
        constraints: [],
      },
      downstream_impact: {
        fact_count: 0,
        claim_count: 0,
        export_count: 0,
        stale_fact_count: 0,
        stale_claim_count: 0,
      },
      version_history: [],
      review_actions: [],
    });

    expect(normalized.evidence_memberships[0].is_merge_commit).toBe(false);
    expect(normalized.evidence_memberships[1].is_merge_commit).toBe(true);
  });

  it("renders exact commit breakdown for merge-commit PRs and squash-merge PRs", async () => {
    const user = userEvent.setup();

    const pr4Summary = makeSummary({
      event_id: "ev-pr4",
      evidence_count: 3,
      activity_summary: {
        activity_kind: "PULL_REQUEST",
        pr_number: 4,
        pr_state: "MERGED",
        commit_count: 1,
        changed_files: 9,
        additions: 5077,
        deletions: 0,
        top_paths: ["apps/api"],
        summary_line: "PR #4 · 커밋 1개 · 파일 9개 변경(+5077/−0) · 주요 경로 apps/api",
        commit_subjects: [
          "feat(m3): implement source-anchored PR/DIRECT_COMMIT event candidate builder (T-301, T-301A)",
        ],
      },
    });

    const pr110Summary = makeSummary({
      event_id: "ev-pr110",
      title: "perf(api,db,web): full-stack latency optimization (#110)",
      evidence_count: 2,
      activity_summary: {
        activity_kind: "PULL_REQUEST",
        pr_number: 110,
        pr_state: "MERGED",
        commit_count: 2,
        summary_line: "PR #110 · 커밋 2개",
      },
    });

    const detailsById: Record<string, WorkEventDetailResponse> = {
      "ev-pr4": {
        ...pr4Summary,
        primary_anchor_source_object_id: "so-pr4",
        anchor_scope: null,
        composite_details: null,
        evidence_memberships: [
          {
            membership_id: "m-pr4",
            source_object_id: "so-pr4",
            object_type: "PULL_REQUEST",
            provider_object_id: "4",
            relation_class: "MUST_LINK",
            relation_type: "PRIMARY_ANCHOR",
            origin: "SOURCE",
            title: pr4Summary.title,
            subtitle: "@eddy81848",
          },
          {
            membership_id: "m-work",
            source_object_id: "so-work",
            object_type: "COMMIT",
            provider_object_id: "c9634093f56e8ab906332248a89143949c00fb7e",
            relation_class: "MUST_LINK",
            relation_type: "PR_COMMIT",
            origin: "SOURCE",
            title:
              "feat(m3): implement source-anchored PR/DIRECT_COMMIT event candidate builder (T-301, T-301A)",
            subtitle: "@eddy81848",
            is_merge_commit: false,
          },
          {
            membership_id: "m-merge",
            source_object_id: "so-merge",
            object_type: "COMMIT",
            provider_object_id: "1343536808df52ffad6a38a271f5a7b9fd9b6647",
            relation_class: "MUST_LINK",
            relation_type: "PR_COMMIT",
            origin: "SOURCE",
            title: "PR #4 머지 커밋",
            subtitle: "GitHub 자동 병합 커밋 · @eddy81848",
            is_merge_commit: true,
          },
        ],
        context_relations: [],
        cannot_link_constraints: {
          source_object_ids: [],
          peer_event_ids: [],
          constraints: [],
        },
        downstream_impact: {
          fact_count: 3,
          claim_count: 0,
          export_count: 0,
          stale_fact_count: 0,
          stale_claim_count: 0,
          processing_status: "NOT_STARTED",
        },
        version_history: [],
        review_actions: [],
      },
      "ev-pr110": {
        ...pr110Summary,
        primary_anchor_source_object_id: "so-pr110",
        anchor_scope: null,
        composite_details: null,
        evidence_memberships: [
          {
            membership_id: "m-pr110",
            source_object_id: "so-pr110",
            object_type: "PULL_REQUEST",
            provider_object_id: "110",
            relation_class: "MUST_LINK",
            relation_type: "PRIMARY_ANCHOR",
            origin: "SOURCE",
            title: pr110Summary.title,
          },
          {
            membership_id: "m-squash",
            source_object_id: "so-squash",
            object_type: "COMMIT",
            provider_object_id: "e980c1c7a9d47fa184d769ce59a0d6d2f7fc6a8f",
            relation_class: "MUST_LINK",
            relation_type: "PR_COMMIT",
            origin: "SOURCE",
            title: "perf(api,db,web): full-stack latency optimization (#110)",
            is_merge_commit: false,
          },
        ],
        context_relations: [],
        cannot_link_constraints: {
          source_object_ids: [],
          peer_event_ids: [],
          constraints: [],
        },
        downstream_impact: {
          fact_count: 0,
          claim_count: 0,
          export_count: 0,
          stale_fact_count: 0,
          stale_claim_count: 0,
          processing_status: "NOT_STARTED",
        },
        version_history: [],
        review_actions: [],
      },
    };

    const onLoadEventDetail = vi.fn(async (eventId: string) => ({
      ok: true,
      detail: detailsById[eventId],
    }));

    render(
      <Step2EventCuration
        workEvents={[pr4Summary, pr110Summary]}
        selectedEventIds={[]}
        currentStep={2}
        llm={{
          configured: true,
          provider: "gemini",
          model: "gemini-2.5-flash",
          keyHint: "AIza...1234",
          consentAcknowledged: true,
          verifiedAt: "2026-11-10T01:00:00Z",
          latencyMs: 120,
          presets: [],
        }}
        mode="hosted"
        busy={false}
        onToggleSelect={vi.fn()}
        onSelectAll={vi.fn()}
        onClearSelection={vi.fn()}
        onConfirmEvents={vi.fn(async () => {})}
        onExcludeEvents={vi.fn(async () => {})}
        onRestoreEvents={vi.fn(async () => {})}
        onEditEvent={vi.fn(async () => ({ ok: true }))}
        onMergeEvents={vi.fn(async () => ({ ok: true }))}
        onDissolveEvent={vi.fn(async () => ({ ok: true }))}
        onSplitEvent={vi.fn(async () => ({ ok: true }))}
        onLoadEventDetail={onLoadEventDetail}
        onRefreshEvents={vi.fn(async () => {})}
        onProceedToClaimGeneration={vi.fn(async () => {})}
        onOpenLlmSettings={vi.fn()}
        onRequestRerunFromStep2={vi.fn()}
        onReturnToCurrentStep={vi.fn()}
      />
    );

    // 1. Expand PR #4 (1 work commit + 1 GitHub merge commit)
    const expandButtons = screen.getAllByRole("button", { name: /근거 · 컨텍스트 보기/ });
    await user.click(expandButtons[0]);

    const pr4Heading = await screen.findByTestId("event-evidence-heading-ev-pr4");
    expect(pr4Heading).toHaveTextContent(
      "MUST_LINK 핵심 근거 (3건 · PR 커밋 1개 + 머지 커밋 1개)"
    );

    const mergeRow = screen.getByTestId("event-evidence-item-so-merge");
    expect(mergeRow).toHaveTextContent("MERGE");
    expect(mergeRow).toHaveTextContent("Merge 1343536 · PR #4 머지 커밋");
    expect(mergeRow).toHaveTextContent("GitHub 자동 병합 커밋");

    const workRow = screen.getByTestId("event-evidence-item-so-work");
    expect(workRow).toHaveTextContent("COMMIT");
    expect(workRow).toHaveTextContent("c963409 · feat(m3): implement source-anchored");

    // 2. Expand PR #110 (2 branch commits squashed into 1 main commit)
    await user.click(expandButtons[1]);
    const pr110Heading = await screen.findByTestId("event-evidence-heading-ev-pr110");
    expect(pr110Heading).toHaveTextContent(
      "MUST_LINK 핵심 근거 (2건 · PR 커밋 2개 → 스쿼시 병합 커밋 1개)"
    );
  });
});
