import { expect, test } from "@playwright/test";

test.describe("Career Memory v2 — Unified 5-Step Pipeline E2E", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await page.reload({ waitUntil: "networkidle" });
  });

  test("1. Full 5-step pipeline: auth -> LLM 404 model discovery -> repo lock -> progress -> bulk confirm + edit/Undo + evidence -> final edit & zero-quote export", async ({
    page,
  }) => {
    // Step 1: Login & GitHub connect
    await expect(page.getByTestId("step-1-auth")).toBeVisible();
    await page.getByTestId("demo-github-signin-btn").click();

    // Step 2: LLM API setup with 404 model discovery flow
    await expect(page.getByTestId("step-2-llm-setup")).toBeVisible();
    await page.getByTestId("llm-model-input").fill("gemini-3.8-flash");
    await page
      .getByTestId("llm-apikey-input")
      .fill("AQ.Ab8RN6KN_playwright_secret_key");
    await page.getByTestId("llm-consent-transmission").check();
    await page.getByTestId("llm-consent-policy").check();
    await page.getByTestId("llm-verify-save-btn").click();

    // Click discovered live model chip and verify again
    await expect(page.getByTestId("llm-discovered-models")).toBeVisible();
    await page.getByTestId("discovered-model-gemini-3.5-flash-lite").click();
    await page.getByTestId("llm-verify-save-btn").click();

    // Step 3: Repo select (Private repo disabled, Public selectable)
    await expect(page.getByTestId("step-3-repo-select")).toBeVisible();
    await expect(
      page.getByTestId("repo-option-repo_internal_private")
    ).toBeDisabled();
    await page.getByTestId("confirm-lock-repo-btn").click();

    // Step 3->4: Live progress view transitions smoothly into Step 4
    await expect(page.getByTestId("step-4-proposal-review")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("repo-lock-badge")).toContainText(
      "dohyun-dev/career-memory-core"
    );

    // Step 4: Multi-select -> Floating Bulk Action Bar -> Bulk Confirm
    await page.getByTestId("proposal-checkbox-prop_repo_cm_core_1").check();
    await page.getByTestId("proposal-checkbox-prop_repo_cm_core_2").check();
    await expect(page.getByTestId("floating-bulk-action-bar")).toBeVisible();
    await expect(page.getByTestId("floating-selected-count")).toContainText(
      "2개 선택됨"
    );
    await page.getByTestId("bulk-confirm-btn").click();
    await expect(
      page.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_1")
    ).toBeVisible();
    await expect(
      page.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_2")
    ).toBeVisible();

    // Plan C Ephemeral Evidence Drawer
    await page.getByTestId("proposal-evidence-btn-prop_repo_cm_core_1").click();
    await expect(page.getByTestId("evidence-drawer")).toBeVisible();
    await expect(page.getByTestId("evidence-resolution-badge")).toContainText(
      "MATCHED"
    );
    await page.getByRole("button", { name: "닫기" }).first().click();

    // Advance to Step 5
    await page.getByTestId("step-4-advance-btn").click();
    await expect(page.getByTestId("step-5-final-result")).toBeVisible();

    // Inline edit on Step 5 + format switch + Markdown export
    await page.getByTestId("final-item-edit-prop_repo_cm_core_1").click();
    await page
      .getByTestId("final-item-textarea-prop_repo_cm_core_1")
      .fill("Playwright에서 최종 다듬은 AES-256-GCM BFF 보안 성과입니다.");
    await page.getByTestId("final-item-save-prop_repo_cm_core_1").click();
    await expect(
      page.getByTestId("final-item-text-prop_repo_cm_core_1")
    ).toContainText("Playwright에서 최종 다듬은 AES-256-GCM BFF 보안 성과입니다.");

    await page.getByTestId("format-tab-markdown").click();
    await expect(page.getByTestId("final-markdown-pre")).toContainText(
      "Raw Code Quotes Included"
    );
    await page.getByTestId("final-export-md-btn").click();
    await expect(page.getByTestId("export-receipts-card")).toBeVisible();

    // Zero raw API key leaked to browser storage or cookies
    const leaked = await page.evaluate(() => {
      const dump =
        JSON.stringify(window.localStorage) +
        JSON.stringify(window.sessionStorage) +
        document.cookie;
      return dump.includes("AQ.Ab8RN6KN_playwright_secret_key");
    });
    expect(leaked).toBe(false);
  });

  test("2. Auto-Resume after reload, destructive rollback reset, strict Repository Lock across rollback, and Project Hub switching", async ({
    page,
  }) => {
    await page.getByTestId("demo-github-signin-btn").click();
    await expect(page.getByTestId("step-2-llm-setup")).toBeVisible();
    await page.getByTestId("llm-apikey-input").fill("AIza_resume_test_key_999");
    await page.getByTestId("llm-consent-transmission").check();
    await page.getByTestId("llm-consent-policy").check();
    await page.getByTestId("llm-verify-save-btn").click();

    await expect(page.getByTestId("step-3-repo-select")).toBeVisible();
    await page.getByTestId("confirm-lock-repo-btn").click();
    await expect(page.getByTestId("step-4-proposal-review")).toBeVisible({
      timeout: 15_000,
    });

    // Hard browser reload -> MUST auto-resume straight to Step 4!
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByTestId("step-4-proposal-review")).toBeVisible();
    await expect(page.getByTestId("repo-lock-badge")).toContainText(
      "dohyun-dev/career-memory-core"
    );

    // Click Step 2 in Persistent Stepper -> Destructive Rollback Confirmation Modal
    await page.getByTestId("stepper-step-2").locator("button").click();
    await expect(page.getByTestId("rollback-confirm-modal")).toBeVisible();
    await expect(page.getByTestId("rollback-confirm-modal")).toContainText(
      "해당 단계로 돌아가면 이후 단계의 작업 내용이 모두 삭제되고 여기서부터 다시 시작됩니다"
    );
    await page.getByTestId("rollback-confirm-btn").click();

    // Now on Step 2, repo lock stays pinned; advancing to Step 3 shows Read-Only Locked Panel
    await expect(page.getByTestId("step-2-llm-setup")).toBeVisible();
    await expect(page.getByTestId("repo-lock-badge")).toContainText(
      "dohyun-dev/career-memory-core"
    );
    await page.getByTestId("step-2-continue-btn").click();
    await expect(page.getByTestId("repo-locked-readonly-panel")).toBeVisible();
    await expect(
      page.getByTestId("locked-repo-readonly-name")
    ).toContainText("dohyun-dev/career-memory-core");

    // Create a brand new project for a different repo & verify Project Hub
    await page.getByTestId("locked-create-new-project-btn").click();
    await expect(page.getByTestId("step-3-repo-select")).toBeVisible();
    await page.getByTestId("repo-option-repo_pay_ledger").click();
    await page.getByTestId("confirm-lock-repo-btn").click();
    await expect(page.getByTestId("step-4-proposal-review")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("repo-lock-badge")).toContainText(
      "dohyun-dev/realtime-payment-ledger"
    );

    // Open Project Hub ("내 프로젝트") and verify both projects appear with progress
    await page.getByTestId("topbar-projects-btn").click();
    await expect(page.getByTestId("project-hub-view")).toBeVisible();
    await expect(page.getByTestId("project-hub-view")).toContainText(
      "dohyun-dev/career-memory-core"
    );
    await expect(page.getByTestId("project-hub-view")).toContainText(
      "dohyun-dev/realtime-payment-ledger"
    );
  });

  test("3. Step 3->4 Rate-Limit (HTTP 429) error transparency and safe manual Retry recovery", async ({
    page,
  }) => {
    await page.getByTestId("demo-github-signin-btn").click();
    await page.getByTestId("llm-apikey-input").fill("AIza_retry_test_key_888");
    await page.getByTestId("llm-consent-transmission").check();
    await page.getByTestId("llm-consent-policy").check();
    await page.getByTestId("llm-verify-save-btn").click();

    await expect(page.getByTestId("step-3-repo-select")).toBeVisible();
    await page.getByTestId("simulate-rate-limit-btn").click();

    await expect(page.getByTestId("analysis-error-callout")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId("analysis-error-callout")).toContainText(
      "RATE_LIMITED"
    );

    // Safe manual Retry recovers and completes to Step 4
    await page.getByTestId("analysis-retry-btn").click();
    await expect(page.getByTestId("step-4-proposal-review")).toBeVisible({
      timeout: 15_000,
    });
  });
});
