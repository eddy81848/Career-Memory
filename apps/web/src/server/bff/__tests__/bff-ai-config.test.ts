// @vitest-environment node
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AI_API_KEY_HEADER,
  AI_CONSENT_ACK_HEADER,
  AI_MODEL_HEADER,
  AI_PROVIDER_HEADER,
  loadBffConfig,
  ORIGIN_AUTH_HEADER,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  type BffConfig,
} from "@/server/bff/config";
import {
  AI_CONFIG_COOKIE_AAD,
  AI_PROVIDER_PRESETS,
  decryptAiConfigCookie,
  encryptAiConfigCookie,
  maskApiKeyHint,
  readAiConfigForSession,
  type AiConfigEnvelope,
} from "@/server/bff/ai-config";
import {
  decryptEnvelope,
  deriveSessionCsrfToken,
  encryptEnvelope,
  encryptSessionCookie,
  SESSION_COOKIE_AAD,
  signOriginAuthHeader,
  type SessionEnvelope,
} from "@/server/bff/crypto";
import {
  handleAuthLogout,
  handleBffProxy,
  handleDeleteAiConfig,
  handleGetAiConfig,
  handleListAiModels,
  handleSaveAiConfig,
  type BffDependencies,
} from "@/server/bff/handlers";
import { ConsumedPkceStateStore } from "@/server/bff/pkce";
import { SingleFlightRefreshCoordinator } from "@/server/bff/refresh-coordinator";

const TEST_CONFIG: BffConfig = loadBffConfig({
  SUPABASE_URL: "https://supabase.test.example",
  SUPABASE_ANON_KEY: "test-supabase-anon-key-not-secret",
  SUPABASE_AUTH_PROVIDER: "github",
  CAREER_MEMORY_API_ORIGIN: "https://api.internal.example",
  CAREER_MEMORY_PUBLIC_WEB_ORIGIN: "https://app.career-memory.example",
  CAREER_MEMORY_BFF_COOKIE_SECRET:
    "0123456789abcdef0123456789abcdef0123456789abcdef",
  CAREER_MEMORY_COOKIE_SECURE: "true",
  CAREER_MEMORY_ORIGIN_HMAC_SECRET: "origin-hmac-shared-secret-test-value",
});

const USER_SUB = "22222222-2222-4222-8222-222222222222";
const OTHER_USER_SUB = "99999999-9999-4999-8999-999999999999";
const FIXED_NOW = 1_750_000_000;

function getSetCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function extractCookiePair(setCookie: string): string {
  return setCookie.split(";")[0].trim();
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

function buildDeps(overrides?: Partial<BffDependencies>): BffDependencies {
  return {
    config: TEST_CONFIG,
    nowSeconds: () => FIXED_NOW,
    refreshCoordinator: new SingleFlightRefreshCoordinator(),
    consumedPkceStates: new ConsumedPkceStateStore(),
    fetchImpl: (async () => {
      throw new Error("Unexpected upstream fetch");
    }) as typeof fetch,
    ...overrides,
  };
}

function buildSession(overrides?: Partial<SessionEnvelope>): SessionEnvelope {
  return {
    access_token: "session-access-jwt-secret",
    refresh_token: "session-refresh-token-secret",
    expires_at: FIXED_NOW + 3600,
    user_sub: USER_SUB,
    session_id: "sess-ai-cfg-001",
    issued_at: FIXED_NOW,
    ...overrides,
  };
}

function buildSessionCookie(
  session: SessionEnvelope,
  config: BffConfig = TEST_CONFIG
): { cookiePair: string; csrfToken: string } {
  const encrypted = encryptSessionCookie(session, config.cookieSecret);
  const csrfToken = deriveSessionCsrfToken(config.cookieSecret, session);
  return {
    cookiePair: `${config.sessionCookieName}=${encrypted}`,
    csrfToken,
  };
}

function buildAiConfigCookie(
  envelope: AiConfigEnvelope,
  config: BffConfig = TEST_CONFIG
): string {
  const encrypted = encryptAiConfigCookie(envelope, config.cookieSecret);
  return `${config.aiConfigCookieName}=${encrypted}`;
}

function sampleAiEnvelope(
  overrides?: Partial<AiConfigEnvelope>
): AiConfigEnvelope {
  return {
    provider: "gemini",
    model: "gemini-2.5-flash-lite",
    api_key: "AIzaSyTestSecretKey9876543219xQp",
    consent_acknowledged: true,
    user_sub: USER_SUB,
    updated_at: new Date(FIXED_NOW * 1000).toISOString(),
    ...overrides,
  };
}

describe("Round 4 Track A — BFF Encrypted HttpOnly AI Config & Proxy Header Injection", () => {
  describe("Config, Crypto Envelope, AAD isolation, and Key Hint Masking", () => {
    it("defaults aiConfigCookieName to cm_ai_cfg and supports custom override", () => {
      expect(TEST_CONFIG.aiConfigCookieName).toBe("cm_ai_cfg");
      expect(TEST_CONFIG.aiConfigCookieMaxAgeSeconds).toBe(2_592_000);

      const custom = loadBffConfig({
        SUPABASE_URL: "https://supabase.test.example",
        SUPABASE_ANON_KEY: "anon",
        CAREER_MEMORY_API_ORIGIN: "https://api.internal.example",
        CAREER_MEMORY_PUBLIC_WEB_ORIGIN: "https://app.career-memory.example",
        CAREER_MEMORY_BFF_COOKIE_SECRET:
          "0123456789abcdef0123456789abcdef0123456789abcdef",
        CAREER_MEMORY_AI_CONFIG_COOKIE_NAME: "custom_ai_cfg",
      });
      expect(custom.aiConfigCookieName).toBe("custom_ai_cfg");
    });

    it("round-trips cm_ai_cfg encryption and rejects tampered ciphertext, wrong secret, and wrong AAD", () => {
      const envelope = sampleAiEnvelope();
      const token = encryptAiConfigCookie(envelope, TEST_CONFIG.cookieSecret);

      // Raw API key never appears in plaintext cookie token
      expect(token).not.toContain(envelope.api_key);
      expect(token).not.toContain("AIza");

      // Valid decryption
      const decrypted = decryptAiConfigCookie(token, TEST_CONFIG.cookieSecret);
      expect(decrypted).toEqual(envelope);

      // Tampered ciphertext rejected
      const parts = token.split(".");
      const tamperedCiphertext = Buffer.from(parts[3], "base64url");
      tamperedCiphertext[0] ^= 0xff;
      const tamperedToken = [
        parts[0],
        parts[1],
        parts[2],
        tamperedCiphertext.toString("base64url"),
      ].join(".");
      expect(
        decryptAiConfigCookie(tamperedToken, TEST_CONFIG.cookieSecret)
      ).toBeNull();

      // Wrong secret rejected
      expect(
        decryptAiConfigCookie(
          token,
          "fedcba9876543210fedcba9876543210fedcba9876543210"
        )
      ).toBeNull();

      // Wrong AAD rejected (cannot decrypt cm_ai_cfg with session AAD or vice versa)
      expect(
        decryptEnvelope(token, TEST_CONFIG.cookieSecret, SESSION_COOKIE_AAD)
      ).toBeNull();
      const sessionAadToken = encryptEnvelope(
        envelope,
        TEST_CONFIG.cookieSecret,
        SESSION_COOKIE_AAD
      );
      expect(
        decryptAiConfigCookie(sessionAadToken, TEST_CONFIG.cookieSecret)
      ).toBeNull();
      expect(AI_CONFIG_COOKIE_AAD).toBe("cm_ai_cfg_v1");
    });

    it("rejects user_sub mismatch in readAiConfigForSession", () => {
      const envelope = sampleAiEnvelope({ user_sub: OTHER_USER_SUB });
      const aiCookie = buildAiConfigCookie(envelope);
      const req = new Request("https://app.career-memory.example/auth/ai-config", {
        headers: { Cookie: aiCookie },
      });

      expect(readAiConfigForSession(req, TEST_CONFIG, USER_SUB)).toBeNull();
      expect(readAiConfigForSession(req, TEST_CONFIG, OTHER_USER_SUB)).toEqual(
        envelope
      );
    });

    it("masks API keys safely via maskApiKeyHint", () => {
      expect(maskApiKeyHint("AIzaSyTestSecretKey9876543219xQp")).toBe(
        "AIza...9xQp"
      );
      expect(maskApiKeyHint("123456789012")).toBe("1234...9012");
      expect(maskApiKeyHint("12345678901")).toBe("****");
      expect(maskApiKeyHint("short")).toBe("****");
      expect(maskApiKeyHint("")).toBe("****");
    });

    it("exports the exact 4 curated AI_PROVIDER_PRESETS with provider key", () => {
      expect(AI_PROVIDER_PRESETS).toHaveLength(4);
      expect(AI_PROVIDER_PRESETS.map((p) => p.provider)).toEqual([
        "gemini",
        "groq",
        "cerebras",
        "openai",
      ]);
      expect(AI_PROVIDER_PRESETS[0]).toEqual({
        provider: "gemini",
        label: "Google Gemini (AI Studio)",
        default_model: "gemini-3.5-flash-lite",
        models: [
          "gemini-3.5-flash-lite",
          "gemini-3.1-flash-lite",
          "gemini-3.8-flash",
        ],
        free_tier_hint: "분당 25만 토큰 · 한국어·JSON 안정성 최상",
      });
      expect(AI_PROVIDER_PRESETS[1].models).toEqual([
        "openai/gpt-oss-120b",
        "openai/gpt-oss-20b",
      ]);
      expect(AI_PROVIDER_PRESETS[2].models).toEqual([
        "gpt-oss-120b",
        "qwen-3.8-27b",
        "inkling-2-small",
      ]);
      expect(AI_PROVIDER_PRESETS[3].models).toEqual([
        "gpt-6-luna",
        "gpt-6.2-sol",
      ]);
    });
  });

  describe("GET /auth/ai-config", () => {
    it("returns unconfigured status with 4 presets and private no-store headers when unauthenticated", async () => {
      const aiCookie = buildAiConfigCookie(sampleAiEnvelope());
      const res = await handleGetAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          headers: { Cookie: aiCookie },
        }),
        buildDeps()
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(
        PRIVATE_NO_STORE_CACHE_CONTROL
      );
      expect(res.headers.get("vary")).toBe("Cookie, Origin");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");

      const rawText = await res.text();
      expect(rawText).not.toContain("AIzaSyTestSecretKey9876543219xQp");

      const body = JSON.parse(rawText) as Record<string, unknown>;
      expect(body).toEqual({
        configured: false,
        provider: null,
        model: null,
        key_hint: null,
        consent_acknowledged: false,
        updated_at: null,
        presets: AI_PROVIDER_PRESETS,
      });
    });

    it("returns configured status with masked key_hint and NEVER leaks raw api_key when authenticated and matching user_sub", async () => {
      const session = buildSession();
      const { cookiePair } = buildSessionCookie(session);
      const envelope = sampleAiEnvelope({
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        api_key: "gsk_super_secret_groq_key_7788abcd",
      });
      const aiCookie = buildAiConfigCookie(envelope);

      const res = await handleGetAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          headers: { Cookie: `${cookiePair}; ${aiCookie}` },
        }),
        buildDeps()
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(
        PRIVATE_NO_STORE_CACHE_CONTROL
      );
      expect(res.headers.get("vary")).toBe("Cookie, Origin");

      const rawText = await res.text();
      expect(rawText).not.toContain(envelope.api_key);
      expect(rawText).not.toContain("super_secret");

      const body = JSON.parse(rawText) as Record<string, unknown>;
      expect(body).toEqual({
        configured: true,
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        key_hint: "gsk_...abcd",
        consent_acknowledged: true,
        updated_at: envelope.updated_at,
        presets: AI_PROVIDER_PRESETS,
      });
    });

    it("returns configured: false when cm_ai_cfg belongs to a different user_sub or is tampered", async () => {
      const session = buildSession({ user_sub: USER_SUB });
      const { cookiePair } = buildSessionCookie(session);
      const foreignAiCookie = buildAiConfigCookie(
        sampleAiEnvelope({ user_sub: OTHER_USER_SUB })
      );

      const mismatchRes = await handleGetAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          headers: { Cookie: `${cookiePair}; ${foreignAiCookie}` },
        }),
        buildDeps()
      );
      expect(mismatchRes.status).toBe(200);
      const mismatchBody = (await mismatchRes.json()) as {
        configured: boolean;
        key_hint: string | null;
      };
      expect(mismatchBody.configured).toBe(false);
      expect(mismatchBody.key_hint).toBeNull();

      const tamperedRes = await handleGetAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          headers: { Cookie: `${cookiePair}; cm_ai_cfg=v1.bad.tag.cipher` },
        }),
        buildDeps()
      );
      expect(tamperedRes.status).toBe(200);
      expect(
        ((await tamperedRes.json()) as { configured: boolean }).configured
      ).toBe(false);
    });
  });

  describe("POST /auth/ai-config", () => {
    it("enforces Origin, Sec-Fetch-Site, session, and CSRF token before touching backend", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      let backendCalls = 0;
      const deps = buildDeps({
        fetchImpl: (async () => {
          backendCalls += 1;
          return jsonResponse({ ok: true });
        }) as typeof fetch,
      });

      const validPayload = JSON.stringify({
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        api_key: "AIzaSyValidKey1234567890",
        consent_acknowledged: true,
      });

      // 1. Cross-origin Origin -> 403
      const badOrigin = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: "https://evil.example",
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: validPayload,
        }),
        deps
      );
      expect(badOrigin.status).toBe(403);

      // 2. Sec-Fetch-Site: cross-site -> 403
      const crossSite = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            "Sec-Fetch-Site": "cross-site",
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: validPayload,
        }),
        deps
      );
      expect(crossSite.status).toBe(403);

      // 3. Missing session -> 401
      const noSession = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: validPayload,
        }),
        deps
      );
      expect(noSession.status).toBe(401);

      // 4. Invalid CSRF token -> 403
      const badCsrf = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": "forged-token",
            "Content-Type": "application/json",
          },
          body: validPayload,
        }),
        deps
      );
      expect(badCsrf.status).toBe(403);

      expect(backendCalls).toBe(0);
    });

    it("rejects missing consent with 400 AI_CONSENT_REQUIRED and rejects invalid provider, model, or api_key", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      let backendCalls = 0;
      const deps = buildDeps({
        fetchImpl: (async () => {
          backendCalls += 1;
          return jsonResponse({ ok: true });
        }) as typeof fetch,
      });

      const post = (body: unknown) =>
        handleSaveAiConfig(
          new Request("https://app.career-memory.example/auth/ai-config", {
            method: "POST",
            headers: {
              Origin: TEST_CONFIG.publicWebOrigin,
              Cookie: cookiePair,
              "X-CSRF-Token": csrfToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          deps
        );

      // Missing consent
      const noConsentRes = await post({
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        api_key: "AIzaSyValidKey1234567890",
        consent_acknowledged: false,
      });
      expect(noConsentRes.status).toBe(400);
      expect(getSetCookies(noConsentRes)).toHaveLength(0);
      expect(await noConsentRes.json()).toEqual({
        ok: false,
        error_code: "AI_CONSENT_REQUIRED",
        message: "외부 LLM 전송 및 개인정보 처리 안내에 동의해 주세요.",
        latency_ms: null,
      });

      // Invalid provider
      const badProviderRes = await post({
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        api_key: "sk-ant-validkey123456",
        consent_acknowledged: true,
      });
      expect(badProviderRes.status).toBe(400);
      expect(getSetCookies(badProviderRes)).toHaveLength(0);
      expect(
        ((await badProviderRes.json()) as { error_code: string }).error_code
      ).toBe("INVALID_AI_PROVIDER");

      // Invalid model (spaces / illegal chars / >80 chars)
      for (const badModel of ["", "bad model!", "../evil", "a".repeat(81)]) {
        const res = await post({
          provider: "openai",
          model: badModel,
          api_key: "sk-validkey1234567890",
          consent_acknowledged: true,
        });
        expect(res.status).toBe(400);
        expect(getSetCookies(res)).toHaveLength(0);
        expect(((await res.json()) as { error_code: string }).error_code).toBe(
          "INVALID_AI_MODEL"
        );
      }

      // Invalid api_key (too short or contains whitespace)
      for (const badKey of ["short", "AIza has spaces 12345", "x".repeat(257)]) {
        const res = await post({
          provider: "gemini",
          model: "gemini-2.5-flash-lite",
          api_key: badKey,
          consent_acknowledged: true,
        });
        expect(res.status).toBe(400);
        expect(getSetCookies(res)).toHaveLength(0);
        expect(((await res.json()) as { error_code: string }).error_code).toBe(
          "INVALID_AI_API_KEY"
        );
      }

      expect(backendCalls).toBe(0);
    });

    it("verifies via POST /v1/ai-connections/test with X-CM-Origin-Auth + X-CM-AI-* headers and sets encrypted HttpOnly cookie on success", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const rawKey = "AIzaSyRealSecretKey1234567899xQp";

      const captured: {
        url: string;
        method: string;
        body: string;
        headers: Headers | null;
      } = {
        url: "",
        method: "",
        body: "",
        headers: null,
      };

      const deps = buildDeps({
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          captured.url = String(input);
          captured.method = (init?.method || "GET").toUpperCase();
          captured.body = String(init?.body ?? "");
          captured.headers = new Headers(init?.headers);
          return jsonResponse({ ok: true, latency_ms: 142 }, 200);
        }) as typeof fetch,
      });

      const res = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "gemini",
            model: "gemini-2.5-flash-lite",
            api_key: rawKey,
            consent_acknowledged: true,
          }),
        }),
        deps
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(
        PRIVATE_NO_STORE_CACHE_CONTROL
      );
      expect(res.headers.get("vary")).toBe("Cookie, Origin");

      // Upstream verification call contract
      expect(captured.url).toBe(
        "https://api.internal.example/v1/ai-connections/test"
      );
      expect(captured.method).toBe("POST");
      expect(captured.body).toBe("{}");
      expect(captured.body).not.toContain(rawKey);
      expect(captured.headers?.get("authorization")).toBe(
        `Bearer ${session.access_token}`
      );
      expect(captured.headers?.get(ORIGIN_AUTH_HEADER)).toBe(
        signOriginAuthHeader({
          secret: TEST_CONFIG.originHmacSecret!,
          method: "POST",
          pathname: "/v1/ai-connections/test",
          timestampSeconds: FIXED_NOW,
        })
      );
      expect(captured.headers?.get(AI_PROVIDER_HEADER)).toBe("gemini");
      expect(captured.headers?.get(AI_MODEL_HEADER)).toBe(
        "gemini-2.5-flash-lite"
      );
      expect(captured.headers?.get(AI_API_KEY_HEADER)).toBe(rawKey);
      expect(captured.headers?.get(AI_CONSENT_ACK_HEADER)).toBe("true");

      // Set-Cookie attributes & encrypted payload
      const setCookies = getSetCookies(res);
      expect(setCookies).toHaveLength(1);
      expect(setCookies[0]).toContain("cm_ai_cfg=");
      expect(setCookies[0]).toContain("HttpOnly");
      expect(setCookies[0]).toContain("SameSite=Lax");
      expect(setCookies[0]).toContain("Path=/");
      expect(setCookies[0]).toContain("Secure");
      expect(setCookies[0]).toContain("Max-Age=2592000");
      expect(setCookies[0]).not.toContain(rawKey);

      const encryptedVal = extractCookiePair(setCookies[0]).split("=")[1];
      const decrypted = decryptAiConfigCookie(
        encryptedVal,
        TEST_CONFIG.cookieSecret
      );
      expect(decrypted).toEqual({
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        api_key: rawKey,
        consent_acknowledged: true,
        user_sub: USER_SUB,
        updated_at: new Date(FIXED_NOW * 1000).toISOString(),
      });

      // Response body NEVER contains raw API key
      const rawText = await res.text();
      expect(rawText).not.toContain(rawKey);
      const body = JSON.parse(rawText) as Record<string, unknown>;
      expect(body).toEqual({
        ok: true,
        configured: true,
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        key_hint: "AIza...9xQp",
        consent_acknowledged: true,
        updated_at: new Date(FIXED_NOW * 1000).toISOString(),
        latency_ms: 142,
        presets: AI_PROVIDER_PRESETS,
      });
    });

    it("does NOT set cookie when upstream verification fails (400) or network fails (502)", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);

      // 1. Upstream returns ok: false
      const failedVerifyRes = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "openai",
            model: "gpt-4o-mini",
            api_key: "sk-invalid-openai-key-1234",
            consent_acknowledged: true,
          }),
        }),
        buildDeps({
          fetchImpl: (async () =>
            jsonResponse(
              {
                ok: false,
                error_code: "AI_AUTH_FAILED",
                message: "OpenAI API 키 인증에 실패했습니다.",
                latency_ms: 215,
              },
              400
            )) as typeof fetch,
        })
      );

      expect(failedVerifyRes.status).toBe(400);
      expect(getSetCookies(failedVerifyRes)).toHaveLength(0);
      expect(await failedVerifyRes.json()).toEqual({
        ok: false,
        error_code: "AI_AUTH_FAILED",
        message: "OpenAI API 키 인증에 실패했습니다.",
        latency_ms: 215,
      });

      // 1b. Upstream returns AI_MODEL_NOT_FOUND with available_models -> forwarded cleanly
      const modelNotFoundRes = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "gemini",
            model: "gemini-deprecated",
            api_key: "AIzaSyValidKeyForDiscovery1234",
            consent_acknowledged: true,
          }),
        }),
        buildDeps({
          fetchImpl: (async () =>
            jsonResponse(
              {
                ok: false,
                error_code: "AI_MODEL_NOT_FOUND",
                message: "요청한 모델을 찾을 수 없습니다.",
                latency_ms: 190,
                available_models: [
                  "gemini-3.5-flash-lite",
                  "gemini-3.8-flash",
                  "bad model!",
                ],
              },
              200
            )) as typeof fetch,
        })
      );
      expect(modelNotFoundRes.status).toBe(400);
      expect(getSetCookies(modelNotFoundRes)).toHaveLength(0);
      expect(await modelNotFoundRes.json()).toEqual({
        ok: false,
        error_code: "AI_MODEL_NOT_FOUND",
        message: "요청한 모델을 찾을 수 없습니다.",
        latency_ms: 190,
        available_models: ["gemini-3.5-flash-lite", "gemini-3.8-flash"],
      });

      // 2. Network error during upstream verification -> 502 and NO cookie
      const netErrRes = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "cerebras",
            model: "qwen-3-32b",
            api_key: "csk-network-error-test-1234",
            consent_acknowledged: true,
          }),
        }),
        buildDeps({
          fetchImpl: (async () => {
            throw new Error("ECONNREFUSED");
          }) as typeof fetch,
        })
      );

      expect(netErrRes.status).toBe(502);
      expect(getSetCookies(netErrRes)).toHaveLength(0);
      expect(await netErrRes.json()).toEqual({
        ok: false,
        error_code: "AI_UPSTREAM_ERROR",
        message: "API 키 연결 확인에 실패했습니다.",
        latency_ms: null,
      });
    });

    it("refreshes expiring cm_session before calling /v1/ai-connections/test and rotates session cookie alongside cm_ai_cfg", async () => {
      const expiringSession = buildSession({
        access_token: "expiring-access-token",
        refresh_token: "initial-refresh-token",
        expires_at: FIXED_NOW + 10, // inside 30s skew
      });
      const { cookiePair, csrfToken } = buildSessionCookie(expiringSession);

      let testAuthHeader = "";
      const deps = buildDeps({
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (
            url ===
            "https://supabase.test.example/auth/v1/token?grant_type=refresh_token"
          ) {
            return jsonResponse({
              access_token: "rotated-fresh-access-token",
              refresh_token: "rotated-fresh-refresh-token",
              expires_at: FIXED_NOW + 3600,
              user: { id: USER_SUB },
            });
          }
          if (url === "https://api.internal.example/v1/ai-connections/test") {
            testAuthHeader =
              new Headers(init?.headers).get("authorization") || "";
            return jsonResponse({ ok: true, latency_ms: 88 });
          }
          return jsonResponse({ error: "unexpected" }, 500);
        }) as typeof fetch,
      });

      const res = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "groq",
            model: "openai/gpt-oss-120b",
            api_key: "gsk_rotated_session_test_9999",
            consent_acknowledged: true,
          }),
        }),
        deps
      );

      expect(res.status).toBe(200);
      expect(testAuthHeader).toBe("Bearer rotated-fresh-access-token");

      const cookies = getSetCookies(res);
      expect(cookies).toHaveLength(2);
      expect(cookies.some((c) => c.startsWith("__Host-cm_session="))).toBe(true);
      expect(cookies.some((c) => c.startsWith("cm_ai_cfg="))).toBe(true);
    });

    it("supports verify_before_save: false without calling upstream", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      let upstreamCalls = 0;

      const res = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "openai",
            model: "gpt-4.1-mini",
            api_key: "sk-skip-verify-key-12345678",
            consent_acknowledged: true,
            verify_before_save: false,
          }),
        }),
        buildDeps({
          fetchImpl: (async () => {
            upstreamCalls += 1;
            return jsonResponse({ ok: true });
          }) as typeof fetch,
        })
      );

      expect(res.status).toBe(200);
      expect(upstreamCalls).toBe(0);
      expect(getSetCookies(res)).toHaveLength(1);
      const body = (await res.json()) as {
        ok: boolean;
        configured: boolean;
        latency_ms: number | null;
        key_hint: string;
      };
      expect(body.ok).toBe(true);
      expect(body.configured).toBe(true);
      expect(body.latency_ms).toBeNull();
      expect(body.key_hint).toBe("sk-s...5678");
    });
  });

  describe("DELETE /auth/ai-config and POST /auth/logout cookie clearing", () => {
    it("enforces Origin + CSRF on DELETE /auth/ai-config and clears cm_ai_cfg on success", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const aiCookie = buildAiConfigCookie(sampleAiEnvelope());
      const deps = buildDeps();

      // Missing Origin -> 403
      const badOrigin = await handleDeleteAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "DELETE",
          headers: {
            Cookie: `${cookiePair}; ${aiCookie}`,
            "X-CSRF-Token": csrfToken,
          },
        }),
        deps
      );
      expect(badOrigin.status).toBe(403);

      // Invalid CSRF -> 403
      const badCsrf = await handleDeleteAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "DELETE",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: `${cookiePair}; ${aiCookie}`,
            "X-CSRF-Token": "wrong-csrf",
          },
        }),
        deps
      );
      expect(badCsrf.status).toBe(403);

      // Valid DELETE -> 200 and clears cm_ai_cfg
      const okRes = await handleDeleteAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "DELETE",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: `${cookiePair}; ${aiCookie}`,
            "X-CSRF-Token": csrfToken,
          },
        }),
        deps
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toBe(
        PRIVATE_NO_STORE_CACHE_CONTROL
      );
      expect(okRes.headers.get("vary")).toBe("Cookie, Origin");

      const cookies = getSetCookies(okRes);
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toContain("cm_ai_cfg=;");
      expect(cookies[0]).toContain("Max-Age=0");
      expect(cookies[0]).toContain("HttpOnly");
      expect(cookies[0]).toContain("Path=/");

      expect(await okRes.json()).toEqual({
        ok: true,
        configured: false,
        provider: null,
        model: null,
        key_hint: null,
        consent_acknowledged: false,
        updated_at: null,
        presets: AI_PROVIDER_PRESETS,
      });
    });

    it("clears both cm_session and cm_ai_cfg on POST /auth/logout", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const aiCookie = buildAiConfigCookie(sampleAiEnvelope());

      const res = await handleAuthLogout(
        new Request("https://app.career-memory.example/auth/logout", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: `${cookiePair}; ${aiCookie}`,
            "X-CSRF-Token": csrfToken,
          },
        }),
        buildDeps({
          fetchImpl: (async () => new Response(null, { status: 204 })) as typeof fetch,
        })
      );

      expect(res.status).toBe(200);
      const cookies = getSetCookies(res);
      expect(cookies).toHaveLength(3);
      expect(
        cookies.some(
          (c) => c.includes("__Host-cm_session=;") && c.includes("Max-Age=0")
        )
      ).toBe(true);
      expect(
        cookies.some(
          (c) => c.includes("cm_ai_cfg=;") && c.includes("Max-Age=0")
        )
      ).toBe(true);
      expect(
        cookies.some(
          (c) => c.includes("__Host-cm_pipe=;") && c.includes("Max-Age=0")
        )
      ).toBe(true);
    });
  });

  describe("handleBffProxy X-CM-AI-* anti-spoofing and allowlisted header injection", () => {
    it("strips browser-spoofed X-CM-AI-* headers when no valid cm_ai_cfg cookie exists", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);

      const captured: { headers: Headers | null } = { headers: null };
      const deps = buildDeps({
        fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          captured.headers = new Headers(init?.headers);
          return jsonResponse({ ok: true });
        }) as typeof fetch,
      });

      const res = await handleBffProxy(
        new Request(
          "https://app.career-memory.example/bff/v1/claims/generations",
          {
            method: "POST",
            headers: {
              Origin: TEST_CONFIG.publicWebOrigin,
              Cookie: cookiePair,
              "X-CSRF-Token": csrfToken,
              "Content-Type": "application/json",
              [AI_PROVIDER_HEADER]: "openai",
              [AI_MODEL_HEADER]: "gpt-4o-mini",
              [AI_API_KEY_HEADER]: "sk-browser-spoofed-key-99999",
              [AI_CONSENT_ACK_HEADER]: "true",
            },
            body: JSON.stringify({ event_ids: ["ev-1"] }),
          }
        ),
        ["claims", "generations"],
        deps
      );

      expect(res.status).toBe(200);
      expect(captured.headers?.get(AI_PROVIDER_HEADER)).toBeNull();
      expect(captured.headers?.get(AI_MODEL_HEADER)).toBeNull();
      expect(captured.headers?.get(AI_API_KEY_HEADER)).toBeNull();
      expect(captured.headers?.get(AI_CONSENT_ACK_HEADER)).toBeNull();
    });

    it("injects decrypted cm_ai_cfg headers ONLY on /v1/claims/generations, /v1/facts/extractions, and /v1/ai-connections/test (and ignores browser spoofing)", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const envelope = sampleAiEnvelope({
        provider: "cerebras",
        model: "qwen-3-32b",
        api_key: "csk_real_cookie_key_1234567890",
      });
      const aiCookie = buildAiConfigCookie(envelope);

      const allowlistedCases: Array<{
        segments: string[];
        expectedPath: string;
      }> = [
        {
          segments: ["claims", "generations"],
          expectedPath: "/v1/claims/generations",
        },
        {
          segments: ["facts", "extractions"],
          expectedPath: "/v1/facts/extractions",
        },
        {
          segments: ["ai-connections", "test"],
          expectedPath: "/v1/ai-connections/test",
        },
      ];

      for (const testCase of allowlistedCases) {
        const captured: { url: string; headers: Headers | null } = {
          url: "",
          headers: null,
        };
        const deps = buildDeps({
          fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            captured.url = String(input);
            captured.headers = new Headers(init?.headers);
            return jsonResponse({ ok: true });
          }) as typeof fetch,
        });

        const res = await handleBffProxy(
          new Request(
            `https://app.career-memory.example/bff${testCase.expectedPath}`,
            {
              method: "POST",
              headers: {
                Origin: TEST_CONFIG.publicWebOrigin,
                Cookie: `${cookiePair}; ${aiCookie}`,
                "X-CSRF-Token": csrfToken,
                "Content-Type": "application/json",
                // Browser attempts to spoof different provider/key
                [AI_PROVIDER_HEADER]: "openai",
                [AI_MODEL_HEADER]: "spoofed-model",
                [AI_API_KEY_HEADER]: "sk-spoofed-by-browser-00000",
                [AI_CONSENT_ACK_HEADER]: "false",
              },
              body: JSON.stringify({}),
            }
          ),
          testCase.segments,
          deps
        );

        expect(res.status).toBe(200);
        expect(captured.url).toBe(
          `https://api.internal.example${testCase.expectedPath}`
        );
        expect(captured.headers?.get(AI_PROVIDER_HEADER)).toBe("cerebras");
        expect(captured.headers?.get(AI_MODEL_HEADER)).toBe("qwen-3-32b");
        expect(captured.headers?.get(AI_API_KEY_HEADER)).toBe(
          "csk_real_cookie_key_1234567890"
        );
        expect(captured.headers?.get(AI_CONSENT_ACK_HEADER)).toBe("true");
      }
    });

    it("NEVER injects X-CM-AI-* headers on non-allowlisted paths (/v1/work-events, /v1/search, /v1/claims) or when user_sub mismatches", async () => {
      const session = buildSession({ user_sub: USER_SUB });
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const validAiCookie = buildAiConfigCookie(sampleAiEnvelope());
      const foreignAiCookie = buildAiConfigCookie(
        sampleAiEnvelope({ user_sub: OTHER_USER_SUB })
      );

      // 1. Non-allowlisted paths MUST NOT receive X-CM-AI-* even with valid cookie
      for (const segments of [["work-events"], ["search"], ["claims"]]) {
        const captured: { headers: Headers | null } = { headers: null };
        const res = await handleBffProxy(
          new Request(
            `https://app.career-memory.example/bff/v1/${segments.join("/")}`,
            {
              method: "GET",
              headers: {
                Cookie: `${cookiePair}; ${validAiCookie}`,
                [AI_PROVIDER_HEADER]: "openai",
                [AI_API_KEY_HEADER]: "sk-spoofed-on-get-99999",
              },
            }
          ),
          segments,
          buildDeps({
            fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
              captured.headers = new Headers(init?.headers);
              return jsonResponse({ items: [] });
            }) as typeof fetch,
          })
        );

        expect(res.status).toBe(200);
        expect(captured.headers?.get(AI_PROVIDER_HEADER)).toBeNull();
        expect(captured.headers?.get(AI_MODEL_HEADER)).toBeNull();
        expect(captured.headers?.get(AI_API_KEY_HEADER)).toBeNull();
        expect(captured.headers?.get(AI_CONSENT_ACK_HEADER)).toBeNull();
      }

      // 2. Allowlisted path with user_sub mismatch MUST NOT receive X-CM-AI-*
      const mismatchCaptured: { headers: Headers | null } = { headers: null };
      const mismatchRes = await handleBffProxy(
        new Request(
          "https://app.career-memory.example/bff/v1/facts/extractions",
          {
            method: "POST",
            headers: {
              Origin: TEST_CONFIG.publicWebOrigin,
              Cookie: `${cookiePair}; ${foreignAiCookie}`,
              "X-CSRF-Token": csrfToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({}),
          }
        ),
        ["facts", "extractions"],
        buildDeps({
          fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
            mismatchCaptured.headers = new Headers(init?.headers);
            return jsonResponse({ ok: true });
          }) as typeof fetch,
        })
      );

      expect(mismatchRes.status).toBe(200);
      expect(mismatchCaptured.headers?.get(AI_PROVIDER_HEADER)).toBeNull();
      expect(mismatchCaptured.headers?.get(AI_MODEL_HEADER)).toBeNull();
      expect(mismatchCaptured.headers?.get(AI_API_KEY_HEADER)).toBeNull();
      expect(mismatchCaptured.headers?.get(AI_CONSENT_ACK_HEADER)).toBeNull();
    });
  });

  it("sets cm_ai_cfg without Secure flag on local HTTP loopback when cookieSecure=false", async () => {
    const localConfig = loadBffConfig({
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_ANON_KEY: "local-anon",
      CAREER_MEMORY_API_ORIGIN: "http://127.0.0.1:8000",
      CAREER_MEMORY_PUBLIC_WEB_ORIGIN: "http://127.0.0.1:3100",
      CAREER_MEMORY_BFF_COOKIE_SECRET:
        "0123456789abcdef0123456789abcdef0123456789abcdef",
      CAREER_MEMORY_COOKIE_SECURE: "false",
    });
    const session = buildSession();
    const { cookiePair, csrfToken } = buildSessionCookie(session, localConfig);

    const res = await handleSaveAiConfig(
      new Request("http://127.0.0.1:3100/auth/ai-config", {
        method: "POST",
        headers: {
          Origin: "http://127.0.0.1:3100",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "gemini",
          model: "gemini-2.5-flash",
          api_key: "AIzaSyLocalDevKey12345678",
          consent_acknowledged: true,
          verify_before_save: false,
        }),
      }),
      buildDeps({ config: localConfig })
    );

    expect(res.status).toBe(200);
    const setCookies = getSetCookies(res);
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toContain("cm_ai_cfg=");
    expect(setCookies[0]).toContain("HttpOnly");
    expect(setCookies[0]).not.toContain("Secure");
    expect(crypto.createHash("sha256").update(setCookies[0]).digest("hex")).toHaveLength(64);
  });

  describe("POST /auth/ai-config/models", () => {
    it("enforces Origin, session, and CSRF before touching backend", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      let backendCalls = 0;
      const deps = buildDeps({
        fetchImpl: (async () => {
          backendCalls += 1;
          return jsonResponse({ ok: true });
        }) as typeof fetch,
      });

      const badOrigin = await handleListAiModels(
        new Request("https://app.career-memory.example/auth/ai-config/models", {
          method: "POST",
          headers: {
            Origin: "https://evil.example",
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "gemini" }),
        }),
        deps
      );
      expect(badOrigin.status).toBe(403);

      const noSession = await handleListAiModels(
        new Request("https://app.career-memory.example/auth/ai-config/models", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "gemini" }),
        }),
        deps
      );
      expect(noSession.status).toBe(401);

      const badCsrf = await handleListAiModels(
        new Request("https://app.career-memory.example/auth/ai-config/models", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": "wrong-csrf",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "gemini" }),
        }),
        deps
      );
      expect(badCsrf.status).toBe(403);
      expect(backendCalls).toBe(0);
    });

    it("returns static fallback presets with zero backend calls when no API key is entered or saved for provider", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      let backendCalls = 0;

      const res = await handleListAiModels(
        new Request("https://app.career-memory.example/auth/ai-config/models", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "groq" }),
        }),
        buildDeps({
          fetchImpl: (async () => {
            backendCalls += 1;
            return jsonResponse({ ok: true });
          }) as typeof fetch,
        })
      );

      expect(res.status).toBe(200);
      expect(backendCalls).toBe(0);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.source).toBe("fallback");
      expect(body.provider).toBe("groq");
      expect(body.models).toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
      expect(body.recommended_model).toBe("openai/gpt-oss-120b");
    });

    it("queries /v1/ai-connections/models using encrypted cm_ai_cfg cookie, strips deprecated models, and NEVER leaks raw key", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const secretKey = "AIzaSyCookieBackedModelsKey999999";
      const aiCookie = buildAiConfigCookie(
        sampleAiEnvelope({
          provider: "gemini",
          model: "gemini-2.5-flash",
          api_key: secretKey,
        })
      );

      const captured: { url: string; headers: Headers | null; body: string } = {
        url: "",
        headers: null,
        body: "",
      };

      const res = await handleListAiModels(
        new Request("https://app.career-memory.example/auth/ai-config/models", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: `${cookiePair}; ${aiCookie}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "gemini" }),
        }),
        buildDeps({
          fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            captured.url = String(input);
            captured.headers = new Headers(init?.headers);
            captured.body = String(init?.body ?? "");
            return jsonResponse({
              ok: true,
              provider: "gemini",
              models: ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "bad model!"],
              default_model: "gemini-3.5-flash-lite",
              deprecated_removed: ["gemini-2.5-flash", "gemini-4-argon"],
              current_model: "gemini-2.5-flash",
              current_model_available: false,
              recommended_model: "gemini-3.5-flash-lite",
              source: "live",
              latency_ms: 155,
              error_code: null,
              message: "실시간 사용 가능한 모델 2개를 불러왔습니다. (중단·비추천 모델 2건 자동 제외)",
            });
          }) as typeof fetch,
        })
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(PRIVATE_NO_STORE_CACHE_CONTROL);
      expect(captured.url).toBe("https://api.internal.example/v1/ai-connections/models");
      expect(captured.body).toBe("{}");
      expect(captured.headers?.get(ORIGIN_AUTH_HEADER)).toBe(
        signOriginAuthHeader({
          secret: TEST_CONFIG.originHmacSecret!,
          method: "POST",
          pathname: "/v1/ai-connections/models",
          timestampSeconds: FIXED_NOW,
        })
      );
      expect(captured.headers?.get(AI_PROVIDER_HEADER)).toBe("gemini");
      expect(captured.headers?.get(AI_MODEL_HEADER)).toBe("gemini-2.5-flash");
      expect(captured.headers?.get(AI_API_KEY_HEADER)).toBe(secretKey);
      expect(captured.headers?.get(AI_CONSENT_ACK_HEADER)).toBe("true");

      const rawText = await res.text();
      expect(rawText).not.toContain(secretKey);
      const body = JSON.parse(rawText) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.source).toBe("live");
      expect(body.models).toEqual(["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
      expect(body.deprecated_removed).toEqual(["gemini-2.5-flash", "gemini-4-argon"]);
      expect(body.current_model).toBe("gemini-2.5-flash");
      expect(body.current_model_available).toBe(false);
      expect(body.recommended_model).toBe("gemini-3.5-flash-lite");
    });

    it("supports transient api_key in body and degrades cleanly on upstream error without leaking key", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const transientKey = "gsk_TransientGroqKey1234567890";
      let seenKey = "";

      const res = await handleListAiModels(
        new Request("https://app.career-memory.example/auth/ai-config/models", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "groq",
            api_key: transientKey,
            model: "llama-3.3-70b-versatile",
          }),
        }),
        buildDeps({
          fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
            seenKey = new Headers(init?.headers).get(AI_API_KEY_HEADER) ?? "";
            return jsonResponse({
              ok: false,
              provider: "groq",
              models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
              default_model: "openai/gpt-oss-120b",
              deprecated_removed: [],
              current_model: "llama-3.3-70b-versatile",
              current_model_available: null,
              recommended_model: "openai/gpt-oss-120b",
              source: "fallback",
              latency_ms: 95,
              error_code: "AI_AUTH_INVALID",
              message: "API 키 인증에 실패했습니다. 키를 확인해 주세요.",
            });
          }) as typeof fetch,
        })
      );

      expect(res.status).toBe(200);
      expect(seenKey).toBe(transientKey);
      const rawText = await res.text();
      expect(rawText).not.toContain(transientKey);
      const body = JSON.parse(rawText) as Record<string, unknown>;
      expect(body.ok).toBe(false);
      expect(body.source).toBe("fallback");
      expect(body.error_code).toBe("AI_AUTH_INVALID");
      expect(body.models).toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
    });

    it("allows keyless same-provider model switching via use_saved_key=true using encrypted HttpOnly cm_ai_cfg cookie", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const savedSecret = "AIzaSySavedSameProviderKey1234567890";
      const aiCookiePair = buildAiConfigCookie({
        provider: "gemini",
        model: "gemini-2.5-flash",
        api_key: savedSecret,
        consent_acknowledged: true,
        user_sub: USER_SUB,
        updated_at: "2026-12-14T00:00:00Z",
      });

      let upstreamKey = "";
      let upstreamModel = "";

      const res = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: `${cookiePair}; ${aiCookiePair}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "gemini",
            model: "gemini-3.1-flash-lite",
            use_saved_key: true,
            consent_acknowledged: true,
            verify_before_save: true,
          }),
        }),
        buildDeps({
          fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const h = new Headers(init?.headers);
            upstreamKey = h.get(AI_API_KEY_HEADER) ?? "";
            upstreamModel = h.get(AI_MODEL_HEADER) ?? "";
            return jsonResponse({
              ok: true,
              provider: "gemini",
              model: upstreamModel,
              latency_ms: 112,
            });
          }) as typeof fetch,
        })
      );

      expect(res.status).toBe(200);
      expect(upstreamKey).toBe(savedSecret);
      expect(upstreamModel).toBe("gemini-3.1-flash-lite");

      const rawText = await res.text();
      expect(rawText).not.toContain(savedSecret);
      const body = JSON.parse(rawText) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.provider).toBe("gemini");
      expect(body.model).toBe("gemini-3.1-flash-lite");
      expect(body.key_hint).toBe(maskApiKeyHint(savedSecret));

      const setCookies = getSetCookies(res);
      const updatedAiCookie = setCookies.find((c) =>
        c.startsWith(`${TEST_CONFIG.aiConfigCookieName}=`)
      );
      expect(updatedAiCookie).toBeDefined();
      const rawCookieVal = extractCookiePair(updatedAiCookie!).split("=")[1];
      const decrypted = decryptAiConfigCookie(
        rawCookieVal,
        TEST_CONFIG.cookieSecret
      );
      expect(decrypted?.api_key).toBe(savedSecret);
      expect(decrypted?.model).toBe("gemini-3.1-flash-lite");
    });

    it("rejects use_saved_key=true fail-closed when switching to a different provider or when no saved key exists", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const aiCookiePair = buildAiConfigCookie({
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        api_key: "AIzaSyGeminiOnlySecretKey1234567890",
        consent_acknowledged: true,
        user_sub: USER_SUB,
        updated_at: "2026-12-14T00:00:00Z",
      });

      let upstreamCalled = false;
      const deps = buildDeps({
        fetchImpl: (async () => {
          upstreamCalled = true;
          return jsonResponse({ ok: true });
        }) as typeof fetch,
      });

      const crossProviderRes = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: `${cookiePair}; ${aiCookiePair}`,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "groq",
            model: "openai/gpt-oss-120b",
            use_saved_key: true,
            consent_acknowledged: true,
            verify_before_save: true,
          }),
        }),
        deps
      );

      expect(crossProviderRes.status).toBe(400);
      expect(upstreamCalled).toBe(false);
      const body = (await crossProviderRes.json()) as Record<string, unknown>;
      expect(body.ok).toBe(false);
      expect(body.error_code).toBe("SAVED_API_KEY_UNAVAILABLE");

      const noCookieRes = await handleSaveAiConfig(
        new Request("https://app.career-memory.example/auth/ai-config", {
          method: "POST",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            provider: "gemini",
            model: "gemini-3.5-flash-lite",
            use_saved_key: true,
            consent_acknowledged: true,
            verify_before_save: true,
          }),
        }),
        deps
      );

      expect(noCookieRes.status).toBe(400);
      expect(upstreamCalled).toBe(false);
    });

    it("injects X-CM-AI-* headers on POST /bff/v1/claims/{uuid}/actions/revalidate while omitting them on PATCH/GET claims", async () => {
      const session = buildSession();
      const { cookiePair, csrfToken } = buildSessionCookie(session);
      const rawKey = "AIzaSyRevalidateByokKey1234567890";
      const aiCookiePair = buildAiConfigCookie({
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        api_key: rawKey,
        consent_acknowledged: true,
        user_sub: USER_SUB,
        updated_at: "2026-12-15T00:00:00Z",
      });
      const claimUuid = "11111111-2222-4333-8444-555555555555";
      const seenHeadersByPath = new Map<string, Headers>();

      const deps = buildDeps({
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const parsed = new URL(String(input));
          seenHeadersByPath.set(
            `${(init?.method || "GET").toUpperCase()} ${parsed.pathname}`,
            new Headers(init?.headers)
          );
          return jsonResponse({ ok: true }, 200);
        }) as typeof fetch,
      });

      const revalRes = await handleBffProxy(
        new Request(
          `https://app.career-memory.example/bff/v1/claims/${claimUuid}/actions/revalidate`,
          {
            method: "POST",
            headers: {
              Origin: TEST_CONFIG.publicWebOrigin,
              Cookie: `${cookiePair}; ${aiCookiePair}`,
              "X-CSRF-Token": csrfToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ expected_version: 2 }),
          }
        ),
        ["claims", claimUuid, "actions", "revalidate"],
        deps
      );
      expect(revalRes.status).toBe(200);
      const revalHeaders = seenHeadersByPath.get(
        `POST /v1/claims/${claimUuid}/actions/revalidate`
      );
      expect(revalHeaders?.get(AI_PROVIDER_HEADER)).toBe("gemini");
      expect(revalHeaders?.get(AI_MODEL_HEADER)).toBe("gemini-3.5-flash-lite");
      expect(revalHeaders?.get(AI_API_KEY_HEADER)).toBe(rawKey);
      expect(revalHeaders?.get(AI_CONSENT_ACK_HEADER)).toBe("true");

      // Non-allowlisted PATCH /v1/claims/{uuid} must NOT receive BYOK key headers
      const patchRes = await handleBffProxy(
        new Request(
          `https://app.career-memory.example/bff/v1/claims/${claimUuid}`,
          {
            method: "PATCH",
            headers: {
              Origin: TEST_CONFIG.publicWebOrigin,
              Cookie: `${cookiePair}; ${aiCookiePair}`,
              "X-CSRF-Token": csrfToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ expected_version: 1, claim_text: "Edited" }),
          }
        ),
        ["claims", claimUuid],
        deps
      );
      expect(patchRes.status).toBe(200);
      const patchHeaders = seenHeadersByPath.get(`PATCH /v1/claims/${claimUuid}`);
      expect(patchHeaders?.get(AI_API_KEY_HEADER)).toBeNull();
      expect(patchHeaders?.get(AI_PROVIDER_HEADER)).toBeNull();
    });
  });
});
