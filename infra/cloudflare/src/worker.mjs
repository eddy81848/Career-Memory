/**
 * Cloudflare Edge Reverse-Proxy, Origin-Lock Guard & Developer Access Verifier (`https://career-memory.site`).
 *
 * Enforces OD-013 / T-507 / INF-07 invariants at ₩0 Free-Tier cost:
 * 1. Canonicalizes HTTP -> HTTPS and `www.career-memory.site` -> `https://career-memory.site` (308).
 * 2. Hard-blocks `/internal/*` routes at the Cloudflare edge (403).
 * 3. Protects developer routes (`/dev*`, `/api/dev*`, `/bff/v1/dev*`) with defense-in-depth
 *    Cloudflare Zero Trust Access RS256 JWKS verification (when `CF_ACCESS_TEAM_DOMAIN` &
 *    `CF_ACCESS_AUD` are configured), strips spoofed `X-CM-Verified-Dev-Email` headers on all
 *    routes, preserves `Cf-Access-Jwt-Assertion` for independent upstream verification in `cm-web`,
 *    and enforces `Cache-Control: private, no-store` / `CDN-Cache-Control: no-store`.
 * 4. Reads `CF_UPSTREAM_WEB_ORIGIN` and `CF_EDGE_AUTH_SECRET` strictly from Cloudflare Encrypted
 *    Secrets (zero Cloud Run origin URLs or secrets in Git), strips any spoofed incoming
 *    `X-CM-Edge-Auth` header, and attaches a timestamped HMAC-SHA256 `X-CM-Edge-Auth` signature
 *    so direct internet requests to `cm-web` fail closed with `403`.
 * 5. Preserves multi-value `Set-Cookie` headers and enforces `Cache-Control: private, no-store`
 *    (`cf-cache-status: DYNAMIC`) on all auth, BFF, and developer routes.
 */

const BLOCKED_EDGE_PREFIX = "/internal/";
const EDGE_AUTH_HEADER = "X-CM-Edge-Auth";
const CF_ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
const CF_ACCESS_COOKIE_NAME = "CF_Authorization";
const VERIFIED_DEV_EMAIL_HEADER = "X-CM-Verified-Dev-Email";

const PROTECTED_DEV_PREFIXES = ["/dev", "/api/dev", "/bff/v1/dev"];
const CF_ACCESS_SUFFIX = ".cloudflareaccess.com";
const TEAM_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const JWKS_CACHE_TTL_SECONDS = 300;
const JWKS_REFRESH_COOLDOWN_SECONDS = 30;
const JWT_CLOCK_SKEW_SECONDS = 30;

const FORWARDED_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "x-cm-edge-auth",
  "x-cm-verified-dev-email",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

let cachedSecretStr = null;
let cachedCryptoKeyPromise = null;

/** @type {Map<string, { keysByKid: Map<string, CryptoKey>, expiresAtSeconds: number, lastForcedRefreshAtSeconds: number }>} */
const edgeJwksCache = new Map();

export function resetEdgeJwksCache() {
  edgeJwksCache.clear();
}

export function isProtectedDevPath(pathname) {
  if (!pathname) {
    return false;
  }
  let candidate = pathname;
  try {
    candidate = decodeURIComponent(candidate);
  } catch {
    // Keep raw pathname when percent-encoding is malformed.
  }
  const withLeadingSlash = candidate.startsWith("/") ? candidate : `/${candidate}`;
  const normalized = withLeadingSlash.replace(/\/{2,}/g, "/").toLowerCase();
  for (const prefix of PROTECTED_DEV_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function normalizeTeamDomain(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return null;
  }

  let hostname;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      return null;
    }
    hostname = parsed.hostname.toLowerCase();
  } else {
    if (/[/?#@:\s]/.test(trimmed)) {
      return null;
    }
    hostname = trimmed.toLowerCase();
  }

  let teamName;
  if (hostname.endsWith(CF_ACCESS_SUFFIX)) {
    teamName = hostname.slice(0, -CF_ACCESS_SUFFIX.length);
  } else if (!hostname.includes(".")) {
    teamName = hostname;
  } else {
    return null;
  }

  if (!TEAM_SUBDOMAIN_RE.test(teamName)) {
    return null;
  }

  const teamDomain = `${teamName}${CF_ACCESS_SUFFIX}`;
  const issuer = `https://${teamDomain}`;
  return {
    teamName,
    teamDomain,
    issuer,
    certsUrl: `${issuer}/cdn-cgi/access/certs`,
  };
}

function parseCommaSet(raw, lowercase = false) {
  const result = new Set();
  if (!raw) {
    return result;
  }
  for (const item of String(raw).split(",")) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    result.add(lowercase ? trimmed.toLowerCase() : trimmed);
  }
  return result;
}

function parseCookieValue(cookieHeader, name) {
  if (!cookieHeader) {
    return null;
  }
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    if (part.slice(0, eqIdx).trim() === name) {
      const value = part.slice(eqIdx + 1).trim();
      return value || null;
    }
  }
  return null;
}

function extractAccessToken(request) {
  const headerToken = (request.headers.get(CF_ACCESS_JWT_HEADER) || "").trim();
  if (headerToken) {
    return headerToken;
  }
  return parseCookieValue(request.headers.get("cookie"), CF_ACCESS_COOKIE_NAME);
}

function base64UrlToBytes(segment) {
  if (!segment || !BASE64URL_RE.test(segment)) {
    return null;
  }
  const rem = segment.length % 4;
  if (rem === 1) {
    return null;
  }
  const padded = rem === 0 ? segment : segment + "=".repeat(4 - rem);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeJsonSegment(segment) {
  const bytes = base64UrlToBytes(segment);
  if (!bytes) {
    return null;
  }
  try {
    const parsed = JSON.parse(decoder.decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseAudiences(rawAud) {
  if (typeof rawAud === "string") {
    const trimmed = rawAud.trim();
    return trimmed ? [trimmed] : null;
  }
  if (Array.isArray(rawAud)) {
    const values = [];
    for (const item of rawAud) {
      if (typeof item !== "string") {
        return null;
      }
      const trimmed = item.trim();
      if (trimmed) {
        values.push(trimmed);
      }
    }
    return values.length > 0 ? values : null;
  }
  return null;
}

async function fetchEdgeJwks(certsUrl, nowSeconds, lastForcedRefreshAtSeconds) {
  let res;
  try {
    res = await fetch(certsUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  } catch {
    return null;
  }
  if (!res.ok) {
    return null;
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return null;
  }

  const keys = Array.isArray(body?.keys) ? body.keys : [];
  const keysByKid = new Map();
  for (const jwk of keys) {
    const kid = typeof jwk?.kid === "string" ? jwk.kid.trim() : "";
    if (!kid || jwk.kty !== "RSA" || !jwk.n || !jwk.e) {
      continue;
    }
    if (jwk.use && jwk.use !== "sig") {
      continue;
    }
    if (jwk.alg && jwk.alg !== "RS256") {
      continue;
    }
    try {
      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        {
          kty: "RSA",
          n: jwk.n,
          e: jwk.e,
          alg: "RS256",
          ext: true,
        },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
      );
      keysByKid.set(kid, cryptoKey);
    } catch {
      // Skip malformed key entry.
    }
  }

  if (keysByKid.size === 0) {
    return null;
  }

  return {
    keysByKid,
    expiresAtSeconds: nowSeconds + JWKS_CACHE_TTL_SECONDS,
    lastForcedRefreshAtSeconds,
  };
}

async function resolveEdgeSigningKey(certsUrl, kid, nowSeconds) {
  const cached = edgeJwksCache.get(certsUrl);
  const isFresh = cached && nowSeconds < cached.expiresAtSeconds;

  if (!isFresh) {
    const fresh = await fetchEdgeJwks(certsUrl, nowSeconds, -1);
    if (!fresh) {
      return null;
    }
    edgeJwksCache.set(certsUrl, fresh);
    return fresh.keysByKid.get(kid) || null;
  }

  const existing = cached.keysByKid.get(kid);
  if (existing) {
    return existing;
  }

  const canRefresh =
    cached.lastForcedRefreshAtSeconds < 0 ||
    nowSeconds - cached.lastForcedRefreshAtSeconds >= JWKS_REFRESH_COOLDOWN_SECONDS;
  if (!canRefresh) {
    return null;
  }

  cached.lastForcedRefreshAtSeconds = nowSeconds;
  const refreshed = await fetchEdgeJwks(certsUrl, nowSeconds, nowSeconds);
  if (!refreshed) {
    return null;
  }
  edgeJwksCache.set(certsUrl, refreshed);
  return refreshed.keysByKid.get(kid) || null;
}

async function verifyEdgeAccessJwt({
  token,
  team,
  allowedAudiences,
  allowedEmails,
  nowSeconds,
}) {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Malformed Cloudflare Access token." };
  }
  const [headerB64, payloadB64, signatureB64] = parts;

  const header = decodeJsonSegment(headerB64);
  if (!header || header.alg !== "RS256") {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Unsupported Cloudflare Access JWT algorithm." };
  }
  const kid = typeof header.kid === "string" ? header.kid.trim() : "";
  if (!kid) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT is missing key ID." };
  }

  const payload = decodeJsonSegment(payloadB64);
  if (!payload) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Invalid Cloudflare Access JWT payload." };
  }

  const sigBytes = base64UrlToBytes(signatureB64);
  if (!sigBytes || sigBytes.byteLength === 0) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Invalid Cloudflare Access JWT signature." };
  }

  const iss = typeof payload.iss === "string" ? payload.iss.trim().replace(/\/+$/, "").toLowerCase() : "";
  if (iss !== team.issuer) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT issuer mismatch." };
  }

  const audiences = parseAudiences(payload.aud);
  if (!audiences || !audiences.some((aud) => allowedAudiences.has(aud))) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT audience mismatch." };
  }

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || nowSeconds > payload.exp + JWT_CLOCK_SKEW_SECONDS) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT has expired." };
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || nowSeconds + JWT_CLOCK_SKEW_SECONDS < payload.nbf) {
      return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT is not yet valid." };
    }
  }
  if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat > nowSeconds + JWT_CLOCK_SKEW_SECONDS) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT has invalid issued-at timestamp." };
  }

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email || !email.includes("@")) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT is missing email claim." };
  }

  const signingKey = await resolveEdgeSigningKey(team.certsUrl, kid, nowSeconds);
  if (!signingKey) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Unable to verify Cloudflare Access signing key." };
  }

  let verified = false;
  try {
    verified = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      signingKey,
      sigBytes,
      encoder.encode(`${headerB64}.${payloadB64}`)
    );
  } catch {
    verified = false;
  }
  if (!verified) {
    return { ok: false, code: "DEV_ACCESS_EMAIL_AUTH_REQUIRED", message: "Cloudflare Access JWT signature verification failed." };
  }

  if (allowedEmails.size > 0 && !allowedEmails.has(email)) {
    return {
      ok: false,
      code: "DEV_EMAIL_NOT_ALLOWLISTED",
      message: "Authenticated email is not allowlisted for developer access.",
    };
  }

  return { ok: true, email };
}

function buildEdgeJsonError(status, code, message) {
  return new Response(
    JSON.stringify({
      error: {
        code,
        message,
        retryable: false,
      },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, no-store",
        "CDN-Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        Vary: "Accept, Cookie, Cf-Access-Jwt-Assertion",
      },
    }
  );
}

function isBrowserDevHtmlRequest(request, pathname) {
  const normalized = pathname.toLowerCase();
  if (
    normalized === "/api/dev" ||
    normalized.startsWith("/api/dev/") ||
    normalized === "/bff/v1/dev" ||
    normalized.startsWith("/bff/v1/dev/")
  ) {
    return false;
  }
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("text/html");
}

function getHmacKey(secret) {
  if (secret !== cachedSecretStr || !cachedCryptoKeyPromise) {
    cachedSecretStr = secret;
    cachedCryptoKeyPromise = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
  }
  return cachedCryptoKeyPromise;
}

function bytesToHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function signEdgeAuthHeader(secret, method, pathname, nowSeconds) {
  const key = await getHmacKey(secret);
  const message = `${nowSeconds}.${method.toUpperCase()}.${pathname}`;
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return `t=${nowSeconds},sig=${bytesToHex(sigBuf)}`;
}

export default {
  async fetch(request, env) {
    const incomingUrl = new URL(request.url);
    const canonicalHost = (env.CANONICAL_HOST || "career-memory.site").toLowerCase();

    // 1. Canonicalize HTTP -> HTTPS and www -> apex
    if (
      incomingUrl.protocol !== "https:" ||
      incomingUrl.hostname.toLowerCase() === `www.${canonicalHost}`
    ) {
      const target = new URL(incomingUrl.toString());
      target.protocol = "https:";
      target.hostname = canonicalHost;
      return Response.redirect(target.toString(), 308);
    }

    // 2. Hard-block internal worker paths at the edge
    if (
      incomingUrl.pathname === "/internal" ||
      incomingUrl.pathname.startsWith(BLOCKED_EDGE_PREFIX)
    ) {
      return new Response(
        JSON.stringify({
          error: {
            code: "PUBLIC_WORKER_ROUTE_FORBIDDEN",
            message: "Internal worker routes are forbidden on public edge ingress.",
            retryable: false,
          },
        }),
        {
          status: 403,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "private, no-store",
            "CDN-Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        }
      );
    }

    const rawUpstreamOrigin = (env.CF_UPSTREAM_WEB_ORIGIN || "").trim().replace(/\/+$/, "");
    const edgeAuthSecret = (env.CF_EDGE_AUTH_SECRET || "").trim();
    if (!rawUpstreamOrigin || !edgeAuthSecret) {
      return new Response(
        JSON.stringify({
          error: {
            code: "EDGE_NOT_CONFIGURED",
            message: "Edge origin bindings are not configured.",
            retryable: false,
          },
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "private, no-store",
          },
        }
      );
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const path = incomingUrl.pathname;
    const protectedDevRoute = isProtectedDevPath(path);
    let verifiedDevEmail = null;

    // 3. Defense-in-depth Cloudflare Access verification on developer routes
    if (protectedDevRoute) {
      const rawTeamDomain = (env.CF_ACCESS_TEAM_DOMAIN || "").trim();
      const rawAud = (env.CF_ACCESS_AUD || "").trim();
      const hasAnyAccessVar = Boolean(rawTeamDomain || rawAud);

      if (hasAnyAccessVar) {
        const team = normalizeTeamDomain(rawTeamDomain);
        const allowedAudiences = parseCommaSet(rawAud, false);
        const allowedEmails = parseCommaSet(env.CF_ACCESS_ALLOWED_EMAILS, true);

        if (!team || allowedAudiences.size === 0) {
          return buildEdgeJsonError(
            503,
            "DEV_ACCESS_NOT_CONFIGURED",
            "Cloudflare Access edge verification bindings are incomplete."
          );
        }

        const accessToken = extractAccessToken(request);
        if (!accessToken) {
          if (isBrowserDevHtmlRequest(request, path)) {
            const redirectPath = encodeURIComponent(
              incomingUrl.pathname + incomingUrl.search
            );
            const loginUrl = `https://${team.teamDomain}/cdn-cgi/access/login/${canonicalHost}?redirect_url=${redirectPath}`;
            return new Response(null, {
              status: 302,
              headers: {
                Location: loginUrl,
                "Cache-Control": "private, no-store",
                "CDN-Cache-Control": "no-store",
                Vary: "Accept, Cookie, Cf-Access-Jwt-Assertion",
              },
            });
          }
          return buildEdgeJsonError(
            403,
            "DEV_ACCESS_EMAIL_AUTH_REQUIRED",
            "Cloudflare Access email authentication is required for developer routes."
          );
        }

        const verification = await verifyEdgeAccessJwt({
          token: accessToken,
          team,
          allowedAudiences,
          allowedEmails,
          nowSeconds,
        });
        if (!verification.ok) {
          return buildEdgeJsonError(403, verification.code, verification.message);
        }
        verifiedDevEmail = verification.email;
      }
    }

    // 4. Build upstream request with stripped spoof headers + fresh X-CM-Edge-Auth signature
    const upstreamUrl = new URL(
      incomingUrl.pathname + incomingUrl.search,
      rawUpstreamOrigin
    );

    const method = request.method.toUpperCase();
    const upstreamHeaders = new Headers();
    for (const [key, value] of request.headers.entries()) {
      if (!FORWARDED_HOP_BY_HOP.has(key.toLowerCase())) {
        upstreamHeaders.append(key, value);
      }
    }
    upstreamHeaders.set("X-Forwarded-Host", canonicalHost);
    upstreamHeaders.set("X-Forwarded-Proto", "https");
    const clientIp = request.headers.get("CF-Connecting-IP");
    if (clientIp) {
      upstreamHeaders.set("X-Forwarded-For", clientIp);
    }
    if (verifiedDevEmail) {
      upstreamHeaders.set(VERIFIED_DEV_EMAIL_HEADER, verifiedDevEmail);
    }
    upstreamHeaders.set(
      EDGE_AUTH_HEADER,
      await signEdgeAuthHeader(edgeAuthSecret, method, incomingUrl.pathname, nowSeconds)
    );

    const hasBody = method !== "GET" && method !== "HEAD";
    const upstreamResponse = await fetch(upstreamUrl.toString(), {
      method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
    });

    // 5. Preserve multi-value Set-Cookie & strictly enforce no-store Cache-Control on auth/BFF/dev routes
    const responseHeaders = new Headers(upstreamResponse.headers);
    if (protectedDevRoute || path.startsWith("/auth/") || path.startsWith("/bff/")) {
      responseHeaders.set("Cache-Control", "private, no-store");
      responseHeaders.set("CDN-Cache-Control", "no-store");
    } else if (path === "/api/health" || path === "/healthz") {
      responseHeaders.set("Cache-Control", "no-store");
      responseHeaders.set("CDN-Cache-Control", "no-store");
    } else if (!path.startsWith("/_next/static/")) {
      if (!responseHeaders.has("CDN-Cache-Control")) {
        responseHeaders.set("CDN-Cache-Control", "no-store");
      }
    }

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
