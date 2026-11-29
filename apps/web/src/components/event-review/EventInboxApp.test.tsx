import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BulkConfirmWorkEventsInput,
  DissolveWorkEventInput,
  EventReviewResult,
  MergeWorkEventsInput,
} from "@/adapters/event-review-adapter";
import { MockEventReviewAdapter } from "@/adapters/mock-event-review-adapter";
import { MockFixtureImportAdapter } from "@/adapters/mock-fixture-adapter";
import { ImportJourneyApp } from "@/components/ImportJourneyApp";
import type {
  BulkConfirmWorkEventsResponse,
  DissolveWorkEventResponse,
  MergeWorkEventsResponse,
  WorkEventDetailResponse,
  WorkEventListResponse,
} from "@/domain/event-review-models";
import { EventInboxApp } from "./EventInboxApp";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function openSimulatorIfClosed(user: ReturnType<typeof userEvent.setup>) {
  const trigger = await screen.findByTestId("event-review-simulator-trigger");
  if (trigger.getAttribute("data-state") !== "open") {
    await user.click(trigger);
  }
}

async function openTechnicalDetailsIfClosed(
  user: ReturnType<typeof userEvent.setup>
) {
  const trigger = await screen.findByTestId("event-technical-details-trigger");
  if (trigger.getAttribute("data-state") !== "open") {
    await user.click(trigger);
  }
}

afterEach(() => {
  cleanup();
});

describe("ImportJourneyApp -> Event Inbox entry gate (Product Spec §5)", () => {
  it("does NOT expose Event Inbox CTA for PARTIAL / FAILED / BLOCKED_POLICY, and enables it strictly after SUCCESS + import_ready=true", async () => {
    const user = userEvent.setup();
    const importAdapter = new MockFixtureImportAdapter({
      latencyMs: 0,
      disableBrowserStorage: true,
      initialScenario: "partial_non_retryable",
    });
    const eventAdapter = new MockEventReviewAdapter({ latencyMs: 0 });

    render(
      <ImportJourneyApp
        adapter={importAdapter}
        harness={importAdapter}
        eventReviewAdapter={eventAdapter}
        eventReviewHarness={eventAdapter}
        pollIntervalMs={20}
      />
    );

    await screen.findByRole("radio", { name: /ledger-engine/i });
    await user.click(screen.getByTestId("start-import-button"));
    await waitFor(() => {
      expect(screen.getByTestId("run-status-banner")).toHaveAttribute(
        "data-run-status",
        "partial"
      );
    });
    expect(screen.queryByTestId("enter-event-inbox-cta")).not.toBeInTheDocument();
    expect(screen.queryByTestId("event-inbox-root")).not.toBeInTheDocument();

    // BLOCKED_POLICY must also keep Event Inbox blocked
    await user.click(screen.getByRole("button", { name: "진행 결과 초기화" }));
    await user.selectOptions(
      screen.getByLabelText(/응답 시나리오/i),
      "success_blocked_policy"
    );
    await user.click(screen.getByTestId("start-import-button"));
    await waitFor(() => {
      expect(screen.getByTestId("processing-blocked-notice")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("enter-event-inbox-cta")).not.toBeInTheDocument();

    // SUCCESS + import_ready=true + COMPLETE enables Event Inbox CTA & tab switch
    await user.click(screen.getByRole("button", { name: "진행 결과 초기화" }));
    await user.selectOptions(
      screen.getByLabelText(/응답 시나리오/i),
      "success_full"
    );
    await user.click(screen.getByTestId("start-import-button"));
    await waitFor(() => {
      expect(screen.getByTestId("enter-event-inbox-cta")).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("enter-event-inbox-cta"));
    expect(await screen.findByTestId("event-inbox-root")).toBeInTheDocument();
    expect(await screen.findByTestId("active-event-count")).toHaveTextContent(
      "5건"
    );
  });
});

describe("EventInboxApp — Everyday Korean UX, Progressive Disclosure & Curation Invariants", () => {
  it("hides internal milestone/enum jargon on the default view, collapses simulator by default, and reveals technical details via progressive disclosure", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    await screen.findByTestId("event-detail-panel");

    // Default visible surface MUST NOT expose internal milestone or enum codes
    const visibleText = document.body.textContent ?? "";
    expect(visibleText).toContain("경력 이벤트 검토");
    expect(visibleText).toContain("감지된 활동 묶음");
    expect(visibleText).not.toContain("M3 EVENT INBOX");
    expect(visibleText).not.toContain("M3 Event Inbox");
    expect(visibleText).not.toContain("USER_COMPOSITE");
    expect(visibleText).not.toContain("DIRECT_COMMIT");
    expect(visibleText).not.toContain("MUST_LINK");
    expect(visibleText).not.toContain("CONTEXT_ONLY");
    expect(visibleText).not.toContain("CANNOT_LINK");
    expect(visibleText).not.toContain("CANDIDATE");
    expect(visibleText).not.toContain("CONFIRMED");
    expect(visibleText).not.toContain("SUPERSEDED");

    // Simulator bar is collapsed by default
    const simTrigger = screen.getByTestId("event-review-simulator-trigger");
    expect(simTrigger).toHaveAttribute("data-state", "closed");

    // Single Primary button hierarchy: pending event has "이 이벤트 확정하기" as the sole primary CTA
    const toolbar = screen.getByTestId("event-curation-actions");
    const primaryButtonsPending = toolbar.querySelectorAll(".ui-btn--primary");
    expect(primaryButtonsPending).toHaveLength(1);
    expect(primaryButtonsPending[0]).toHaveTextContent("이 이벤트 확정하기");

    // Confirmed composite switches single Primary CTA to "성과 문장 검토로 이동"
    await user.click(screen.getByTestId("select-event-evt_comp_301"));
    await waitFor(() => {
      expect(screen.getByTestId("detail-status-badge")).toHaveTextContent("확정됨");
    });
    const confirmedToolbar = screen.getByTestId("event-curation-actions");
    const primaryButtonsConfirmed =
      confirmedToolbar.querySelectorAll(".ui-btn--primary");
    expect(primaryButtonsConfirmed).toHaveLength(1);
    expect(primaryButtonsConfirmed[0]).toHaveTextContent("성과 문장 검토로 이동");

    // Progressive disclosure reveals technical identifiers & version metadata
    await openTechnicalDetailsIfClosed(user);
    expect(screen.getByTestId("detail-version-badge")).toHaveTextContent("v2");
    expect(screen.getByTestId("detail-technical-ids")).toHaveTextContent("evt_comp_301");
    expect(screen.getByTestId("detail-technical-ids")).toHaveTextContent("USER_COMPOSITE");
    expect(screen.getByTestId("detail-technical-ids")).toHaveTextContent("policy_state: ACTIVE");
  });

  it("renders DIRECT_COMMIT badges with dynamic default_branch (main & trunk), abbreviated_sha, and everyday confirmation notice", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    // Select main DIRECT_COMMIT
    await user.click(await screen.findByTestId("select-event-evt_dc_209"));
    const dcBox = await screen.findByTestId("direct-commit-detail-box");
    expect(dcBox).toHaveTextContent("커밋 이력 기반");
    expect(dcBox).toHaveTextContent("main 브랜치 · 커밋 a8f3c1e");
    expect(dcBox).toHaveTextContent(
      "연결된 Pull Request가 확인되지 않은 기본 브랜치 커밋입니다"
    );

    // Select trunk DIRECT_COMMIT (verifies non-hardcoded provider-reported default_branch)
    await user.click(screen.getByTestId("select-event-evt_dc_215"));
    await waitFor(() => {
      expect(screen.getByTestId("direct-commit-meta-chip")).toHaveTextContent(
        "trunk 브랜치"
      );
    });
    expect(screen.getByTestId("direct-commit-meta-chip")).toHaveTextContent(
      "9c4e2b0"
    );
    expect(
      screen.getByTestId("review-flag-REVIEW_REQUIRED_MULTI_PARENT")
    ).toBeInTheDocument();
  });

  it("strictly separates core evidence from reference activities and renders Confirm -> /actions/confirm, Edit, and Exclude non-deletion notice", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    await screen.findByTestId("event-detail-panel");

    // Strict separation between core evidence (MUST_LINK) and reference activities (CONTEXT_ONLY)
    const mustLinkSection = screen.getByTestId("must-link-section");
    const contextOnlySection = screen.getByTestId("context-only-section");
    expect(mustLinkSection).toHaveTextContent("핵심 근거");
    expect(mustLinkSection).toHaveTextContent("PR#104");
    expect(mustLinkSection).not.toHaveTextContent("ISSUE#41");
    expect(contextOnlySection).toHaveTextContent("참고 활동");
    expect(contextOnlySection).toHaveTextContent("직접 근거에는 포함되지 않습니다");
    expect(contextOnlySection).toHaveTextContent("ISSUE#41");
    expect(contextOnlySection).toHaveTextContent("ISSUE#48");

    // Confirm MUST call /actions/confirm (NEVER /keep)
    await user.click(screen.getByTestId("action-keep-button"));
    await waitFor(() => {
      expect(screen.getByTestId("detail-status-badge")).toHaveTextContent(
        "확정됨"
      );
    });
    expect(adapter.confirmCallCount).toBe(1);
    expect(adapter.lastMutationPath).toBe("/v1/work-events/evt_pr_104/actions/confirm");
    expect(adapter.requestedPaths.some((p) => p.includes("/keep"))).toBe(false);

    // Edit creates new CANDIDATE version
    await user.click(screen.getByTestId("action-edit-button"));
    const titleInput = screen.getByTestId("edit-title-input");
    await user.clear(titleInput);
    await user.type(titleInput, "PR #104 수정된 제목");
    await user.click(screen.getByTestId("submit-edit-button"));
    await waitFor(() => {
      expect(screen.getByTestId("detail-event-title")).toHaveTextContent(
        "PR #104 수정된 제목"
      );
    });
    expect(screen.getByTestId("event-detail-panel")).toHaveAttribute(
      "data-event-version",
      "3"
    );
    expect(screen.getByTestId("detail-status-badge")).toHaveTextContent(
      "검토 대기"
    );
    await openTechnicalDetailsIfClosed(user);
    expect(screen.getByTestId("detail-version-badge")).toHaveTextContent("v3");

    // Exclude shows explicit non-deletion notice and transitions to REJECTED
    await user.click(screen.getByTestId("action-exclude-button"));
    expect(screen.getByTestId("exclude-non-deletion-notice")).toHaveTextContent(
      "원본 GitHub 기록과 저장소 데이터는 삭제되지 않습니다"
    );
    await user.click(screen.getByTestId("confirm-exclude-submit-button"));
    await waitFor(() => {
      expect(screen.getByTestId("detail-status-badge")).toHaveTextContent(
        "제외됨"
      );
    });
    expect(adapter.rejectCallCount).toBe(1);
  });

  it("enforces non-optimistic Merge & Dissolve (waits for server 200), EV-010 single count, member snapshots drilldown, and blocks nested USER_COMPOSITE & CANNOT_LINK", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });

    const mergeHold = createDeferred<EventReviewResult<MergeWorkEventsResponse>>();
    const originalMerge = adapter.mergeWorkEvents.bind(adapter);
    adapter.mergeWorkEvents = async (input: MergeWorkEventsInput) => {
      const result = await originalMerge(input);
      // Wait until test explicitly releases server 200
      await mergeHold.promise;
      return result;
    };

    const dissolveHold =
      createDeferred<EventReviewResult<DissolveWorkEventResponse>>();
    const originalDissolve = adapter.dissolveWorkEvent.bind(adapter);
    adapter.dissolveWorkEvent = async (input: DissolveWorkEventInput) => {
      const result = await originalDissolve(input);
      await dissolveHold.promise;
      return result;
    };

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    // Initially 5 active logical events (4 PR/DC + 1 USER_COMPOSITE; 2 SUPERSEDED members hidden)
    expect(await screen.findByTestId("active-event-count")).toHaveTextContent(
      "5건"
    );
    expect(
      screen.queryByTestId("event-list-item-evt_pr_088")
    ).not.toBeInTheDocument();

    // Verify nested USER_COMPOSITE merge is blocked
    await user.click(screen.getByTestId("merge-checkbox-evt_pr_104"));
    await user.click(screen.getByTestId("merge-checkbox-evt_comp_301"));
    expect(screen.getByTestId("merge-validation-error")).toHaveAttribute(
      "data-validation-code",
      "NESTED_COMPOSITE_FORBIDDEN"
    );
    expect(screen.getByTestId("open-merge-modal-button")).toBeDisabled();

    // Uncheck composite and verify CANNOT_LINK block (evt_pr_112 + evt_dc_215)
    await user.click(screen.getByTestId("merge-checkbox-evt_comp_301"));
    await user.click(screen.getByTestId("merge-checkbox-evt_pr_104"));
    await user.click(screen.getByTestId("merge-checkbox-evt_pr_112"));
    await user.click(screen.getByTestId("merge-checkbox-evt_dc_215"));
    await waitFor(() => {
      expect(screen.getByTestId("merge-validation-error")).toHaveAttribute(
        "data-validation-code",
        "CANNOT_LINK_CONFLICT"
      );
    });
    expect(screen.getByTestId("open-merge-modal-button")).toBeDisabled();

    // Clear and select valid pair: evt_pr_104 + evt_dc_209
    await user.click(screen.getByRole("button", { name: "선택 해제" }));
    await user.click(screen.getByTestId("merge-checkbox-evt_pr_104"));
    await user.click(screen.getByTestId("merge-checkbox-evt_dc_209"));

    await waitFor(() => {
      expect(screen.getByTestId("open-merge-modal-button")).toBeEnabled();
    });
    await user.click(screen.getByTestId("open-merge-modal-button"));

    // Pre-submit confirmation modal shows members, technical lock versions in accordion, and downstream impact
    const mergeModal = screen.getByTestId("merge-confirm-modal");
    await user.click(within(mergeModal).getByTestId("merge-modal-technical-trigger"));
    expect(
      within(mergeModal).getByTestId("merge-modal-member-versions")
    ).toHaveTextContent("evt_pr_104 · v1");
    expect(
      within(mergeModal).getByTestId("merge-modal-member-versions")
    ).toHaveTextContent("evt_dc_209 · v1");
    expect(
      within(mergeModal).getByTestId("merge-modal-impact-warning")
    ).toHaveTextContent("정리된 사실 4건 · 성과 문장 3건 · 내보내기 1건");

    // Submit merge -> MUST stay in non-optimistic processing state until server 200 resolves!
    await user.click(screen.getByTestId("confirm-merge-submit-button"));
    expect(
      screen.getByTestId("merge-modal-processing-status")
    ).toHaveTextContent("통합을 저장하고 있습니다...");
    // Count MUST STILL be 5 (NOT optimistically decremented to 4!)
    expect(screen.getByTestId("active-event-count")).toHaveTextContent("5건");

    // Now resolve server 200 response
    mergeHold.resolve({ ok: true, data: {} as MergeWorkEventsResponse });
    await waitFor(() => {
      expect(screen.getByTestId("active-event-count")).toHaveTextContent("4건");
    });

    // Superseded members collapsed from default list, visible inside Member Snapshots drilldown
    expect(
      screen.queryByTestId("event-list-item-evt_pr_104")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("event-list-item-evt_dc_209")
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("composite-member-evt_pr_104")
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("composite-member-evt_dc_209")
    ).toBeInTheDocument();

    // Now test non-optimistic Dissolve on the newly created composite
    await user.click(screen.getByTestId("action-dissolve-button"));
    expect(screen.getByTestId("dissolve-confirm-modal")).toBeInTheDocument();
    await user.click(screen.getByTestId("confirm-dissolve-submit-button"));

    expect(
      screen.getByTestId("dissolve-modal-processing-status")
    ).toHaveTextContent("통합을 해제하고 있습니다...");
    // Count MUST STILL be 4 before server 200 resolves!
    expect(screen.getByTestId("active-event-count")).toHaveTextContent("4건");

    dissolveHold.resolve({ ok: true, data: {} as DissolveWorkEventResponse });
    await waitFor(() => {
      expect(screen.getByTestId("active-event-count")).toHaveTextContent("5건");
    });
    expect(screen.getByTestId("event-list-item-evt_pr_104")).toBeInTheDocument();
    expect(screen.getByTestId("event-list-item-evt_dc_209")).toBeInTheDocument();
  });

  it("handles 409 EVENT_VERSION_CONFLICT without auto-POST and recovers via explicit reload latest button (ER-004)", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({
      latencyMs: 0,
      initialScenario: "conflict_on_next_mutation",
    });

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    const panel = await screen.findByTestId("event-detail-panel");
    expect(panel).toHaveAttribute("data-event-version", "1");

    // Attempt Confirm -> receives 409 EVENT_VERSION_CONFLICT (server bumped to v2 CONFIRMED)
    await user.click(screen.getByTestId("action-keep-button"));
    const conflictBanner = await screen.findByTestId("version-conflict-banner");
    expect(conflictBanner).toHaveAttribute(
      "data-error-code",
      "EVENT_VERSION_CONFLICT"
    );
    expect(conflictBanner).toHaveTextContent("동시 수정 충돌");
    expect(screen.getByTestId("conflict-latest-meta")).toHaveTextContent(
      "최신 버전: v2"
    );
    // MUST NOT auto-POST a second confirm request!
    expect(adapter.confirmCallCount).toBe(1);

    // User clicks "최신 상태 다시 불러오기" -> read-only reload to v2
    await user.click(screen.getByTestId("reload-latest-after-conflict-button"));
    await waitFor(() => {
      expect(screen.queryByTestId("version-conflict-banner")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("event-detail-panel")).toHaveAttribute(
      "data-event-version",
      "2"
    );
    await openTechnicalDetailsIfClosed(user);
    expect(screen.getByTestId("detail-version-badge")).toHaveTextContent("v2");
    expect(adapter.confirmCallCount).toBe(1);
  });

  it("disables all mutating actions on POLICY_BLOCKED and DELETION_PENDING and distinguishes empty vs UNKNOWN states and composite regeneration failure", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({
      latencyMs: 0,
      initialScenario: "policy_blocked",
    });

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    const policyBanner = await screen.findByTestId("inbox-policy-blocked-banner");
    expect(policyBanner).toHaveAttribute("data-policy-status", "POLICY_BLOCKED");
    expect(policyBanner).toHaveTextContent("정책 확인 필요로 변경 제한");
    expect(screen.getByTestId("action-keep-button")).toBeDisabled();
    expect(screen.getByTestId("action-edit-button")).toBeDisabled();
    expect(screen.getByTestId("action-exclude-button")).toBeDisabled();
    expect(screen.getByTestId("action-split-button")).toBeDisabled();

    // Expand bottom simulator accordion before switching scenarios
    await openSimulatorIfClosed(user);

    // Switch to DELETION_PENDING
    await user.selectOptions(
      screen.getByTestId("event-review-scenario-select"),
      "deletion_pending"
    );
    const deletionBanner = await screen.findByTestId(
      "inbox-deletion-pending-banner"
    );
    expect(deletionBanner).toHaveAttribute(
      "data-policy-status",
      "DELETION_PENDING"
    );
    expect(deletionBanner).toHaveTextContent("삭제 진행 중 잠금");
    expect(screen.getByTestId("action-keep-button")).toBeDisabled();

    // Switch to regeneration_partial_failure -> check separate banner on USER_COMPOSITE
    await user.selectOptions(
      screen.getByTestId("event-review-scenario-select"),
      "regeneration_partial_failure"
    );
    await user.click(await screen.findByTestId("select-event-evt_comp_301"));
    const regenBanner = await screen.findByTestId(
      "composite-regeneration-status-banner"
    );
    expect(regenBanner).toHaveAttribute("data-processing-status", "FAILED");
    expect(regenBanner).toHaveTextContent("활동 통합 저장 완료");
    expect(regenBanner).toHaveTextContent("성과 문장 재생성 실패");

    // Switch to normal 0-event empty state
    await user.selectOptions(
      screen.getByTestId("event-review-scenario-select"),
      "empty_no_eligible_events"
    );
    expect(
      await screen.findByTestId("inbox-empty-eligible-state")
    ).toHaveTextContent("검토할 활동이 없습니다");

    // Switch to UNKNOWN incomplete association state
    await user.selectOptions(
      screen.getByTestId("event-review-scenario-select"),
      "association_unknown_incomplete"
    );
    const unknownBanner = await screen.findByTestId(
      "inbox-association-unknown-state"
    );
    expect(unknownBanner).toHaveAttribute(
      "data-inbox-state",
      "ASSOCIATION_UNKNOWN_INCOMPLETE"
    );
    expect(unknownBanner).toHaveTextContent("Pull Request 연결 확인 미완료");
  });

  it("supports Split modal with disjoint validation and creates PR_SEGMENT candidates", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    await screen.findByTestId("event-detail-panel");
    await user.click(screen.getByTestId("action-split-button"));
    expect(screen.getByTestId("split-event-modal")).toBeInTheDocument();

    // Default split is disjoint (2 + 2 evidence items) -> submit succeeds
    await user.click(screen.getByTestId("confirm-split-submit-button"));
    await waitFor(() => {
      expect(screen.queryByTestId("split-event-modal")).not.toBeInTheDocument();
    });
    expect(adapter.splitCallCount).toBe(1);
    // Original 5 active -> parent SUPERSEDED (-1) + 2 new PR_SEGMENTs (+2) = 6 active
    expect(screen.getByTestId("active-event-count")).toHaveTextContent("6건");
    expect(screen.getByTestId("detail-anchor-badge")).toHaveTextContent(
      "Pull Request 분할"
    );
  });

  it("renders activity_summary (present, absent, partial), safe GitHub external link attributes, and collapses empty narrative fields", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });

    render(<EventInboxApp adapter={adapter} harness={adapter} />);

    // 1. Present summary on evt_pr_104 (list + detail + GitHub link)
    const prSummaryList = await screen.findByTestId(
      "event-list-summary-evt_pr_104"
    );
    expect(prSummaryList).toHaveTextContent(
      "정산 원장 멱등성 해시 락 추가 및 청크 단위 배치 커밋 파이프라인 분리"
    );
    expect(prSummaryList).toHaveTextContent("커밋 2");
    expect(prSummaryList).toHaveTextContent("파일 4");
    expect(prSummaryList).toHaveTextContent("+184 / −42");
    expect(screen.getByTestId("list-kind-badge-evt_pr_104")).toHaveTextContent(
      "Pull Request"
    );

    expect(screen.getByTestId("detail-summary-author")).toHaveTextContent(
      "@seoyeon-dev"
    );
    expect(screen.getByTestId("detail-summary-linked-issues")).toHaveTextContent(
      "2건"
    );
    expect(screen.getByTestId("detail-summary-top-paths")).toHaveTextContent(
      "src/ledger/idempotency.ts"
    );
    expect(screen.getByTestId("detail-summary-labels")).toHaveTextContent(
      "ledger"
    );

    const ghLink = screen.getByTestId("detail-github-link");
    expect(ghLink).toHaveAttribute(
      "href",
      "https://github.com/seoyeon-lab-demo/ledger-engine/pull/104"
    );
    expect(ghLink).toHaveAttribute("target", "_blank");
    expect(ghLink).toHaveAttribute("rel", "noopener noreferrer");

    // 2. Absent summary on evt_dc_215 (list shows "요약 정보 없음", detail collapses empty narrative fields)
    expect(
      screen.getByTestId("event-list-no-summary-evt_dc_215")
    ).toHaveTextContent("요약 정보 없음");
    await user.click(screen.getByTestId("select-event-evt_dc_215"));
    await waitFor(() => {
      expect(
        screen.getByTestId("detail-activity-summary-empty")
      ).toHaveTextContent("요약 정보 없음");
    });
    expect(screen.queryByTestId("detail-github-link")).not.toBeInTheDocument();
    expect(screen.getByTestId("detail-narrative-empty-hint")).toHaveTextContent(
      "내용 편집으로 직접 작성할 수 있습니다"
    );
    expect(document.body.textContent ?? "").not.toContain(
      "아직 작성되지 않았습니다"
    );

    // 3. Partial summary with unsafe html_url (javascript:) -> blocks link & collapses all 3 empty narratives
    cleanup();
    const partialAdapter = new MockEventReviewAdapter({ latencyMs: 0 });
    const origList = partialAdapter.listWorkEvents.bind(partialAdapter);
    const origDetail = partialAdapter.getWorkEventDetail.bind(partialAdapter);
    partialAdapter.listWorkEvents = async (q) => {
      const res = await origList(q);
      if (res.ok) {
        res.data.items = [
          {
            ...res.data.items[0],
            problem: null,
            action: null,
            outcome: null,
            activity_summary: {
              commit_count: 3,
              html_url: "javascript:alert(1)",
            },
          },
        ];
      }
      return res;
    };
    partialAdapter.getWorkEventDetail = async (id) => {
      const res = await origDetail(id);
      if (res.ok) {
        res.data = {
          ...res.data,
          problem: null,
          action: null,
          outcome: null,
          activity_summary: {
            commit_count: 3,
            html_url: "javascript:alert(1)",
          },
        };
      }
      return res;
    };

    render(<EventInboxApp adapter={partialAdapter} />);
    await screen.findByTestId("detail-activity-summary");
    expect(screen.getByTestId("detail-summary-metrics")).toHaveTextContent(
      "커밋 3건"
    );
    expect(screen.queryByTestId("detail-github-link")).not.toBeInTheDocument();
    expect(screen.getByTestId("detail-narrative-empty-hint")).toHaveTextContent(
      "배경·진행·결과 메모는 내용 편집으로 직접 작성할 수 있습니다."
    );
  });

  it("scopes Select All strictly to selectable items in the active filter and excludes blocked/superseded/rejected items", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });
    const origList = adapter.listWorkEvents.bind(adapter);

    // Inject one POLICY_BLOCKED item into ACTIVE list alongside normal items
    adapter.listWorkEvents = async (query) => {
      const res = await origList(query);
      if (res.ok && (!query?.status || query.status === "ACTIVE")) {
        const blockedItem = {
          ...res.data.items[0],
          event_id: "evt_blocked_999",
          title: "차단된 저장소 활동",
          policy_state: {
            status: "POLICY_BLOCKED" as const,
            reason_code: "POLICY_REVIEW_REQUIRED",
            message: "blocked",
          },
          allowed_actions: [],
        };
        res.data.items = [...res.data.items, blockedItem];
      }
      return res;
    };

    render(<EventInboxApp adapter={adapter} />);
    await screen.findByTestId("event-list-item-evt_blocked_999");

    // Blocked item checkbox must be disabled
    expect(screen.getByTestId("merge-checkbox-evt_blocked_999")).toBeDisabled();

    // Click Select All -> selects 5 selectable items (4 CANDIDATE + 1 CONFIRMED), excludes blocked item
    await user.click(screen.getByTestId("select-all-events-checkbox"));
    expect(screen.getByTestId("selected-events-count")).toHaveTextContent(
      "5개 선택됨"
    );
    expect(screen.getByTestId("merge-checkbox-evt_blocked_999")).not.toBeChecked();
    expect(screen.getByTestId("merge-checkbox-evt_pr_104")).toBeChecked();
    expect(screen.getByTestId("merge-checkbox-evt_comp_301")).toBeChecked();

    // Bulk confirm button counts ONLY the 4 confirmable items (excludes already CONFIRMED composite)
    expect(screen.getByTestId("bulk-confirm-selected-button")).toHaveTextContent(
      "선택 항목 확정 (4)"
    );

    // Switch filter tab to SUPERSEDED -> 0 selectable items, Select All disabled
    await user.click(screen.getByTestId("filter-tab-SUPERSEDED"));
    await screen.findByTestId("event-list-item-evt_pr_088");
    expect(screen.getByTestId("select-all-events-checkbox")).toBeDisabled();
    expect(screen.getByTestId("bulk-confirm-selected-button")).toBeDisabled();

    // Switch filter tab to CANDIDATE -> Select All selects only the 4 candidate items
    await user.click(screen.getByTestId("filter-tab-CANDIDATE"));
    await screen.findByTestId("event-list-item-evt_pr_104");
    await user.click(screen.getByTestId("select-all-events-checkbox"));
    expect(screen.getByTestId("selected-events-count")).toHaveTextContent(
      "4개 선택됨"
    );
    expect(screen.getByTestId("bulk-confirm-selected-button")).toHaveTextContent(
      "선택 항목 확정 (4)"
    );
  });

  it("handles chunked bulk confirm progress (50/chunk), mixed outcomes, non-optimistic state, failed retry, and next-step CTA", async () => {
    const user = userEvent.setup();
    const baseAdapter = new MockEventReviewAdapter({ latencyMs: 0 });

    // Generate 52 synthetic CANDIDATE items to exercise 2 chunks (50 + 2)
    const syntheticItems = Array.from({ length: 52 }, (_, idx) => {
      const id = `evt_bulk_${String(idx + 1).padStart(2, "0")}`;
      return {
        event_id: id,
        workspace_id: "ws_demo",
        source_resource_id: "repo_demo_ledger_01",
        anchor_mode: "PR" as const,
        status: "CANDIDATE" as const,
        version: 1,
        etag: '"v1"',
        is_active_top_level: true,
        title: `PR #${idx + 1}: 정산 기능 개선`,
        problem: null,
        action: null,
        outcome: null,
        created_by: "RULE" as const,
        occurred_start_at: "2026-09-10T00:00:00Z",
        occurred_end_at: "2026-09-10T00:00:00Z",
        reviewed_at: null,
        updated_at: "2026-09-10T00:00:00Z",
        review_flags: [],
        allowed_actions: ["CONFIRM", "EDIT", "REJECT", "MERGE"] as const,
        evidence_count: 1,
        context_count: 0,
        direct_commit_badge: null,
        composite_summary: null,
        activity_summary: { summary_line: `요약 #${idx + 1}`, commit_count: 1 },
        policy_state: { status: "ACTIVE" as const },
      };
    });

    const confirmedSet = new Set<string>();
    const chunk1Hold = createDeferred<EventReviewResult<BulkConfirmWorkEventsResponse>>();
    const chunk2Hold = createDeferred<EventReviewResult<BulkConfirmWorkEventsResponse>>();
    const recordedBulkChunks: BulkConfirmWorkEventsInput[] = [];

    const customAdapter = {
      ...baseAdapter,
      listWorkEvents: async (query?: { cursor?: string; status?: string }) => {
        const mapped = syntheticItems.map((it) => ({
          ...it,
          status: confirmedSet.has(it.event_id)
            ? ("CONFIRMED" as const)
            : ("CANDIDATE" as const),
          version: confirmedSet.has(it.event_id) ? 2 : 1,
          allowed_actions: [...it.allowed_actions],
        }));
        const filtered =
          query?.status === "CANDIDATE"
            ? mapped.filter((i) => i.status === "CANDIDATE")
            : mapped;
        const pageItems = query?.cursor === "p2" ? filtered.slice(50) : filtered.slice(0, 50);
        const hasMore = !query?.cursor && filtered.length > 50;
        const candidateTotal = mapped.filter((i) => i.status === "CANDIDATE").length;
        const confirmedTotal = mapped.filter((i) => i.status === "CONFIRMED").length;
        const data: WorkEventListResponse = {
          items: pageItems,
          page: { next_cursor: hasMore ? "p2" : null, has_more: hasMore },
          counts: {
            active_top_level_total: mapped.length,
            by_status: { CANDIDATE: candidateTotal, CONFIRMED: confirmedTotal },
          },
          inbox_state: "READY",
        };
        return { ok: true as const, data };
      },
      getWorkEventDetail: async (eventId: string) => {
        const item = syntheticItems.find((i) => i.event_id === eventId) ?? syntheticItems[0];
        const detail: WorkEventDetailResponse = {
          ...item,
          status: confirmedSet.has(item.event_id) ? "CONFIRMED" : "CANDIDATE",
          version: confirmedSet.has(item.event_id) ? 2 : 1,
          allowed_actions: [...item.allowed_actions],
          primary_anchor_source_object_id: null,
          anchor_scope: null,
          evidence_memberships: [],
          context_relations: [],
          cannot_link_constraints: {
            source_object_ids: [],
            peer_event_ids: [],
            constraints: [],
          },
          composite_details: null,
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
        };
        return { ok: true as const, data: detail };
      },
      bulkConfirmWorkEvents: async (input: BulkConfirmWorkEventsInput) => {
        recordedBulkChunks.push(input);
        if (recordedBulkChunks.length === 1) {
          return chunk1Hold.promise;
        }
        if (recordedBulkChunks.length === 2) {
          return chunk2Hold.promise;
        }
        // Retry call for the single failed item -> succeeds!
        for (const item of input.items) {
          confirmedSet.add(item.event_id);
        }
        return {
          ok: true as const,
          data: {
            results: input.items.map((item) => ({
              event_id: item.event_id,
              outcome: "CONFIRMED" as const,
              version: item.expected_version + 1,
              error_code: null,
            })),
            confirmed_count: input.items.length,
            skipped_count: 0,
            failed_count: 0,
          },
        };
      },
      confirmWorkEvent: baseAdapter.confirmWorkEvent.bind(baseAdapter),
      editWorkEvent: baseAdapter.editWorkEvent.bind(baseAdapter),
      rejectWorkEvent: baseAdapter.rejectWorkEvent.bind(baseAdapter),
      splitWorkEvent: baseAdapter.splitWorkEvent.bind(baseAdapter),
      mergeWorkEvents: baseAdapter.mergeWorkEvents.bind(baseAdapter),
      dissolveWorkEvent: baseAdapter.dissolveWorkEvent.bind(baseAdapter),
    };

    render(<EventInboxApp adapter={customAdapter} />);

    // Click "검토 대기 전체 확정 (52)" -> paginates and shows confirmation modal with 52 items
    const bulkAllBtn = await screen.findByTestId(
      "bulk-confirm-all-candidates-button"
    );
    expect(bulkAllBtn).toHaveTextContent("검토 대기 전체 확정 (52)");
    await user.click(bulkAllBtn);

    const modal = await screen.findByTestId("bulk-confirm-modal");
    await waitFor(() => {
      expect(modal).toHaveTextContent("검토 대기 활동 52건을 모두 확정할까요?");
    });

    // Confirm -> enters running phase with 0/52 progress; non-optimistic (count still 52!)
    await user.click(screen.getByTestId("confirm-bulk-confirm-submit-button"));
    expect(screen.getByTestId("bulk-confirm-progress-label")).toHaveTextContent(
      "0/52 처리 중"
    );
    expect(screen.getByTestId("candidate-event-count")).toHaveTextContent("52건");

    // Resolve chunk 1 (50 items: 48 CONFIRMED, 1 ALREADY_CONFIRMED, 1 SKIPPED)
    const chunk1Results = recordedBulkChunks[0].items.map((it, idx) => {
      if (idx === 48) {
        confirmedSet.add(it.event_id);
        return {
          event_id: it.event_id,
          outcome: "ALREADY_CONFIRMED" as const,
          version: 2,
          error_code: null,
        };
      }
      if (idx === 49) {
        return {
          event_id: it.event_id,
          outcome: "SKIPPED" as const,
          version: 1,
          error_code: "ACTION_NOT_ALLOWED",
        };
      }
      confirmedSet.add(it.event_id);
      return {
        event_id: it.event_id,
        outcome: "CONFIRMED" as const,
        version: 2,
        error_code: null,
      };
    });
    chunk1Hold.resolve({
      ok: true,
      data: {
        results: chunk1Results,
        confirmed_count: 48,
        skipped_count: 2,
        failed_count: 0,
      },
    });

    // Progress updates to 50/52 while chunk 2 is in-flight
    await waitFor(() => {
      expect(screen.getByTestId("bulk-confirm-progress-label")).toHaveTextContent(
        "50/52 처리 중"
      );
    });
    expect(recordedBulkChunks[0].items).toHaveLength(50);
    expect(recordedBulkChunks[1].items).toHaveLength(2);

    // Resolve chunk 2 (1 CONFIRMED, 1 CONFLICT failed)
    const [c2First, c2Second] = recordedBulkChunks[1].items;
    confirmedSet.add(c2First.event_id);
    chunk2Hold.resolve({
      ok: true,
      data: {
        results: [
          {
            event_id: c2First.event_id,
            outcome: "CONFIRMED",
            version: 2,
            error_code: null,
          },
          {
            event_id: c2Second.event_id,
            outcome: "CONFLICT",
            version: 1,
            error_code: "EVENT_VERSION_CONFLICT",
          },
        ],
        confirmed_count: 1,
        skipped_count: 0,
        failed_count: 1,
      },
    });

    // Completed summary shows mixed counts, failed item, retry button, and Claim Review CTA
    await screen.findByTestId("bulk-confirm-result-summary");
    expect(screen.getByTestId("bulk-result-confirmed-count")).toHaveTextContent(
      "확정 49건"
    );
    expect(screen.getByTestId("bulk-result-skipped-count")).toHaveTextContent(
      "건너뜀 2건"
    );
    expect(screen.getByTestId("bulk-result-failed-count")).toHaveTextContent(
      "실패 1건"
    );
    expect(
      screen.getByTestId(`bulk-failed-item-${c2Second.event_id}`)
    ).toHaveAttribute("data-outcome", "CONFLICT");
    expect(
      screen.getByTestId("bulk-confirm-go-claim-review-link")
    ).toHaveAttribute("href", "/claim-review");

    // Retry failed item -> sends ONLY c2Second and completes with 0 failures!
    await user.click(screen.getByTestId("bulk-confirm-retry-failed-button"));
    await waitFor(() => {
      expect(screen.getByTestId("bulk-result-failed-count")).toHaveTextContent(
        "실패 0건"
      );
    });
    expect(recordedBulkChunks).toHaveLength(3);
    expect(recordedBulkChunks[2].items).toEqual([
      { event_id: c2Second.event_id, expected_version: 1 },
    ]);
  });

  it("deduplicates concurrent detail requests for the same event to 1 call and renders loading skeleton", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });
    const detailHold = createDeferred<EventReviewResult<WorkEventDetailResponse>>();
    const origGetDetail = adapter.getWorkEventDetail.bind(adapter);
    let dc209DetailCalls = 0;

    adapter.getWorkEventDetail = async (eventId: string) => {
      if (eventId === "evt_dc_209") {
        dc209DetailCalls += 1;
        const result = await origGetDetail(eventId);
        await detailHold.promise;
        return result;
      }
      return origGetDetail(eventId);
    };

    render(<EventInboxApp adapter={adapter} harness={adapter} />);
    await screen.findByTestId("event-detail-panel");

    // Click evt_dc_209 twice rapidly while first detail fetch is still in-flight
    await user.click(screen.getByTestId("select-event-evt_dc_209"));
    expect(screen.getByTestId("event-detail-skeleton")).toBeInTheDocument();
    await user.click(screen.getByTestId("select-event-evt_dc_209"));

    // Must coalesce to strictly 1 detail request!
    expect(dc209DetailCalls).toBe(1);

    detailHold.resolve({ ok: true, data: {} as WorkEventDetailResponse });
    await waitFor(() => {
      expect(screen.getByTestId("event-detail-panel")).toHaveAttribute(
        "data-event-id",
        "evt_dc_209"
      );
    });
    expect(dc209DetailCalls).toBe(1);
  });

  it("shows slow mutation notice when mutation exceeds threshold and recovers from 504 via read-only status check without auto-retry", async () => {
    const user = userEvent.setup();
    const adapter = new MockEventReviewAdapter({ latencyMs: 0 });
    const confirmHold = createDeferred<EventReviewResult<WorkEventDetailResponse>>();
    let confirmCalls = 0;

    adapter.confirmWorkEvent = async () => {
      confirmCalls += 1;
      return confirmHold.promise;
    };

    render(
      <EventInboxApp
        adapter={adapter}
        harness={adapter}
        slowMutationThresholdMs={25}
      />
    );
    await screen.findByTestId("event-detail-panel");

    await user.click(screen.getByTestId("action-keep-button"));
    expect(screen.getByTestId("event-mutation-pending-banner")).toBeInTheDocument();

    // After threshold, slow notice appears
    await waitFor(() => {
      expect(screen.getByTestId("slow-mutation-notice")).toHaveTextContent(
        "처리 중입니다"
      );
    });

    // Resolve with HTTP 504 -> must NOT auto-retry, must offer read-only "처리 여부 확인"
    confirmHold.resolve({
      ok: false,
      error: {
        kind: "request_rejected",
        httpStatus: 504,
        code: "HTTP_504",
        message: "Gateway Timeout",
        retryable: true,
      },
    });

    const errBanner = await screen.findByTestId("event-error-banner");
    expect(errBanner).toHaveAttribute("data-unconfirmed-timeout", "true");
    expect(confirmCalls).toBe(1);

    const detailCallsBeforeCheck = adapter.getDetailCallCount;
    await user.click(screen.getByTestId("check-mutation-status-button"));
    await waitFor(() => {
      expect(screen.queryByTestId("event-error-banner")).not.toBeInTheDocument();
    });
    // Read-only re-fetch executed, ZERO automatic confirm retry!
    expect(adapter.getDetailCallCount).toBeGreaterThan(detailCallsBeforeCheck);
    expect(confirmCalls).toBe(1);
  });
});
