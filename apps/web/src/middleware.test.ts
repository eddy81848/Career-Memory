// @vitest-environment node
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { handleMiddlewareRequest, shouldEnforceDevAccess } from "@/middleware";
import {
  EDGE_AUTH_HEADER,
  deriveEdgeAuthSubkey,
  signEdgeAuthHeader,
} from "@/server/bff/edge-auth";
import {
  CF_ACCESS_JWT_HEADER,
  VERIFIED_DEV_EMAIL_HEADER,
  createInMemoryJwksCache,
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
}): string {
  const headerB64 = toBase64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: params.key.kid })
  );
  const payloadB64 = toBase64Url(JSON.stringify(params.payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = crypto.sign(
    "rsa-sha256",
    Buffer.from(signingInput, "utf8"),
    params.key.privateKey
  );
  return `${signingInput}.${toBase64Url(signature)}`;
}

const NOW_SECONDS = 1_760_000_000;
const TEAM_NAME = "career-memory";
const TEAM_ISSUER = `https://${TEAM_NAME}.cloudflareaccess.com`;
const TEAM_CERTS_URL = `${TEAM_ISSUER}/cdn-cgi/access/certs`;
const VALID_AUD = "aud-tag-career-memory-middleware-01";
const MASTER_ORIGIN_SECRET = "middleware-edge-auth-test-master-secret-0123456789";

const rsaKey = generateEphemeralRsaKey("mw-cf-key-v1");

function createJwksFetchMock(): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>(async (input) => {
    expect(String(input)).toBe(TEAM_CERTS_URL);
    return new Response(JSON.stringify({ keys: [rsaKey.publicJwk] }), {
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
    sub: "cf-mw-user-01",
    email: "LeadDev@Example.com",
    iat: NOW_SECONDS - 60,
    nbf: NOW_SECONDS - 60,
    exp: NOW_SECONDS + 3600,
    ...overrides,
  };
}

const HOSTED_ENV: Record<string, string> = {
  NODE_ENV: "production",
  NEXT_PUBLIC_API_MODE: "hosted",
  CAREER_MEMORY_CF_ACCESS_TEAM_DOMAIN: TEAM_NAME,
  CAREER_MEMORY_CF_ACCESS_AUD: VALID_AUD,
  CAREER_MEMORY_DEV_ALLOWED_EMAILS: "leaddev@example.com, ops@example.com",
};

describe("Next.js middleware (Edge Auth + Cloudflare Access /dev* guard)", () => {
  it("evaluates shouldEnforceDevAccess strictly for hosted, edge-auth, or explicit cloudflare_access modes", () => {
    expect(shouldEnforceDevAccess({ NEXT_PUBLIC_API_MODE: "hosted" })).toBe(
      true
    );
    expect(
      shouldEnforceDevAccess({ CAREER_MEMORY_REQUIRE_EDGE_AUTH: "true" })
    ).toBe(true);
    expect(
      shouldEnforceDevAccess({
        CAREER_MEMORY_DEV_ACCESS_MODE: "cloudflare_access",
      })
    ).toBe(true);
    expect(
      shouldEnforceDevAccess({
        NODE_ENV: "production",
        NEXT_PUBLIC_API_MODE: "mock",
      })
    ).toBe(false);
    expect(shouldEnforceDevAccess({ NODE_ENV: "development" })).toBe(false);
  });

  it("allows valid RS256 Cloudflare Access JWT on /dev/logs, strips forged email header, and forwards verified email", async () => {
    const token = signRs256Jwt({
      key: rsaKey,
      payload: buildValidPayload({ email: "LeadDev@Example.com" }),
    });
    const fetchMock = createJwksFetchMock();

    const request = new NextRequest("https://career-memory.site/dev/logs", {
      headers: {
        Accept: "text/html",
        [CF_ACCESS_JWT_HEADER]: token,
        [VERIFIED_DEV_EMAIL_HEADER]: "forged-admin@evil.example",
      },
    });

    const response = await handleMiddlewareRequest(request, {
      env: HOSTED_ENV,
      fetchImpl: fetchMock,
      nowSeconds: NOW_SECONDS,
      jwksCache: createInMemoryJwksCache(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(
      response.headers.get(
        `x-middleware-request-${VERIFIED_DEV_EMAIL_HEADER.toLowerCase()}`
      )
    ).toBe("leaddev@example.com");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("blocks /dev/logs without Cloudflare Access token with 401 HTML and private no-store headers", async () => {
    const request = new NextRequest("https://career-memory.site/dev/logs", {
      headers: { Accept: "text/html" },
    });

    const response = await handleMiddlewareRequest(request, {
      env: HOSTED_ENV,
      fetchImpl: createJwksFetchMock(),
      nowSeconds: NOW_SECONDS,
      jwksCache: createInMemoryJwksCache(),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("cdn-cache-control")).toBe("no-store");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const html = await response.text();
    expect(html).toContain("DEV_ACCESS_TOKEN_MISSING");
  });

  it("blocks /bff/v1/dev/jobs with non-allowlisted email using 403 JSON fail-closed response", async () => {
    const token = signRs256Jwt({
      key: rsaKey,
      payload: buildValidPayload({ email: "outsider@example.com" }),
    });
    const request = new NextRequest(
      "https://career-memory.site/bff/v1/dev/jobs",
      {
        headers: {
          Accept: "application/json",
          [CF_ACCESS_JWT_HEADER]: token,
        },
      }
    );

    const response = await handleMiddlewareRequest(request, {
      env: HOSTED_ENV,
      fetchImpl: createJwksFetchMock(),
      nowSeconds: NOW_SECONDS,
      jwksCache: createInMemoryJwksCache(),
    });

    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = (await response.json()) as {
      error: { code: string; retryable: boolean };
    };
    expect(body.error.code).toBe("DEV_EMAIL_NOT_ALLOWLISTED");
    expect(body.error.retryable).toBe(false);
  });

  it("fails closed with 503 DEV_ACCESS_NOT_CONFIGURED when hosted mode lacks Cloudflare Access env vars", async () => {
    const request = new NextRequest("https://career-memory.site/dev/logs", {
      headers: { Accept: "application/json" },
    });

    const response = await handleMiddlewareRequest(request, {
      env: {
        NODE_ENV: "production",
        NEXT_PUBLIC_API_MODE: "hosted",
      },
      nowSeconds: NOW_SECONDS,
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("DEV_ACCESS_NOT_CONFIGURED");
  });

  it("chains Edge Origin HMAC verification before Cloudflare Access check on /dev/logs", async () => {
    const edgeAndHostedEnv: Record<string, string> = {
      ...HOSTED_ENV,
      CAREER_MEMORY_REQUIRE_EDGE_AUTH: "true",
      CAREER_MEMORY_ORIGIN_HMAC_SECRET: MASTER_ORIGIN_SECRET,
    };

    // 1. Missing edge header -> 403 EDGE_ORIGIN_AUTH_REQUIRED
    const noEdgeReq = new NextRequest("https://career-memory.site/dev/logs", {
      headers: { Accept: "application/json" },
    });
    const noEdgeRes = await handleMiddlewareRequest(noEdgeReq, {
      env: edgeAndHostedEnv,
      nowSeconds: NOW_SECONDS,
    });
    expect(noEdgeRes.status).toBe(403);
    const noEdgeBody = (await noEdgeRes.json()) as { error: { code: string } };
    expect(noEdgeBody.error.code).toBe("EDGE_ORIGIN_AUTH_REQUIRED");

    // 2. Valid edge header + missing CF Access -> 401 DEV_ACCESS_TOKEN_MISSING
    const subkey = await deriveEdgeAuthSubkey(MASTER_ORIGIN_SECRET);
    const edgeHeader = await signEdgeAuthHeader(
      subkey,
      "GET",
      "/dev/logs",
      NOW_SECONDS
    );
    const missingCfReq = new NextRequest(
      "https://career-memory.site/dev/logs",
      {
        headers: {
          Accept: "application/json",
          [EDGE_AUTH_HEADER]: edgeHeader,
        },
      }
    );
    const missingCfRes = await handleMiddlewareRequest(missingCfReq, {
      env: edgeAndHostedEnv,
      nowSeconds: NOW_SECONDS,
    });
    expect(missingCfRes.status).toBe(401);
    const missingCfBody = (await missingCfRes.json()) as {
      error: { code: string };
    };
    expect(missingCfBody.error.code).toBe("DEV_ACCESS_TOKEN_MISSING");

    // 3. Valid edge header + valid CF Access -> 200 next with verified email
    const token = signRs256Jwt({
      key: rsaKey,
      payload: buildValidPayload({ email: "ops@example.com" }),
    });
    const fullValidReq = new NextRequest(
      "https://career-memory.site/dev/logs",
      {
        headers: {
          Accept: "text/html",
          [EDGE_AUTH_HEADER]: edgeHeader,
          [CF_ACCESS_JWT_HEADER]: token,
        },
      }
    );
    const fullValidRes = await handleMiddlewareRequest(fullValidReq, {
      env: edgeAndHostedEnv,
      fetchImpl: createJwksFetchMock(),
      nowSeconds: NOW_SECONDS,
      jwksCache: createInMemoryJwksCache(),
    });
    expect(fullValidRes.status).toBe(200);
    expect(fullValidRes.headers.get("x-middleware-next")).toBe("1");
    expect(
      fullValidRes.headers.get(
        `x-middleware-request-${VERIFIED_DEV_EMAIL_HEADER.toLowerCase()}`
      )
    ).toBe("ops@example.com");
  });

  it("leaves general user routes (/, /event-review, /claim-review, /search) completely unaffected", async () => {
    const fetchMock = vi.fn<typeof fetch>();

    for (const pathname of ["/", "/event-review", "/claim-review", "/search"]) {
      const request = new NextRequest(`https://career-memory.site${pathname}`, {
        headers: { Accept: "text/html" },
      });
      const response = await handleMiddlewareRequest(request, {
        env: HOSTED_ENV,
        fetchImpl: fetchMock,
        nowSeconds: NOW_SECONDS,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-middleware-next")).toBe("1");
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows local mock prototype builds on /dev/logs while still stripping spoofed verified-email headers", async () => {
    const request = new NextRequest("http://127.0.0.1:3105/dev/logs", {
      headers: {
        Accept: "text/html",
        [VERIFIED_DEV_EMAIL_HEADER]: "spoofed@evil.example",
      },
    });

    const response = await handleMiddlewareRequest(request, {
      env: {
        NODE_ENV: "production",
        NEXT_PUBLIC_API_MODE: "mock",
      },
      nowSeconds: NOW_SECONDS,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(
      response.headers.get(
        `x-middleware-request-${VERIFIED_DEV_EMAIL_HEADER.toLowerCase()}`
      )
    ).toBeNull();
  });
});
