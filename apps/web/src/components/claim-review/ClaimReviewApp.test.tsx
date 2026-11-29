import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockClaimReviewAdapter } from "@/adapters/mock-claim-review-adapter";
import {
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiConnectionStatus,
} from "@/domain/ai-connection-models";
import { ClaimReviewApp } from "./ClaimReviewApp";

function createMemoryStorageSpy() {
  const store = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => {
    store.set(key, String(value));
  });
  const removeItem = vi.fn((key: string) => {
    store.delete(key);
  });
  const clear = vi.fn(() => {
    store.clear();
  });
  const getItem = vi.fn((key: string) => store.get(key) ?? null);
  const key = vi.fn((index: number) => Array.from(store.keys())[index] ?? null);
  return {
    storage: {
      get length() {
        return store.size;
      },
      clear,
      getItem,
      key,
      removeItem,
      setItem,
    } as Storage,
    setItem,
    store,
  };
}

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
  "CLAIM-05",
  "CLAIM-06",
  "ER-012",
  "MANUAL_ONLY_BLOCKED",
  "cm-locator-v1",
  "M4",
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ClaimReviewApp — Claim Review, Provenance, Ephemeral Source Viewer & Export UX", () => {
  it("hides internal governance/policy codes on default screen while exposing technical details via progressive disclosure", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });

    render(<ClaimReviewApp adapter={adapter} harness={adapter} />);
    await screen.findByTestId("claim-detail-panel");

    // Clean Korean headings, tabs, and manual-mode guidance
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "성과 문장 및 근거 검토"
    );
    expect(screen.getByTestId("tab-grounded-claims")).toHaveTextContent(
      "성과 문장"
    );
    expect(screen.getByTestId("tab-canonical-facts")).toHaveTextContent(
      "핵심 사실"
    );
    expect(screen.getByTestId("tab-zero-quote-exports")).toHaveTextContent(
      "내보내기"
    );
    expect(screen.getByTestId("claim-manual-mode-notice")).toHaveTextContent(
      "현재 수동·규칙 기반 작성 모드로 운영 중입니다 (외부 AI 모델로 코드가 전송되지 않습니다)"
    );

    // Zero internal policy/governance/architecture codes exposed on the default visible surface
    const rootText = screen.getByTestId("claim-review-root").textContent ?? "";
    for (const term of FORBIDDEN_DEFAULT_JARGON) {
      expect(rootText).not.toContain(term);
    }

    // Technical details are progressively disclosed on demand
    await user.click(screen.getByTestId("claim-tech-details-trigger"));
    expect(screen.getByTestId("claim-tech-details-accordion")).toHaveTextContent(
      "clm_verified_01"
    );
  });

  it("separates workflow status from read-only computed_verification, provides zero verification setter controls, and drills down to source units", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });

    render(<ClaimReviewApp adapter={adapter} harness={adapter} />);

    // Initial verified claim loads
    await screen.findByTestId("claim-detail-panel");
    expect(screen.getByTestId("claim-workflow-status-badge")).toHaveTextContent(
      "승인됨"
    );
    expect(
      screen.getByTestId("claim-computed-verification-badge")
    ).toHaveTextContent("원문 근거 확인됨");
    expect(
      screen.getByTestId("claim-computed-verification-box")
    ).toHaveTextContent("읽기 전용");

    // Zero inputs/selects/checkboxes allow setting verification or SOURCE_VERIFIED
    const allInputs = document.querySelectorAll("input, select");
    for (const el of allInputs) {
      const name = el.getAttribute("name") ?? "";
      const id = el.getAttribute("id") ?? "";
      expect(name.toLowerCase()).not.toContain("verification");
      expect(id.toLowerCase()).not.toContain("verification");
    }

    // Role grounding & 6-element metric pills in clean Korean
    expect(
      screen.getByTestId("atom-role-grounding-atom_v01_role")
    ).toHaveTextContent("기여 역할: 직접 구현");
    expect(
      screen.getByTestId("atom-metric-pills-atom_v01_metric")
    ).toHaveTextContent("6/6");

    // Metadata-only provenance tree visible BEFORE fetching ephemeral source
    expect(
      screen.getByTestId("provenance-fact-fact_hmac_impl_01")
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("provenance-unit-cu_hmac_middleware_01")
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("ephemeral-viewer-cu_hmac_middleware_01")
    ).toHaveAttribute("data-ephemeral-state", "IDLE_METADATA_ONLY");

    // Expand metric atom and confirm its content unit
    await user.click(screen.getByTestId("toggle-atom-atom_v01_metric"));
    expect(
      screen.getByTestId("provenance-unit-cu_replay_metric_02")
    ).toBeInTheDocument();
  });

  it("renders all Ephemeral Source Viewer states distinctly AND leaks ZERO ephemeral text to localStorage, sessionStorage, URL, or console", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });
    const localSpy = createMemoryStorageSpy();
    const sessionSpy = createMemoryStorageSpy();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: localSpy.storage,
    });
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: sessionSpy.storage,
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(<ClaimReviewApp adapter={adapter} harness={adapter} />);
    await screen.findByTestId("ephemeral-viewer-cu_hmac_middleware_01");

    // 1. MATCHED (ephemeral text rendered strictly in memory)
    await user.click(
      screen.getByTestId("view-ephemeral-source-cu_hmac_middleware_01")
    );
    const rawTextBox = await screen.findByTestId(
      "ephemeral-raw-text-cu_hmac_middleware_01"
    );
    expect(rawTextBox).toHaveTextContent("verifyWebhookSignature");
    expect(
      screen.getByTestId("ephemeral-result-cu_hmac_middleware_01")
    ).toHaveAttribute("data-resolution-ui-state", "MATCHED");

    // Strict zero browser-storage / URL / console leak check
    expect(localSpy.setItem).not.toHaveBeenCalled();
    expect(sessionSpy.setItem).not.toHaveBeenCalled();
    expect(localSpy.store.size).toBe(0);
    expect(sessionSpy.store.size).toBe(0);
    expect(window.location.href).not.toContain("verifyWebhookSignature");
    for (const spy of [logSpy, infoSpy, warnSpy, errorSpy]) {
      const serialized = JSON.stringify(spy.mock.calls);
      expect(serialized).not.toContain("verifyWebhookSignature");
    }

    // 2. CHANGED (REVISION_MISMATCH)
    await user.selectOptions(
      screen.getByTestId("ephemeral-resolution-override-select"),
      "REVISION_MISMATCH"
    );
    await user.click(
      screen.getByTestId("view-ephemeral-source-cu_hmac_middleware_01")
    );
    const changedRes = await screen.findByTestId(
      "ephemeral-result-cu_hmac_middleware_01"
    );
    expect(changedRes).toHaveAttribute("data-resolution-ui-state", "CHANGED");
    expect(changedRes).toHaveAttribute(
      "data-resolution-status",
      "REVISION_MISMATCH"
    );
    expect(changedRes).toHaveTextContent("원문 변경 감지");

    // 3. UNAVAILABLE (retryable 503 -> shows retry button)
    await user.selectOptions(
      screen.getByTestId("ephemeral-resolution-override-select"),
      "UNAVAILABLE_RETRYABLE_503"
    );
    await user.click(
      screen.getByTestId("view-ephemeral-source-cu_hmac_middleware_01")
    );
    expect(
      await screen.findByTestId("retry-ephemeral-source-cu_hmac_middleware_01")
    ).toBeInTheDocument();

    // 4. UNAVAILABLE (provider 404 -> NO retry button, never claims user deletion/falsity)
    await user.selectOptions(
      screen.getByTestId("ephemeral-resolution-override-select"),
      "UNAVAILABLE_PROVIDER_404"
    );
    await user.click(
      screen.getByTestId("view-ephemeral-source-cu_hmac_middleware_01")
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("ephemeral-result-cu_hmac_middleware_01")
      ).toHaveTextContent("사용자 삭제");
    });
    expect(
      screen.queryByTestId("retry-ephemeral-source-cu_hmac_middleware_01")
    ).not.toBeInTheDocument();

    // 5. POLICY_BLOCKED
    await user.selectOptions(
      screen.getByTestId("ephemeral-resolution-override-select"),
      "POLICY_BLOCKED"
    );
    await user.click(
      screen.getByTestId("view-ephemeral-source-cu_hmac_middleware_01")
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("ephemeral-result-cu_hmac_middleware_01")
      ).toHaveAttribute("data-resolution-ui-state", "POLICY_BLOCKED");
    });

    // 6. PARTIAL_WITH_LIMIT
    await user.selectOptions(
      screen.getByTestId("ephemeral-resolution-override-select"),
      "PARTIAL_WITH_LIMIT"
    );
    await user.click(
      screen.getByTestId("view-ephemeral-source-cu_hmac_middleware_01")
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("ephemeral-result-cu_hmac_middleware_01")
      ).toHaveAttribute("data-resolution-ui-state", "LIMIT");
    });
  });

  it("enforces non-optimistic Edit -> Needs Revalidation (approvable=false) -> Revalidate -> Approve and blocks UNSUPPORTED/STALE approval", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });

    render(<ClaimReviewApp adapter={adapter} harness={adapter} />);
    await screen.findByTestId("claim-detail-panel");

    // 1. Blocked claim (UNSUPPORTED + STALE) disables approve & shows per-atom reasons
    await user.click(screen.getByTestId("select-claim-clm_blocked_03"));
    await waitFor(() => {
      expect(screen.getByTestId("claim-detail-panel")).toHaveAttribute(
        "data-claim-id",
        "clm_blocked_03"
      );
    });
    expect(screen.getByTestId("claim-approve-button")).toBeDisabled();
    expect(screen.getByTestId("claim-approval-blocked-banner")).toBeInTheDocument();
    expect(screen.getByTestId("claim-approval-block-reasons")).toHaveTextContent(
      "근거"
    );

    // 2. MIXED claim requires explicit acknowledgement checkbox before Approve enables
    await user.click(screen.getByTestId("select-claim-clm_mixed_02"));
    await waitFor(() => {
      expect(screen.getByTestId("claim-detail-panel")).toHaveAttribute(
        "data-claim-id",
        "clm_mixed_02"
      );
    });
    expect(screen.getByTestId("claim-approve-button")).toBeDisabled();
    await user.click(
      screen.getByTestId("acknowledge-user-confirmed-checkbox")
    );
    expect(screen.getByTestId("claim-approve-button")).toBeEnabled();

    // 3. Edit creates new DRAFT v2 -> Needs Revalidation -> approvable=false -> Revalidate -> Approve
    await user.click(screen.getByTestId("claim-edit-button"));
    const textarea = screen.getByTestId("claim-edit-textarea");
    await user.clear(textarea);
    await user.type(
      textarea,
      "Implemented constant-time HMAC-SHA256 webhook signature middleware in src/webhook/signature.ts."
    );
    await user.click(screen.getByTestId("claim-edit-submit-button"));

    await screen.findByTestId("claim-needs-revalidation-banner");
    expect(screen.getByTestId("claim-workflow-status-badge")).toHaveTextContent(
      "초안"
    );
    expect(screen.getByTestId("claim-detail-panel")).toHaveAttribute(
      "data-claim-status",
      "DRAFT"
    );
    expect(screen.getByTestId("claim-approve-button")).toBeDisabled();

    // Run revalidation -> SUPPORT_VALIDATED + SOURCE_VERIFIED -> Approve enabled
    await user.click(screen.getByTestId("run-revalidation-button"));
    await waitFor(() => {
      expect(screen.getByTestId("claim-detail-panel")).toHaveAttribute(
        "data-claim-status",
        "SUPPORT_VALIDATED"
      );
    });
    expect(screen.getByTestId("claim-workflow-status-badge")).toHaveTextContent(
      "검토 대기"
    );
    expect(screen.getByTestId("claim-approve-button")).toBeEnabled();

    await user.click(screen.getByTestId("claim-approve-button"));
    await waitFor(() => {
      expect(screen.getByTestId("claim-detail-panel")).toHaveAttribute(
        "data-claim-status",
        "APPROVED"
      );
    });
    expect(screen.getByTestId("claim-workflow-status-badge")).toHaveTextContent(
      "승인됨"
    );

    // Ensure client NEVER sent `verification` or `SOURCE_VERIFIED` in any mutation payload
    for (const call of adapter.mutationPayloads) {
      const json = JSON.stringify(call.body ?? {});
      expect(json).not.toContain('"verification"');
      expect(json).not.toContain("SOURCE_VERIFIED");
    }
  });

  it("displays manual-mode notice with 4 free alternatives, handles 409 conflict recovery with 0 auto-POST, and enforces entry guard / policy / deletion locks", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });

    render(<ClaimReviewApp adapter={adapter} harness={adapter} />);
    await screen.findByTestId("claim-detail-panel");

    // 1. Manual-only notice on Generate Claims (zero external LLM call)
    await user.click(screen.getByTestId("generate-claims-button"));
    const blockedBanner = await screen.findByTestId("manual-only-blocked-banner");
    expect(blockedBanner).toHaveTextContent(
      "현재 수동·규칙 기반 작성 모드로 운영 중입니다 (외부 AI 모델로 코드가 전송되지 않습니다)"
    );
    const alts = screen.getByTestId("manual-only-free-alternatives");
    expect(alts).toHaveTextContent("분석 범위 줄이기");
    expect(alts).toHaveTextContent("사용량 초기화 후 다시 시도");
    expect(alts).toHaveTextContent("직접 문장 작성 및 편집");
    expect(alts).toHaveTextContent("체험용 샘플 데이터로 미리보기");

    // 2. 409 CLAIM_VERSION_CONFLICT recovery without auto-POST
    await user.click(screen.getByTestId("select-claim-clm_mixed_02"));
    await waitFor(() => {
      expect(screen.getByTestId("claim-detail-panel")).toHaveAttribute(
        "data-claim-id",
        "clm_mixed_02"
      );
    });
    await user.click(
      screen.getByTestId("acknowledge-user-confirmed-checkbox")
    );
    await user.click(
      screen.getByTestId("simulate-concurrent-claim-update-button")
    );
    const mutationsBefore = adapter.mutationPayloads.length;
    await user.click(screen.getByTestId("claim-approve-button"));

    const conflictBanner = await screen.findByTestId(
      "claim-conflict-recovery-banner"
    );
    expect(conflictBanner).toHaveAttribute(
      "data-error-code",
      "CLAIM_VERSION_CONFLICT"
    );
    expect(conflictBanner).toHaveTextContent("동시 수정 충돌");
    // Exactly 1 POST attempted (0 automatic retries!)
    expect(adapter.mutationPayloads.length).toBe(mutationsBefore + 1);

    await user.click(screen.getByTestId("reload-latest-claim-button"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("claim-conflict-recovery-banner")
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("claim-version-badge")).toHaveTextContent("v2");

    // 3. Policy blocked & Deletion pending lock mutations immediately
    await user.selectOptions(
      screen.getByTestId("claim-review-scenario-select"),
      "deletion_pending"
    );
    await screen.findByTestId("claim-deletion-pending-banner");
    expect(screen.getByTestId("generate-claims-button")).toBeDisabled();
    expect(screen.getByTestId("claim-edit-button")).toBeDisabled();

    // 4. Entry guard blocks when import_ready=false
    await user.selectOptions(
      screen.getByTestId("claim-review-scenario-select"),
      "import_not_ready"
    );
    expect(
      await screen.findByTestId("claim-review-entry-guard-blocked")
    ).toBeInTheDocument();
  });

  it("supports Fact Review (supports drill-down, approve -> USER_CONFIRMED, non-overwrite edit) and zero-quote Markdown/JSON Export + Delete", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });

    render(<ClaimReviewApp adapter={adapter} harness={adapter} />);
    await screen.findByTestId("claim-detail-panel");

    // Switch to Facts tab
    await user.click(screen.getByTestId("tab-canonical-facts"));
    await screen.findByTestId("fact-review-panel");

    // Approve CANDIDATE fact -> USER_CONFIRMED
    await user.click(
      screen.getByTestId("fact-approve-button-fact_replay_window_03")
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("fact-item-fact_replay_window_03")
      ).toHaveAttribute("data-fact-status", "USER_CONFIRMED");
    });
    expect(
      screen.getByTestId("fact-status-badge-fact_replay_window_03")
    ).toHaveTextContent("직접 확인됨");

    // Switch to Exports tab
    await user.click(screen.getByTestId("tab-zero-quote-exports"));
    await screen.findByTestId("claim-export-panel");

    // Verify pre-existing INVALIDATED export is clearly indicated
    expect(
      screen.getByTestId("export-list-item-exp_invalidated_01")
    ).toHaveAttribute("data-export-status", "INVALIDATED");
    expect(
      screen.getByTestId("export-invalidated-reason-exp_invalidated_01")
    ).toHaveTextContent("만료되었습니다");

    // Create zero-quote MARKDOWN export
    await user.click(screen.getByTestId("run-export-button"));
    const mdPreview = await screen.findByTestId("export-rendered-markdown");
    expect(mdPreview).toHaveTextContent("Zero raw source quotes");
    expect(screen.getByTestId("export-citations-manifest")).toHaveTextContent(
      "원문 직접 인용 없음"
    );

    // Create JSON export
    await user.selectOptions(screen.getByTestId("export-format-select"), "JSON");
    await user.click(screen.getByTestId("run-export-button"));
    const jsonPreview = await screen.findByTestId("export-rendered-json");
    expect(jsonPreview).toHaveTextContent('"contains_raw_quotes": false');

    // Delete invalidated export
    await user.click(screen.getByTestId("delete-export-exp_invalidated_01"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("export-list-item-exp_invalidated_01")
      ).not.toBeInTheDocument();
    });
  });

  it("shows dynamic manual vs AI-connected status strip, opens AiConnectionModal from inline trigger & manual-only banner, and connects via /auth/ai-config", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url === "/auth/ai-config" && method === "GET") {
        return new Response(
          JSON.stringify({
            configured: false,
            provider: null,
            model: null,
            key_hint: null,
            consent_acknowledged: false,
            updated_at: null,
            presets: DEFAULT_AI_PROVIDER_PRESETS,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/auth/ai-config" && method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            configured: true,
            provider: "gemini",
            model: "gemini-2.5-flash",
            key_hint: "AIza...8kLm",
            consent_acknowledged: true,
            updated_at: "2026-11-29T05:10:00Z",
            latency_ms: 280,
            presets: DEFAULT_AI_PROVIDER_PRESETS,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    render(
      <ClaimReviewApp
        adapter={adapter}
        harness={adapter}
        aiFetchImpl={mockFetch}
      />
    );
    await screen.findByTestId("claim-detail-panel");

    // Disconnected status strip has compact "AI API 키 연결" trigger
    expect(screen.getByTestId("claim-open-ai-modal-button")).toHaveTextContent(
      "AI API 키 연결"
    );

    // Triggering generate while disconnected shows MANUAL_ONLY_BLOCKED with inline CTA
    await user.click(screen.getByTestId("generate-claims-button"));
    await screen.findByTestId("manual-only-blocked-banner");
    const inlineCta = screen.getByTestId("manual-only-connect-ai-button");
    expect(inlineCta).toHaveTextContent("AI API 키 연결하기");

    // Open AiConnectionModal from inline CTA and connect key
    await user.click(inlineCta);
    await screen.findByTestId("ai-connection-modal");
    await user.type(
      screen.getByTestId("ai-api-key-input"),
      "AIzaSyMockConnect8kLm"
    );
    await user.click(screen.getByTestId("ai-consent-transmission"));
    await user.click(screen.getByTestId("ai-consent-storage"));
    await user.click(screen.getByTestId("ai-save-config-button"));

    await screen.findByTestId("ai-config-success");
    await user.click(screen.getByTestId("ai-modal-close-button"));

    // Status strip dynamically switches to connected provider + model + "설정 변경"
    await waitFor(() => {
      expect(screen.getByTestId("claim-manual-mode-notice")).toHaveTextContent(
        "AI 연결됨 · Google Gemini (AI Studio) (gemini-2.5-flash)"
      );
    });
    expect(screen.getByTestId("claim-open-ai-modal-button")).toHaveTextContent(
      "설정 변경"
    );
    expect(
      screen.queryByTestId("manual-only-blocked-banner")
    ).not.toBeInTheDocument();
  });

  it("refreshes BOTH facts and claims after generateClaims succeeds, auto-selects the new claim, and supports direct fact extraction on the Facts tab", async () => {
    const user = userEvent.setup();
    const adapter = new MockClaimReviewAdapter({ latencyMs: 0 });
    const listClaimsSpy = vi.spyOn(adapter, "listClaims");
    const listFactsSpy = vi.spyOn(adapter, "listFacts");
    const extractFactsSpy = vi.spyOn(adapter, "extractEventFacts");

    const connectedAiStatus: AiConnectionStatus = {
      configured: true,
      provider: "gemini",
      model: "gemini-2.5-flash",
      key_hint: "AIza...9xQp",
      consent_acknowledged: true,
      updated_at: "2026-11-29T05:15:00Z",
      presets: DEFAULT_AI_PROVIDER_PRESETS,
    };

    render(
      <ClaimReviewApp
        adapter={adapter}
        harness={adapter}
        aiStatus={connectedAiStatus}
        onOpenAiModal={() => {}}
      />
    );
    await screen.findByTestId("claim-detail-panel");

    expect(screen.getByTestId("tab-grounded-claims")).toHaveTextContent("(3)");
    expect(screen.getByTestId("tab-canonical-facts")).toHaveTextContent("(4)");

    const claimsCallsBefore = listClaimsSpy.mock.calls.length;
    const factsCallsBefore = listFactsSpy.mock.calls.length;

    // Generate claims while connected -> refreshes BOTH claims and facts & auto-selects newly generated claim
    await user.click(screen.getByTestId("generate-claims-button"));

    await waitFor(() => {
      expect(screen.getByTestId("tab-grounded-claims")).toHaveTextContent("(4)");
    });
    expect(screen.getByTestId("tab-canonical-facts")).toHaveTextContent("(5)");
    expect(listClaimsSpy.mock.calls.length).toBeGreaterThan(claimsCallsBefore);
    expect(listFactsSpy.mock.calls.length).toBeGreaterThan(factsCallsBefore);
    expect(
      screen.getByTestId("claim-detail-panel").getAttribute("data-claim-id")
    ).toMatch(/^clm_synth_/);

    // Switch to Facts tab and trigger "AI로 핵심 사실 추출"
    await user.click(screen.getByTestId("tab-canonical-facts"));
    await screen.findByTestId("fact-extraction-toolbar");
    await user.click(screen.getByTestId("extract-facts-button"));

    await waitFor(() => {
      expect(screen.getByTestId("tab-canonical-facts")).toHaveTextContent("(6)");
    });
    expect(extractFactsSpy).toHaveBeenCalledWith({ event_id: "evt_comp_301" });
  });
});
