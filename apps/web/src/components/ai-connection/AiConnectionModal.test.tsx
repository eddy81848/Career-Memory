import React, { useState } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AI_CONFIG_UPDATED_EVENT,
  createDefaultAiConnectionStatus,
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiConnectionStatus,
} from "@/domain/ai-connection-models";
import { AiConnectionModal } from "./AiConnectionModal";

function createMemoryStorageSpy() {
  const store = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => {
    store.set(key, String(value));
  });
  const getItem = vi.fn((key: string) => store.get(key) ?? null);
  const removeItem = vi.fn((key: string) => {
    store.delete(key);
  });
  const clear = vi.fn(() => {
    store.clear();
  });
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
    getItem,
    store,
  };
}

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

function StatefulModalHarness({
  initialStatus,
  csrfToken,
  fetchImpl,
  initialOpen = true,
}: {
  initialStatus?: AiConnectionStatus;
  csrfToken?: string | null;
  fetchImpl: typeof fetch;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [status, setStatus] = useState<AiConnectionStatus>(
    initialStatus ?? createDefaultAiConnectionStatus()
  );

  return (
    <div>
      <button
        type="button"
        data-testid="harness-reopen-modal"
        onClick={() => setOpen(true)}
      >
        다시 열기
      </button>
      <span data-testid="harness-configured-state">
        {status.configured ? `${status.provider}:${status.model}` : "DISCONNECTED"}
      </span>
      <AiConnectionModal
        open={open}
        onOpenChange={setOpen}
        status={status}
        onStatusChange={setStatus}
        csrfToken={csrfToken}
        fetchImpl={fetchImpl}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AiConnectionModal — BYOK LLM API Key Connection UX & Security Invariants", () => {
  it("renders all 4 provider presets with key portal links, updates models per provider, and masks API key by default", async () => {
    const user = userEvent.setup();
    const mockFetch = vi.fn() as unknown as typeof fetch;

    render(<StatefulModalHarness fetchImpl={mockFetch} />);

    expect(screen.getByTestId("ai-connection-modal")).toBeInTheDocument();
    expect(screen.getByText("AI 모델 연결 (API 키)")).toBeInTheDocument();

    // 4 provider presets rendered
    for (const preset of DEFAULT_AI_PROVIDER_PRESETS) {
      const option = screen.getByTestId(`ai-provider-option-${preset.provider}`);
      expect(option).toHaveTextContent(preset.label);
      expect(option).toHaveTextContent(preset.free_tier_hint);
      const portalLink = screen.getByTestId(
        `ai-provider-portal-${preset.provider}`
      );
      expect(portalLink).toHaveAttribute("rel", "noopener noreferrer");
      expect(portalLink).toHaveAttribute("target", "_blank");
    }

    // Switching provider updates model selector to that provider's default model
    const modelSelect = screen.getByTestId("ai-model-select") as HTMLSelectElement;
    expect(modelSelect.value).toBe("gemini-3.5-flash-lite");

    await user.click(screen.getByTestId("ai-provider-radio-groq"));
    expect(modelSelect.value).toBe("llama-3.3-70b-versatile");

    await user.click(screen.getByTestId("ai-provider-radio-cerebras"));
    expect(modelSelect.value).toBe("gpt-oss-120b");

    await user.click(screen.getByTestId("ai-provider-radio-openai"));
    expect(modelSelect.value).toBe("gpt-4.1-mini");

    // API key input is masked password with autoComplete=off & toggleable visibility
    const keyInput = screen.getByTestId("ai-api-key-input");
    expect(keyInput).toHaveAttribute("type", "password");
    expect(keyInput).toHaveAttribute("autocomplete", "off");
    expect(keyInput).toHaveAttribute("spellcheck", "false");

    await user.click(screen.getByTestId("ai-toggle-key-visibility"));
    expect(keyInput).toHaveAttribute("type", "text");

    await user.click(screen.getByTestId("ai-toggle-key-visibility"));
    expect(keyInput).toHaveAttribute("type", "password");
  });

  it("enforces both mandatory consent checkboxes before enabling submit, calls POST /auth/ai-config with CSRF header, clears key immediately, and writes ZERO browser storage", async () => {
    const user = userEvent.setup();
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

    const receivedEvents: AiConnectionStatus[] = [];
    const eventListener = (ev: Event) => {
      receivedEvents.push((ev as CustomEvent<AiConnectionStatus>).detail);
    };
    window.addEventListener(AI_CONFIG_UPDATED_EVENT, eventListener);

    const seenRequests: Array<{
      url: string;
      method: string;
      credentials: RequestCredentials | undefined;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      seenRequests.push({
        url,
        method,
        credentials: init?.credentials,
        headers,
        body,
      });

      return jsonResp({
        ok: true,
        configured: true,
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        key_hint: "AIza...9xQp",
        consent_acknowledged: true,
        updated_at: "2026-11-29T05:00:00Z",
        latency_ms: 342,
        presets: DEFAULT_AI_PROVIDER_PRESETS,
      });
    }) as typeof fetch;

    try {
      render(
        <StatefulModalHarness
          csrfToken="csrf-test-token-777"
          fetchImpl={mockFetch}
        />
      );

      const submitBtn = screen.getByTestId("ai-save-config-button");
      expect(submitBtn).toBeDisabled();

      // Enter API key only -> still disabled
      const keyInput = screen.getByTestId("ai-api-key-input");
      await user.type(keyInput, "AIzaSySecretTestKey1234569xQp");
      expect(submitBtn).toBeDisabled();

      // Check only first consent -> still disabled
      await user.click(screen.getByTestId("ai-consent-transmission"));
      expect(submitBtn).toBeDisabled();

      // Check second consent -> now enabled!
      await user.click(screen.getByTestId("ai-consent-storage"));
      expect(submitBtn).toBeEnabled();

      // Submit
      await user.click(submitBtn);

      await waitFor(() => {
        expect(screen.getByTestId("ai-config-success")).toBeInTheDocument();
      });

      // Verify exact POST /auth/ai-config wire payload + CSRF header + credentials
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0].url).toBe("/auth/ai-config");
      expect(seenRequests[0].method).toBe("POST");
      expect(seenRequests[0].credentials).toBe("include");
      expect(seenRequests[0].headers.get("x-csrf-token")).toBe(
        "csrf-test-token-777"
      );
      expect(seenRequests[0].body).toEqual({
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        api_key: "AIzaSySecretTestKey1234569xQp",
        consent_acknowledged: true,
        verify_before_save: true,
      });

      // Success feedback includes latency_ms & active connected summary appears
      expect(screen.getByTestId("ai-config-success")).toHaveTextContent("342ms");
      expect(screen.getByTestId("ai-connected-key-hint")).toHaveTextContent(
        "AIza...9xQp"
      );
      expect(screen.getByTestId("harness-configured-state")).toHaveTextContent(
        "gemini:gemini-3.5-flash-lite"
      );

      // Raw API key is cleared from component state immediately after save
      expect(screen.getByTestId("ai-api-key-input")).toHaveValue("");

      // Cross-component event broadcast fired
      expect(receivedEvents).toHaveLength(1);
      expect(receivedEvents[0].configured).toBe(true);
      expect(receivedEvents[0].key_hint).toBe("AIza...9xQp");

      // Strict ZERO localStorage / sessionStorage writes
      expect(localSpy.setItem).not.toHaveBeenCalled();
      expect(sessionSpy.setItem).not.toHaveBeenCalled();
      expect(localSpy.store.size).toBe(0);
      expect(sessionSpy.store.size).toBe(0);
    } finally {
      window.removeEventListener(AI_CONFIG_UPDATED_EVENT, eventListener);
    }
  });

  it("displays a clear Korean error message when POST /auth/ai-config verification fails", async () => {
    const user = userEvent.setup();
    const mockFetch = (async () =>
      jsonResp(
        {
          ok: false,
          error_code: "INVALID_API_KEY",
          message: "API 키가 유효하지 않거나 권한이 부족합니다.",
        },
        400
      )) as typeof fetch;

    render(<StatefulModalHarness fetchImpl={mockFetch} />);

    await user.type(screen.getByTestId("ai-api-key-input"), "bad-key-000");
    await user.click(screen.getByTestId("ai-consent-transmission"));
    await user.click(screen.getByTestId("ai-consent-storage"));
    await user.click(screen.getByTestId("ai-save-config-button"));

    const errorBanner = await screen.findByTestId("ai-config-error");
    expect(errorBanner).toHaveTextContent(
      "API 키가 유효하지 않거나 권한이 부족합니다."
    );
    expect(screen.getByTestId("harness-configured-state")).toHaveTextContent(
      "DISCONNECTED"
    );
  });

  it("renders clickable discovered model chips on AI_MODEL_NOT_FOUND and selects clicked model in dropdown", async () => {
    const user = userEvent.setup();
    const mockFetch = (async () =>
      jsonResp(
        {
          ok: false,
          error_code: "AI_MODEL_NOT_FOUND",
          message:
            "요청한 모델(gemini-3.5-flash-lite)을 찾을 수 없습니다. 아래 사용 가능한 모델 중 하나를 선택해 주세요.",
          available_models: ["gemini-3.9-flash", "gemini-2.5-pro"],
        },
        400
      )) as typeof fetch;

    render(<StatefulModalHarness fetchImpl={mockFetch} />);

    await user.type(
      screen.getByTestId("ai-api-key-input"),
      "AIzaSyDiscoveryTest123456"
    );
    await user.click(screen.getByTestId("ai-consent-transmission"));
    await user.click(screen.getByTestId("ai-consent-storage"));
    await user.click(screen.getByTestId("ai-save-config-button"));

    await screen.findByTestId("ai-discovered-models");
    const chip = screen.getByTestId("ai-discovered-model-gemini-3.9-flash");
    expect(chip).toHaveTextContent("gemini-3.9-flash");

    await user.click(chip);

    const modelSelect = screen.getByTestId("ai-model-select") as HTMLSelectElement;
    expect(modelSelect.value).toBe("gemini-3.9-flash");
    expect(screen.queryByTestId("ai-config-error")).not.toBeInTheDocument();
  });

  it("displays connected key_hint and handles DELETE /auth/ai-config with CSRF header on disconnect", async () => {
    const user = userEvent.setup();
    const seenDeletes: Array<{
      url: string;
      method: string;
      csrf: string | null;
      credentials: RequestCredentials | undefined;
    }> = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      seenDeletes.push({
        url,
        method,
        csrf: headers.get("x-csrf-token"),
        credentials: init?.credentials,
      });

      return jsonResp({
        ok: true,
        configured: false,
        provider: null,
        model: null,
        key_hint: null,
        consent_acknowledged: false,
        updated_at: null,
        presets: DEFAULT_AI_PROVIDER_PRESETS,
      });
    }) as typeof fetch;

    const connectedStatus: AiConnectionStatus = {
      configured: true,
      provider: "groq",
      model: "llama-3.3-70b-versatile",
      key_hint: "gsk_...7mKz",
      consent_acknowledged: true,
      updated_at: "2026-11-29T04:00:00Z",
      presets: DEFAULT_AI_PROVIDER_PRESETS,
    };

    render(
      <StatefulModalHarness
        initialStatus={connectedStatus}
        csrfToken="csrf-del-999"
        fetchImpl={mockFetch}
      />
    );

    expect(screen.getByTestId("ai-connected-summary")).toBeInTheDocument();
    expect(screen.getByTestId("ai-connected-model")).toHaveTextContent(
      "llama-3.3-70b-versatile"
    );
    expect(screen.getByTestId("ai-connected-key-hint")).toHaveTextContent(
      "gsk_...7mKz"
    );

    await user.click(screen.getByTestId("ai-disconnect-button"));

    await waitFor(() => {
      expect(screen.queryByTestId("ai-connected-summary")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("harness-configured-state")).toHaveTextContent(
      "DISCONNECTED"
    );
    expect(seenDeletes).toEqual([
      {
        url: "/auth/ai-config",
        method: "DELETE",
        csrf: "csrf-del-999",
        credentials: "include",
      },
    ]);
  });

  it("clears unsaved API key from input state immediately when closed and reopened", async () => {
    const user = userEvent.setup();
    const mockFetch = vi.fn() as unknown as typeof fetch;

    render(<StatefulModalHarness fetchImpl={mockFetch} />);

    const keyInput = screen.getByTestId("ai-api-key-input");
    await user.type(keyInput, "sk-temp-unsaved-secret");
    expect(keyInput).toHaveValue("sk-temp-unsaved-secret");

    await user.click(screen.getByTestId("ai-modal-close-button"));
    await waitFor(() => {
      expect(screen.queryByTestId("ai-connection-modal")).not.toBeInTheDocument();
    });

    await user.click(screen.getByTestId("harness-reopen-modal"));
    const reopenedInput = await screen.findByTestId("ai-api-key-input");
    expect(reopenedInput).toHaveValue("");
  });
});
