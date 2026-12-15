import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DemoPipelineAdapter } from "./adapters/demo-pipeline-adapter";
import { HostedPipelineAdapter } from "./adapters/hosted-pipeline-adapter";
import { CareerMemoryWorkspace } from "./CareerMemoryWorkspace";
import { LOCAL_PERSISTENCE_KEY } from "./engine";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("CareerMemoryWorkspace v2.2 — 4-Step Notion Pipeline, Event Merge/Dissolve, Fact Review & Memory Ops", () => {
  let memoryStorage: Storage;

  beforeEach(() => {
    memoryStorage = createMemoryStorage();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("completes 4-step Notion pipeline including Step 2 Event Merge/Dissolve, Step 3 Fact Review + Bulk Confirm + 4-tier Evidence, Step 4 Zero-Quote Export & MemoryOps", async () => {
    const user = userEvent.setup();
    const adapter = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter} />);

    // Unauthenticated centered auth gate -> NO empty pipeline stepper on left!
    expect(screen.queryByTestId("pipeline-stepper")).not.toBeInTheDocument();
    await user.click(await screen.findByTestId("demo-github-signin-btn"));

    // Directly enters Step 1 (Repo Select) with 4-step stepper + inline LLM prompt
    await screen.findByTestId("step-1-repo-select");
    expect(screen.getByTestId("stepper-step-1")).toBeVisible();
    expect(screen.getByTestId("stepper-step-2")).toBeVisible();
    expect(screen.getByTestId("stepper-step-3")).toBeVisible();
    expect(screen.getByTestId("stepper-step-4")).toBeVisible();

    // Open Profile/Settings modal on LLM tab via inline CTA -> 2-step flow + 404 model discovery
    await user.click(screen.getByTestId("inline-open-llm-settings-btn"));
    await screen.findByTestId("profile-settings-modal");
    expect(screen.getByTestId("llm-step-2-locked-hint")).toBeVisible();
    await user.type(
      screen.getByTestId("llm-apikey-input"),
      "AQ.Ab8RN6KN_test_demo_key_9912"
    );
    await user.click(screen.getByTestId("llm-manual-model-toggle"));
    const modelInput = screen.getByTestId("llm-model-input");
    await user.clear(modelInput);
    await user.type(modelInput, "gemini-3.8-flash");
    await user.click(screen.getByTestId("llm-consent-transmission"));
    await user.click(screen.getByTestId("llm-consent-policy"));
    await user.click(screen.getByTestId("llm-verify-save-btn"));

    await user.click(
      await screen.findByTestId("discovered-model-gemini-3.5-flash-lite")
    );
    await user.click(screen.getByTestId("llm-verify-save-btn"));
    await screen.findByTestId("llm-connected-summary");
    await user.click(screen.getByTestId("settings-done-btn"));

    // Step 1: Private repo disabled; confirm & lock Public repo -> Import -> Step 2!
    expect(
      screen.getByTestId("repo-option-repo_internal_private")
    ).toBeDisabled();
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));

    // Step 2: Work Event Curation (Notion Event Inbox: Merge USER_COMPOSITE -> Dissolve -> Confirm)
    await screen.findByTestId("step-2-event-curation");
    expect(screen.getByTestId("repo-lock-badge")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );

    // Select 2 PR events and merge into USER_COMPOSITE
    await user.click(screen.getByTestId("event-checkbox-evt_repo_cm_core_1"));
    await user.click(screen.getByTestId("event-checkbox-evt_repo_cm_core_2"));
    expect(screen.getByTestId("event-floating-bulk-bar")).toBeVisible();
    await user.click(screen.getByTestId("event-bulk-merge-btn"));
    await screen.findByTestId("event-merge-modal");
    const mergeTitleInput = screen.getByTestId("merge-title-input");
    await user.clear(mergeTitleInput);
    await user.type(mergeTitleInput, "인증·성능 통합 프로젝트");
    await user.click(screen.getByTestId("confirm-merge-btn"));

    // Find newly created composite dissolve button and dissolve back so original events return
    const dissolveBtn = await screen.findByRole("button", { name: /병합 해제/ });
    await user.click(dissolveBtn);
    await screen.findByTestId("event-dissolve-modal");
    await user.click(screen.getByTestId("confirm-dissolve-btn"));
    await screen.findByTestId("work-event-card-evt_repo_cm_core_1");

    // Split a PR work event into 2 PR_SEGMENT items -> modal MUST close & render both segments!
    await user.click(screen.getByTestId("event-split-btn-evt_repo_cm_core_3"));
    await screen.findByTestId("event-split-modal");
    const splitTitleA = await screen.findByTestId("split-title-a-input");
    const splitTitleB = screen.getByTestId("split-title-b-input");
    await user.clear(splitTitleA);
    await user.type(splitTitleA, "분할 테스트 파트 A");
    await user.clear(splitTitleB);
    await user.type(splitTitleB, "분할 테스트 파트 B");
    await user.click(screen.getByTestId("confirm-split-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("event-split-modal")).not.toBeInTheDocument();
    });
    expect(await screen.findByText("분할 테스트 파트 A")).toBeVisible();
    expect(await screen.findByText("분할 테스트 파트 B")).toBeVisible();

    // Attempting to re-merge split siblings hits OD-007 CANNOT_LINK -> explicit "분리 제약 해제 후 병합" succeeds!
    const segCheckboxes = screen
      .getAllByTestId(/^event-checkbox-evt_repo_cm_core_3_seg_/);
    expect(segCheckboxes).toHaveLength(2);
    await user.click(segCheckboxes[0]);
    await user.click(segCheckboxes[1]);
    await user.click(screen.getByTestId("event-bulk-merge-btn"));
    await screen.findByTestId("event-merge-modal");
    await user.click(screen.getByTestId("confirm-merge-btn"));
    expect(await screen.findByTestId("merge-modal-error")).toHaveTextContent(
      "CANNOT_LINK"
    );
    const overrideBtn = await screen.findByTestId(
      "confirm-merge-override-cannot-link-btn"
    );
    expect(overrideBtn).toHaveTextContent("분리 제약 해제 후 병합");
    await user.click(overrideBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("event-merge-modal")).not.toBeInTheDocument();
    });
    // Dissolve the re-merged composite back so downstream split-count assertions stay exact
    const dissolveRemergedBtn = await screen.findByRole("button", {
      name: /병합 해제/,
    });
    await user.click(dissolveRemergedBtn);
    await screen.findByTestId("event-dissolve-modal");
    await user.click(screen.getByTestId("confirm-dissolve-btn"));
    expect(await screen.findByText("분할 테스트 파트 A")).toBeVisible();

    // Exclude an event -> appears in "제외됨" tab -> Restore back to candidate!
    await user.click(screen.getByTestId("event-exclude-btn-evt_repo_cm_core_1"));
    expect(screen.getByTestId("event-filter-excluded")).toHaveTextContent("제외됨 1");
    await user.click(screen.getByTestId("event-filter-excluded"));
    const restoreEvBtn = await screen.findByTestId("event-restore-btn-evt_repo_cm_core_1");
    await user.click(restoreEvBtn);
    expect(screen.getByTestId("event-filter-excluded")).toHaveTextContent("제외됨 0");
    await user.click(screen.getByTestId("event-filter-all"));

    // Confirm all candidate events and trigger paced AI Claim Generation -> Step 3
    await user.click(screen.getByTestId("event-confirm-all-candidates-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("step-2-generate-claims-btn")).toBeEnabled();
    });
    await user.click(screen.getByTestId("step-2-generate-claims-btn"));

    // Step 3: Fact & AI Proposal Review — filter bar splits 원문 검증 vs 확인 필요 1:1
    await screen.findByTestId("step-2-proposal-review");
    expect(screen.queryByTestId("filter-proposals-all")).not.toBeInTheDocument();
    expect(screen.getByTestId("filter-proposals-verified")).toHaveTextContent("원문 검증 5");
    expect(screen.getByTestId("filter-proposals-needs_review")).toHaveTextContent("확인 필요 1");
    expect(screen.getByTestId("quick-confirm-all-verified-btn")).toHaveTextContent(
      "원문 검증 5건 모두 컨펌"
    );

    // Open Fact Review Drawer (UC-04), reject a fact, and restore it via "거절 복원"
    await user.click(screen.getByTestId("proposal-facts-btn-prop_repo_cm_core_1"));
    await screen.findByTestId("fact-review-drawer");
    await screen.findByTestId("fact-review-list");
    const firstFactRejectBtn = screen.getAllByTestId(/^fact-reject-btn-/)[0];
    const firstFactId = firstFactRejectBtn
      .getAttribute("data-testid")!
      .replace("fact-reject-btn-", "");
    await user.click(firstFactRejectBtn);
    expect(screen.getByTestId(`fact-card-${firstFactId}`)).toHaveAttribute(
      "data-fact-status",
      "REJECTED"
    );
    const reopenFactBtn = await screen.findByTestId(
      `fact-reopen-btn-${firstFactId}`
    );
    expect(reopenFactBtn).toHaveTextContent("거절 복원");
    await user.click(reopenFactBtn);
    expect(screen.getByTestId(`fact-card-${firstFactId}`)).toHaveAttribute(
      "data-fact-status",
      "SUPPORTED"
    );
    await user.click(screen.getByTestId("fact-drawer-close-btn"));

    // Multi-select -> Floating Bulk Action Bar -> Bulk Confirm
    await user.click(screen.getByTestId("proposal-checkbox-prop_repo_cm_core_1"));
    await user.click(screen.getByTestId("proposal-checkbox-prop_repo_cm_core_2"));
    expect(screen.getByTestId("floating-bulk-action-bar")).toBeVisible();
    await user.click(screen.getByTestId("bulk-confirm-btn"));
    expect(screen.getByTestId("filter-proposals-confirmed")).toHaveTextContent("컨펌됨 2");

    // Switch to 확인 필요 tab -> unsupported exaggeration proposal blocked + bulk AI regenerate available
    await user.click(screen.getByTestId("filter-proposals-needs_review"));
    expect(screen.getByTestId("needs-review-filter-hint")).toBeVisible();
    expect(
      screen.getByTestId("proposal-confirm-btn-prop_repo_cm_core_5")
    ).toBeDisabled();

    // Check blocked proposal -> FloatingBulkActionBar exposes 선택 항목 AI 재생성 and clears red badge
    await user.click(screen.getByTestId("proposal-checkbox-prop_repo_cm_core_5"));
    expect(screen.getByTestId("bulk-regenerate-btn")).toHaveTextContent(
      "선택 항목 AI 재생성 (1건)"
    );
    await user.click(screen.getByTestId("bulk-regenerate-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("filter-proposals-verified")).toHaveTextContent(
        "원문 검증 4"
      );
      expect(screen.getByTestId("filter-proposals-needs_review")).toHaveTextContent(
        "확인 필요 0"
      );
    });

    // Switch to 컨펌됨 tab -> verify confirmed badge, Inline Edit + Undo, and Plan C Evidence Drawer
    await user.click(screen.getByTestId("filter-proposals-confirmed"));
    expect(
      screen.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_1")
    ).toBeVisible();

    // Inline Edit + Undo
    const orig = screen.getByTestId("proposal-text-prop_repo_cm_core_1").textContent;
    await user.click(screen.getByTestId("proposal-edit-btn-prop_repo_cm_core_1"));
    const textarea = screen.getByTestId("proposal-textarea-prop_repo_cm_core_1");
    await user.clear(textarea);
    await user.type(textarea, "수정된 성과 문장 테스트입니다.");
    await user.click(screen.getByTestId("proposal-save-edit-prop_repo_cm_core_1"));
    expect(
      screen.getByTestId("proposal-text-prop_repo_cm_core_1")
    ).toHaveTextContent("수정된 성과 문장 테스트입니다.");

    const undoBtn = screen.getByTestId("proposal-undo-btn-prop_repo_cm_core_1");
    expect(undoBtn).toHaveTextContent("문장 되돌리기");
    await user.click(undoBtn);
    expect(
      screen.getByTestId("proposal-text-prop_repo_cm_core_1")
    ).toHaveTextContent(orig!);

    // Plan C Evidence Drawer (4-tier provenance including linkedFacts)
    await user.click(
      screen.getByTestId("proposal-evidence-btn-prop_repo_cm_core_1")
    );
    await screen.findByTestId("evidence-drawer");
    expect(screen.getByTestId("evidence-resolution-badge")).toHaveTextContent(
      "MATCHED"
    );
    expect(screen.getByTestId("evidence-linked-facts")).toBeVisible();
    await user.click(screen.getByTestId("evidence-close-btn"));

    // Advance to Step 4 (Final Result)
    await user.click(screen.getByTestId("step-2-advance-btn"));
    await screen.findByTestId("step-3-final-result");

    await user.click(screen.getByTestId("final-export-md-btn"));
    await screen.findByTestId("export-receipts-card");

    // Global M5 Memory Ops View (Search + OD-003 Source Deletion Preview)
    await user.click(screen.getByTestId("topbar-memory-ops-btn"));
    await screen.findByTestId("memory-ops-view");
    await user.type(screen.getByTestId("memory-search-input"), "HMAC");
    await user.click(screen.getByTestId("memory-search-submit-btn"));
    const searchResults = await screen.findByTestId("memory-search-results");
    expect(searchResults).toHaveTextContent("HMAC-SHA256");

    await user.click(screen.getByTestId("memory-ops-tab-deletion"));
    await user.click(screen.getByTestId("deletion-preview-btn"));
    await screen.findByTestId("deletion-preview-panel");
    await user.click(screen.getByTestId("memory-ops-back-btn"));
    await screen.findByTestId("step-3-final-result");

    const savedRaw = memoryStorage.getItem(LOCAL_PERSISTENCE_KEY) ?? "";
    expect(savedRaw).not.toContain("AQ.Ab8RN6KN_test_demo_key_9912");
  }, 15_000);

  it("inspects completed previous steps NON-DESTRUCTIVELY first, and only shows reset modal when explicit re-run is clicked while preserving Repository Lock", async () => {
    const user = userEvent.setup();
    const adapter1 = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    const { unmount } = render(
      <CareerMemoryWorkspace modeOverride="demo" adapter={adapter1} />
    );

    await user.click(await screen.findByTestId("demo-github-signin-btn"));
    await screen.findByTestId("step-1-repo-select");
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));
    await screen.findByTestId("step-2-event-curation");
    await user.click(screen.getByTestId("event-confirm-all-candidates-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("step-2-generate-claims-btn")).toBeEnabled();
    });
    await user.click(screen.getByTestId("step-2-generate-claims-btn"));
    await screen.findByTestId("step-2-proposal-review");

    // 1-click confirm all verified -> advance to Step 4
    await user.click(screen.getByTestId("quick-confirm-all-verified-btn"));
    await user.click(screen.getByTestId("step-2-advance-btn"));
    await screen.findByTestId("step-3-final-result");

    // Simulate reload -> Auto-Resume directly to Step 4!
    unmount();
    const adapter2 = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });
    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter2} />);
    await screen.findByTestId("step-3-final-result");

    // Click Step 3 in stepper -> shows Step 3 proposals immediately with ZERO modal!
    await user.click(
      screen.getByTestId("stepper-step-3").querySelector("button")!
    );
    await screen.findByTestId("step-2-inspect-banner");
    expect(
      screen.queryByTestId("rollback-confirm-modal")
    ).not.toBeInTheDocument();

    // Step 2 inspect mode MUST be strictly read-only (no mutations or generate CTA)
    await user.click(
      screen.getByTestId("stepper-step-2").querySelector("button")!
    );
    await screen.findByTestId("step-2-event-inspect-banner");
    expect(
      screen.queryByTestId("rollback-confirm-modal")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("step-2-generate-claims-btn")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("event-select-all-checkbox")
    ).not.toBeInTheDocument();

    // Step 3 inspect mode -> FactReviewDrawer MUST also be strictly read-only
    await user.click(
      screen.getByTestId("stepper-step-3").querySelector("button")!
    );
    const firstFactsBtn = screen.getAllByTestId(/^proposal-facts-btn-/)[0];
    await user.click(firstFactsBtn);
    await screen.findByTestId("fact-review-drawer");
    expect(
      screen.queryByTestId("fact-drawer-reextract-btn")
    ).not.toBeInTheDocument();
    expect(screen.queryAllByTestId(/^fact-edit-btn-/)).toHaveLength(0);
    await user.click(screen.getByTestId("fact-drawer-close-btn"));

    // Click Step 1 in stepper -> shows Step 1 locked repo summary immediately with ZERO modal!
    await user.click(
      screen.getByTestId("stepper-step-1").querySelector("button")!
    );
    await screen.findByTestId("step-1-inspect-banner");
    expect(
      screen.queryByTestId("rollback-confirm-modal")
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("locked-repo-readonly-name")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );

    // Return back to Step 4 cleanly with all data intact!
    await user.click(screen.getByTestId("inspect-return-current-btn"));
    await screen.findByTestId("step-3-final-result");

    // Now inspect Step 3 again and click EXPLICIT "이 단계부터 다시 검토..." -> opens confirmation modal!
    await user.click(
      screen.getByTestId("stepper-step-3").querySelector("button")!
    );
    await user.click(screen.getByTestId("step-2-rerun-trigger-btn"));
    const modal = await screen.findByTestId("rollback-confirm-modal");
    expect(modal).toHaveTextContent(
      "해당 단계부터 다시 시작하면 이후 단계의 작업 내용이 모두 삭제되고 여기서부터 다시 시작됩니다"
    );

    await user.click(screen.getByTestId("rollback-confirm-btn"));
    await screen.findByTestId("step-2-proposal-review");
    expect(
      screen.queryByTestId("step-2-inspect-banner")
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("repo-lock-badge")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );
  }, 15_000);

  it("enforces hosted-auth-gate, hosted-login-link href, and strictly zero Web Storage keys in hosted mode (N-10)", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/auth/session") {
        return new Response(
          JSON.stringify({
            authenticated: false,
            csrf_token: null,
            session: null,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      }
      return new Response("{}", { status: 404 });
    });

    const hostedAdapter = new HostedPipelineAdapter({
      mode: "hosted",
      fetchImpl: fetchMock,
    });

    render(
      <CareerMemoryWorkspace
        modeOverride="hosted"
        routePath="/claim-review"
        adapter={hostedAdapter}
      />
    );

    const gate = await screen.findByTestId("hosted-auth-gate");
    expect(gate).toBeVisible();
    expect(screen.queryByTestId("pipeline-stepper")).not.toBeInTheDocument();
    const loginLink = screen.getByTestId("hosted-login-link");
    expect(loginLink).toHaveAttribute(
      "href",
      "/auth/login?next=%2Fclaim-review"
    );

    await waitFor(() => {
      expect(memoryStorage.length).toBe(0);
      expect(
        typeof window.sessionStorage?.length === "number"
          ? window.sessionStorage.length
          : 0
      ).toBe(0);
    });
  });

  it("prevents off-screen repo lock, preserves Step 2 events after reload, blocks USER_COMPOSITE direct exclude, clears modal API key on close, and guards blank MemoryOps search", async () => {
    const user = userEvent.setup();
    const adapter1 = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    const { unmount } = render(
      <CareerMemoryWorkspace modeOverride="demo" adapter={adapter1} />
    );

    await user.click(await screen.findByTestId("demo-github-signin-btn"));
    await screen.findByTestId("step-1-repo-select");

    // 1. Filtering out all repos MUST disable lock CTA (cannot lock hidden repo)
    const searchInput = screen.getByTestId("repo-search-input");
    await user.type(searchInput, "definitely-no-such-repo-xyz");
    expect(screen.getByTestId("confirm-lock-repo-btn")).toBeDisabled();
    await user.clear(searchInput);
    expect(screen.getByTestId("confirm-lock-repo-btn")).toBeEnabled();

    // 2. ProfileSettingsModal MUST clear raw apiKeyInput when closed and reopened
    await user.click(screen.getByTestId("topbar-llm-trigger"));
    await screen.findByTestId("profile-settings-modal");
    const keyInput = screen.getByTestId("llm-apikey-input") as HTMLInputElement;
    await user.type(keyInput, "temporary-secret-key-12345");
    expect(keyInput.value).toBe("temporary-secret-key-12345");
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByTestId("profile-settings-modal")
      ).not.toBeInTheDocument();
    });
    await user.click(screen.getByTestId("topbar-llm-trigger"));
    await screen.findByTestId("profile-settings-modal");
    expect(
      (screen.getByTestId("llm-apikey-input") as HTMLInputElement).value
    ).toBe("");
    await user.keyboard("{Escape}");

    // 3. Complete Step 1 -> reload at Step 2 -> Step 2 confirm MUST NOT wipe workEvents!
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));
    await screen.findByTestId("step-2-event-curation");
    const initialCardCount = screen.getAllByTestId(/^work-event-card-/).length;
    expect(initialCardCount).toBeGreaterThanOrEqual(3);

    unmount();
    const adapter2 = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });
    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter2} />);
    await screen.findByTestId("step-2-event-curation");

    // Merge first 2 events after reload -> verifies demoEventsByRepo was hydrated AND USER_COMPOSITE hides direct Exclude
    const checkboxes = screen.getAllByTestId(/^event-checkbox-/);
    await user.click(checkboxes[0]);
    await user.click(checkboxes[1]);
    await user.click(screen.getByTestId("event-bulk-merge-btn"));
    await screen.findByTestId("event-merge-modal");
    await user.click(screen.getByTestId("confirm-merge-btn"));

    await waitFor(() => {
      const compCards = screen
        .getAllByTestId(/^work-event-card-/)
        .filter((el) => el.getAttribute("data-anchor-mode") === "USER_COMPOSITE");
      expect(compCards.length).toBe(1);
      const compId = compCards[0]
        .getAttribute("data-testid")!
        .replace("work-event-card-", "");
      // Single Exclude button MUST NOT appear on USER_COMPOSITE
      expect(
        screen.queryByTestId(`event-exclude-btn-${compId}`)
      ).not.toBeInTheDocument();
    });

    // Selecting ONLY the USER_COMPOSITE MUST disable bulk exclude
    const compCard = screen
      .getAllByTestId(/^work-event-card-/)
      .find((el) => el.getAttribute("data-anchor-mode") === "USER_COMPOSITE")!;
    const compId = compCard
      .getAttribute("data-testid")!
      .replace("work-event-card-", "");
    await user.click(screen.getByTestId(`event-checkbox-${compId}`));
    expect(screen.getByTestId("event-bulk-exclude-btn")).toBeDisabled();

    // 4. MemoryOpsView MUST disable blank search submit & include FACT entity filter
    await user.click(screen.getByTestId("topbar-memory-ops-btn"));
    await screen.findByTestId("memory-ops-view");
    expect(screen.getByTestId("memory-search-submit-btn")).toBeDisabled();
    expect(screen.getByRole("option", { name: "핵심 Fact" })).toBeInTheDocument();
  });

  it("verifies Step 2 Edit/PAO rendering/expanded detail auto-refetch/search/exclude+bulk-restore counts, Step 3 search & CLAIM-09 USER_CONFIRMED ack, and Step 4 policy selector", async () => {
    const user = userEvent.setup();
    const adapter = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter} />);
    await user.click(await screen.findByTestId("demo-github-signin-btn"));
    await screen.findByTestId("step-1-repo-select");
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));
    await screen.findByTestId("step-2-event-curation");

    // 1. Verify Step 2 card surfaces commit subjects preview + GitHub link + expanded Plan C viewer
    expect(
      screen.getByTestId("event-commit-preview-evt_repo_cm_core_1")
    ).toHaveTextContent("단위·통합 테스트 및 예외 처리 보강");
    expect(
      screen.getByTestId("event-github-link-evt_repo_cm_core_1")
    ).toHaveAttribute("href", expect.stringContaining("https://github.com/"));

    // Expand detail -> verify commit item + Plan C "원문 보기" drawer -> Edit title + PAO -> Detail auto-refetches cleanly
    await user.click(screen.getByTestId("event-detail-toggle-evt_repo_cm_core_1"));
    await screen.findByTestId("event-detail-panel-evt_repo_cm_core_1");
    expect(
      screen.getByTestId("event-evidence-item-so_evt_repo_cm_core_1_2")
    ).toHaveTextContent("테스트 케이스 및 BFF 연동 보강");
    await user.click(
      screen.getByTestId("event-evidence-view-raw-so_evt_repo_cm_core_1_2")
    );
    await screen.findByTestId("evidence-drawer");
    expect(screen.getByTestId("evidence-resolution-badge")).toHaveTextContent("MATCHED");
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("evidence-drawer")).not.toBeInTheDocument();
    });

    await user.click(screen.getByTestId("event-edit-btn-evt_repo_cm_core_1"));
    const titleInput = screen.getByTestId("event-edit-title-evt_repo_cm_core_1");
    await user.clear(titleInput);
    await user.type(titleInput, "편집된 HMAC 게이트웨이 작업");
    await user.type(screen.getByPlaceholderText("해결하려던 과제"), "세션 위변조 취약점 제거");
    await user.type(screen.getByPlaceholderText("수행한 핵심 작업"), "HMAC-SHA256 이중 검증 구현");
    await user.type(screen.getByPlaceholderText("관측된 결과"), "보안 테스트 100% 통과");
    await user.click(screen.getByTestId("event-save-edit-evt_repo_cm_core_1"));

    expect(await screen.findByTestId("event-pao-evt_repo_cm_core_1")).toHaveTextContent(
      "세션 위변조 취약점 제거"
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("event-detail-panel-evt_repo_cm_core_1")
      ).not.toHaveTextContent("상세 정보를 불러오지 못했습니다.");
    });

    // 2. Search matches edited PAO text cleanly
    const evSearch = screen.getByTestId("event-search-input");
    await user.type(evSearch, "위변조 취약점");
    expect(screen.getAllByTestId(/^work-event-card-/)).toHaveLength(1);
    await user.clear(evSearch);

    // 3. Exclude reduces "전체" count by 1 and increases "제외됨" count by 1, then Bulk Restore in "제외됨" tab restores both counts
    const allCountBefore = screen.getByTestId("event-filter-all").textContent;
    const matchBefore = allCountBefore?.match(/전체\s+(\d+)/);
    const totalBefore = Number(matchBefore?.[1] ?? 0);
    expect(totalBefore).toBeGreaterThanOrEqual(4);

    await user.click(screen.getByTestId("event-exclude-btn-evt_repo_cm_core_1"));
    expect(screen.getByTestId("event-filter-all")).toHaveTextContent(
      `전체 ${totalBefore - 1}`
    );
    expect(screen.getByTestId("event-filter-excluded")).toHaveTextContent("제외됨 1");

    await user.click(screen.getByTestId("event-filter-excluded"));
    await user.click(screen.getByTestId("event-checkbox-evt_repo_cm_core_1"));
    await user.click(await screen.findByTestId("event-bulk-restore-btn"));
    expect(screen.getByTestId("event-filter-excluded")).toHaveTextContent("제외됨 0");
    expect(screen.getByTestId("event-filter-all")).toHaveTextContent(
      `전체 ${totalBefore}`
    );
    await user.click(screen.getByTestId("event-filter-all"));

    // 4. Advance to Step 3 -> Search proposals + verify CLAIM-09 USER_CONFIRMED ack dialog
    await user.click(screen.getByTestId("event-confirm-all-candidates-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("step-2-generate-claims-btn")).toBeEnabled();
    });
    await user.click(screen.getByTestId("step-2-generate-claims-btn"));
    await screen.findByTestId("step-2-proposal-review");

    const propSearch = screen.getByTestId("proposal-search-input");
    await user.type(propSearch, "HMAC");
    expect(screen.getAllByTestId(/^proposal-card-/).length).toBeGreaterThanOrEqual(1);
    await user.clear(propSearch);

    // Quick confirm all SOURCE_VERIFIED -> auto-advances to 확인 필요 tab with USER_CONFIRMED (prop_repo_cm_core_3)
    await user.click(screen.getByTestId("quick-confirm-all-verified-btn"));
    expect(screen.getByTestId("filter-proposals-verified")).toHaveTextContent("원문 검증 0");
    expect(screen.getByTestId("filter-proposals-confirmed")).toHaveTextContent("컨펌됨 3");
    expect(
      screen.queryByTestId("proposal-confirmed-badge-prop_repo_cm_core_3")
    ).not.toBeInTheDocument();

    // Clicking confirm on USER_CONFIRMED item (visible in 확인 필요 tab) opens explicit CLAIM-09 acknowledgment dialog!
    await user.click(screen.getByTestId("proposal-confirm-btn-prop_repo_cm_core_3"));
    await screen.findByTestId("user-confirmed-ack-modal");
    await user.click(screen.getByTestId("confirm-user-confirmed-ack-btn"));
    await user.click(screen.getByTestId("filter-proposals-confirmed"));
    expect(
      await screen.findByTestId("proposal-confirmed-badge-prop_repo_cm_core_1")
    ).toBeVisible();
    expect(
      await screen.findByTestId("proposal-confirmed-badge-prop_repo_cm_core_3")
    ).toBeVisible();

    // 5. Step 4: Policy selector toggles between SOURCE_VERIFIED_ONLY and ALLOW_USER_CONFIRMED
    await user.click(screen.getByTestId("step-2-advance-btn"));
    await screen.findByTestId("step-3-final-result");
    const policySelect = screen.getByTestId(
      "final-export-policy-select"
    ) as HTMLSelectElement;
    expect(policySelect.value).toBe("ALLOW_USER_CONFIRMED");
    await user.selectOptions(policySelect, "SOURCE_VERIFIED_ONLY");
    expect(policySelect.value).toBe("SOURCE_VERIFIED_ONLY");
    await user.click(screen.getByTestId("final-export-md-btn"));
    const receiptsCard = await screen.findByTestId("export-receipts-card");
    expect(receiptsCard).toHaveTextContent("SOURCE_VERIFIED_ONLY");
  }, 15_000);

  it("supports 2-step API-key-first model discovery, deprecated auto-switch, and keyless same-provider model switching", async () => {
    const user = userEvent.setup();
    const adapter = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter} />);
    await user.click(await screen.findByTestId("demo-github-signin-btn"));
    await screen.findByTestId("step-1-repo-select");

    await user.click(screen.getByTestId("inline-open-llm-settings-btn"));
    await screen.findByTestId("profile-settings-modal");

    // Step 2 starts locked with clear guidance until Step 1 key is verified
    expect(screen.getByTestId("llm-step-2-locked-hint")).toBeVisible();

    // Enter a deprecated Gemini model ID via manual fallback + valid API key, then verify key in Step 1
    await user.click(screen.getByTestId("llm-manual-model-toggle"));
    const modelInput = screen.getByTestId("llm-model-input") as HTMLInputElement;
    await user.clear(modelInput);
    await user.type(modelInput, "gemini-2.5-flash");
    await user.type(
      screen.getByTestId("llm-apikey-input"),
      "AQ.Ab8RN6KN_live_refresh_test_9912"
    );
    await user.click(screen.getByTestId("llm-refresh-models-btn"));

    // Key is verified, deprecated model is auto-switched, and Step 2 live selector unlocks
    await screen.findByTestId("llm-deprecated-auto-switched");
    expect(screen.getByTestId("llm-key-verified-badge")).toBeVisible();
    expect(screen.getByTestId("llm-live-models-badge")).toBeVisible();
    expect(modelInput.value).toBe("gemini-3.5-flash-lite");
    expect(screen.queryByTestId("model-chip-gemini-2.5-flash")).not.toBeInTheDocument();
    expect(screen.getByTestId("model-chip-gemini-3.1-flash-lite")).toBeVisible();

    // Save initial connection
    await user.click(screen.getByTestId("llm-consent-transmission"));
    await user.click(screen.getByTestId("llm-consent-policy"));
    await user.click(screen.getByTestId("llm-verify-save-btn"));
    await screen.findByTestId("llm-connected-summary");

    // Keyless same-provider model switch ("모델 변경"): NO API key re-entry needed!
    await user.click(screen.getByTestId("llm-switch-model-btn"));
    await screen.findByTestId("llm-using-saved-key-box");
    expect(screen.queryByTestId("llm-apikey-input")).not.toBeInTheDocument();
    await user.selectOptions(
      await screen.findByTestId("llm-model-select"),
      "gemini-3.1-flash-lite"
    );
    await user.click(screen.getByTestId("llm-verify-save-btn"));

    const summary = await screen.findByTestId("llm-connected-summary");
    expect(summary).toHaveTextContent("gemini-3.1-flash-lite");
    expect(summary).toHaveTextContent("Key AQ.A...9912");
  }, 15_000);

  it("displays live mutation progress indicator (replacing stale prior banner) during bulk exclude and starts fresh after Step 1 rollback", async () => {
    const user = userEvent.setup();
    const adapter = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    // Delay excludeWorkEvents with a deferred promise so we can assert live in-progress UI
    let resolveExclude!: (res: Awaited<ReturnType<DemoPipelineAdapter["excludeWorkEvents"]>>) => void;
    const origExclude = adapter.excludeWorkEvents.bind(adapter);
    const excludeSpy = vi
      .spyOn(adapter, "excludeWorkEvents")
      .mockImplementation((events, options) => {
        options?.onProgress?.(1, events.length);
        return new Promise((resolve) => {
          resolveExclude = (val) => resolve(val);
        });
      });

    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter} />);
    await user.click(await screen.findByTestId("demo-github-signin-btn"));
    await screen.findByTestId("step-1-repo-select");
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));
    await screen.findByTestId("step-2-event-curation");

    // 1. Confirm first event -> leaves a green success banner
    await user.click(screen.getByTestId("event-confirm-btn-evt_repo_cm_core_1"));
    const greenBanner = await screen.findByTestId("workspace-banner");
    expect(greenBanner).toHaveTextContent("확정했습니다");

    // 2. Select 2 events and click 일괄 제외 -> stale green banner MUST be replaced by live progress banner + floating bar progress!
    await user.click(screen.getByTestId("event-checkbox-evt_repo_cm_core_1"));
    await user.click(screen.getByTestId("event-checkbox-evt_repo_cm_core_2"));
    await user.click(screen.getByTestId("event-bulk-exclude-btn"));

    const progressBanner = await screen.findByTestId("workspace-mutation-progress");
    expect(progressBanner).toHaveTextContent("작업 단위 제외 처리 중 (1/2)");
    expect(screen.queryByTestId("workspace-banner")).not.toBeInTheDocument();
    expect(screen.getByTestId("event-bulk-exclude-btn")).toHaveTextContent(
      "제외 중 (1/2)..."
    );

    // Resolve deferred exclude
    const actualExcluded = await origExclude(
      (await adapter.refreshWorkEvents("repo_cm_core")).slice(0, 2)
    );
    resolveExclude(actualExcluded);
    excludeSpy.mockRestore();

    await screen.findByTestId("workspace-banner");
    expect(screen.getByTestId("event-filter-excluded")).toHaveTextContent("제외됨 2");

    // 3. Rewind to Step 1 and re-analyze -> ALL prior Step 2 curations (confirms/excludes) MUST be wiped fresh!
    await user.click(
      screen.getByTestId("stepper-step-1").querySelector("button")!
    );
    await screen.findByTestId("step-1-rerun-trigger-btn");
    await user.click(screen.getByTestId("step-1-rerun-trigger-btn"));
    await screen.findByTestId("rollback-confirm-modal");
    await user.click(screen.getByTestId("rollback-confirm-btn"));

    await screen.findByTestId("step-2-event-curation");
    expect(screen.getByTestId("event-filter-excluded")).toHaveTextContent("제외됨 0");
    expect(screen.getByTestId("event-filter-confirmed")).toHaveTextContent("확정됨 0");
  }, 15_000);

  it("supports Step 2 3-way split -> unsplit restore, direct Project Hub trash delete + Step 1 public repo discovery/re-add, and account withdrawal", async () => {
    const user = userEvent.setup();
    const adapter = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter} />);

    await user.click(await screen.findByTestId("demo-github-signin-btn"));
    await screen.findByTestId("step-1-repo-select");

    // 1. Step 1: Discover own public GitHub repos and add a new public repo directly
    await user.click(screen.getByTestId("step1-discover-repos-btn"));
    await screen.findByTestId("step1-discover-results");
    await user.click(
      screen.getByTestId("step1-discover-add-dohyun-dev/distributed-kv-raft")
    );
    expect(await screen.findByTestId("workspace-banner")).toHaveTextContent(
      "dohyun-dev/distributed-kv-raft"
    );

    // Lock the newly added public repo and proceed to Step 2
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));
    await screen.findByTestId("step-2-event-curation");

    // 2. Step 2: Open Split modal, add a 3rd part (+ 파트 추가), split into 3 segments, then Unsplit (분할 취소)!
    const splitButtons = screen.getAllByRole("button", { name: "분할" });
    await user.click(splitButtons[0]);
    await screen.findByTestId("event-split-modal");

    await user.click(await screen.findByTestId("split-add-part-btn"));
    const titleCInput = await screen.findByTestId("split-title-c-input");
    await user.clear(titleCInput);
    await user.type(titleCInput, "파트 3 — 테스트 및 검증");
    await user.click(screen.getByTestId("confirm-split-btn"));

    const splitBanner = await screen.findByTestId("workspace-banner");
    expect(splitBanner).toHaveTextContent("3개");

    // Every split segment card offers "분할 취소" -> click it to restore parent PR!
    const unsplitBtns = screen.getAllByRole("button", { name: "분할 취소" });
    expect(unsplitBtns.length).toBeGreaterThanOrEqual(3);
    await user.click(unsplitBtns[0]);
    await screen.findByTestId("event-unsplit-modal");
    await user.click(screen.getByTestId("confirm-unsplit-btn"));

    expect(await screen.findByTestId("workspace-banner")).toHaveTextContent(
      "분할을 취소하고 원본 작업 단위로 복원했습니다"
    );
    expect(screen.queryByRole("button", { name: "분할 취소" })).not.toBeInTheDocument();

    // 3. Project Hub: Direct Trash button (no "삭제 관리" button on cards) deletes the project cleanly
    await user.click(screen.getByTestId("topbar-projects-btn"));
    await screen.findByTestId("project-hub-view");
    expect(screen.queryByText("삭제 관리")).not.toBeInTheDocument();

    const trashBtn = screen.getByRole("button", {
      name: /dohyun-dev\/distributed-kv-raft 프로젝트 삭제/,
    });
    await user.click(trashBtn);
    await screen.findByTestId("hub-delete-confirm-modal");
    await user.click(screen.getByTestId("hub-confirm-delete-btn"));

    expect(await screen.findByTestId("workspace-banner")).toHaveTextContent(
      "프로젝트가 삭제되었습니다"
    );

    // 4. Profile Settings -> Account Withdrawal (회원 탈퇴) returns to AuthGate with clean-slate notice
    await user.click(screen.getByTestId("topbar-profile-trigger"));
    await screen.findByTestId("profile-settings-modal");
    await user.click(screen.getByTestId("settings-withdraw-btn"));
    await screen.findByTestId("settings-withdraw-modal");

    const confirmWithdrawBtn = screen.getByTestId("settings-withdraw-confirm-btn");
    expect(confirmWithdrawBtn).toBeDisabled();
    await user.click(screen.getByTestId("settings-withdraw-ack-checkbox"));
    expect(confirmWithdrawBtn).toBeEnabled();
    await user.click(confirmWithdrawBtn);

    await screen.findByTestId("auth-gate-view");
    expect(screen.getByTestId("auth-gate-notice")).toHaveTextContent(
      "회원 탈퇴가 완료되었습니다"
    );
  }, 20_000);
});
