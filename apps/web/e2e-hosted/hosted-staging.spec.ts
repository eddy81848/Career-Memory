import crypto from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";

const CANDIDATE_EDGE_SUBKEY = (process.env.CM_EDGE_AUTH_SUBKEY || "").trim();

function buildCandidateEdgeHeaders(
  baseURL: string | undefined,
  method: string,
  pathOrUrl: string,
  extra?: Record<string, string>
): Record<string, string> | undefined {
  if (!CANDIDATE_EDGE_SUBKEY || !baseURL) return extra;
  const parsedBase = new URL(baseURL);
  if (!parsedBase.hostname.toLowerCase().endsWith(".run.app")) {
    return extra;
  }
  const resolved = new URL(pathOrUrl, parsedBase);
  if (resolved.hostname.toLowerCase() !== parsedBase.hostname.toLowerCase()) {
    return extra;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const msg = `${nowSec}.${method.toUpperCase()}.${resolved.pathname}`;
  const sig = crypto
    .createHmac("sha256", CANDIDATE_EDGE_SUBKEY)
    .update(msg)
    .digest("hex");
  return {
    ...(extra ?? {}),
    "X-CM-Edge-Auth": `t=${nowSec},sig=${sig}`,
  };
}

function wrapRequestForCandidate(
  request: APIRequestContext,
  baseURL: string | undefined
) {
  return {
    get: (pathOrUrl: string, opts?: Parameters<APIRequestContext["get"]>[1]) =>
      request.get(pathOrUrl, {
        ...(opts ?? {}),
        headers: buildCandidateEdgeHeaders(
          baseURL,
          "GET",
          pathOrUrl,
          opts?.headers as Record<string, string> | undefined
        ),
      }),
    post: (
      pathOrUrl: string,
      opts?: Parameters<APIRequestContext["post"]>[1]
    ) =>
      request.post(pathOrUrl, {
        ...(opts ?? {}),
        headers: buildCandidateEdgeHeaders(
          baseURL,
          "POST",
          pathOrUrl,
          opts?.headers as Record<string, string> | undefined
        ),
      }),
  };
}

/**
 * LIVE DEPLOYED SERVER HOSTED BROWSER & BFF SECURITY E2E SUITE.
 *
 * Runs real headless Chromium + live HTTP probes against `https://career-memory.site`
 * (through Cloudflare Edge -> Cloud Run `cm-web`) as well as pre-promotion candidate revisions.
 */
test.describe("Hosted Cloud Run cm-web Live Browser & BFF Security E2E", () => {
  test.beforeEach(async ({ page, baseURL }) => {
    if (!CANDIDATE_EDGE_SUBKEY || !baseURL) return;
    const host = new URL(baseURL).hostname.toLowerCase();
    if (!host.endsWith(".run.app")) return;
    await page.route("**/*", async (route) => {
      const req = route.request();
      const hdrs = buildCandidateEdgeHeaders(
        baseURL,
        req.method(),
        req.url(),
        req.headers()
      );
      await route.continue({ headers: hdrs });
    });
  });
  for (const routePath of ["/", "/event-review", "/claim-review", "/search"]) {
    test(`renders ${routePath} in hosted mode with Next.js hydration, PKCE gate, zero runtime/console errors, and zero Web Storage tokens`, async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      const appConsoleErrors: string[] = [];
      const brokenAppAssetUrls: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("response", (res) => {
        const url = res.url();
        if (res.status() >= 500) {
          brokenAppAssetUrls.push(`${res.status()} ${url}`);
        } else if (
          res.status() >= 400 &&
          !url.endsWith("/favicon.ico") &&
          url.includes("/_next/")
        ) {
          brokenAppAssetUrls.push(`${res.status()} ${url}`);
        }
      });
      page.on("console", (msg) => {
        if (msg.type() !== "error") return;
        const locUrl = msg.location()?.url ?? "";
        const text = msg.text();
        if (
          locUrl.endsWith("/favicon.ico") ||
          (text.includes("status of 404") && !locUrl.includes("/_next/"))
        ) {
          return;
        }
        appConsoleErrors.push(text);
      });

      const response = await page.goto(routePath, { waitUntil: "networkidle" });
      expect(response).not.toBeNull();
      expect(response!.status()).toBe(200);

      await expect(page.getByTestId("hosted-auth-gate")).toBeVisible();
      const loginLink = page.getByTestId("hosted-login-link");
      await expect(loginLink).toBeVisible();
      await expect(loginLink).toHaveAttribute(
        "href",
        `/auth/login?next=${encodeURIComponent(routePath)}`
      );

      const hydratedAndZeroStorage = await page.evaluate(() => ({
        nextHydrated:
          document.querySelectorAll("script[src*='/_next/static/']").length > 0,
        storageKeys: window.localStorage.length + window.sessionStorage.length,
      }));
      expect(hydratedAndZeroStorage.nextHydrated).toBe(true);
      expect(hydratedAndZeroStorage.storageKeys).toBe(0);
      expect(brokenAppAssetUrls).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(appConsoleErrors).toEqual([]);
    });
  }

  test("returns clean 404 on unknown route /non-existent-route-check without 500 crash", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const response = await page.goto("/non-existent-route-check", {
      waitUntil: "domcontentloaded",
    });
    expect(response).not.toBeNull();
    expect(response!.status()).toBe(404);
    expect(pageErrors).toEqual([]);
  });

  test("verifies live PKCE S256 OAuth redirect chain through live Supabase Auth toward GitHub OAuth", async ({
    request: rawRequest,
    baseURL,
  }) => {
    const request = wrapRequestForCandidate(rawRequest, baseURL);
    const healthRes = await request.get("/api/health");
    expect(healthRes.status()).toBe(200);
    expect(healthRes.headers()["cache-control"] ?? "").toContain("no-store");

    const sessionRes = await request.get("/auth/session");
    expect(sessionRes.status()).toBe(200);
    expect(sessionRes.headers()["cache-control"] ?? "").toContain("private");
    expect(sessionRes.headers()["cache-control"] ?? "").toContain("no-store");
    const sessionBody = await sessionRes.json();
    expect(sessionBody.authenticated).toBe(false);

    const pkceRes = await request.get("/auth/login?next=/claim-review", {
      maxRedirects: 0,
    });
    expect([302, 303, 307]).toContain(pkceRes.status());
    const authorizeLocation = pkceRes.headers()["location"] ?? "";
    expect(authorizeLocation).toContain("/auth/v1/authorize");

    const parsedAuthUrl = new URL(authorizeLocation);
    expect(parsedAuthUrl.searchParams.get("provider")).toBe("github");
    expect(parsedAuthUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(
      (parsedAuthUrl.searchParams.get("code_challenge_method") ?? "").toUpperCase()
    ).toBe("S256");
    const redirectToRaw = parsedAuthUrl.searchParams.get("redirect_to") ?? "";
    const parsedRedirectTo = new URL(redirectToRaw);
    expect(parsedRedirectTo.pathname).toBe("/auth/callback");
    const embeddedState = parsedRedirectTo.searchParams.get("state") ?? "";
    expect(embeddedState.length).toBeGreaterThanOrEqual(24);

    const setCookieLower = (pkceRes.headers()["set-cookie"] ?? "").toLowerCase();
    expect(setCookieLower).toContain("__host-cm_pkce=");
    expect(setCookieLower).toContain("httponly");
    expect(setCookieLower).toContain("secure");

    // Follow Location to live Supabase Auth:
    // - 302/303 -> GitHub OAuth authorize when GitHub provider is enabled in Supabase
    // - 400 validation_failed ("provider is not enabled") -> live GoTrue reached cleanly before operator OAuth toggle
    const supaRes = await request.get(authorizeLocation, { maxRedirects: 0 });
    expect(supaRes.status()).toBeLessThan(500);
    if ([302, 303].includes(supaRes.status())) {
      const githubLocation = supaRes.headers()["location"] ?? "";
      expect(githubLocation).toContain("github.com/login/oauth/authorize");
      expect(decodeURIComponent(githubLocation)).toContain(
        `state=${embeddedState}`
      );
    } else {
      expect(supaRes.status()).toBe(400);
      const supaBody = await supaRes.json();
      expect(String(supaBody?.msg ?? "")).toContain("provider is not enabled");
    }

    for (const badNext of [
      "//evil.example",
      "https://evil.example/phish",
      "/auth/login",
    ]) {
      const openRedirRes = await request.get(
        `/auth/login?next=${encodeURIComponent(badNext)}`,
        { maxRedirects: 0 }
      );
      expect(openRedirRes.status()).toBe(400);
    }
  });

  test("enforces fail-closed /auth/callback PKCE state guards and /auth/logout CSRF & cookie clearing", async ({
    request: rawRequest,
    baseURL,
  }) => {
    const request = wrapRequestForCandidate(rawRequest, baseURL);
    // 1. /auth/callback with missing state cookie -> 400 PKCE_STATE_MISMATCH, 0 session cookie minted
    const missingCookieCb = await request.get(
      "/auth/callback?code=synthetic_code&state=missing_cookie_state",
      { maxRedirects: 0 }
    );
    expect(missingCookieCb.status()).toBe(400);
    expect(missingCookieCb.headers()["cache-control"] ?? "").toContain(
      "no-store"
    );
    const missingCbBody = await missingCookieCb.json();
    expect(missingCbBody?.error?.code).toBe("PKCE_STATE_MISMATCH");
    const missingCbSetCookie = missingCookieCb.headers()["set-cookie"] ?? "";
    expect(missingCbSetCookie).not.toMatch(/__Host-cm_session=[^;]+/);

    // 2. Obtain a real encrypted __Host-cm_pkce cookie, then send mismatched state -> 400, 0 session cookie
    const loginRes = await request.get("/auth/login?next=/event-review", {
      maxRedirects: 0,
    });
    const loginSetCookie = loginRes.headers()["set-cookie"] ?? "";
    const pkceCookiePair = loginSetCookie.split(";")[0]?.trim() ?? "";
    expect(pkceCookiePair.startsWith("__Host-cm_pkce=")).toBe(true);

    const redirectToParam =
      new URL(loginRes.headers()["location"] ?? "").searchParams.get(
        "redirect_to"
      ) ?? "";
    const configuredPublicOrigin = new URL(redirectToParam).origin;

    const mismatchCb = await request.get(
      "/auth/callback?code=synthetic_code&state=forged_mismatched_state",
      {
        maxRedirects: 0,
        headers: {
          Cookie: pkceCookiePair,
        },
      }
    );
    expect(mismatchCb.status()).toBe(400);
    const mismatchBody = await mismatchCb.json();
    expect(mismatchBody?.error?.code).toBe("PKCE_STATE_MISMATCH");
    const mismatchSetCookie = mismatchCb.headers()["set-cookie"] ?? "";
    expect(mismatchSetCookie.toLowerCase()).toContain("max-age=0");
    expect(mismatchSetCookie).not.toMatch(/__Host-cm_session=[^;]+/);

    // 3. /auth/logout cross-origin -> 403, missing CSRF -> 403, valid same-origin + CSRF probe -> 200 clear cookie
    const evilLogout = await request.post("/auth/logout", {
      headers: {
        Origin: "https://evil.example",
        "X-CSRF-Token": "probe-csrf",
      },
    });
    expect(evilLogout.status()).toBe(403);

    const noCsrfLogout = await request.post("/auth/logout", {
      headers: {
        Origin: configuredPublicOrigin,
      },
    });
    expect(noCsrfLogout.status()).toBe(403);

    const cleanLogout = await request.post("/auth/logout", {
      headers: {
        Origin: configuredPublicOrigin,
        "X-CSRF-Token": "probe-csrf-token",
      },
    });
    expect(cleanLogout.status()).toBe(200);
    const cleanLogoutBody = await cleanLogout.json();
    expect(cleanLogoutBody.authenticated).toBe(false);
    const logoutSetCookie = (
      cleanLogout.headers()["set-cookie"] ?? ""
    ).toLowerCase();
    expect(logoutSetCookie).toContain("__host-cm_session=");
    expect(logoutSetCookie).toContain("max-age=0");
  });

  test("enforces BFF proxy 401 no-store without cookie, 401 clean rejection on forged AES-256-GCM cookie, and 403 cross-origin CSRF block", async ({
    request: rawRequest,
    baseURL,
  }) => {
    const request = wrapRequestForCandidate(rawRequest, baseURL);
    const bffReadRoutes = [
      "/bff/v1/session",
      "/bff/v1/work-events",
      "/bff/v1/claims",
      "/bff/v1/search?q=architecture",
    ];

    const forgedAesGcmCookie =
      "__Host-cm_session=v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBAA.CCCCCCCCCCCCCCCC";

    for (const bffRoute of bffReadRoutes) {
      // (a) No cookie -> 401 + Cache-Control: private, no-store
      const unauthRes = await request.get(bffRoute);
      expect(unauthRes.status()).toBe(401);
      const cc = unauthRes.headers()["cache-control"] ?? "";
      expect(cc).toContain("private");
      expect(cc).toContain("no-store");

      // (b) Forged/tampered __Host-cm_session AES-256-GCM cookie -> 401 (zero 500!) + clear cookie
      const forgedRes = await request.get(bffRoute, {
        headers: {
          Cookie: forgedAesGcmCookie,
        },
      });
      expect(forgedRes.status()).toBe(401);
      const forgedSetCookie = (
        forgedRes.headers()["set-cookie"] ?? ""
      ).toLowerCase();
      expect(forgedSetCookie).toContain("__host-cm_session=");
      expect(forgedSetCookie).toContain("max-age=0");
    }

    // Forged cookie on /auth/session also degrades cleanly to authenticated=false (200, zero 500) + clears cookie
    const forgedAuthSession = await request.get("/auth/session", {
      headers: {
        Cookie: forgedAesGcmCookie,
      },
    });
    expect(forgedAuthSession.status()).toBe(200);
    const forgedSessionBody = await forgedAuthSession.json();
    expect(forgedSessionBody.authenticated).toBe(false);
    expect(
      (forgedAuthSession.headers()["set-cookie"] ?? "").toLowerCase()
    ).toContain("max-age=0");

    // (c) Cross-origin mutating POST /bff/v1/sync-runs -> 403
    const csrfRes = await request.post("/bff/v1/sync-runs", {
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      data: {},
    });
    expect(csrfRes.status()).toBe(403);
  });

  test("enforces fail-closed Cloudflare Access protection on /dev/logs and /bff/v1/dev/jobs without 200/500 or data leakage", async ({
    request: rawRequest,
    baseURL,
  }) => {
    const request = wrapRequestForCandidate(rawRequest, baseURL);

    // 1. Unauthenticated GET /dev/logs -> 302/303 (Cloudflare Access redirect) or 401/403/503 (Fail-Closed origin guard)
    const devPageRes = await request.get("/dev/logs", {
      maxRedirects: 0,
      headers: {
        Accept: "text/html",
      },
    });
    expect([302, 303, 401, 403, 503]).toContain(devPageRes.status());
    if ([401, 403, 503].includes(devPageRes.status())) {
      expect(devPageRes.headers()["cache-control"] ?? "").toContain("no-store");
    }
    const devPageBody = await devPageRes.text();
    expect(devPageBody).not.toContain("dev-logs-waterfall");
    expect(devPageBody).not.toContain("INITIAL_BACKFILL_SYNC");
    expect(devPageBody).not.toContain("PIPELINE_TELEMETRY_SPAN");

    // 2. Unauthenticated GET /bff/v1/dev/jobs -> 302/303 (Cloudflare Access redirect) or 401/403/503 (Fail-Closed JSON)
    const devApiRes = await request.get("/bff/v1/dev/jobs", {
      maxRedirects: 0,
      headers: {
        Accept: "application/json",
      },
    });
    expect([302, 303, 401, 403, 503]).toContain(devApiRes.status());
    if ([401, 403, 503].includes(devApiRes.status())) {
      expect(devApiRes.headers()["cache-control"] ?? "").toContain("no-store");
      const devApiBody = (await devApiRes.json()) as {
        error?: { code?: string };
        items?: unknown;
      };
      expect(devApiBody.items).toBeUndefined();
      expect(devApiBody.error?.code).toBeTruthy();
    }
  });
});
