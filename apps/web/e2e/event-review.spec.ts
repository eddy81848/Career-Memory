import { expect, test } from "@playwright/test";

/**
 * BROWSER E2E TESTS FOR EVENT REVIEW UX (`/event-review` & entry gate on `/`).
 */

test.describe("Career Memory Event Review (browser E2E)", () => {
  test("enforces entry gate on / (hidden on PARTIAL/BLOCKED_POLICY, enabled on SUCCESS) and enters Event Review", async ({
    page,
  }) => {
    await page.goto("/");
    await page.evaluate(() => window.sessionStorage.clear());
    await page.reload();
    await expect(page.getByTestId("service-auth-badge")).toHaveText("로그인됨");

    // PARTIAL -> Event Review CTA MUST NOT be shown
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("partial_non_retryable");
    await page.getByTestId("start-import-button").click();
    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "partial"
    );
    await expect(page.getByTestId("enter-event-inbox-cta")).toHaveCount(0);

    // Reset -> SUCCESS -> Event Review CTA appears and opens Event Review
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await page.getByLabel(/응답 시나리오/i).selectOption("success_full");
    await page.getByTestId("start-import-button").click();
    await expect(page.getByTestId("enter-event-inbox-cta")).toBeVisible();

    await page.getByTestId("enter-event-inbox-cta").click();
    await expect(page.getByTestId("event-inbox-root")).toBeVisible();
    await expect(page.getByTestId("active-event-count")).toContainText("5건");
  });

  test("full curation journey on /event-review: everyday Korean UX -> PR & direct commit inspection -> Merge -> 409 conflict recovery -> Dissolve", async ({
    page,
  }) => {
    await page.goto("/event-review");
    await expect(page.getByTestId("event-inbox-root")).toBeVisible();
    await expect(page.getByTestId("active-event-count")).toContainText("5건");

    // 0. Default view hides internal milestone/enum jargon & simulator starts collapsed
    await expect(page.locator("body")).not.toContainText("M3 EVENT INBOX");
    await expect(page.locator("body")).not.toContainText("USER_COMPOSITE");
    await expect(
      page.getByTestId("event-review-simulator-trigger")
    ).toHaveAttribute("data-state", "closed");

    // 1. Inspect PR #104: core evidence separated from reference activities
    await expect(page.getByTestId("must-link-section")).toContainText("핵심 근거");
    await expect(page.getByTestId("must-link-section")).toContainText("PR#104");
    await expect(page.getByTestId("context-only-section")).toContainText(
      "참고 활동"
    );
    await expect(page.getByTestId("context-only-section")).toContainText(
      "ISSUE#41"
    );

    // 2. Inspect direct commit on dynamic branch (trunk)
    await page.getByTestId("select-event-evt_dc_215").click();
    await expect(page.getByTestId("direct-commit-detail-box")).toContainText(
      "커밋 이력 기반"
    );
    await expect(page.getByTestId("direct-commit-meta-chip")).toContainText(
      "trunk 브랜치 · 커밋 9c4e2b0"
    );
    await expect(page.getByTestId("direct-commit-detail-box")).toContainText(
      "연결된 Pull Request가 확인되지 않은 기본 브랜치 커밋입니다"
    );

    // 3. Merge PR #104 + direct commit #209 -> single logical event (active count 5 -> 4, members collapsed)
    await page.getByTestId("merge-checkbox-evt_pr_104").check();
    await page.getByTestId("merge-checkbox-evt_dc_209").check();
    await expect(page.getByTestId("open-merge-modal-button")).toBeEnabled();
    await page.getByTestId("open-merge-modal-button").click();

    await expect(page.getByTestId("merge-confirm-modal")).toBeVisible();
    await expect(page.getByTestId("merge-modal-impact-warning")).toContainText(
      "정리된 사실 4건 · 성과 문장 3건 · 내보내기 1건"
    );
    await page.getByTestId("confirm-merge-submit-button").click();

    await expect(page.getByTestId("merge-confirm-modal")).toHaveCount(0);
    await expect(page.getByTestId("active-event-count")).toContainText("4건");
    await expect(page.getByTestId("event-list-item-evt_pr_104")).toHaveCount(0);
    await expect(page.getByTestId("event-list-item-evt_dc_209")).toHaveCount(0);
    await expect(page.getByTestId("detail-anchor-badge")).toContainText(
      "직접 묶은 활동"
    );
    await expect(
      page.getByTestId("composite-member-evt_pr_104")
    ).toBeVisible();
    await expect(
      page.getByTestId("composite-member-evt_dc_209")
    ).toBeVisible();

    // 4. Open collapsible simulator, trigger 409 conflict on the new composite, and recover safely
    await page.getByTestId("event-review-simulator-trigger").click();
    await page.getByTestId("simulate-concurrent-update-button").click();
    await page.getByTestId("action-keep-button").click();

    await expect(page.getByTestId("version-conflict-banner")).toBeVisible();
    await expect(page.getByTestId("conflict-latest-meta")).toContainText(
      "최신 버전: v2"
    );
    await page.getByTestId("reload-latest-after-conflict-button").click();
    await expect(page.getByTestId("version-conflict-banner")).toHaveCount(0);
    await expect(page.getByTestId("event-detail-panel")).toHaveAttribute(
      "data-event-version",
      "2"
    );

    // Reveal technical details accordion to verify version badge
    await page.getByTestId("event-technical-details-trigger").click();
    await expect(page.getByTestId("detail-version-badge")).toContainText("v2");

    // 5. Dissolve the composite -> members restored & active count returns to 5
    await page.getByTestId("action-dissolve-button").click();
    await expect(page.getByTestId("dissolve-confirm-modal")).toBeVisible();
    await page.getByTestId("confirm-dissolve-submit-button").click();

    await expect(page.getByTestId("dissolve-confirm-modal")).toHaveCount(0);
    await expect(page.getByTestId("active-event-count")).toContainText("5건");
    await expect(page.getByTestId("event-list-item-evt_pr_104")).toBeVisible();
    await expect(page.getByTestId("event-list-item-evt_dc_209")).toBeVisible();
  });

  test("disables mutating actions on POLICY_BLOCKED and DELETION_PENDING scenarios", async ({
    page,
  }) => {
    await page.goto("/event-review");
    await page.getByTestId("event-review-simulator-trigger").click();
    await page
      .getByTestId("event-review-scenario-select")
      .selectOption("policy_blocked");

    await expect(page.getByTestId("inbox-policy-blocked-banner")).toBeVisible();
    await expect(page.getByTestId("action-keep-button")).toBeDisabled();
    await expect(page.getByTestId("action-edit-button")).toBeDisabled();
    await expect(page.getByTestId("action-exclude-button")).toBeDisabled();

    await page
      .getByTestId("event-review-scenario-select")
      .selectOption("deletion_pending");

    await expect(
      page.getByTestId("inbox-deletion-pending-banner")
    ).toBeVisible();
    await expect(page.getByTestId("action-keep-button")).toBeDisabled();
  });

  test("displays activity summary, safe GitHub link, Select All, and bulk confirm flow to Claim Review CTA", async ({
    page,
  }) => {
    await page.goto("/event-review");
    await expect(page.getByTestId("event-inbox-root")).toBeVisible();

    // 1. Activity summary on list row & detail panel + safe GitHub link
    await expect(
      page.getByTestId("event-list-summary-evt_pr_104")
    ).toContainText("커밋 2");
    await expect(
      page.getByTestId("event-list-no-summary-evt_dc_215")
    ).toContainText("요약 정보 없음");

    const ghLink = page.getByTestId("detail-github-link");
    await expect(ghLink).toBeVisible();
    await expect(ghLink).toHaveAttribute("target", "_blank");
    await expect(ghLink).toHaveAttribute("rel", "noopener noreferrer");

    // 2. Select evt_dc_215 -> empty narrative collapsed into short hint
    await page.getByTestId("select-event-evt_dc_215").click();
    await expect(
      page.getByTestId("detail-activity-summary-empty")
    ).toContainText("요약 정보 없음");
    await expect(
      page.getByTestId("detail-narrative-empty-hint")
    ).toContainText("내용 편집으로 직접 작성할 수 있습니다");

    // 3. Select All -> Bulk Confirm selected (4 candidates) -> completion summary & Claim Review CTA
    await page.getByTestId("select-all-events-checkbox").check();
    await expect(
      page.getByTestId("bulk-confirm-selected-button")
    ).toContainText("선택 항목 확정 (4)");
    await page.getByTestId("bulk-confirm-selected-button").click();

    await expect(page.getByTestId("bulk-confirm-modal")).toBeVisible();
    await page.getByTestId("confirm-bulk-confirm-submit-button").click();

    await expect(
      page.getByTestId("bulk-confirm-result-summary")
    ).toBeVisible();
    await expect(
      page.getByTestId("bulk-result-confirmed-count")
    ).toContainText("확정 4건");
    await expect(
      page.getByTestId("bulk-confirm-go-claim-review-link")
    ).toHaveAttribute("href", "/claim-review");

    await page.getByTestId("bulk-confirm-close-button").click();
    await expect(page.getByTestId("candidate-event-count")).toContainText("0건");
    await expect(page.getByTestId("confirmed-event-count")).toContainText("5건");
  });
});
