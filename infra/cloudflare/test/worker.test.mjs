import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, describe, it } from "node:test";
import worker, {
  isProtectedDevPath,
  resetEdgeJwksCache,
} from "../src/worker.mjs";
import {
  buildDesiredPlan,
  maskSecret,
} from "../scripts/configure-dev-access.mjs";

const originalFetch = globalThis.fetch;

function generateEphemeralRsaKey(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: "jwk" });
  return {
    kid,
    privateKey,
    publicJwk: {
      ...jwk,
      kid,
      alg: "RS256",
      use: "sig",
    },
  };
}

function toBase64Url(input) {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function signRs256Jwt({ key, payload, headerOverrides = {} }) {
  const header = {
    alg: "RS256",
    typ: "JWT",
    kid: key.kid,
    ...headerOverrides,
  };
  const headerB64 = toBase64Url(JSON.stringify(header));
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign(
    "rsa-sha256",
    Buffer.from(signingInput, "utf8"),
    key.privateKey
  );
  return `${signingInput}.${toBase64Url(sig)}`;
}

const rsaKey = generateEphemeralRsaKey("edge-key-v1");
const TEAM_DOMAIN = "career-memory.cloudflareaccess.com";
const TEAM_ISSUER = `https://${TEAM_DOMAIN}`;
const TEAM_CERTS_URL = `${TEAM_ISSUER}/cdn-cgi/access/certs`;
const DEV_AUD = "aud-edge-dev-console-001";

const BASE_ENV = {
  CANONICAL_HOST: "career-memory.site",
  CF_UPSTREAM_WEB_ORIGIN: "https://upstream-web.internal.example",
  CF_EDGE_AUTH_SECRET: "edge-subkey-secret-value-0123456789",
};

const ACCESS_ENV = {
  ...BASE_ENV,
  CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
  CF_ACCESS_AUD: DEV_AUD,
  CF_ACCESS_ALLOWED_EMAILS: "dev@example.com,ops@example.com",
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetEdgeJwksCache();
});

describe("Cloudflare Edge Worker (infra/cloudflare/src/worker.mjs)", () => {
  it("redirects HTTP -> HTTPS and www -> apex with 308 while preserving query parameters", async () => {
    const httpRes = await worker.fetch(
      new Request("http://career-memory.site/dev/logs?level=error"),
      ACCESS_ENV
    );
    assert.equal(httpRes.status, 308);
    assert.equal(
      httpRes.headers.get("location"),
      "https://career-memory.site/dev/logs?level=error"
    );

    const wwwRes = await worker.fetch(
      new Request("https://www.career-memory.site/event-review?tab=inbox"),
      ACCESS_ENV
    );
    assert.equal(wwwRes.status, 308);
    assert.equal(
      wwwRes.headers.get("location"),
      "https://career-memory.site/event-review?tab=inbox"
    );
  });

  it("hard-blocks /internal and /internal/* routes with 403 PUBLIC_WORKER_ROUTE_FORBIDDEN", async () => {
    for (const pathname of ["/internal", "/internal/worker/wake"]) {
      const res = await worker.fetch(
        new Request(`https://career-memory.site${pathname}`, { method: "POST" }),
        ACCESS_ENV
      );
      assert.equal(res.status, 403);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.headers.get("cdn-cache-control"), "no-store");
      const body = await res.json();
      assert.equal(body.error.code, "PUBLIC_WORKER_ROUTE_FORBIDDEN");
    }
  });

  it("matches protected dev paths accurately without false positives", () => {
    assert.equal(isProtectedDevPath("/dev"), true);
    assert.equal(isProtectedDevPath("/dev/logs"), true);
    assert.equal(isProtectedDevPath("/api/dev/logs"), true);
    assert.equal(isProtectedDevPath("/bff/v1/dev/logs"), true);
    assert.equal(isProtectedDevPath("/developer"), false);
    assert.equal(isProtectedDevPath("/api/developer"), false);
    assert.equal(isProtectedDevPath("/bff/v1/events"), false);
  });

  it("strips spoofed X-CM-Edge-Auth and X-CM-Verified-Dev-Email on standard routes and signs fresh HMAC", async () => {
    let capturedHeaders = null;
    globalThis.fetch = async (_url, init) => {
      capturedHeaders = new Headers(init.headers);
      const upstreamHeaders = new Headers({ Location: "/event-review" });
      upstreamHeaders.append(
        "Set-Cookie",
        "__Host-cm_pkce=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"
      );
      upstreamHeaders.append(
        "Set-Cookie",
        "__Host-cm_session=enc; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax"
      );
      return new Response(null, { status: 302, headers: upstreamHeaders });
    };

    const res = await worker.fetch(
      new Request("https://career-memory.site/auth/callback?code=ok", {
        headers: {
          "X-CM-Edge-Auth": "t=1,sig=" + "a".repeat(64),
          "X-CM-Verified-Dev-Email": "spoofed@attacker.test",
          "CF-Connecting-IP": "198.51.100.7",
        },
      }),
      ACCESS_ENV
    );

    assert.equal(res.status, 302);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("cdn-cache-control"), "no-store");
    assert.equal(res.headers.getSetCookie().length, 2);

    assert.ok(capturedHeaders);
    assert.equal(capturedHeaders.get("x-cm-verified-dev-email"), null);
    assert.match(
      capturedHeaders.get("x-cm-edge-auth") || "",
      /^t=\d+,sig=[0-9a-f]{64}$/
    );
    assert.notEqual(
      capturedHeaders.get("x-cm-edge-auth"),
      "t=1,sig=" + "a".repeat(64)
    );
  });

  it("allows valid RS256 Cloudflare Access JWT on /dev/logs, replaces spoofed email header, preserves assertion, and enforces no-store", async () => {
    const now = Math.floor(Date.now() / 1000);
    const validToken = signRs256Jwt({
      key: rsaKey,
      payload: {
        iss: TEAM_ISSUER,
        aud: [DEV_AUD],
        sub: "cf-user-123",
        email: "Dev@Example.com",
        iat: now - 30,
        nbf: now - 30,
        exp: now + 600,
      },
    });

    let capturedUpstreamHeaders = null;
    let jwksCalls = 0;

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === TEAM_CERTS_URL) {
        jwksCalls += 1;
        return new Response(JSON.stringify({ keys: [rsaKey.publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      capturedUpstreamHeaders = new Headers(init.headers);
      return new Response("<html>dev logs</html>", {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    };

    const res = await worker.fetch(
      new Request("https://career-memory.site/dev/logs", {
        headers: {
          Accept: "text/html",
          "Cf-Access-Jwt-Assertion": validToken,
          "X-CM-Verified-Dev-Email": "admin@evil.test",
        },
      }),
      ACCESS_ENV
    );

    assert.equal(res.status, 200);
    assert.equal(jwksCalls, 1);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("cdn-cache-control"), "no-store");

    assert.ok(capturedUpstreamHeaders);
    assert.equal(
      capturedUpstreamHeaders.get("x-cm-verified-dev-email"),
      "dev@example.com"
    );
    assert.equal(
      capturedUpstreamHeaders.get("cf-access-jwt-assertion"),
      validToken
    );
    assert.match(
      capturedUpstreamHeaders.get("x-cm-edge-auth") || "",
      /^t=\d+,sig=[0-9a-f]{64}$/
    );
  });

  it("redirects unauthenticated HTML /dev/logs requests to Cloudflare Access login and blocks API requests with 403 JSON", async () => {
    let upstreamCalled = false;
    globalThis.fetch = async () => {
      upstreamCalled = true;
      return new Response("unexpected", { status: 200 });
    };

    const htmlRes = await worker.fetch(
      new Request("https://career-memory.site/dev/logs?tail=50", {
        headers: { Accept: "text/html,application/xhtml+xml" },
      }),
      ACCESS_ENV
    );
    assert.equal(htmlRes.status, 302);
    assert.equal(
      htmlRes.headers.get("location"),
      `https://${TEAM_DOMAIN}/cdn-cgi/access/login/career-memory.site?redirect_url=%2Fdev%2Flogs%3Ftail%3D50`
    );
    assert.equal(htmlRes.headers.get("cache-control"), "private, no-store");
    assert.equal(htmlRes.headers.get("cdn-cache-control"), "no-store");

    const apiRes = await worker.fetch(
      new Request("https://career-memory.site/api/dev/logs", {
        headers: { Accept: "application/json" },
      }),
      ACCESS_ENV
    );
    assert.equal(apiRes.status, 403);
    assert.equal(apiRes.headers.get("cache-control"), "private, no-store");
    const apiBody = await apiRes.json();
    assert.equal(apiBody.error.code, "DEV_ACCESS_EMAIL_AUTH_REQUIRED");
    assert.equal(upstreamCalled, false);
  });

  it("blocks expired JWTs and non-allowlisted emails on /dev/logs with 403 no-store without redirect loops", async () => {
    const now = Math.floor(Date.now() / 1000);
    globalThis.fetch = async (input) => {
      if (String(input) === TEAM_CERTS_URL) {
        return new Response(JSON.stringify({ keys: [rsaKey.publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error("Upstream must not be called for unauthorized dev requests");
    };

    const expiredToken = signRs256Jwt({
      key: rsaKey,
      payload: {
        iss: TEAM_ISSUER,
        aud: [DEV_AUD],
        sub: "cf-user-123",
        email: "dev@example.com",
        iat: now - 3600,
        exp: now - 120,
      },
    });
    const expiredRes = await worker.fetch(
      new Request("https://career-memory.site/dev/logs", {
        headers: {
          Accept: "text/html",
          "Cf-Access-Jwt-Assertion": expiredToken,
        },
      }),
      ACCESS_ENV
    );
    assert.equal(expiredRes.status, 403);
    assert.equal(expiredRes.headers.get("cache-control"), "private, no-store");
    const expiredBody = await expiredRes.json();
    assert.equal(expiredBody.error.code, "DEV_ACCESS_EMAIL_AUTH_REQUIRED");

    const outsiderToken = signRs256Jwt({
      key: rsaKey,
      payload: {
        iss: TEAM_ISSUER,
        aud: [DEV_AUD],
        sub: "cf-user-999",
        email: "outsider@example.com",
        iat: now - 30,
        exp: now + 600,
      },
    });
    const outsiderRes = await worker.fetch(
      new Request("https://career-memory.site/bff/v1/dev/logs", {
        headers: { "Cf-Access-Jwt-Assertion": outsiderToken },
      }),
      ACCESS_ENV
    );
    assert.equal(outsiderRes.status, 403);
    const outsiderBody = await outsiderRes.json();
    assert.equal(outsiderBody.error.code, "DEV_EMAIL_NOT_ALLOWLISTED");
  });

  it("fails closed with 503 DEV_ACCESS_NOT_CONFIGURED when only partial Access vars are provided", async () => {
    const res = await worker.fetch(
      new Request("https://career-memory.site/dev/logs"),
      {
        ...BASE_ENV,
        CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      }
    );
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, "DEV_ACCESS_NOT_CONFIGURED");
  });
});

describe("Cloudflare Zero Trust Access CLI (configure-dev-access.mjs)", () => {
  it("builds a complete declarative One-Time Pin plan and masks secrets safely", () => {
    const plan = buildDesiredPlan({
      CF_ACCESS_ALLOWED_EMAILS: "Ops@Example.com, dev@example.com, dev@example.com",
      CF_ACCESS_TEAM_DOMAIN: "career-memory",
    });

    assert.equal(plan.team.teamDomain, "career-memory.cloudflareaccess.com");
    assert.deepEqual(plan.allowedEmails, ["dev@example.com", "ops@example.com"]);
    assert.equal(plan.identityProvider.type, "onetimepin");
    assert.deepEqual(
      plan.applications.map((a) => a.domain),
      [
        "career-memory.site/dev",
        "career-memory.site/api/dev",
        "career-memory.site/bff/v1/dev",
      ]
    );

    assert.equal(maskSecret(""), "<not-set>");
    assert.equal(maskSecret("cf_secret_token_abcd1234"), "************1234");
  });
});
