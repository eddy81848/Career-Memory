import { expect, test } from "@playwright/test";

/**
 * BROWSER E2E TESTS FOR CLAIM REVIEW, PROVENANCE DRILL-DOWN,
 * EPHEMERAL SOURCE VIEWER, AND ZERO-QUOTE EXPORT (`/claim-review` + `/event-review` handoff).
 */

const FORBIDDEN_DEFAULT_JARGON = [
  "OD-001",
  "OD-002",
  "OD-003",
  "OD-014",
  "ADR-013",
  "ADR-020",
  "OFF_MANUAL_ONLY",
  "raw_storage_mode",
  "VERIFIED_SOURCE_BACKED",
  "ClaimAtom",
];

test.describe("Career Memory Claim Review & Export UI (browser E2E)", () => {
  test("navigates from CONFIRMED Work Event on /event-review to /claim-review and inspects provenance drill-down & ephemeral viewer states with zero browser storage leaks", async ({
    page,
  }) => {
    await page.goto("/event-review");
    await expect(page.getByTestId("event-inbox-root")).toBeVisible();

    // Select pre-confirmed USER_COMPOSITE event (evt_comp_301) and follow handoff CTA
    await page.getByTestId("select-event-evt_comp_301").click();
    await expect(page.getByTestId("detail-status-badge")).toContainText(
      /CONFIRMED|확정됨/
    );
    const handoffLink = page.getByTestId("review-grounded-claims-link");
    await expect(handoffLink).toBeVisible();
    await handoffLink.click();

    await expect(page).toHaveURL(/\/claim-review\?event_id=evt_comp_301/);
    await expect(page.getByTestId("claim-review-root")).toBeVisible();

    // 0. Clean Korean UX writing without internal policy/architecture codes on default screen
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "성과 문장 및 근거 검토"
    );
    await expect(page.getByTestId("claim-manual-mode-notice")).toContainText(
      "현재 수동·규칙 기반 작성 모드로 운영 중입니다 (외부 AI 모델로 코드가 전송되지 않습니다)"
    );
    const visibleBodyText = await page.getByTestId("claim-review-root").innerText();
    for (const term of FORBIDDEN_DEFAULT_JARGON) {
      expect(visibleBodyText).not.toContain(term);
    }

    // 1. Strict separation of workflow status vs read-only computed_verification
    await expect(page.getByTestId("claim-workflow-status-badge")).toContainText(
      "승인됨"
    );
    await expect(
      page.getByTestId("claim-computed-verification-badge")
    ).toContainText("원문 근거 확인됨");
    await expect(
      page.getByTestId("claim-computed-verification-box")
    ).toContainText("읽기 전용");

    // 2. Provenance drill-down works in metadata-only mode BEFORE fetching source
    await expect(
      page.getByTestId("ephemeral-viewer-cu_hmac_middleware_01")
    ).toHaveAttribute("data-ephemeral-state", "IDLE_METADATA_ONLY");
    await expect(
      page.getByTestId("atom-role-grounding-atom_v01_role")
    ).toContainText("기여 역할: 직접 구현");
    await expect(
      page.getByTestId("atom-metric-pills-atom_v01_metric")
    ).toContainText("6/6");

    // 3. Click "원문 보기" -> MATCHED (memory-only) + verify zero localStorage/sessionStorage leak
    await page.getByTestId("view-ephemeral-source-cu_hmac_middleware_01").click();
    await expect(
      page.getByTestId("ephemeral-raw-text-cu_hmac_middleware_01")
    ).toContainText("verifyWebhookSignature");

    const storageSnapshot = await page.evaluate(() => ({
      local: JSON.stringify(window.localStorage),
      session: JSON.stringify(window.sessionStorage),
    }));
    expect(storageSnapshot.local).not.toContain("verifyWebhookSignature");
    expect(storageSnapshot.session).not.toContain("verifyWebhookSignature");

    // 4. Verify CHANGED (REVISION_MISMATCH) & UNAVAILABLE (Provider 404) & POLICY_BLOCKED & LIMIT states
    await page
      .getByTestId("ephemeral-resolution-override-select")
      .selectOption("REVISION_MISMATCH");
    await page.getByTestId("view-ephemeral-source-cu_hmac_middleware_01").click();
    await expect(
      page.getByTestId("ephemeral-result-cu_hmac_middleware_01")
    ).toHaveAttribute("data-resolution-ui-state", "CHANGED");

    await page
      .getByTestId("ephemeral-resolution-override-select")
      .selectOption("UNAVAILABLE_PROVIDER_404");
    await page.getByTestId("view-ephemeral-source-cu_hmac_middleware_01").click();
    await expect(
      page.getByTestId("ephemeral-result-cu_hmac_middleware_01")
    ).toHaveAttribute("data-resolution-ui-state", "UNAVAILABLE");
    await expect(
      page.getByTestId("ephemeral-result-cu_hmac_middleware_01")
    ).toContainText("사용자 삭제");

    await page
      .getByTestId("ephemeral-resolution-override-select")
      .selectOption("POLICY_BLOCKED");
    await page.getByTestId("view-ephemeral-source-cu_hmac_middleware_01").click();
    await expect(
      page.getByTestId("ephemeral-result-cu_hmac_middleware_01")
    ).toHaveAttribute("data-resolution-ui-state", "POLICY_BLOCKED");

    await page
      .getByTestId("ephemeral-resolution-override-select")
      .selectOption("PARTIAL_WITH_LIMIT");
    await page.getByTestId("view-ephemeral-source-cu_hmac_middleware_01").click();
    await expect(
      page.getByTestId("ephemeral-result-cu_hmac_middleware_01")
    ).toHaveAttribute("data-resolution-ui-state", "LIMIT");
  });

  test("enforces blocked unsupported approval, non-optimistic edit -> revalidate -> approve, manual-mode notice, and zero-quote Markdown/JSON export", async ({
    page,
  }) => {
    await page.goto("/claim-review?event_id=evt_comp_301");
    await expect(page.getByTestId("claim-review-root")).toBeVisible();

    // 1. Manual-only notice banner with 4 free alternatives
    await page.getByTestId("generate-claims-button").click();
    await expect(page.getByTestId("manual-only-blocked-banner")).toBeVisible();
    await expect(
      page.getByTestId("manual-only-free-alternatives")
    ).toContainText("분석 범위 줄이기");

    // 2. Blocked claim (UNSUPPORTED + STALE) keeps Approve disabled with explicit reasons
    await page.getByTestId("select-claim-clm_blocked_03").click();
    await expect(page.getByTestId("claim-approve-button")).toBeDisabled();
    await expect(
      page.getByTestId("claim-approval-blocked-banner")
    ).toBeVisible();

    // 3. Edit MIXED claim -> new DRAFT v2 -> Run Revalidation -> Approve
    await page.getByTestId("select-claim-clm_mixed_02").click();
    await expect(page.getByTestId("claim-approve-button")).toBeDisabled();
    await page.getByTestId("claim-edit-button").click();
    await page
      .getByTestId("claim-edit-textarea")
      .fill(
        "Implemented constant-time HMAC-SHA256 webhook signature verification middleware in production."
      );
    await page.getByTestId("claim-edit-submit-button").click();

    await expect(
      page.getByTestId("claim-needs-revalidation-banner")
    ).toBeVisible();
    await expect(page.getByTestId("claim-approve-button")).toBeDisabled();

    await page.getByTestId("run-revalidation-button").click();
    await expect(page.getByTestId("claim-detail-panel")).toHaveAttribute(
      "data-claim-status",
      "SUPPORT_VALIDATED"
    );
    await expect(page.getByTestId("claim-workflow-status-badge")).toContainText(
      "검토 대기"
    );
    await expect(page.getByTestId("claim-approve-button")).toBeEnabled();

    await page.getByTestId("claim-approve-button").click();
    await expect(page.getByTestId("claim-detail-panel")).toHaveAttribute(
      "data-claim-status",
      "APPROVED"
    );
    await expect(page.getByTestId("claim-workflow-status-badge")).toContainText(
      "승인됨"
    );

    // 4. Zero-quote Markdown & JSON Export + Delete
    await page.getByTestId("tab-zero-quote-exports").click();
    await expect(page.getByTestId("claim-export-panel")).toBeVisible();

    await page.getByTestId("run-export-button").click();
    await expect(page.getByTestId("export-rendered-markdown")).toContainText(
      "Zero raw source quotes"
    );
    await expect(page.getByTestId("export-citations-manifest")).toContainText(
      "원문 직접 인용 없음"
    );

    await page.getByTestId("export-format-select").selectOption("JSON");
    await page.getByTestId("run-export-button").click();
    await expect(page.getByTestId("export-rendered-json")).toContainText(
      '"contains_raw_quotes": false'
    );

    await page.getByTestId("delete-export-exp_invalidated_01").click();
    await expect(
      page.getByTestId("export-list-item-exp_invalidated_01")
    ).toHaveCount(0);
  });

  test("connects BYOK AI key via /auth/ai-config modal, generates claims & refreshes facts, approves, exports, disconnects, and leaks zero browser storage", async ({
    page,
  }) => {
    let aiState = {
      configured: false,
      provider: null as string | null,
      model: null as string | null,
      key_hint: null as string | null,
      consent_acknowledged: false,
      updated_at: null as string | null,
      presets: [
        {
          provider: "gemini",
          label: "Google Gemini (AI Studio)",
          default_model: "gemini-2.5-flash",
          models: ["gemini-2.5-flash", "gemini-2.5-flash-lite"],
          free_tier_hint: "무료 티어 제공 · Google AI Studio에서 바로 발급",
        },
        {
          provider: "groq",
          label: "Groq",
          default_model: "llama-3.3-70b-versatile",
          models: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
          free_tier_hint: "무료 개발자 티어 · 빠른 응답 속도",
        },
        {
          provider: "cerebras",
          label: "Cerebras",
          default_model: "llama-3.3-70b",
          models: ["llama-3.3-70b", "llama3.1-8b"],
          free_tier_hint: "무료 개발자 티어 · 초고속 토큰 생성",
        },
        {
          provider: "openai",
          label: "OpenAI",
          default_model: "gpt-4o-mini",
          models: ["gpt-4o-mini", "gpt-4.1-mini"],
          free_tier_hint: "선불 크레딧 기반 · 경량 모델 소액 사용 가능",
        },
      ],
    };

    const secretApiKey = "AIzaSyE2EZeroLeakSecret9xQp";

    await page.route("**/auth/ai-config", async (route) => {
      const method = route.request().method().toUpperCase();
      if (method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(aiState),
        });
        return;
      }
      if (method === "POST") {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        expect(body.consent_acknowledged).toBe(true);
        expect(body.verify_before_save).toBe(true);
        expect(body.api_key).toBe(secretApiKey);
        aiState = {
          ...aiState,
          configured: true,
          provider: String(body.provider ?? "gemini"),
          model: String(body.model ?? "gemini-2.5-flash"),
          key_hint: "AIza...9xQp",
          consent_acknowledged: true,
          updated_at: "2026-11-29T05:20:00Z",
        };
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ...aiState, ok: true, latency_ms: 215 }),
        });
        return;
      }
      if (method === "DELETE") {
        aiState = {
          ...aiState,
          configured: false,
          provider: null,
          model: null,
          key_hint: null,
          consent_acknowledged: false,
          updated_at: null,
        };
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ...aiState, ok: true }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto("/claim-review?event_id=evt_comp_301");
    await expect(page.getByTestId("claim-review-root")).toBeVisible();
    await expect(page.getByTestId("claim-open-ai-modal-button")).toContainText(
      "AI API 키 연결"
    );

    // 1. Open AiConnectionModal, verify 4 presets & consent gating, connect key
    await page.getByTestId("claim-open-ai-modal-button").click();
    await expect(page.getByTestId("ai-connection-modal")).toBeVisible();
    await expect(page.getByTestId("ai-provider-option-gemini")).toBeVisible();
    await expect(page.getByTestId("ai-provider-option-groq")).toBeVisible();
    await expect(page.getByTestId("ai-provider-option-cerebras")).toBeVisible();
    await expect(page.getByTestId("ai-provider-option-openai")).toBeVisible();

    const saveBtn = page.getByTestId("ai-save-config-button");
    await expect(saveBtn).toBeDisabled();

    await page.getByTestId("ai-api-key-input").fill(secretApiKey);
    await expect(saveBtn).toBeDisabled();
    await page.getByTestId("ai-consent-transmission").check();
    await expect(saveBtn).toBeDisabled();
    await page.getByTestId("ai-consent-storage").check();
    await expect(saveBtn).toBeEnabled();

    await saveBtn.click();
    await expect(page.getByTestId("ai-config-success")).toContainText("215ms");
    await expect(page.getByTestId("ai-connected-key-hint")).toContainText(
      "AIza...9xQp"
    );
    await expect(page.getByTestId("ai-api-key-input")).toHaveValue("");

    await page.getByTestId("ai-modal-close-button").click();
    await expect(page.getByTestId("ai-connection-modal")).toHaveCount(0);

    // Header & status strip reflect live AI connection immediately
    await expect(page.getByTestId("ai-connection-button")).toContainText(
      "AI 연결됨 · Gemini"
    );
    await expect(page.getByTestId("claim-manual-mode-notice")).toContainText(
      "AI 연결됨 · Google Gemini (AI Studio) (gemini-2.5-flash)"
    );

    // 2. Generate grounded claims -> refreshes BOTH claims (3 -> 4) and facts (4 -> 5) and selects new claim
    await page.getByTestId("generate-claims-button").click();
    await expect(page.getByTestId("tab-grounded-claims")).toContainText("(4)");
    await expect(page.getByTestId("tab-canonical-facts")).toContainText("(5)");
    await expect(page.getByTestId("claim-detail-panel")).toHaveAttribute(
      "data-claim-id",
      /^clm_synth_/
    );
    await expect(page.getByTestId("claim-detail-panel")).toHaveAttribute(
      "data-claim-status",
      "SUPPORT_VALIDATED"
    );

    // 3. Approve newly generated claim
    await expect(page.getByTestId("claim-approve-button")).toBeEnabled();
    await page.getByTestId("claim-approve-button").click();
    await expect(page.getByTestId("claim-detail-panel")).toHaveAttribute(
      "data-claim-status",
      "APPROVED"
    );

    // 4. Export approved claim with zero raw source quotes
    await page.getByTestId("tab-zero-quote-exports").click();
    await expect(page.getByTestId("claim-export-panel")).toBeVisible();
    await page.getByTestId("run-export-button").click();
    await expect(page.getByTestId("export-rendered-markdown")).toContainText(
      "Zero raw source quotes"
    );

    // 5. Strict ZERO browser storage leaks check (no API key, no source text, no storage keys)
    const storageSnapshot = await page.evaluate(() => ({
      localLength: window.localStorage.length,
      sessionLength: window.sessionStorage.length,
      local: JSON.stringify(window.localStorage),
      session: JSON.stringify(window.sessionStorage),
      cookies: document.cookie,
    }));
    expect(storageSnapshot.localLength).toBe(0);
    expect(storageSnapshot.sessionLength).toBe(0);
    expect(storageSnapshot.local).not.toContain(secretApiKey);
    expect(storageSnapshot.session).not.toContain(secretApiKey);
    expect(storageSnapshot.cookies).not.toContain(secretApiKey);

    // 6. Disconnect via modal and confirm UI reverts to manual mode
    await page.getByTestId("claim-open-ai-modal-button").click();
    await expect(page.getByTestId("ai-connected-summary")).toBeVisible();
    await page.getByTestId("ai-disconnect-button").click();
    await expect(page.getByTestId("ai-connected-summary")).toHaveCount(0);
    await page.getByTestId("ai-modal-close-button").click();
    await expect(page.getByTestId("claim-open-ai-modal-button")).toContainText(
      "AI API 키 연결"
    );
  });
});
