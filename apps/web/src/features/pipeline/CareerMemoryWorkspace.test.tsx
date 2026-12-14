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

    // Open Profile/Settings modal on LLM tab via inline CTA -> test 404 model discovery
    await user.click(screen.getByTestId("inline-open-llm-settings-btn"));
    await screen.findByTestId("profile-settings-modal");
    const modelInput = screen.getByTestId("llm-model-input");
    await user.clear(modelInput);
    await user.type(modelInput, "gemini-3.8-flash");
    await user.type(
      screen.getByTestId("llm-apikey-input"),
      "AQ.Ab8RN6KN_test_demo_key_9912"
    );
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

    // Confirm all candidate events and trigger paced AI Claim Generation -> Step 3
    await user.click(screen.getByTestId("event-confirm-all-candidates-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("step-2-generate-claims-btn")).toBeEnabled();
    });
    await user.click(screen.getByTestId("step-2-generate-claims-btn"));

    // Step 3: Fact & AI Proposal Review
    await screen.findByTestId("step-2-proposal-review");

    // Open Fact Review Drawer (UC-04) and inspect canonical facts
    await user.click(screen.getByTestId("proposal-facts-btn-prop_repo_cm_core_1"));
    await screen.findByTestId("fact-review-drawer");
    await screen.findByTestId("fact-review-list");
    await user.click(screen.getByTestId("fact-drawer-close-btn"));

    // Multi-select -> Floating Bulk Action Bar -> Bulk Confirm
    await user.click(screen.getByTestId("proposal-checkbox-prop_repo_cm_core_1"));
    await user.click(screen.getByTestId("proposal-checkbox-prop_repo_cm_core_2"));
    expect(screen.getByTestId("floating-bulk-action-bar")).toBeVisible();
    await user.click(screen.getByTestId("bulk-confirm-btn"));
    expect(
      screen.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_1")
    ).toBeVisible();

    // Unsupported exaggeration proposal blocked
    expect(
      screen.getByTestId("proposal-confirm-btn-prop_repo_cm_core_5")
    ).toBeDisabled();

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

    await user.click(screen.getByTestId("proposal-undo-btn-prop_repo_cm_core_1"));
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
  });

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

    // Click Step 2 in stepper -> shows Step 2 Event Curation immediately with ZERO modal!
    await user.click(
      screen.getByTestId("stepper-step-2").querySelector("button")!
    );
    await screen.findByTestId("step-2-event-inspect-banner");
    expect(
      screen.queryByTestId("rollback-confirm-modal")
    ).not.toBeInTheDocument();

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
  });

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
});
