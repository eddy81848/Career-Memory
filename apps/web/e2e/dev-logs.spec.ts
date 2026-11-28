import { expect, test } from "@playwright/test";

/**
 * LOCAL PLAYWRIGHT BROWSER E2E TESTS FOR `/dev/logs` DEVELOPER CONSOLE:
 * - Isolated developer layout (zero end-user navigation links).
 * - Master-detail filtering (partial Job ID, status filter, date range, reset).
 * - Immediate FAIL diagnosis banner (halted_step_name, error_code, error_detail)
 *   and auto-expanded structured JSON step log.
 * - Proportional Waterfall timeline, bottleneck highlight, latency table, and sort toggle.
 * - Zero console/page errors and zero Web Storage token leakage.
 */

test.describe("Career Memory Developer Console (/dev/logs browser E2E)", () => {
  test("renders isolated /dev/logs console with zero end-user navigation, zero errors, and full filtering/diagnosis/Waterfall interactions", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const locUrl = msg.location()?.url ?? "";
        if (!locUrl.endsWith("/favicon.ico")) {
          consoleErrors.push(msg.text());
        }
      }
    });

    const response = await page.goto("/dev/logs", { waitUntil: "networkidle" });
    expect(response).not.toBeNull();
    expect(response!.status()).toBe(200);

    const consoleRoot = page.getByTestId("dev-logs-console");
    await expect(consoleRoot).toBeVisible();
    await expect(consoleRoot).toContainText("Career Memory Developer Console");
    await expect(page.getByTestId("dev-logs-auth-email")).toContainText(
      "local-dev@career-memory.local"
    );

    // Ensure zero end-user navigation links exist in /dev/logs
    const hrefs = await consoleRoot
      .locator("a")
      .evaluateAll((els) => els.map((el) => el.getAttribute("href") ?? ""));
    expect(hrefs).not.toContain("/");
    expect(hrefs).not.toContain("/event-review");
    expect(hrefs).not.toContain("/claim-review");
    expect(hrefs).not.toContain("/search");

    // 1. Default selected FAIL job immediately renders halted banner & bottleneck Waterfall
    const haltedBanner = page.getByTestId("dev-logs-halted-banner");
    await expect(haltedBanner).toBeVisible();
    await expect(haltedBanner).toContainText("STREAM_PULLS_PAGE");
    await expect(haltedBanner).toContainText("RATE_LIMITED");

    const waterfall = page.getByTestId("dev-logs-waterfall");
    await expect(waterfall).toBeVisible();
    const bottleneckRow = waterfall.getByTestId(
      "dev-logs-waterfall-row-span-8f3c-05"
    );
    await expect(bottleneckRow).toHaveAttribute("data-bottleneck", "true");
    await expect(bottleneckRow).toContainText("github.fetch_pulls_page");

    // Toggle Waterfall sort to latency descending
    await page.getByTestId("dev-logs-waterfall-sort-latency").click();
    const firstLatencyBodyRow = page
      .getByTestId("dev-logs-latency-table")
      .locator("tbody tr")
      .first();
    await expect(firstLatencyBodyRow).toContainText("github.fetch_pulls_page");

    // 2. Select policy-stop FAIL job -> halted banner + auto-focused JSON step
    await page.getByTestId("dev-logs-job-row-job-9a20e5c4-policy-stop").click();
    await expect(haltedBanner).toContainText("PREFLIGHT_VISIBILITY_CHECK");
    await expect(haltedBanner).toContainText("POLICY_REVIEW_REQUIRED");
    const haltedStepRow = page.getByTestId(
      "dev-logs-step-row-PREFLIGHT_VISIBILITY_CHECK"
    );
    await expect(haltedStepRow).toHaveAttribute("data-halted", "true");
    await expect(haltedStepRow.getByTestId("dev-logs-step-json")).toContainText(
      '"error_code": "POLICY_REVIEW_REQUIRED"'
    );

    // 3. Status filter -> SUCCESS -> halted banner disappears & bottleneck updates
    await page.getByTestId("dev-logs-status-filter").selectOption("SUCCESS");
    await expect(
      page.getByTestId("dev-logs-job-row-job-4d91b7e0-full-sync")
    ).toBeVisible();
    await expect(
      page.getByTestId("dev-logs-job-row-job-8f3c2a19-rate-limit")
    ).toHaveCount(0);
    await expect(page.getByTestId("dev-logs-halted-banner")).toHaveCount(0);
    await expect(page.getByTestId("dev-logs-bottleneck-summary")).toContainText(
      "event_build.cluster_commits_and_prs"
    );

    // 4. Reset filters + partial Job ID search
    await page.getByTestId("dev-logs-reset-filters").click();
    await page.getByTestId("dev-logs-search-input").fill("1c77d0a2");
    await expect(
      page.getByTestId("dev-logs-job-row-job-1c77d0a2-deletion-sweep")
    ).toBeVisible();
    await expect(
      page.getByTestId("dev-logs-job-row-job-4d91b7e0-full-sync")
    ).toHaveCount(0);

    // 5. Verify zero runtime/console errors and zero Web Storage tokens
    const storageKeys = await page.evaluate(
      () => window.localStorage.length + window.sessionStorage.length
    );
    expect(storageKeys).toBe(0);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
