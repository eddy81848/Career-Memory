/**
 * Server-side configuration and path matching for Cloudflare Zero Trust Access
 * developer-page protection (`/dev*`, `/api/dev*`, `/bff/v1/dev*`).
 *
 * Security invariants:
 * - Zero external dependencies; Edge Runtime & Node.js compatible.
 * - Fail-Closed in production (`NODE_ENV === "production"`) and hosted mode
 *   (`NEXT_PUBLIC_API_MODE === "hosted"`): `local_dev` bypass is strictly impossible.
 * - Restricts JWKS endpoints strictly to `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`
 *   to prevent SSRF.
 */

export const CF_ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
export const CF_ACCESS_COOKIE_NAME = "CF_Authorization";
export const VERIFIED_DEV_EMAIL_HEADER = "X-CM-Verified-Dev-Email";
export const LOCAL_DEV_EMAIL_HEADER = "X-CM-Local-Dev-Email";

export const DEFAULT_LOCAL_DEV_EMAIL = "local-dev@career-memory.local";
export const DEFAULT_JWKS_CACHE_TTL_SECONDS = 300;
export const DEFAULT_CLOCK_SKEW_SECONDS = 30;
export const DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS = 30;

const TEAM_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const CF_ACCESS_SUFFIX = ".cloudflareaccess.com";
const PROTECTED_DEV_PREFIXES = ["/dev", "/api/dev", "/bff/v1/dev"] as const;

export type DevAccessMode = "cloudflare_access" | "local_dev";

export interface NormalizedTeamDomain {
  readonly teamName: string;
  readonly teamDomain: string;
  readonly issuer: string;
  readonly certsUrl: string;
}

export interface DevAccessConfig {
  readonly mode: DevAccessMode;
  readonly teamDomain: string | null;
  readonly issuer: string | null;
  readonly certsUrl: string | null;
  readonly allowedAudiences: ReadonlySet<string>;
  readonly allowedEmails: ReadonlySet<string>;
  readonly localDevFallbackEmail: string;
  readonly jwksCacheTtlSeconds: number;
  readonly clockSkewSeconds: number;
  readonly jwksRefreshCooldownSeconds: number;
  readonly configError: string | null;
}

/**
 * Returns true if the URL pathname targets a protected developer route:
 * - `/dev` or `/dev/*`
 * - `/api/dev` or `/api/dev/*`
 * - `/bff/v1/dev` or `/bff/v1/dev/*`
 */
export function isProtectedDevPath(pathname: string): boolean {
  if (!pathname) {
    return false;
  }

  let candidate = pathname;
  try {
    candidate = decodeURIComponent(candidate);
  } catch {
    // Keep raw pathname if percent-encoding is malformed.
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

/**
 * Normalizes a Cloudflare Access team name, hostname, or HTTPS URL into
 * canonical `issuer` and `certsUrl` values. Returns `null` for invalid inputs.
 */
export function normalizeTeamDomain(
  raw: string | undefined
): NormalizedTeamDomain | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return null;
  }

  let hostname: string;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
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

  let teamName: string;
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
  const certsUrl = `${issuer}/cdn-cgi/access/certs`;

  return {
    teamName,
    teamDomain,
    issuer,
    certsUrl,
  };
}

function parseCommaList(raw: string | undefined, lowercase = false): Set<string> {
  const result = new Set<string>();
  if (!raw) {
    return result;
  }
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    result.add(lowercase ? trimmed.toLowerCase() : trimmed);
  }
  return result;
}

function parseNonNegativeInt(
  raw: string | undefined,
  fallback: number,
  minValue = 0
): number {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    return fallback;
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < minValue) {
    return fallback;
  }
  return parsed;
}

export function isProductionOrHostedRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  const nodeEnv = (env.NODE_ENV || "").trim().toLowerCase();
  const apiMode = (env.NEXT_PUBLIC_API_MODE || "").trim().toLowerCase();
  return nodeEnv === "production" || apiMode === "hosted";
}

/**
 * Loads and normalizes developer-access settings from environment variables.
 *
 * Always fails closed to `cloudflare_access` in production or hosted mode,
 * even if `CAREER_MEMORY_DEV_ACCESS_MODE=local_dev` is configured.
 */
export function loadDevAccessConfig(
  env: Record<string, string | undefined> = process.env
): DevAccessConfig {
  const forcedCloudflareAccess = isProductionOrHostedRuntime(env);
  const rawMode = (env.CAREER_MEMORY_DEV_ACCESS_MODE || "").trim().toLowerCase();

  const mode: DevAccessMode =
    !forcedCloudflareAccess && rawMode === "local_dev"
      ? "local_dev"
      : "cloudflare_access";

  const normalizedTeam = normalizeTeamDomain(
    env.CAREER_MEMORY_CF_ACCESS_TEAM_DOMAIN
  );
  const allowedAudiences = parseCommaList(env.CAREER_MEMORY_CF_ACCESS_AUD, false);
  const allowedEmails = parseCommaList(
    env.CAREER_MEMORY_DEV_ALLOWED_EMAILS,
    true
  );

  const rawLocalEmail = (env.CAREER_MEMORY_LOCAL_DEV_EMAIL || "")
    .trim()
    .toLowerCase();
  const localDevFallbackEmail =
    rawLocalEmail && rawLocalEmail.includes("@")
      ? rawLocalEmail
      : DEFAULT_LOCAL_DEV_EMAIL;

  const jwksCacheTtlSeconds = parseNonNegativeInt(
    env.CAREER_MEMORY_CF_ACCESS_JWKS_TTL_SECONDS,
    DEFAULT_JWKS_CACHE_TTL_SECONDS,
    1
  );
  const clockSkewSeconds = parseNonNegativeInt(
    env.CAREER_MEMORY_CF_ACCESS_CLOCK_SKEW_SECONDS,
    DEFAULT_CLOCK_SKEW_SECONDS,
    0
  );
  const jwksRefreshCooldownSeconds = parseNonNegativeInt(
    env.CAREER_MEMORY_CF_ACCESS_JWKS_REFRESH_COOLDOWN_SECONDS,
    DEFAULT_JWKS_REFRESH_COOLDOWN_SECONDS,
    0
  );

  let configError: string | null = null;
  if (mode === "cloudflare_access") {
    if (!normalizedTeam) {
      configError =
        "CAREER_MEMORY_CF_ACCESS_TEAM_DOMAIN is missing or invalid.";
    } else if (allowedAudiences.size === 0) {
      configError =
        "CAREER_MEMORY_CF_ACCESS_AUD must specify at least one Cloudflare Access AUD tag.";
    }
  }

  return {
    mode,
    teamDomain: normalizedTeam?.teamDomain ?? null,
    issuer: normalizedTeam?.issuer ?? null,
    certsUrl: normalizedTeam?.certsUrl ?? null,
    allowedAudiences,
    allowedEmails,
    localDevFallbackEmail,
    jwksCacheTtlSeconds,
    clockSkewSeconds,
    jwksRefreshCooldownSeconds,
    configError,
  };
}
