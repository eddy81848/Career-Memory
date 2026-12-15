import { expect, test } from "@playwright/test";

test.describe("Career Memory v2.2 — 4-Step Notion Pipeline, Event Merge/Split/Dissolve, Fact Review & Memory Ops E2E", () => {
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

    // Enters Step 1 directly with 4-step stepper
    await expect(page.getByTestId("step-1-repo-select")).toBeVisible();
    await expect(page.getByTestId("stepper-step-1")).toBeVisible();
    await expect(page.getByTestId("stepper-step-2")).toBeVisible();
    await expect(page.getByTestId("stepper-step-3")).toBeVisible();
    await expect(page.getByTestId("stepper-step-4")).toBeVisible();

    // Configure LLM via global Profile/Settings modal (2-step API-key-first + 404 model discovery + keyless model switch)
    await page.getByTestId("topbar-llm-trigger").click();
    await expect(page.getByTestId("profile-settings-modal")).toBeVisible();
    await expect(page.getByTestId("llm-step-2-locked-hint")).toBeVisible();
    await page
      .getByTestId("llm-apikey-input")
      .fill("AQ.Ab8RN6KN_playwright_secret_key");
    await page.getByTestId("llm-refresh-models-btn").click();
    await expect(page.getByTestId("llm-key-verified-badge")).toBeVisible();
    await expect(page.getByTestId("llm-model-select")).toBeVisible();

    // Test 404 model discovery fallback via manual override
    await page.getByTestId("llm-manual-model-toggle").click();
    await page.getByTestId("llm-model-input").fill("gemini-3.8-flash");
    await page.getByTestId("llm-consent-transmission").check();
    await page.getByTestId("llm-consent-policy").check();
    await page.getByTestId("llm-verify-save-btn").click();

    await expect(page.getByTestId("llm-discovered-models")).toBeVisible();
    await page.getByTestId("discovered-model-gemini-3.5-flash-lite").click();
    await page.getByTestId("llm-verify-save-btn").click();
    await expect(page.getByTestId("llm-connected-summary")).toBeVisible();

    // Keyless same-provider model switch without re-entering API key
    await page.getByTestId("llm-switch-model-btn").click();
    await expect(page.getByTestId("llm-using-saved-key-box")).toBeVisible();
    await page
      .getByTestId("llm-model-select")
      .selectOption("gemini-3.1-flash-lite");
    await page.getByTestId("llm-verify-save-btn").click();
    await expect(page.getByTestId("llm-connected-summary")).toContainText(
      "gemini-3.1-flash-lite"
    );
    await page.getByTestId("settings-done-btn").click();

    // Step 1: Private repo disabled; confirm & lock Public repo -> Import -> Step 2!
    await expect(
      page.getByTestId("repo-option-repo_internal_private")
    ).toBeDisabled();
    await page.getByTestId("confirm-lock-repo-btn").click();

    // Step 2: Work Event Curation (Merge USER_COMPOSITE -> Dissolve -> Confirm -> Generate)
    await expect(page.getByTestId("step-2-event-curation")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("repo-lock-badge")).toContainText(
      "dohyun-dev/career-memory-core"
    );

    await page.getByTestId("event-checkbox-evt_repo_cm_core_1").check();
    await page.getByTestId("event-checkbox-evt_repo_cm_core_2").check();
    await expect(page.getByTestId("event-floating-bulk-bar")).toBeVisible();
    await page.getByTestId("event-bulk-merge-btn").click();
    await expect(page.getByTestId("event-merge-modal")).toBeVisible();
    await page.getByTestId("merge-title-input").fill("Playwright 통합 보안/성능 작업");
    await page.getByTestId("confirm-merge-btn").click();

    await page.getByRole("button", { name: /병합 해제/ }).click();
    await expect(page.getByTestId("event-dissolve-modal")).toBeVisible();
    await page.getByTestId("confirm-dissolve-btn").click();
    await expect(page.getByTestId("work-event-card-evt_repo_cm_core_1")).toBeVisible();

    await page.getByTestId("event-confirm-all-candidates-btn").click();
    await expect(page.getByTestId("step-2-generate-claims-btn")).toBeEnabled();
    await page.getByTestId("step-2-generate-claims-btn").click();

    // Step 3: Fact Review Drawer + Verification-Split Filter Bar + Bulk Confirm + Bulk AI Regenerate
    await expect(page.getByTestId("step-2-proposal-review")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("filter-proposals-verified")).toContainText(
      "원문 검증 3"
    );
    await expect(page.getByTestId("filter-proposals-needs_review")).toContainText(
      "확인 필요 2"
    );

    await page.getByTestId("proposal-facts-btn-prop_repo_cm_core_1").click();
    await expect(page.getByTestId("fact-review-drawer")).toBeVisible();
    await expect(page.getByTestId("fact-review-list")).toBeVisible();
    await page.getByTestId("fact-drawer-close-btn").click();

    await page.getByTestId("proposal-checkbox-prop_repo_cm_core_1").check();
    await page.getByTestId("proposal-checkbox-prop_repo_cm_core_2").check();
    await expect(page.getByTestId("floating-bulk-action-bar")).toBeVisible();
    await page.getByTestId("bulk-confirm-btn").click();
    await expect(page.getByTestId("filter-proposals-confirmed")).toContainText(
      "컨펌됨 2"
    );

    // Check blocked item on 확인 필요 tab -> Bulk AI Regenerate clears red badge
    await page.getByTestId("filter-proposals-needs_review").click();
    await page.getByTestId("proposal-checkbox-prop_repo_cm_core_5").check();
    await expect(page.getByTestId("bulk-regenerate-btn")).toBeVisible();
    await page.getByTestId("bulk-regenerate-btn").click();
    await expect(page.getByTestId("filter-proposals-verified")).toContainText(
      "원문 검증 2"
    );

    // Inspect confirmed item & Plan C Evidence Drawer (4-tier provenance)
    await page.getByTestId("filter-proposals-confirmed").click();
    await expect(
      page.getByTestId("proposal-confirmed-badge-prop_repo_cm_core_1")
    ).toBeVisible();

    await page.getByTestId("proposal-evidence-btn-prop_repo_cm_core_1").click();
    await expect(page.getByTestId("evidence-drawer")).toBeVisible();
    await expect(page.getByTestId("evidence-resolution-badge")).toContainText(
      "MATCHED"
    );
    await expect(page.getByTestId("evidence-linked-facts")).toBeVisible();
    await page.getByTestId("evidence-close-btn").click();

    // Step 4: Final Result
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

    // Global Memory Ops (Search + OD-003 Source Deletion Preview)
    await page.getByTestId("topbar-memory-ops-btn").click();
    await expect(page.getByTestId("memory-ops-view")).toBeVisible();
    await page.getByTestId("memory-search-input").fill("HMAC");
    await page.getByTestId("memory-search-submit-btn").click();
    await expect(page.getByTestId("memory-search-results")).toBeVisible();
    await expect(page.getByTestId("memory-search-results")).toContainText("HMAC-SHA256");
    await page.getByTestId("memory-ops-tab-deletion").click();
    await page.getByTestId("deletion-preview-btn").click();
    await expect(page.getByTestId("deletion-preview-panel")).toBeVisible();
    await page.getByTestId("memory-ops-back-btn").click();
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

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
    await expect(page.getByTestId("step-2-event-curation")).toBeVisible({
      timeout: 15_000,
    });
    await page.getByTestId("event-confirm-all-candidates-btn").click();
    await page.getByTestId("step-2-generate-claims-btn").click();
    await expect(page.getByTestId("step-2-proposal-review")).toBeVisible({
      timeout: 15_000,
    });

    await page.getByTestId("quick-confirm-all-verified-btn").click();
    await page.getByTestId("step-2-advance-btn").click();
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

    // Hard reload -> Auto-Resume directly to Step 4!
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

    // Click Step 1 -> shows completed Step 1 summary WITHOUT destructive modal!
    await page.getByTestId("stepper-step-1").locator("button").click();
    await expect(page.getByTestId("step-1-inspect-banner")).toBeVisible();
    await expect(page.getByTestId("rollback-confirm-modal")).toHaveCount(0);
    await expect(page.getByTestId("locked-repo-readonly-name")).toContainText(
      "dohyun-dev/career-memory-core"
    );

    // Click Step 2 -> shows Step 2 Event Curation WITHOUT destructive modal!
    await page.getByTestId("stepper-step-2").locator("button").click();
    await expect(page.getByTestId("step-2-event-inspect-banner")).toBeVisible();
    await expect(page.getByTestId("rollback-confirm-modal")).toHaveCount(0);

    // Click Step 3 -> shows Step 3 proposals WITHOUT destructive modal!
    await page.getByTestId("stepper-step-3").locator("button").click();
    await expect(page.getByTestId("step-2-inspect-banner")).toBeVisible();
    await expect(page.getByTestId("rollback-confirm-modal")).toHaveCount(0);

    // Return to Step 4 cleanly
    await page.getByTestId("inspect-return-final-btn").click();
    await expect(page.getByTestId("step-3-final-result")).toBeVisible();

    // Explicit re-run from Step 1 opens confirmation modal & re-imports SAME locked repo!
    await page.getByTestId("stepper-step-1").locator("button").click();
    await page.getByTestId("step-1-rerun-trigger-btn").click();
    await expect(page.getByTestId("rollback-confirm-modal")).toBeVisible();
    await page.getByTestId("rollback-confirm-btn").click();

    await expect(page.getByTestId("step-2-event-curation")).toBeVisible({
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
    await expect(page.getByTestId("step-2-event-curation")).toBeVisible({
      timeout: 15_000,
    });
  });
});
