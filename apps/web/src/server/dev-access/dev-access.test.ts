// @vitest-environment node
import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CF_ACCESS_COOKIE_NAME,
  CF_ACCESS_JWT_HEADER,
  LOCAL_DEV_EMAIL_HEADER,
  buildDevAccessDeniedResponse,
  createInMemoryJwksCache,
  isProtectedDevPath,
  loadDevAccessConfig,
  normalizeTeamDomain,
  verifyDeveloperRequest,
  type CloudflareAccessJwksResponse,
  type JsonWebKeyWithKid,
} from "@/server/dev-access";

interface EphemeralRsaKey {
  readonly kid: string;
  readonly privateKey: crypto.KeyObject;
  readonly publicJwk: JsonWebKeyWithKid;
}

function generateEphemeralRsaKey(kid: string): EphemeralRsaKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const exported = publicKey.export({ format: "jwk" }) as JsonWebKey;
  return {
    kid,
    privateKey,
    publicJwk: {
      ...exported,
      kid,
      alg: "RS256",
      use: "sig",
    },
  };
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function signRs256Jwt(params: {
  key: EphemeralRsaKey;
  payload: Record<string, unknown>;
  headerOverrides?: Record<string, unknown>;
}): string {
  const header = {
    alg: "RS256",
    typ: "JWT",
    kid: params.key.kid,
    ...params.headerOverrides,
  };
  const headerB64 = toBase64Url(JSON.stringify(header));
  const payloadB64 = toBase64Url(JSON.stringify(params.payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = crypto.sign(
    "rsa-sha256",
    Buffer.from(signingInput, "utf8"),
    params.key.privateKey
  );
  return `${signingInput}.${toBase64Url(signature)}`;
}

function createUnsignedOrHmacJwt(params: {
  alg: string;
  kid?: string;
  payload: Record<string, unknown>;
}): string {
  const header: Record<string, unknown> = { alg: params.alg, typ: "JWT" };
  if (params.kid) {
    header.kid = params.kid;
  }
  const headerB64 = toBase64Url(JSON.stringify(header));
  const payloadB64 = toBase64Url(JSON.stringify(params.payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig =
    params.alg === "HS256"
      ? crypto
          .createHmac("sha256", "forged-hmac-secret")
          .update(signingInput)
          .digest()
      : Buffer.from("unsigned", "utf8");
  return `${signingInput}.${toBase64Url(sig)}`;
}

const NOW_SECONDS = 1_760_000_000;
const TEAM_NAME = "career-memory";
const TEAM_ISSUER = `https://${TEAM_NAME}.cloudflareaccess.com`;
const TEAM_CERTS_URL = `${TEAM_ISSUER}/cdn-cgi/access/certs`;
const VALID_AUD = "aud-tag-career-memory-dev-01";
const SECONDARY_AUD = "aud-tag-career-memory-dev-02";

const BASE_ENV: Record<string, string> = {
  NODE_ENV: "production",
  CAREER_MEMORY_CF_ACCESS_TEAM_DOMAIN: TEAM_NAME,
  CAREER_MEMORY_CF_ACCESS_AUD: `${VALID_AUD}, ${SECONDARY_AUD}`,
  CAREER_MEMORY_DEV_ALLOWED_EMAILS: "LeadDev@Example.com, ops@example.com",
};

const primaryKey = generateEphemeralRsaKey("cf-key-v1");
const rotatedKey = generateEphemeralRsaKey("cf-key-v2");
const rogueKey = generateEphemeralRsaKey("cf-key-v1");

function createJwksFetchMock(
  responses: CloudflareAccessJwksResponse[]
): ReturnType<typeof vi.fn<typeof fetch>> {
  let callIndex = 0;
  return vi.fn<typeof fetch>(async (input) => {
    expect(String(input)).toBe(TEAM_CERTS_URL);
    const body = responses[Math.min(callIndex, responses.length - 1)]!;
    callIndex += 1;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

function buildValidPayload(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    iss: TEAM_ISSUER,
    aud: [VALID_AUD],
    sub: "cf-user-uuid-001",
    email: "leaddev@example.com",
    iat: NOW_SECONDS - 60,
    nbf: NOW_SECONDS - 60,
    exp: NOW_SECONDS + 3600,
    ...overrides,
  };
}

describe("apps/web/src/server/dev-access", () => {
  describe("isProtectedDevPath & normalizeTeamDomain", () => {
    it("matches /dev, /api/dev, /bff/v1/dev and nested routes without matching sibling prefixes", () => {
      for (const path of [
        "/dev",
        "/dev/",
        "/dev/logs",
        "/dev/logs/export",
        "/api/dev",
        "/api/dev/logs",
        "/bff/v1/dev",
        "/bff/v1/dev/logs",
        "//dev/logs",
        "/%64ev/logs",
        "/DEV/logs",
      ]) {
        expect(isProtectedDevPath(path)).toBe(true);
      }

      for (const path of [
        "/",
        "/developer",
        "/devices",
        "/api/developer",
        "/api/health",
        "/bff/v1/developer",
        "/bff/v1/events",
        "/event-review",
      ]) {
        expect(isProtectedDevPath(path)).toBe(false);
      }
    });

    it("normalizes valid Cloudflare Access team domains and rejects SSRF / arbitrary hosts", () => {
      expect(normalizeTeamDomain("career-memory")).toEqual({
        teamName: "career-memory",
        teamDomain: "career-memory.cloudflareaccess.com",
        issuer: "https://career-memory.cloudflareaccess.com",
        certsUrl: "https://career-memory.cloudflareaccess.com/cdn-cgi/access/certs",
      });
      expect(
        normalizeTeamDomain("https://Career-Memory.cloudflareaccess.com/")
      ).toEqual({
        teamName: "career-memory",
        teamDomain: "career-memory.cloudflareaccess.com",
        issuer: "https://career-memory.cloudflareaccess.com",
        certsUrl: "https://career-memory.cloudflareaccess.com/cdn-cgi/access/certs",
      });

      expect(normalizeTeamDomain("evil.example.com")).toBeNull();
      expect(normalizeTeamDomain("http://career-memory.cloudflareaccess.com")).toBeNull();
      expect(normalizeTeamDomain("career-memory.cloudflareaccess.com/evil")).toBeNull();
      expect(normalizeTeamDomain("user@career-memory.cloudflareaccess.com")).toBeNull();
    });
  });

  describe("verifyDeveloperRequest — Cloudflare Access RS256 verification", () => {
    it("accepts a valid RS256 Cf-Access-Jwt-Assertion with matching iss/aud and allowlisted email", async () => {
      const token = signRs256Jwt({
        key: primaryKey,
        payload: buildValidPayload({
          aud: SECONDARY_AUD,
          email: "LeadDev@Example.com",
        }),
      });
      const fetchMock = createJwksFetchMock([{ keys: [primaryKey.publicJwk] }]);
      const request = new Request("https://career-memory.site/dev/logs", {
        headers: { [CF_ACCESS_JWT_HEADER]: token },
      });

      const decision = await verifyDeveloperRequest(request, {
        env: BASE_ENV,
        fetchImpl: fetchMock,
        nowSeconds: NOW_SECONDS,
        jwksCache: createInMemoryJwksCache(),
      });

      expect(decision.ok).toBe(true);
      if (decision.ok) {
        expect(decision.identity).toEqual({
          email: "leaddev@example.com",
          sub: "cf-user-uuid-001",
          mode: "cloudflare_access",
          issuedAt: NOW_SECONDS - 60,
          expiresAt: NOW_SECONDS + 3600,
        });
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("also verifies a valid RS256 JWT supplied via the CF_Authorization cookie fallback", async () => {
      const token = signRs256Jwt({
        key: primaryKey,
        payload: buildValidPayload(),
      });
      const fetchMock = createJwksFetchMock([{ keys: [primaryKey.publicJwk] }]);
      const request = new Request("https://career-memory.site/dev/logs", {
        headers: {
          Cookie: `theme=dark; ${CF_ACCESS_COOKIE_NAME}=${token}`,
        },
      });

      const decision = await verifyDeveloperRequest(request, {
        env: BASE_ENV,
        fetchImpl: fetchMock,
        nowSeconds: NOW_SECONDS,
        jwksCache: createInMemoryJwksCache(),
      });

      expect(decision.ok).toBe(true);
    });

    it("rejects missing tokens with 401 DEV_ACCESS_TOKEN_MISSING", async () => {
      const fetchMock = createJwksFetchMock([{ keys: [primaryKey.publicJwk] }]);
      const request = new Request("https://career-memory.site/dev/logs");

      const decision = await verifyDeveloperRequest(request, {
        env: BASE_ENV,
        fetchImpl: fetchMock,
        nowSeconds: NOW_SECONDS,
        jwksCache: createInMemoryJwksCache(),
      });

      expect(decision.ok).toBe(false);
      if (!decision.ok) {
        expect(decision.status).toBe(401);
        expect(decision.code).toBe("DEV_ACCESS_TOKEN_MISSING");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects expired exp, future nbf, wrong aud, wrong iss, tampered signature, and alg none/HS256 with 403 DEV_ACCESS_TOKEN_INVALID", async () => {
      const validToken = signRs256Jwt({
        key: primaryKey,
        payload: buildValidPayload(),
      });
      const [h, p, s] = validToken.split(".");
      const tamperedSigToken = `${h}.${p}.${s!.slice(0, -4)}AAAA`;

      const rogueSignedToken = signRs256Jwt({
        key: rogueKey,
        payload: buildValidPayload(),
      });

      const invalidCases: Array<{ name: string; token: string }> = [
        {
          name: "expired exp beyond 30s skew",
          token: signRs256Jwt({
            key: primaryKey,
            payload: buildValidPayload({ exp: NOW_SECONDS - 31 }),
          }),
        },
        {
          name: "future nbf beyond 30s skew",
          token: signRs256Jwt({
            key: primaryKey,
            payload: buildValidPayload({ nbf: NOW_SECONDS + 31 }),
          }),
        },
        {
          name: "wrong audience",
          token: signRs256Jwt({
            key: primaryKey,
            payload: buildValidPayload({ aud: ["aud-other-app"] }),
          }),
        },
        {
          name: "wrong issuer",
          token: signRs256Jwt({
            key: primaryKey,
            payload: buildValidPayload({
              iss: "https://other-team.cloudflareaccess.com",
            }),
          }),
        },
        {
          name: "tampered signature bytes",
          token: tamperedSigToken,
        },
        {
          name: "signed with rogue RSA key sharing same kid",
          token: rogueSignedToken,
        },
        {
          name: "alg confusion: none",
          token: createUnsignedOrHmacJwt({
            alg: "none",
            kid: primaryKey.kid,
            payload: buildValidPayload(),
          }),
        },
        {
          name: "alg confusion: HS256",
          token: createUnsignedOrHmacJwt({
            alg: "HS256",
            kid: primaryKey.kid,
            payload: buildValidPayload(),
          }),
        },
      ];

      for (const testCase of invalidCases) {
        const fetchMock = createJwksFetchMock([{ keys: [primaryKey.publicJwk] }]);
        const request = new Request("https://career-memory.site/api/dev/logs", {
          headers: { [CF_ACCESS_JWT_HEADER]: testCase.token },
        });
        const decision = await verifyDeveloperRequest(request, {
          env: BASE_ENV,
          fetchImpl: fetchMock,
          nowSeconds: NOW_SECONDS,
          jwksCache: createInMemoryJwksCache(),
        });

        expect(decision.ok, testCase.name).toBe(false);
        if (!decision.ok) {
          expect(decision.status, testCase.name).toBe(403);
          expect(decision.code, testCase.name).toBe("DEV_ACCESS_TOKEN_INVALID");
        }
      }
    });

    it("rejects valid signature for non-allowlisted email with 403 DEV_EMAIL_NOT_ALLOWLISTED", async () => {
      const token = signRs256Jwt({
        key: primaryKey,
        payload: buildValidPayload({ email: "outsider@example.com" }),
      });
      const fetchMock = createJwksFetchMock([{ keys: [primaryKey.publicJwk] }]);
      const request = new Request("https://career-memory.site/dev/logs", {
        headers: { [CF_ACCESS_JWT_HEADER]: token },
      });

      const decision = await verifyDeveloperRequest(request, {
        env: BASE_ENV,
        fetchImpl: fetchMock,
        nowSeconds: NOW_SECONDS,
        jwksCache: createInMemoryJwksCache(),
      });

      expect(decision.ok).toBe(false);
      if (!decision.ok) {
        expect(decision.status).toBe(403);
        expect(decision.code).toBe("DEV_EMAIL_NOT_ALLOWLISTED");
      }
    });

    it("enforces Fail-Closed cloudflare_access in NODE_ENV=production or hosted mode even when local_dev is requested", async () => {
      const prodEnvAttempt: Record<string, string> = {
        ...BASE_ENV,
        NODE_ENV: "production",
        CAREER_MEMORY_DEV_ACCESS_MODE: "local_dev",
      };
      expect(loadDevAccessConfig(prodEnvAttempt).mode).toBe("cloudflare_access");

      const prodReq = new Request("https://career-memory.site/dev/logs", {
        headers: { [LOCAL_DEV_EMAIL_HEADER]: "leaddev@example.com" },
      });
      const prodDecision = await verifyDeveloperRequest(prodReq, {
        env: prodEnvAttempt,
        nowSeconds: NOW_SECONDS,
        jwksCache: createInMemoryJwksCache(),
      });
      expect(prodDecision.ok).toBe(false);
      if (!prodDecision.ok) {
        expect(prodDecision.status).toBe(401);
        expect(prodDecision.code).toBe("DEV_ACCESS_TOKEN_MISSING");
      }

      const hostedEnvAttempt: Record<string, string> = {
        ...BASE_ENV,
        NODE_ENV: "development",
        NEXT_PUBLIC_API_MODE: "hosted",
        CAREER_MEMORY_DEV_ACCESS_MODE: "local_dev",
      };
      expect(loadDevAccessConfig(hostedEnvAttempt).mode).toBe("cloudflare_access");
    });

    it("allows local_dev mode only in non-production non-hosted environments when explicitly opted in", async () => {
      const devEnv: Record<string, string> = {
        NODE_ENV: "development",
        NEXT_PUBLIC_API_MODE: "mock",
        CAREER_MEMORY_DEV_ACCESS_MODE: "local_dev",
        CAREER_MEMORY_DEV_ALLOWED_EMAILS: "dev@local.test",
      };

      const okReq = new Request("http://localhost:3100/dev/logs", {
        headers: { [LOCAL_DEV_EMAIL_HEADER]: "dev@local.test" },
      });
      const okDecision = await verifyDeveloperRequest(okReq, {
        env: devEnv,
        nowSeconds: NOW_SECONDS,
      });
      expect(okDecision.ok).toBe(true);
      if (okDecision.ok) {
        expect(okDecision.identity.mode).toBe("local_dev");
        expect(okDecision.identity.email).toBe("dev@local.test");
      }

      const blockedReq = new Request("http://localhost:3100/dev/logs", {
        headers: { [LOCAL_DEV_EMAIL_HEADER]: "stranger@local.test" },
      });
      const blockedDecision = await verifyDeveloperRequest(blockedReq, {
        env: devEnv,
        nowSeconds: NOW_SECONDS,
      });
      expect(blockedDecision.ok).toBe(false);
      if (!blockedDecision.ok) {
        expect(blockedDecision.status).toBe(403);
        expect(blockedDecision.code).toBe("DEV_EMAIL_NOT_ALLOWLISTED");
      }
    });

    it("fails closed with 503 DEV_ACCESS_NOT_CONFIGURED when team domain or AUD is missing", async () => {
      const request = new Request("https://career-memory.site/dev/logs");
      const decision = await verifyDeveloperRequest(request, {
        env: { NODE_ENV: "production" },
        nowSeconds: NOW_SECONDS,
      });

      expect(decision.ok).toBe(false);
      if (!decision.ok) {
        expect(decision.status).toBe(503);
        expect(decision.code).toBe("DEV_ACCESS_NOT_CONFIGURED");
      }
    });

    it("handles JWKS key rotation by refreshing once on unknown kid and throttling repeated unknown kids", async () => {
      const cache = createInMemoryJwksCache();
      const fetchMock = createJwksFetchMock([
        { keys: [primaryKey.publicJwk] },
        { keys: [primaryKey.publicJwk, rotatedKey.publicJwk] },
      ]);

      // 1. Prime cache with key-v1
      const tokenV1 = signRs256Jwt({
        key: primaryKey,
        payload: buildValidPayload(),
      });
      const res1 = await verifyDeveloperRequest(
        new Request("https://career-memory.site/dev/logs", {
          headers: { [CF_ACCESS_JWT_HEADER]: tokenV1 },
        }),
        {
          env: BASE_ENV,
          fetchImpl: fetchMock,
          nowSeconds: NOW_SECONDS,
          jwksCache: cache,
        }
      );
      expect(res1.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 2. Token signed with rotated key-v2 triggers 1 forced JWKS refresh and succeeds
      const tokenV2 = signRs256Jwt({
        key: rotatedKey,
        payload: buildValidPayload(),
      });
      const res2 = await verifyDeveloperRequest(
        new Request("https://career-memory.site/dev/logs", {
          headers: { [CF_ACCESS_JWT_HEADER]: tokenV2 },
        }),
        {
          env: BASE_ENV,
          fetchImpl: fetchMock,
          nowSeconds: NOW_SECONDS + 5,
          jwksCache: cache,
        }
      );
      expect(res2.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 3. Repeated unknown kid inside cooldown does NOT trigger another JWKS fetch
      const unknownKey = generateEphemeralRsaKey("cf-key-unknown");
      const tokenUnknown = signRs256Jwt({
        key: unknownKey,
        payload: buildValidPayload(),
      });
      const res3 = await verifyDeveloperRequest(
        new Request("https://career-memory.site/dev/logs", {
          headers: { [CF_ACCESS_JWT_HEADER]: tokenUnknown },
        }),
        {
          env: BASE_ENV,
          fetchImpl: fetchMock,
          nowSeconds: NOW_SECONDS + 10,
          jwksCache: cache,
        }
      );
      expect(res3.ok).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("buildDevAccessDeniedResponse", () => {
    it("returns hardened JSON envelope for API routes and Korean HTML card for browser navigations", async () => {
      const decision = {
        ok: false as const,
        status: 403 as const,
        code: "DEV_EMAIL_NOT_ALLOWLISTED" as const,
        message: "Your authenticated email is not authorized for developer access.",
      };

      const apiReq = new Request("https://career-memory.site/api/dev/logs", {
        headers: { Accept: "text/html, application/json" },
      });
      const apiRes = buildDevAccessDeniedResponse(decision, apiReq, {
        requestId: "req_test_json_01",
      });
      expect(apiRes.status).toBe(403);
      expect(apiRes.headers.get("content-type")).toContain("application/json");
      expect(apiRes.headers.get("cache-control")).toBe("private, no-store");
      expect(apiRes.headers.get("cdn-cache-control")).toBe("no-store");
      expect(apiRes.headers.get("x-frame-options")).toBe("DENY");
      expect(apiRes.headers.get("x-content-type-options")).toBe("nosniff");
      const jsonBody = (await apiRes.json()) as {
        error: {
          code: string;
          message: string;
          retryable: boolean;
          request_id: string;
        };
      };
      expect(jsonBody.error).toEqual({
        code: "DEV_EMAIL_NOT_ALLOWLISTED",
        message: decision.message,
        retryable: false,
        request_id: "req_test_json_01",
      });

      const pageReq = new Request("https://career-memory.site/dev/logs", {
        headers: { Accept: "text/html,application/xhtml+xml" },
      });
      const pageRes = buildDevAccessDeniedResponse(decision, pageReq, {
        requestId: "req_test_html_01",
        teamDomain: "career-memory.cloudflareaccess.com",
      });
      expect(pageRes.status).toBe(403);
      expect(pageRes.headers.get("content-type")).toContain("text/html");
      expect(pageRes.headers.get("cache-control")).toBe("private, no-store");
      expect(pageRes.headers.get("x-frame-options")).toBe("DENY");
      const html = await pageRes.text();
      expect(html).toContain("사전 등록되지 않은 계정입니다");
      expect(html).toContain("req_test_html_01");
      expect(html).toContain("https://career-memory.cloudflareaccess.com");
    });
  });
});
