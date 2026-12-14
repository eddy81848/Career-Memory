// @vitest-environment node
import { describe, expect, it } from "vitest";
import { loadBffConfig, type BffConfig } from "@/server/bff/config";
import { encryptAiConfigCookie } from "@/server/bff/ai-config";
import {
  decryptPipelineStateCookie,
  deriveSessionCsrfToken,
  encryptPipelineStateCookie,
  encryptSessionCookie,
  type PipelineStateEnvelope,
  type SessionEnvelope,
} from "@/server/bff/crypto";
import {
  handleAuthLogout,
  handleDeletePipelineState,
  handleGetPipelineState,
  handleSavePipelineState,
  type BffDependencies,
} from "@/server/bff/handlers";
import {
  buildSetPipelineStateCookieHeader,
  MAX_PIPELINE_STATE_REPOS,
  readPipelineStateForSession,
} from "@/server/bff/pipeline-state";
import { ConsumedPkceStateStore } from "@/server/bff/pkce";
import { SingleFlightRefreshCoordinator } from "@/server/bff/refresh-coordinator";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_CONFIG: BffConfig = loadBffConfig({
  SUPABASE_URL: "https://supabase.test.example",
  SUPABASE_ANON_KEY: "test-supabase-anon-key-not-secret",
  SUPABASE_AUTH_PROVIDER: "github",
  CAREER_MEMORY_API_ORIGIN: "https://api.internal.example",
  CAREER_MEMORY_PUBLIC_WEB_ORIGIN: "https://app.career-memory.example",
  CAREER_MEMORY_BFF_COOKIE_SECRET: TEST_SECRET,
  CAREER_MEMORY_COOKIE_SECURE: "true",
  CAREER_MEMORY_ORIGIN_HMAC_SECRET: "origin-hmac-shared-secret-test-value",
});

function buildSession(
  userSub = "11111111-1111-4111-8111-111111111111"
): SessionEnvelope {
  return {
    access_token: "test-access-jwt",
    refresh_token: "test-refresh-token",
    expires_at: 1_900_000_000,
    user_sub: userSub,
    session_id: "sess-pipe-001",
    issued_at: 1_899_990_000,
  };
}

function buildSessionCookie(session: SessionEnvelope): {
  cookiePair: string;
  csrfToken: string;
} {
  const token = encryptSessionCookie(session, TEST_CONFIG.cookieSecret);
  const csrfToken = deriveSessionCsrfToken(TEST_CONFIG.cookieSecret, session);
  return {
    cookiePair: `${TEST_CONFIG.sessionCookieName}=${token}`,
    csrfToken,
  };
}

function buildDeps(overrides: Partial<BffDependencies> = {}): BffDependencies {
  return {
    config: TEST_CONFIG,
    fetchImpl: (async () => new Response(null, { status: 204 })) as typeof fetch,
    nowSeconds: () => 1_899_995_000,
    consumedPkceStates: new ConsumedPkceStateStore(),
    refreshCoordinator: new SingleFlightRefreshCoordinator(),
    ...overrides,
  };
}

function getSetCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function extractCookieValue(setCookies: string[], cookieName: string): string {
  const prefix = `${cookieName}=`;
  const match = setCookies.find((c) => c.startsWith(prefix));
  if (!match) throw new Error(`Cookie ${cookieName} not found in Set-Cookie`);
  return match.slice(prefix.length).split(";")[0] ?? "";
}

describe("Hosted Rollback & Pipeline State Encrypted HttpOnly Cookie (cm_pipe)", () => {
  it("isolates AES-256-GCM AAD (cm_pipe_v1) and rejects wrong secret, tampered ciphertext, and user_sub mismatch", () => {
    const userSub = "11111111-1111-4111-8111-111111111111";
    const env: PipelineStateEnvelope = {
      user_sub: userSub,
      active_repo_id: "22222222-2222-4222-8222-222222222222",
      repos: {
        "22222222-2222-4222-8222-222222222222": {
          step: 2,
          force_regenerate: true,
          claims_after: "2026-12-14T10:00:00Z",
          exports_after: "2026-12-14T10:00:00Z",
          updated_at: "2026-12-14T10:00:01Z",
        },
      },
      updated_at: "2026-12-14T10:00:01Z",
    };

    const encrypted = encryptPipelineStateCookie(env, TEST_SECRET);
    const decoded = decryptPipelineStateCookie(encrypted, TEST_SECRET);
    expect(decoded).toEqual(env);

    // Wrong secret fails
    expect(
      decryptPipelineStateCookie(
        encrypted,
        "different-secret-32-bytes-minimum-12345"
      )
    ).toBeNull();

    // Cross-cookie AAD isolation: cm_ai_cfg ciphertext cannot decrypt as cm_pipe
    const aiToken = encryptAiConfigCookie(
      {
        user_sub: userSub,
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        api_key: "secret-key",
        consent_acknowledged: true,
        updated_at: "2026-12-14T10:00:00Z",
      },
      TEST_SECRET
    );
    expect(decryptPipelineStateCookie(aiToken, TEST_SECRET)).toBeNull();

    // Tampered ciphertext fails
    const parts = encrypted.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}A`;
    expect(decryptPipelineStateCookie(tampered, TEST_SECRET)).toBeNull();

    // user_sub mismatch is rejected
    const cookieHeader = `${TEST_CONFIG.pipelineStateCookieName}=${encrypted}`;
    const mismatchReq = new Request(
      "https://app.career-memory.example/auth/pipeline-state",
      {
        headers: { Cookie: cookieHeader },
      }
    );
    expect(
      readPipelineStateForSession(
        mismatchReq,
        TEST_CONFIG,
        "99999999-9999-4999-8999-999999999999"
      )
    ).toBeNull();
  });

  it("returns empty state when unauthenticated on GET /auth/pipeline-state", async () => {
    const res = await handleGetPipelineState(
      new Request("https://app.career-memory.example/auth/pipeline-state"),
      buildDeps()
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const body = (await res.json()) as {
      active_repo_id: string | null;
      repos: Record<string, unknown>;
    };
    expect(body).toEqual({ active_repo_id: null, repos: {}, updated_at: null });
  });

  it("enforces Origin + CSRF on PUT /auth/pipeline-state and round-trips rollback watermarks via HttpOnly cookie", async () => {
    const session = buildSession();
    const { cookiePair, csrfToken } = buildSessionCookie(session);
    const repoId = "22222222-2222-4222-8222-222222222222";

    // Missing CSRF -> 403
    const forbiddenRes = await handleSavePipelineState(
      new Request("https://app.career-memory.example/auth/pipeline-state", {
        method: "PUT",
        headers: {
          Origin: TEST_CONFIG.publicWebOrigin,
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo_id: repoId,
          step: 2,
          force_regenerate: true,
        }),
      }),
      buildDeps()
    );
    expect(forbiddenRes.status).toBe(403);

    // Valid PUT persists Step 2 rollback + server-clock watermarks
    const putRes = await handleSavePipelineState(
      new Request("https://app.career-memory.example/auth/pipeline-state", {
        method: "PUT",
        headers: {
          Origin: TEST_CONFIG.publicWebOrigin,
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo_id: repoId,
          step: 2,
          force_regenerate: true,
          claims_after: "2026-12-14T10:05:00.123Z",
          exports_after: "2026-12-14T10:05:00.123Z",
          active_repo_id: repoId,
        }),
      }),
      buildDeps()
    );
    expect(putRes.status).toBe(200);
    const setCookies = getSetCookies(putRes);
    const pipeHeader = setCookies.find((c) =>
      c.startsWith(`${TEST_CONFIG.pipelineStateCookieName}=`)
    );
    expect(pipeHeader).toBeDefined();
    expect(pipeHeader).toContain("HttpOnly");
    expect(pipeHeader).toContain("SameSite=Lax");
    expect(pipeHeader).toContain("Secure");

    const pipeToken = extractCookieValue(
      setCookies,
      TEST_CONFIG.pipelineStateCookieName
    );

    // Subsequent GET (simulating hard reload) restores exact Step 2 rollback state
    const getRes = await handleGetPipelineState(
      new Request("https://app.career-memory.example/auth/pipeline-state", {
        headers: {
          Cookie: `${cookiePair}; ${TEST_CONFIG.pipelineStateCookieName}=${pipeToken}`,
        },
      }),
      buildDeps()
    );
    expect(getRes.status).toBe(200);
    const reloaded = (await getRes.json()) as {
      active_repo_id: string | null;
      repos: Record<
        string,
        {
          step: number;
          force_regenerate: boolean;
          claims_after: string | null;
          exports_after: string | null;
        }
      >;
    };
    expect(reloaded.active_repo_id).toBe(repoId);
    expect(reloaded.repos[repoId]).toMatchObject({
      step: 2,
      force_regenerate: true,
      claims_after: "2026-12-14T10:05:00.123Z",
      exports_after: "2026-12-14T10:05:00.123Z",
    });

    // Preserving watermarks when advancing to Step 3 (partial regen does NOT clear claims_after!)
    const step3Res = await handleSavePipelineState(
      new Request("https://app.career-memory.example/auth/pipeline-state", {
        method: "PUT",
        headers: {
          Origin: TEST_CONFIG.publicWebOrigin,
          Cookie: `${cookiePair}; ${TEST_CONFIG.pipelineStateCookieName}=${pipeToken}`,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo_id: repoId,
          step: 3,
          force_regenerate: false,
        }),
      }),
      buildDeps()
    );
    expect(step3Res.status).toBe(200);
    const step3Body = (await step3Res.json()) as typeof reloaded;
    expect(step3Body.repos[repoId]).toMatchObject({
      step: 3,
      force_regenerate: false,
      claims_after: "2026-12-14T10:05:00.123Z",
      exports_after: "2026-12-14T10:05:00.123Z",
    });
  });

  it("caps stored repos at MAX_PIPELINE_STATE_REPOS (8) and supports DELETE /auth/pipeline-state", async () => {
    const session = buildSession();
    const { cookiePair, csrfToken } = buildSessionCookie(session);
    let currentPipePair = "";

    for (let i = 1; i <= MAX_PIPELINE_STATE_REPOS + 2; i += 1) {
      const hex = i.toString(16).padStart(12, "0");
      const repoId = `33333333-3333-4333-8333-${hex}`;
      const res = await handleSavePipelineState(
        new Request("https://app.career-memory.example/auth/pipeline-state", {
          method: "PUT",
          headers: {
            Origin: TEST_CONFIG.publicWebOrigin,
            Cookie: currentPipePair
              ? `${cookiePair}; ${currentPipePair}`
              : cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            repo_id: repoId,
            step: 2,
            active_repo_id: repoId,
          }),
        }),
        buildDeps({ nowSeconds: () => 1_899_995_000 + i })
      );
      expect(res.status).toBe(200);
      const val = extractCookieValue(
        getSetCookies(res),
        TEST_CONFIG.pipelineStateCookieName
      );
      currentPipePair = `${TEST_CONFIG.pipelineStateCookieName}=${val}`;
    }

    const getRes = await handleGetPipelineState(
      new Request("https://app.career-memory.example/auth/pipeline-state", {
        headers: { Cookie: `${cookiePair}; ${currentPipePair}` },
      }),
      buildDeps()
    );
    const body = (await getRes.json()) as { repos: Record<string, unknown> };
    expect(Object.keys(body.repos).length).toBeLessThanOrEqual(
      MAX_PIPELINE_STATE_REPOS
    );

    const delRes = await handleDeletePipelineState(
      new Request("https://app.career-memory.example/auth/pipeline-state", {
        method: "DELETE",
        headers: {
          Origin: TEST_CONFIG.publicWebOrigin,
          Cookie: `${cookiePair}; ${currentPipePair}`,
          "X-CSRF-Token": csrfToken,
        },
      }),
      buildDeps()
    );
    expect(delRes.status).toBe(200);
    const cleared = getSetCookies(delRes);
    expect(
      cleared.some(
        (c) =>
          c.includes(`${TEST_CONFIG.pipelineStateCookieName}=;`) &&
          c.includes("Max-Age=0")
      )
    ).toBe(true);
  });

  it("clears cm_pipe cookie alongside session and AI config cookies on POST /auth/logout", async () => {
    const session = buildSession();
    const { cookiePair, csrfToken } = buildSessionCookie(session);
    const pipeHeader = buildSetPipelineStateCookieHeader(
      {
        user_sub: session.user_sub,
        active_repo_id: null,
        repos: {},
        updated_at: "2026-12-14T10:00:00Z",
      },
      TEST_CONFIG
    );
    const pipePair = pipeHeader.split(";")[0] ?? "";

    const res = await handleAuthLogout(
      new Request("https://app.career-memory.example/auth/logout", {
        method: "POST",
        headers: {
          Origin: TEST_CONFIG.publicWebOrigin,
          Cookie: `${cookiePair}; ${pipePair}`,
          "X-CSRF-Token": csrfToken,
        },
      }),
      buildDeps()
    );
    expect(res.status).toBe(200);
    const cookies = getSetCookies(res);
    expect(
      cookies.some(
        (c) =>
          c.includes(`${TEST_CONFIG.pipelineStateCookieName}=;`) &&
          c.includes("Max-Age=0")
      )
    ).toBe(true);
  });
});
