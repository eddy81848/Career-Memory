import { expect, test } from "@playwright/test";

test.describe("Career Memory v2.1 — 3-Step Pipeline, Profile/LLM Settings & Non-Destructive Inspection E2E", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await page.reload({ waitUntil: "networkidle" });
  });

  test("1. Auth gate -> Profile/LLM modal 404 discovery -> 3-step pipeline -> bulk confirm + Plan C evidence -> final edit & zero-quote export", async ({
    page,
  }) => {
    // Centered auth gate without empty left stepper
    await expect(page.getByTestId("auth-gate-view")).toBeVisible();
    await expect(page.getByTestId("pipeline-stepper")).toHaveCount(0);
    await page.getByTestId("demo-github-signin-btn").click();

    // Enters Step 1 directly with 3-step stepper
    await expect(page.getByTestId("step-1-repo-select")).toBeVisible();
    await expect(page.getByTestId("stepper-step-1")).toBeVisible();
    await expect(page.getByTestId("stepper-step-2")).toBeVisible();
    await expect(page.getByTestId("stepper-step-3")).toBeVisible();

    // Configure LLM via global Profile/Settings modal (404 model discovery)
    await page.getByTestId("topbar-llm-trigger").click();
    await expect(page.getByTestId("profile-settings-modal")).toBeVisible();
    await page.getByTestId("llm-model-input").fill("gemini-3.8-flash");
    await page
      .getByTestId("llm-apikey-input")
      .fill("AQ.Ab8RN6KN_playwright_secret_key");
    await page.getByTestId("llm-consent-transmission").check();
    await page.getByTestId("llm-consent-policy").check();
    await page.getByTestId("llm-verify-save-btn").click();

    await expect(page.getByTestId("llm-discovered-models")).toBeVisible();
    await page.getByTestId("discovered-model-gemini-3.5-flash-lite").click();
    await page.getByTestId("llm-verify-save-btn").click();
    await expect(page.getByTestId("llm-connected-summary")).toBeVisible();
    await page.getByTestId("settings-done-btn").click();

    // Step 1: Private repo disabled; confirm & lock Public repo
    await expect(
      page.getByTestId("repo-option-repo_internal_private")
    ).toBeDisabled();
    await page.getByTestId("confirm-lock-repo-btn").click();

    // Step 2: Proposal review & Floating Bulk Action Bar
    await expect(page.getByTestId("step-2-proposal-review")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("repo-lock-badge")).toContainText(
      "dohyun-dev/career-memory-core"
    );

    await page.getByTestId("proposal-checkbox-prop_repo_cm_core_1").check();
    await page.getByTestId("proposal-checkbox-prop_repo_cm_core_2").check();
    await expect(page.getByTestId("floating-bulk-action-bar")).toBeVisible();
    await page.getByTestId("bulk-confirm-btn").click();
    await expect(
      page.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_1")
    ).toBeVisible();

    // Plan C Evidence Drawer
    await page.getByTestId("proposal-evidence-btn-prop_repo_cm_core_1").click();
    await expect(page.getByTestId("evidence-drawer")).toBeVisible();
    await expect(page.getByTestId("evidence-resolution-badge")).toContainText(
      "MATCHED"
    );
    await page.getByTestId("evidence-close-btn").click();

    // Step 3: Final Result
    await page.getByTestId("step-2-advance-btn").click();
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

    await page.getByTestId("final-item-edit-prop_repo_cm_core_1").click();
    await page
      .getByTestId("final-item-textarea-prop_repo_cm_core_1")
      .fill("Playwright에서 다듬은 최종 AES-256-GCM BFF 보안 성과입니다.");
    await page.getByTestId("final-item-save-prop_repo_cm_core_1").click();
    await expect(
      page.getByTestId("final-item-text-prop_repo_cm_core_1")
    ).toContainText("Playwright에서 다듬은 최종 AES-256-GCM BFF 보안 성과입니다.");

    await page.getByTestId("final-export-md-btn").click();
    await expect(page.getByTestId("export-receipts-card")).toBeVisible();

    const leaked = await page.evaluate(() => {
      const dump =
        JSON.stringify(window.localStorage) +
        JSON.stringify(window.sessionStorage) +
        document.cookie;
      return dump.includes("AQ.Ab8RN6KN_playwright_secret_key");
    });
    expect(leaked).toBe(false);
  });

  test("2. Auto-Resume, non-destructive step inspection first, explicit re-run guard preserving Repository Lock, and Profile modal account menu", async ({
    page,
  }) => {
    await page.getByTestId("demo-github-signin-btn").click();
    await expect(page.getByTestId("step-1-repo-select")).toBeVisible();
    await page.getByTestId("confirm-lock-repo-btn").click();
    await expect(page.getByTestId("step-2-proposal-review")).toBeVisible({
      timeout: 15_000,
    });

    await page.getByTestId("quick-confirm-all-verified-btn").click();
    await page.getByTestId("step-2-advance-btn").click();
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

    // Hard reload -> Auto-Resume directly to Step 3!
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

    // Click Step 1 -> shows completed Step 1 summary WITHOUT destructive modal!
    await page.getByTestId("stepper-step-1").locator("button").click();
    await expect(page.getByTestId("step-1-inspect-banner")).toBeVisible();
    await expect(page.getByTestId("rollback-confirm-modal")).toHaveCount(0);
    await expect(page.getByTestId("locked-repo-readonly-name")).toContainText(
      "dohyun-dev/career-memory-core"
    );

    // Click Step 2 -> shows Step 2 proposals WITHOUT destructive modal!
    await page.getByTestId("stepper-step-2").locator("button").click();
    await expect(page.getByTestId("step-2-inspect-banner")).toBeVisible();
    await expect(page.getByTestId("rollback-confirm-modal")).toHaveCount(0);

    // Return to Step 3 cleanly
    await page.getByTestId("inspect-return-final-btn").click();
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

    // Explicit re-run from Step 1 opens confirmation modal & re-analyzes SAME locked repo!
    await page.getByTestId("stepper-step-1").locator("button").click();
    await page.getByTestId("step-1-rerun-trigger-btn").click();
    await expect(page.getByTestId("rollback-confirm-modal")).toBeVisible();
    await page.getByTestId("rollback-confirm-btn").click();

    await expect(page.getByTestId("step-2-proposal-review")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("repo-lock-badge")).toContainText(
      "dohyun-dev/career-memory-core"
    );

    // Profile button opens global Profile & GitHub settings without touching project state
    await page.getByTestId("topbar-profile-trigger").click();
    await expect(page.getByTestId("settings-profile-panel")).toBeVisible();
    await expect(page.getByTestId("settings-signout-btn")).toBeVisible();
  });

  test("3. Step 1 HTTP 429 Rate-Limit simulation and safe manual Retry recovery", async ({
    page,
  }) => {
    await page.getByTestId("demo-github-signin-btn").click();
    await expect(page.getByTestId("step-1-repo-select")).toBeVisible();
    await page.getByTestId("simulate-rate-limit-btn").click();

    await expect(page.getByTestId("analysis-error-callout")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId("analysis-error-callout")).toContainText(
      "RATE_LIMITED"
    );

    await page.getByTestId("analysis-retry-btn").click();
    await expect(page.getByTestId("step-2-proposal-review")).toBeVisible({
      timeout: 15_000,
    });
  });
});
