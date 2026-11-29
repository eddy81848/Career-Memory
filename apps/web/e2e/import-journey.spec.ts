import { expect, test } from "@playwright/test";
import path from "node:path";

/**
 * BROWSER E2E TESTS AGAINST LOCAL BUILT NEXT.JS APP (UI FIXTURES ONLY).
 *
 * Validates real browser rendering, anti-AI design system & wizard flow,
 * keyboard-only operation, duplicate click suppression, real-time progress &
 * elapsed time visualization, progressive disclosure accordions, partial/limit
 * non-success presentation, retry gating, permission revocation recovery, and
 * real `page.reload()` state recovery.
 */

const screenshotDir = process.env.CAPTURE_SCREENSHOTS_DIR;

async function maybeCapture(
  page: import("@playwright/test").Page,
  filename: string
) {
  if (!screenshotDir) {
    return;
  }
  await page.screenshot({
    path: path.join(screenshotDir, filename),
    fullPage: true,
  });
}

test.describe("Career Memory initial import wizard & real-time progress (browser E2E)", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => window.sessionStorage.clear());
    await page.reload();
    await expect(page.getByTestId("service-auth-badge")).toHaveText("로그인됨");
  });

  test("normal flow with keyboard-only repo selection, clean UX copy, and real-time progress stepper", async ({
    page,
  }) => {
    await expect(page.getByTestId("github-connection-badge")).toHaveText(
      "연결됨"
    );
    await expect(page.getByTestId("onboarding-wizard-stepper")).toBeVisible();

    // Default screen (accordions closed) must NOT expose internal developer jargon
    const bodyText = await page.locator("body").innerText();
    for (const forbidden of [
      "HOSTED BFF MODE",
      "OD-011",
      "raw_storage_mode",
      "사용자 (합성)",
      "모의 서비스 로그인",
      "1-A.",
      "1-B.",
    ]) {
      expect(bodyText).not.toContain(forbidden);
    }

    const firstRepo = page.getByRole("radio", { name: /ledger-engine/i });
    await firstRepo.focus();
    await page.keyboard.press("ArrowDown");

    const secondRepo = page.getByRole("radio", { name: /design-tokens-kit/i });
    await expect(secondRepo).toBeChecked();

    const submitButton = page.getByTestId("start-import-button");
    await submitButton.focus();
    await page.keyboard.press("Enter");

    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "succeeded"
    );
    await expect(page.getByTestId("import-overall-progress")).toBeVisible();
    await expect(page.getByTestId("import-overall-percent")).toHaveText("100%");
    await expect(page.getByTestId("import-elapsed-time")).toBeVisible();
    await expect(page.getByTestId("import-stage-stepper")).toBeVisible();
    await expect(page.getByTestId("import-ready-badge")).toContainText(
      "활동 내역 불러오기 완료"
    );
    await expect(page.getByTestId("derived-ready-badge")).toHaveText(
      "경력 이벤트 정리 완료"
    );
    await expect(page.getByTestId("retry-import-button")).toHaveCount(0);
    await expect(page.getByTestId("unconfirmed-fault-banner")).toHaveCount(0);
    await expect(
      page.getByTestId("repo-imported-badge-repo_demo_tokens_02")
    ).toHaveText("불러오기 완료");
    await expect(page.getByTestId("view-import-results-cta")).toContainText(
      "결과 보기 · 경력 이벤트 검토로 이동"
    );

    // Repository metadata must use human-readable Korean copy without raw ISO timestamps
    const repoMetaText = await page.locator(".repo-list").innerText();
    expect(repoMetaText).toContain("최근 12개월 커밋 약");
    expect(repoMetaText).toContain("업데이트");
    expect(repoMetaText).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

    await maybeCapture(page, "01_normal_success.png");
  });

  test("distinguishes completed activity import from failed career event stage", async ({
    page,
  }) => {
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("success_import_ready_derived_pending");

    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("derived-lag-notice")).toBeVisible();
    await expect(page.getByTestId("import-ready-badge")).toContainText(
      "활동 내역 불러오기 완료"
    );
    await expect(page.getByTestId("derived-ready-badge")).toHaveText(
      "경력 이벤트 정리 미완료"
    );
    await expect(
      page.getByTestId("derived-stage-timeline_indexing")
    ).toContainText("중단됨");
  });

  test("suppresses duplicate click while running and recovers exact run and elapsed timer on real browser reload", async ({
    page,
  }) => {
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("running_slow_for_reload");

    const startButton = page.getByTestId("start-import-button");
    await startButton.click();

    const banner = page.getByTestId("run-status-banner");
    await expect(banner).toHaveAttribute("data-run-status", "running");
    await expect(page.getByTestId("import-elapsed-time")).toContainText("경과");

    const originalRunId = await banner.getAttribute("data-run-id");
    expect(originalRunId).toMatch(/run_demo_\d+/);

    // Attempt duplicate trigger while running
    await startButton.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("duplicate-guard-alert")).toContainText(
      "중복 실행을 방지했으며"
    );

    // Real browser page reload while running
    await page.reload();

    await expect(page.getByTestId("reload-recovery-notice")).toContainText(
      originalRunId!
    );
    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-id",
      originalRunId!
    );
    await expect(page.getByTestId("import-elapsed-time")).toBeVisible();

    await maybeCapture(page, "04_reload_recovery.png");

    // Continues polling restored run until completion
    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "succeeded"
    );
    await expect(page.getByTestId("import-elapsed-time")).toContainText("소요");
  });

  test("shows partial and cap-limit outcomes distinctly from success and enforces server retry gating", async ({
    page,
  }) => {
    // 1. Partial result with retry denied
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("partial_non_retryable");
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "partial"
    );
    await expect(page.getByTestId("run-status-badge")).toHaveText(
      "일부만 불러옴"
    );
    await expect(page.getByTestId("import-ready-badge")).toContainText(
      "일부만 불러옴"
    );
    await expect(page.getByTestId("retry-import-button")).toHaveCount(0);

    await maybeCapture(page, "02_partial_non_retryable.png");

    // 2. Partial result with retry allowed -> retry succeeds
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await page.getByLabel(/응답 시나리오/i).selectOption("partial_retryable");
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "partial"
    );
    await expect(page.getByTestId("retry-import-button")).toBeVisible();
    await page.getByTestId("retry-import-button").click();

    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "succeeded"
    );

    // 3. Cap exceeded limit (retry denied)
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await page.getByLabel(/응답 시나리오/i).selectOption("limit_cap_blocked");
    await page.getByRole("radio", { name: /telemetry-cli/i }).click();
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "limit_reached"
    );
    await expect(page.getByTestId("import-ready-badge")).toContainText(
      "미완료"
    );
    await expect(page.getByTestId("retry-import-button")).toHaveCount(0);
  });

  test("handles permission revocation separately from service login and recovers on reconnect", async ({
    page,
  }) => {
    await page.getByLabel(/응답 시나리오/i).selectOption("permission_revoked");
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "permission_revoked"
    );
    await expect(page.getByTestId("service-auth-badge")).toHaveText("로그인됨");
    await expect(page.getByTestId("github-connection-badge")).toHaveText(
      "권한 확인 필요"
    );
    await expect(page.getByTestId("retry-import-button")).toHaveCount(0);

    await maybeCapture(page, "03_permission_revoked.png");

    await page.getByTestId("reconnect-github-from-run-button").click();
    await expect(page.getByTestId("github-connection-badge")).toHaveText(
      "연결됨"
    );
  });

  test("displays unconfirmed guidance on session expiration and network failure", async ({
    page,
  }) => {
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("session_expired_on_submit");
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("unconfirmed-fault-banner")).toContainText(
      "세션 만료 — 요청 미확정"
    );
    await expect(page.getByTestId("import-run-details")).toHaveCount(0);

    await page
      .getByRole("button", { name: "서비스 다시 로그인" })
      .first()
      .click();
    await expect(page.getByTestId("service-auth-badge")).toHaveText("로그인됨");

    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("network_error_on_submit");
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("unconfirmed-fault-banner")).toContainText(
      "네트워크 오류 — 처리 미확정"
    );
    await expect(page.getByTestId("import-run-details")).toHaveCount(0);
  });

  test("renders OpenAPI SUCCESS+BLOCKED_POLICY separately, attaches 409 existing_run_id, and handles bodyless 403/409/422 cleanly", async ({
    page,
  }) => {
    // 1. SUCCESS + BLOCKED_POLICY
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("success_blocked_policy");
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("processing-blocked-notice")).toBeVisible();
    await expect(page.getByTestId("import-ready-badge")).toContainText(
      "활동 내역 불러오기 완료"
    );
    await expect(page.getByTestId("processing-status-badge")).toHaveAttribute(
      "data-processing-status",
      "BLOCKED_POLICY"
    );
    await expect(page.getByTestId("retry-import-button")).toHaveCount(0);

    // 2. 409 SYNC_ALREADY_RUNNING with existing_run_id -> navigates and completes
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("conflict_existing_run");
    await page.getByTestId("start-import-button").click();

    await expect(page.getByTestId("reload-recovery-notice")).toContainText(
      "synthetic-run-existing-1"
    );
    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "succeeded"
    );

    // 3. Bodyless 403, 409, 422 -> neutral generic guidance without crash
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await expect(page.getByTestId("import-run-details")).toHaveCount(0);
    for (const [scenario, statusText] of [
      ["empty_403", "HTTP 403"],
      ["empty_409", "HTTP 409"],
      ["empty_422", "HTTP 422"],
    ] as const) {
      await page.getByLabel(/응답 시나리오/i).selectOption(scenario);
      await page.getByTestId("start-import-button").click();
      await expect(page.getByTestId("unconfirmed-fault-banner")).toContainText(
        statusText
      );
      await expect(page.getByTestId("import-run-details")).toHaveCount(0);
    }
  });

  test("reveals progressive-disclosure OAuth/plan/technical details in accordions and preserves CANCELED, PLAN_DRIFT, and policy block invariants", async ({
    page,
  }) => {
    // 1. Progressive disclosure: open connection details & repo policy accordions
    await page.getByTestId("connection-details-trigger").click();
    await expect(page.getByTestId("github-oauth-scope")).toContainText(
      'scope="read:user"'
    );
    await expect(page.getByTestId("github-oauth-scope")).toContainText(
      "저장소/쓰기 스코프 0개"
    );

    await page.getByTestId("repo-policy-trigger").click();
    await expect(page.getByTestId("repo-plan-policy-summary")).toContainText(
      "raw_storage_mode: NONE"
    );
    await expect(page.getByTestId("repo-plan-policy-summary")).toContainText(
      "5,000"
    );

    // 2. SUCCESS -> non-auto-sync notice + technical details accordion
    await page.getByLabel(/응답 시나리오/i).selectOption("success_full");
    await page.getByTestId("start-import-button").click();
    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-contract-status",
      "SUCCESS"
    );
    await expect(page.getByTestId("snapshot-no-auto-sync-notice")).toContainText(
      "자동으로 동기화되지 않으며"
    );
    await page.getByTestId("technical-details-trigger").click();
    await expect(page.getByTestId("plan-window-and-limit")).toContainText(
      "max_objects: 5,000건"
    );
    await expect(page.getByTestId("observation-timestamps")).toContainText(
      "종료 관찰:"
    );

    // 3. CANCELED -> dedicated neutral banner, retry disabled
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await page.getByLabel(/응답 시나리오/i).selectOption("canceled_run");
    await page.getByTestId("start-import-button").click();
    await expect(page.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "canceled"
    );
    await expect(page.getByTestId("canceled-detail-box")).toBeVisible();
    await expect(page.getByTestId("retry-import-button")).toHaveCount(0);
    await page.getByTestId("technical-details-trigger").click();
    await expect(page.getByTestId("contract-status-badge")).toHaveText("CANCELED");

    // 4. PLAN_DRIFT -> structured failure reason, stream last_committed_page inside technical accordion
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await page.getByLabel(/응답 시나리오/i).selectOption("partial_plan_drift");
    await page.getByTestId("start-import-button").click();
    await expect(page.getByTestId("failure-reason-summary")).toHaveAttribute(
      "data-failure-code",
      "PLAN_DRIFT"
    );
    await expect(page.getByTestId("non-resumable-plan-notice")).toContainText(
      "반영되지 않습니다"
    );
    await expect(page.getByTestId("retry-import-button")).toHaveCount(0);
    await page.getByTestId("technical-details-trigger").click();
    await expect(page.getByTestId("stream-progress-list")).toContainText(
      "last_committed_page=5"
    );

    // 5. BLOCKED_POLICY -> explicit block without deletion misclassification
    await page.getByRole("button", { name: "진행 결과 초기화" }).click();
    await page
      .getByLabel(/응답 시나리오/i)
      .selectOption("success_blocked_policy");
    await page.getByTestId("start-import-button").click();
    await expect(page.getByTestId("processing-blocked-notice")).toContainText(
      "원문 열람 · 외부 AI 전송 · 내보내기가 즉시 차단되었습니다"
    );
    await expect(page.getByTestId("processing-blocked-notice")).toContainText(
      "GitHub 원본이 삭제된 것으로 처리하지 않으며"
    );
  });
});
