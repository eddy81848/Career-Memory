import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DissolveWorkEventInput,
  EventReviewResult,
  MergeWorkEventsInput,
} from "@/adapters/event-review-adapter";
import { MockEventReviewAdapter } from "@/adapters/mock-event-review-adapter";
import { MockFixtureImportAdapter } from "@/adapters/mock-fixture-adapter";
import { ImportJourneyApp } from "@/components/ImportJourneyApp";
import type {
  DissolveWorkEventResponse,
  MergeWorkEventsResponse,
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
});
