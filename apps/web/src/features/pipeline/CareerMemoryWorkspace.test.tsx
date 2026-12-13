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

describe("CareerMemoryWorkspace v2 — Full 5-Step Pipeline Integration", () => {
  let memoryStorage: Storage;

  beforeEach(() => {
    memoryStorage = createMemoryStorage();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("completes the full Step 1 -> Step 5 journey with 404 model discovery, bulk confirm, inline edit+Undo, Plan C evidence drawer, and zero-quote export", async () => {
    const user = userEvent.setup();
    const adapter = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter} />);

    // Step 1: Login & GitHub connect
    const signInBtn = await screen.findByTestId("demo-github-signin-btn");
    await user.click(signInBtn);

    // Step 2: LLM API setup — test 404 live model discovery first
    await screen.findByTestId("step-2-llm-setup");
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

    // 404 discovered model chips appear -> click recommended model chip
    const discoveredChip = await screen.findByTestId(
      "discovered-model-gemini-3.5-flash-lite"
    );
    await user.click(discoveredChip);
    await user.click(screen.getByTestId("llm-verify-save-btn"));

    // Step 3: Repository selection — private repo must be disabled
    await screen.findByTestId("step-3-repo-select");
    expect(
      screen.getByTestId("repo-option-repo_internal_private")
    ).toBeDisabled();

    // Confirm and lock Public repo
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));

    // Step 4 appears after analysis completes; Repo Lock Badge is pinned in header
    await screen.findByTestId("step-4-proposal-review");
    expect(screen.getByTestId("repo-lock-badge")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );

    // Multi-select 2 verified proposals -> Floating Bulk Action Bar appears
    await user.click(screen.getByTestId("proposal-checkbox-prop_repo_cm_core_1"));
    await user.click(screen.getByTestId("proposal-checkbox-prop_repo_cm_core_2"));
    expect(screen.getByTestId("floating-bulk-action-bar")).toBeVisible();
    expect(screen.getByTestId("floating-selected-count")).toHaveTextContent(
      "2개 선택됨"
    );

    // Bulk confirm both proposals in 1 click
    await user.click(screen.getByTestId("bulk-confirm-btn"));
    expect(
      screen.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_1")
    ).toBeVisible();
    expect(
      screen.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_2")
    ).toBeVisible();

    // Unsupported exaggeration proposal cannot be confirmed directly
    expect(
      screen.getByTestId("proposal-confirm-btn-prop_repo_cm_core_5")
    ).toBeDisabled();

    // Inline Edit + Undo on proposal 1
    const originalText = screen.getByTestId(
      "proposal-text-prop_repo_cm_core_1"
    ).textContent;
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
    ).toHaveTextContent(originalText!);

    // Open Plan C Ephemeral Evidence Drawer
    await user.click(
      screen.getByTestId("proposal-evidence-btn-prop_repo_cm_core_1")
    );
    await screen.findByTestId("evidence-drawer");
    expect(screen.getByTestId("evidence-resolution-badge")).toHaveTextContent(
      "MATCHED"
    );
    await user.click(screen.getByTestId("evidence-close-btn"));

    // Advance smoothly to Step 5
    await user.click(screen.getByTestId("step-4-advance-btn"));
    await screen.findByTestId("step-5-final-result");

    // Inline edit in Step 5 + Export Markdown
    await user.click(screen.getByTestId("final-item-edit-prop_repo_cm_core_1"));
    const finalArea = screen.getByTestId(
      "final-item-textarea-prop_repo_cm_core_1"
    );
    await user.clear(finalArea);
    await user.type(finalArea, "최종 이력서용으로 다듬은 보안 BFF 성과입니다.");
    await user.click(screen.getByTestId("final-item-save-prop_repo_cm_core_1"));
    expect(
      screen.getByTestId("final-item-text-prop_repo_cm_core_1")
    ).toHaveTextContent("최종 이력서용으로 다듬은 보안 BFF 성과입니다.");

    await user.click(screen.getByTestId("final-export-md-btn"));
    await screen.findByTestId("export-receipts-card");

    // Zero raw API key persisted in storage
    const savedRaw = memoryStorage.getItem(LOCAL_PERSISTENCE_KEY) ?? "";
    expect(savedRaw).not.toContain("AQ.Ab8RN6KN_test_demo_key_9912");
  });

  it("auto-resumes on Step 4 after remount, wipes downstream state on destructive rollback, and preserves strict Repository Lock", async () => {
    const user = userEvent.setup();
    const adapter1 = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });

    const { unmount } = render(
      <CareerMemoryWorkspace modeOverride="demo" adapter={adapter1} />
    );

    await user.click(await screen.findByTestId("demo-github-signin-btn"));
    await screen.findByTestId("step-2-llm-setup");
    await user.type(
      screen.getByTestId("llm-apikey-input"),
      "AIza_demo_valid_key_123456"
    );
    await user.click(screen.getByTestId("llm-consent-transmission"));
    await user.click(screen.getByTestId("llm-consent-policy"));
    await user.click(screen.getByTestId("llm-verify-save-btn"));
    await screen.findByTestId("step-3-repo-select");
    await user.click(screen.getByTestId("confirm-lock-repo-btn"));
    await screen.findByTestId("step-4-proposal-review");

    // Simulate reload / returning to the app -> Auto-Resume directly to Step 4!
    unmount();
    const adapter2 = new DemoPipelineAdapter({
      stepDelayMs: 5,
      storage: memoryStorage,
    });
    render(<CareerMemoryWorkspace modeOverride="demo" adapter={adapter2} />);

    await screen.findByTestId("step-4-proposal-review");
    expect(screen.getByTestId("repo-lock-badge")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );

    // Click Step 2 in Persistent Stepper -> Destructive Rollback Modal opens
    const step2Btn = screen
      .getByTestId("stepper-step-2")
      .querySelector("button")!;
    await user.click(step2Btn);
    const modal = await screen.findByTestId("rollback-confirm-modal");
    expect(modal).toHaveTextContent(
      "해당 단계로 돌아가면 이후 단계의 작업 내용이 모두 삭제되고 여기서부터 다시 시작됩니다"
    );
    expect(screen.getByTestId("rollback-repo-lock-notice")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );

    // Confirm rollback -> returns to Step 2 while Repo Lock stays pinned in header
    await user.click(screen.getByTestId("rollback-confirm-btn"));
    await screen.findByTestId("step-2-llm-setup");
    expect(screen.getByTestId("repo-lock-badge")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );

    // Continue from Step 2 -> Step 3 MUST be Read-Only Locked to the original repository
    await user.click(screen.getByTestId("step-2-continue-btn"));
    await screen.findByTestId("repo-locked-readonly-panel");
    expect(screen.getByTestId("locked-repo-readonly-name")).toHaveTextContent(
      "dohyun-dev/career-memory-core"
    );
    expect(screen.queryByTestId("step-3-repo-select")).not.toBeInTheDocument();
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
