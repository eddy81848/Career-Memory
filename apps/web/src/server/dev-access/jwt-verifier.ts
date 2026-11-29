/**
 * WebCrypto (`crypto.subtle`) RS256 JWKS verifier for Cloudflare Zero Trust Access JWTs.
 *
 * Compatible with both Next.js Edge Runtime (Middleware) and Node.js runtimes
 * with zero third-party packages.
 */

import type { DevAccessConfig } from "./config";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface JsonWebKeyWithKid extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
  kty?: string;
  n?: string;
  e?: string;
}

export interface CloudflareAccessJwksResponse {
  keys?: JsonWebKeyWithKid[];
}

export interface VerifiedCloudflareAccessClaims {
  readonly email: string;
  readonly sub: string;
  readonly iss: string;
  readonly aud: readonly string[];
  readonly iat: number;
  readonly nbf?: number;
  readonly exp: number;
  readonly kid: string;
  readonly commonName?: string;
}

export type JwtVerificationErrorCode =
  | "DEV_ACCESS_NOT_CONFIGURED"
  | "DEV_ACCESS_TOKEN_INVALID"
  | "DEV_EMAIL_NOT_ALLOWLISTED";

export type JwtVerificationResult =
  | {
      readonly ok: true;
      readonly claims: VerifiedCloudflareAccessClaims;
    }
  | {
      readonly ok: false;
      readonly code: JwtVerificationErrorCode;
      readonly message: string;
      readonly reason: string;
    };

export interface JwksCacheEntry {
  readonly keysByKid: ReadonlyMap<string, CryptoKey>;
  readonly fetchedAtSeconds: number;
  readonly expiresAtSeconds: number;
  lastForcedRefreshAtSeconds: number;
}

export interface JwksCache {
  get(certsUrl: string): JwksCacheEntry | undefined;
  set(certsUrl: string, entry: JwksCacheEntry): void;
  clear(): void;
}

export interface VerifyJwtOptions {
  readonly token: string;
  readonly config: DevAccessConfig;
  readonly fetchImpl?: typeof fetch;
  readonly nowSeconds?: number;
  readonly jwksCache?: JwksCache;
}

export function createInMemoryJwksCache(): JwksCache {
  const store = new Map<string, JwksCacheEntry>();
  return {
    get(certsUrl: string): JwksCacheEntry | undefined {
      return store.get(certsUrl);
    },
    set(certsUrl: string, entry: JwksCacheEntry): void {
      store.set(certsUrl, entry);
    },
    clear(): void {
      store.clear();
    },
  };
}

const defaultJwksCache = createInMemoryJwksCache();

export function resetDefaultJwksCache(): void {
  defaultJwksCache.clear();
}

function invalidToken(reason: string, message = "Invalid Cloudflare Access token."): JwtVerificationResult {
  return {
    ok: false,
    code: "DEV_ACCESS_TOKEN_INVALID",
    message,
    reason,
  };
}

function base64UrlToBytes(segment: string): Uint8Array | null {
  if (!segment || !BASE64URL_RE.test(segment)) {
    return null;
  }
  const remainder = segment.length % 4;
  if (remainder === 1) {
    return null;
  }
  const padded =
    remainder === 0
      ? segment
      : segment + "=".repeat(4 - remainder);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");

  try {
    const binary = globalThis.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64UrlToBytes(segment);
  if (!bytes) {
    return null;
  }
  try {
    const text = textDecoder.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "").toLowerCase();
}

function parseAudiences(rawAud: unknown): string[] | null {
  if (typeof rawAud === "string") {
    const trimmed = rawAud.trim();
    return trimmed ? [trimmed] : null;
  }
  if (Array.isArray(rawAud)) {
    const values: string[] = [];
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

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function importRsaVerifyKeys(
  payload: CloudflareAccessJwksResponse
): Promise<Map<string, CryptoKey>> {
  const keys = Array.isArray(payload.keys) ? payload.keys : [];
  const map = new Map<string, CryptoKey>();

  for (const jwk of keys) {
    if (!jwk || typeof jwk !== "object") {
      continue;
    }
    const kid = typeof jwk.kid === "string" ? jwk.kid.trim() : "";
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
      const cryptoKey = await globalThis.crypto.subtle.importKey(
        "jwk",
        {
          kty: "RSA",
          n: jwk.n,
          e: jwk.e,
          alg: "RS256",
          ext: true,
        },
        {
          name: "RSASSA-PKCS1-v1_5",
          hash: "SHA-256",
        },
        false,
        ["verify"]
      );
      map.set(kid, cryptoKey);
    } catch {
      // Ignore malformed individual JWKs so valid sibling keys remain usable.
    }
  }

  return map;
}

async function fetchJwksEntry(params: {
  certsUrl: string;
  ttlSeconds: number;
  nowSeconds: number;
  fetchImpl: typeof fetch;
  lastForcedRefreshAtSeconds: number;
}): Promise<JwksCacheEntry | null> {
  const {
    certsUrl,
    ttlSeconds,
    nowSeconds,
    fetchImpl,
    lastForcedRefreshAtSeconds,
  } = params;

  let response: Response;
  try {
    response = await fetchImpl(certsUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
  } catch {
    return null;
  }

  if (!response.ok) {
    return null;
  }

  let body: CloudflareAccessJwksResponse;
  try {
    body = (await response.json()) as CloudflareAccessJwksResponse;
  } catch {
    return null;
  }

  const keysByKid = await importRsaVerifyKeys(body);
  if (keysByKid.size === 0) {
    return null;
  }

  return {
    keysByKid,
    fetchedAtSeconds: nowSeconds,
    expiresAtSeconds: nowSeconds + ttlSeconds,
    lastForcedRefreshAtSeconds,
  };
}

async function resolveSigningKey(params: {
  kid: string;
  certsUrl: string;
  config: DevAccessConfig;
  nowSeconds: number;
  fetchImpl: typeof fetch;
  jwksCache: JwksCache;
}): Promise<CryptoKey | null> {
  const { kid, certsUrl, config, nowSeconds, fetchImpl, jwksCache } = params;

  let entry = jwksCache.get(certsUrl);
  const isFresh = entry !== undefined && nowSeconds < entry.expiresAtSeconds;

  if (!isFresh) {
    const refreshed = await fetchJwksEntry({
      certsUrl,
      ttlSeconds: config.jwksCacheTtlSeconds,
      nowSeconds,
      fetchImpl,
      lastForcedRefreshAtSeconds: -1,
    });
    if (!refreshed) {
      return null;
    }
    jwksCache.set(certsUrl, refreshed);
    return refreshed.keysByKid.get(kid) ?? null;
  }

  const cachedKey = entry.keysByKid.get(kid);
  if (cachedKey) {
    return cachedKey;
  }

  // Unknown `kid` while cache is still fresh: perform at most one forced refresh
  // per cooldown window to handle Cloudflare Access key rotation without DoS amplification.
  const canForceRefresh =
    entry.lastForcedRefreshAtSeconds < 0 ||
    nowSeconds - entry.lastForcedRefreshAtSeconds >=
      config.jwksRefreshCooldownSeconds;

  if (!canForceRefresh) {
    return null;
  }

  entry.lastForcedRefreshAtSeconds = nowSeconds;
  const rotated = await fetchJwksEntry({
    certsUrl,
    ttlSeconds: config.jwksCacheTtlSeconds,
    nowSeconds,
    fetchImpl,
    lastForcedRefreshAtSeconds: nowSeconds,
  });
  if (!rotated) {
    return null;
  }

  jwksCache.set(certsUrl, rotated);
  return rotated.keysByKid.get(kid) ?? null;
}

/**
 * Cryptographically verifies a Cloudflare Access `Cf-Access-Jwt-Assertion` JWT:
 * 1. Enforces `alg === "RS256"` and non-empty `kid` (blocks alg confusion).
 * 2. Validates `iss`, `aud` intersection, `exp`, `nbf`, `iat`, `sub`, and `email`.
 * 3. Fetches/caches Cloudflare Access JWKS (with cooldown-guarded rotation refresh)
 *    and verifies the RSASSA-PKCS1-v1_5 SHA-256 signature.
 * 4. Enforces the pre-registered developer email allowlist when configured.
 */
export async function verifyCloudflareAccessJwt(
  options: VerifyJwtOptions
): Promise<JwtVerificationResult> {
  const {
    token,
    config,
    fetchImpl = globalThis.fetch,
    nowSeconds = Math.floor(Date.now() / 1000),
    jwksCache = defaultJwksCache,
  } = options;

  if (!config.issuer || !config.certsUrl || config.allowedAudiences.size === 0) {
    return {
      ok: false,
      code: "DEV_ACCESS_NOT_CONFIGURED",
      message: "Cloudflare Access JWT verification is not configured.",
      reason: "missing_config",
    };
  }

  const trimmedToken = token.trim();
  const segments = trimmedToken.split(".");
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
    return invalidToken("malformed_jwt");
  }
  const [headerB64, payloadB64, signatureB64] = segments;

  const header = decodeJsonSegment(headerB64);
  if (!header) {
    return invalidToken("invalid_header_json");
  }

  if (header.alg !== "RS256") {
    return invalidToken("unsupported_alg");
  }

  const kid = typeof header.kid === "string" ? header.kid.trim() : "";
  if (!kid) {
    return invalidToken("missing_kid");
  }

  const payload = decodeJsonSegment(payloadB64);
  if (!payload) {
    return invalidToken("invalid_payload_json");
  }

  const signatureBytes = base64UrlToBytes(signatureB64);
  if (!signatureBytes || signatureBytes.byteLength === 0) {
    return invalidToken("invalid_signature_encoding");
  }

  // Validate issuer
  if (
    typeof payload.iss !== "string" ||
    normalizeIssuer(payload.iss) !== normalizeIssuer(config.issuer)
  ) {
    return invalidToken("issuer_mismatch");
  }

  // Validate audience (string or string[])
  const tokenAudiences = parseAudiences(payload.aud);
  if (
    !tokenAudiences ||
    !tokenAudiences.some((aud) => config.allowedAudiences.has(aud))
  ) {
    return invalidToken("audience_mismatch");
  }

  // Validate temporal claims
  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    return invalidToken("missing_exp");
  }
  if (nowSeconds > exp + config.clockSkewSeconds) {
    return invalidToken("token_expired");
  }

  let nbf: number | undefined;
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
      return invalidToken("invalid_nbf");
    }
    if (nowSeconds + config.clockSkewSeconds < payload.nbf) {
      return invalidToken("token_not_yet_valid");
    }
    nbf = payload.nbf;
  }

  const iat = payload.iat;
  if (typeof iat !== "number" || !Number.isFinite(iat)) {
    return invalidToken("missing_iat");
  }
  if (iat > nowSeconds + config.clockSkewSeconds) {
    return invalidToken("iat_in_future");
  }

  // Validate identity claims
  const rawEmail = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!rawEmail || !rawEmail.includes("@")) {
    return invalidToken("missing_email_claim");
  }

  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub) {
    return invalidToken("missing_sub_claim");
  }

  // Verify RS256 cryptographic signature BEFORE allowlist check to prevent email enumeration
  const cryptoKey = await resolveSigningKey({
    kid,
    certsUrl: config.certsUrl,
    config,
    nowSeconds,
    fetchImpl,
    jwksCache,
  });
  if (!cryptoKey) {
    return invalidToken("jwks_key_unavailable");
  }

  const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`);
  let signatureValid = false;
  try {
    signatureValid = await globalThis.crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      cryptoKey,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(signingInput)
    );
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    return invalidToken("signature_verification_failed");
  }

  // Enforce pre-registered developer email allowlist
  if (config.allowedEmails.size > 0 && !config.allowedEmails.has(rawEmail)) {
    return {
      ok: false,
      code: "DEV_EMAIL_NOT_ALLOWLISTED",
      message: "Your authenticated email is not authorized for developer access.",
      reason: "email_not_allowlisted",
    };
  }

  const commonName =
    typeof payload.common_name === "string" && payload.common_name.trim()
      ? payload.common_name.trim()
      : undefined;

  return {
    ok: true,
    claims: {
      email: rawEmail,
      sub,
      iss: payload.iss.trim(),
      aud: tokenAudiences,
      iat,
      nbf,
      exp,
      kid,
      commonName,
    },
  };
}
