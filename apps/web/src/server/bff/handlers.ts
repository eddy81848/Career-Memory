import crypto from "node:crypto";
import {
  AI_API_KEY_HEADER,
  AI_CONFIG_VARY,
  AI_CONSENT_ACK_HEADER,
  AI_MODEL_HEADER,
  AI_PROVIDER_HEADER,
  AUTHENTICATED_API_VARY,
  BffConfigurationError,
  CDN_NO_STORE_HEADER_VALUE,
  EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER,
  isAiProxyAllowedPathname,
  loadBffConfig,
  ORIGIN_AUTH_HEADER,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  SECURITY_RESPONSE_HEADERS,
  STATE_CHANGING_HTTP_METHODS,
  type BffConfig,
} from "@/server/bff/config";
import {
  AI_API_KEY_MAX_LENGTH,
  AI_API_KEY_MIN_LENGTH,
  buildClearAiConfigCookieHeader,
  buildConfiguredAiConfigPayload,
  buildSetAiConfigCookieHeader,
  buildUnconfiguredAiConfigPayload,
  getAiProviderPreset,
  isSupportedAiProvider,
  isValidAiModelName,
  readAiConfigForSession,
  validateSaveAiConfigInput,
  type AiConfigEnvelope,
  type AiProviderId,
} from "@/server/bff/ai-config";
import {
  buildClearPipelineStateCookieHeader,
  buildEmptyPipelineStatePayload,
  buildPipelineStateWirePayload,
  buildSetPipelineStateCookieHeader,
  mergePipelineStateEnvelope,
  readPipelineStateForSession,
  validateSavePipelineStateInput,
} from "@/server/bff/pipeline-state";
import {
  decodeJwtPayloadUnverified,
  decryptPkceCookie,
  decryptSessionCookie,
  deriveSessionCsrfToken,
  encryptPkceCookie,
  encryptSessionCookie,
  parseCookieHeader,
  serializeClearCookie,
  serializeCookie,
  signOriginAuthHeader,
  timingSafeEqualStrings,
  verifySessionCsrfToken,
  type PkceEnvelope,
  type SessionEnvelope,
} from "@/server/bff/crypto";
import {
  buildSupabaseAuthorizeUrl,
  computeCodeChallengeS256,
  ConsumedPkceStateStore,
  generateCodeVerifier,
  generateOAuthState,
  validateReturnTo,
} from "@/server/bff/pkce";
import { SingleFlightRefreshCoordinator } from "@/server/bff/refresh-coordinator";
import {
  buildDevAccessDeniedResponse,
  loadDevAccessConfig,
  verifyDeveloperRequest,
  type JwksCache,
} from "@/server/dev-access";

/**
 * Framework-agnostic server-side Request/Response handlers for the OD-010 / OD-013
 * Next.js BFF (`/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/session`,
 * and `/bff/v1/[...path]`).
 */

export interface BffDependencies {
  config?: BffConfig;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  devAccessFetchImpl?: typeof fetch;
  devAccessJwksCache?: JwksCache;
  nowSeconds?: () => number;
  refreshCoordinator?: SingleFlightRefreshCoordinator;
  consumedPkceStates?: ConsumedPkceStateStore;
}

const SAFE_FORWARDED_REQUEST_HEADERS = [
  "x-workspace-id",
  "x-request-id",
  "idempotency-key",
  "if-match",
  "content-type",
  "accept",
] as const;

const SAFE_FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "etag",
  "x-request-id",
  "retry-after",
] as const;

const UNSAFE_PROXY_SEGMENT_RE = /(%2e|%2f|%5c|\\|[\u0000-\u001f\u007f])/i;

interface GlobalBffSingletons {
  __cmRefreshCoordinator?: SingleFlightRefreshCoordinator;
  __cmConsumedPkceStates?: ConsumedPkceStateStore;
}

function getDefaultSingletons(): {
  refreshCoordinator: SingleFlightRefreshCoordinator;
  consumedPkceStates: ConsumedPkceStateStore;
} {
  const g = globalThis as unknown as GlobalBffSingletons;
  if (!g.__cmRefreshCoordinator) {
    g.__cmRefreshCoordinator = new SingleFlightRefreshCoordinator();
  }
  if (!g.__cmConsumedPkceStates) {
    g.__cmConsumedPkceStates = new ConsumedPkceStateStore();
  }
  return {
    refreshCoordinator: g.__cmRefreshCoordinator,
    consumedPkceStates: g.__cmConsumedPkceStates,
  };
}

let cachedProcessEnvSig: string | null = null;
let cachedProcessEnvConfig: BffConfig | null = null;

function getProcessEnvConfig(): BffConfig {
  const e = process.env;
  const sig = [
    e.SUPABASE_URL ?? "",
    e.SUPABASE_ANON_KEY ?? "",
    e.CAREER_MEMORY_API_ORIGIN ?? "",
    e.CAREER_MEMORY_PUBLIC_WEB_ORIGIN ?? "",
    e.CAREER_MEMORY_BFF_COOKIE_SECRET ?? "",
    e.CAREER_MEMORY_ORIGIN_HMAC_SECRET ?? "",
    e.CAREER_MEMORY_ALLOW_INSECURE_LOCAL_HTTP ?? "",
    e.NODE_ENV ?? "",
  ].join("\0");
  if (cachedProcessEnvConfig && cachedProcessEnvSig === sig) {
    return cachedProcessEnvConfig;
  }
  const loaded = loadBffConfig(e);
  cachedProcessEnvSig = sig;
  cachedProcessEnvConfig = loaded;
  return loaded;
}

function resolveDeps(deps?: BffDependencies): {
  config: BffConfig;
  fetchImpl: typeof fetch;
  nowSeconds: () => number;
  refreshCoordinator: SingleFlightRefreshCoordinator;
  consumedPkceStates: ConsumedPkceStateStore;
} {
  const defaults = getDefaultSingletons();
  const config =
    deps?.config ??
    (deps?.env ? loadBffConfig(deps.env) : getProcessEnvConfig());
  return {
    config,
    fetchImpl: deps?.fetchImpl ?? globalThis.fetch.bind(globalThis),
    nowSeconds: deps?.nowSeconds ?? (() => Math.floor(Date.now() / 1000)),
    refreshCoordinator: deps?.refreshCoordinator ?? defaults.refreshCoordinator,
    consumedPkceStates: deps?.consumedPkceStates ?? defaults.consumedPkceStates,
  };
}

function buildBasePrivateHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers();
  headers.set("Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
  headers.set("CDN-Cache-Control", CDN_NO_STORE_HEADER_VALUE);
  headers.set("Vary", AUTHENTICATED_API_VARY);
  for (const [k, v] of SECURITY_RESPONSE_HEADERS) {
    headers.set(k, v);
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
  }
  return headers;
}

function jsonPrivateResponse(
  payload: unknown,
  status: number,
  setCookies: string[] = [],
  extraHeaders?: Record<string, string>
): Response {
  const headers = buildBasePrivateHeaders({
    "Content-Type": "application/json; charset=utf-8",
    ...(extraHeaders ?? {}),
  });
  for (const cookie of setCookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  setCookies: string[] = [],
  requestId?: string
): Response {
  const reqId = requestId || crypto.randomUUID();
  return jsonPrivateResponse(
    {
      error: {
        code,
        message,
        retryable,
        request_id: reqId,
      },
    },
    status,
    setCookies,
    { "X-Request-ID": reqId }
  );
}

function handleConfigError(err: unknown): Response {
  if (err instanceof BffConfigurationError) {
    return errorResponse(
      503,
      "BFF_NOT_CONFIGURED",
      "Hosted BFF authentication is not configured.",
      false
    );
  }
  return errorResponse(
    500,
    "BFF_INTERNAL_ERROR",
    "Unexpected BFF error.",
    false
  );
}

function normalizeRequestOrigin(rawOrigin: string | null): string | null {
  if (!rawOrigin) return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

function verifyOriginAndFetchSite(
  request: Request,
  config: BffConfig
): boolean {
  const normalizedOrigin = normalizeRequestOrigin(request.headers.get("origin"));
  if (!normalizedOrigin || normalizedOrigin !== config.publicWebOrigin) {
    return false;
  }

  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite !== null && secFetchSite.trim() !== "") {
    const lower = secFetchSite.trim().toLowerCase();
    if (lower !== "same-origin" && lower !== "none") {
      return false;
    }
  }

  return true;
}

function readSessionFromRequest(
  request: Request,
  config: BffConfig
): { session: SessionEnvelope | null; hadCookie: boolean } {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const raw = cookies.get(config.sessionCookieName);
  if (raw === undefined) {
    return { session: null, hadCookie: false };
  }
  const session = decryptSessionCookie(raw, config.cookieSecret);
  return { session, hadCookie: true };
}

function buildSetSessionCookieHeader(
  session: SessionEnvelope,
  config: BffConfig
): string {
  const encrypted = encryptSessionCookie(session, config.cookieSecret);
  return serializeCookie({
    name: config.sessionCookieName,
    value: encrypted,
    secure: config.cookieSecure,
    maxAgeSeconds: config.sessionCookieMaxAgeSeconds,
    sameSite: "Lax",
  });
}

function buildClearSessionCookieHeader(config: BffConfig): string {
  return serializeClearCookie({
    name: config.sessionCookieName,
    secure: config.cookieSecure,
  });
}

function buildClearPkceCookieHeader(config: BffConfig): string {
  return serializeClearCookie({
    name: config.pkceCookieName,
    secure: config.cookieSecure,
  });
}

function parseOptionalJsonObject(text: string): Record<string, unknown> | null {
  if (!text || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractErrorCode(parsedBody: Record<string, unknown> | null): string | null {
  if (!parsedBody) return null;
  const err = parsedBody.error;
  if (err && typeof err === "object" && !Array.isArray(err)) {
    const code = (err as Record<string, unknown>).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function sanitizeBackendSessionPayload(
  raw: Record<string, unknown>
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...raw };
  delete copy.access_token;
  delete copy.refresh_token;
  delete copy.provider_token;
  delete copy.provider_refresh_token;
  return copy;
}

function validateProxyPathSegments(
  segments: string[] | undefined
): string | null {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  for (const seg of segments) {
    if (
      typeof seg !== "string" ||
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      UNSAFE_PROXY_SEGMENT_RE.test(seg)
    ) {
      return null;
    }
    try {
      const decoded = decodeURIComponent(seg);
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        decoded.includes("..")
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return `/v1/${segments.join("/")}`;
}

/**
 * `GET /auth/login` — Initiates RFC 7636 PKCE login via Supabase Auth (OD010-1).
 */
export async function handleAuthLogin(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, nowSeconds } = resolved;

  const url = new URL(request.url);
  const nextCheck = validateReturnTo(url.searchParams.get("next"));
  if (!nextCheck.ok) {
    return errorResponse(
      400,
      "INVALID_RETURN_PATH",
      "The requested return path is not an allowed internal route.",
      false
    );
  }

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = computeCodeChallengeS256(codeVerifier);
  const state = generateOAuthState();

  const pkceEnvelope: PkceEnvelope = {
    state,
    code_verifier: codeVerifier,
    return_to: nextCheck.path,
    created_at: nowSeconds(),
  };

  const encryptedPkce = encryptPkceCookie(pkceEnvelope, config.cookieSecret);
  const pkceCookie = serializeCookie({
    name: config.pkceCookieName,
    value: encryptedPkce,
    secure: config.cookieSecure,
    maxAgeSeconds: config.pkceTtlSeconds,
    sameSite: "Lax",
  });

  const callbackUrl = `${config.publicWebOrigin}/auth/callback`;
  const authorizeUrl = buildSupabaseAuthorizeUrl({
    supabaseUrl: config.supabaseUrl,
    provider: config.supabaseAuthProvider,
    callbackUrl,
    codeChallenge,
    state,
  });

  const headers = buildBasePrivateHeaders({
    Location: authorizeUrl,
  });
  headers.append("Set-Cookie", pkceCookie);
  return new Response(null, { status: 302, headers });
}

/**
 * `GET /auth/callback` — Completes PKCE exchange server-to-server and mints
 * encrypted `HttpOnly` session cookie (OD010-1 / OD010-2 / OD010-3).
 */
export async function handleAuthCallback(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, fetchImpl, nowSeconds, consumedPkceStates } = resolved;
  const clearPkceCookie = buildClearPkceCookieHeader(config);

  const url = new URL(request.url);
  const code = (url.searchParams.get("code") || "").trim();
  const state = (url.searchParams.get("state") || "").trim();

  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const rawPkce = cookies.get(config.pkceCookieName);
  const pkce = decryptPkceCookie(rawPkce, config.cookieSecret);
  const now = nowSeconds();

  const returnCheck = pkce ? validateReturnTo(pkce.return_to) : null;

  if (
    !code ||
    !state ||
    !pkce ||
    !returnCheck?.ok ||
    now - pkce.created_at > config.pkceTtlSeconds ||
    pkce.created_at > now + 60 ||
    !timingSafeEqualStrings(pkce.state, state) ||
    !consumedPkceStates.consumeOnce(pkce.state, now, config.pkceTtlSeconds)
  ) {
    return errorResponse(
      400,
      "PKCE_STATE_MISMATCH",
      "Invalid, expired, or already-consumed PKCE authorization state.",
      false,
      [clearPkceCookie]
    );
  }

  let tokenResp: Response;
  try {
    tokenResp = await fetchImpl(
      `${config.supabaseUrl}/auth/v1/token?grant_type=pkce`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          apikey: config.supabaseAnonKey,
        },
        body: JSON.stringify({
          auth_code: code,
          code_verifier: pkce.code_verifier,
        }),
      }
    );
  } catch {
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication provider is temporarily unavailable.",
      true,
      [clearPkceCookie]
    );
  }

  if (tokenResp.status >= 500) {
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication provider is temporarily unavailable.",
      true,
      [clearPkceCookie]
    );
  }

  const rawBody = await tokenResp.text();
  const payload = parseOptionalJsonObject(rawBody);

  if (!tokenResp.ok || !payload) {
    return errorResponse(
      401,
      "PKCE_EXCHANGE_FAILED",
      "PKCE authorization code exchange failed.",
      false,
      [clearPkceCookie]
    );
  }

  const accessToken =
    typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  const refreshToken =
    typeof payload.refresh_token === "string"
      ? payload.refresh_token.trim()
      : "";

  if (!accessToken || !refreshToken) {
    return errorResponse(
      401,
      "PKCE_EXCHANGE_FAILED",
      "Authentication provider did not return valid session tokens.",
      false,
      [clearPkceCookie]
    );
  }

  const jwtClaims = decodeJwtPayloadUnverified(accessToken);
  const expiresAt =
    typeof payload.expires_at === "number" && Number.isFinite(payload.expires_at)
      ? Math.trunc(payload.expires_at)
      : typeof jwtClaims?.exp === "number" && Number.isFinite(jwtClaims.exp)
        ? Math.trunc(jwtClaims.exp)
        : now +
          (typeof payload.expires_in === "number" &&
          Number.isFinite(payload.expires_in)
            ? Math.trunc(payload.expires_in)
            : 3600);

  const userObj =
    payload.user &&
    typeof payload.user === "object" &&
    !Array.isArray(payload.user)
      ? (payload.user as Record<string, unknown>)
      : null;

  const userSub =
    (typeof userObj?.id === "string" && userObj.id.trim()) ||
    (typeof jwtClaims?.sub === "string" && jwtClaims.sub.trim()) ||
    "unknown-sub";

  const sessionId =
    (typeof jwtClaims?.session_id === "string" && jwtClaims.session_id.trim()) ||
    crypto.randomUUID();
  const providerToken =
    typeof payload.provider_token === "string" &&
    payload.provider_token.trim().length > 0 &&
    !/\s/.test(payload.provider_token.trim())
      ? payload.provider_token.trim()
      : undefined;

  const sessionEnvelope: SessionEnvelope = {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: expiresAt,
    user_sub: userSub,
    session_id: sessionId,
    issued_at: now,
    ...(providerToken ? { provider_token: providerToken } : {}),
  };

  const sessionCookie = buildSetSessionCookieHeader(sessionEnvelope, config);
  const headers = buildBasePrivateHeaders({
    Location: returnCheck.path,
  });
  headers.append("Set-Cookie", clearPkceCookie);
  headers.append("Set-Cookie", sessionCookie);

  return new Response(null, { status: 302, headers });
}

/**
 * `POST /auth/logout` — Enforces Origin + CSRF, revokes upstream GoTrue session,
 * and clears BFF session cookie (OD010-3 / OD010-5).
 */
export async function handleAuthLogout(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, fetchImpl, refreshCoordinator } = resolved;

  if (!verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or missing Origin header rejected.",
      false
    );
  }

  const { session } = readSessionFromRequest(request, config);
  const providedCsrf = request.headers.get("x-csrf-token");

  if (!session) {
    if (!providedCsrf || !providedCsrf.trim()) {
      return errorResponse(
        403,
        "CSRF_VALIDATION_FAILED",
        "Missing CSRF token.",
        false
      );
    }
    return jsonPrivateResponse({ authenticated: false }, 200, [
      buildClearSessionCookieHeader(config),
      buildClearAiConfigCookieHeader(config),
      buildClearPipelineStateCookieHeader(config),
    ]);
  }

  if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Invalid or missing CSRF token.",
      false
    );
  }

  let scope: "local" | "global" = "local";
  try {
    const bodyText = await request.text();
    const parsed = parseOptionalJsonObject(bodyText);
    if (parsed?.scope === "global") {
      scope = "global";
    }
  } catch {
    // Keep default scope="local"
  }

  try {
    await fetchImpl(
      `${config.supabaseUrl}/auth/v1/logout?scope=${encodeURIComponent(scope)}`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          apikey: config.supabaseAnonKey,
          Accept: "application/json",
        },
      }
    );
  } catch {
    // Always clear local BFF cookie even if upstream logout network call fails
  }

  refreshCoordinator.clearSession(session.session_id);
  return jsonPrivateResponse({ authenticated: false }, 200, [
    buildClearSessionCookieHeader(config),
    buildClearAiConfigCookieHeader(config),
    buildClearPipelineStateCookieHeader(config),
  ]);
}

/**
 * `POST /auth/withdraw` — CSRF-protected account withdrawal:
 * 1. Calls Backend `POST /v1/me/withdraw` to wipe all workspace data & soft-delete membership.
 * 2. Revokes Supabase Auth sessions globally (`scope=global`).
 * 3. Clears all BFF cookies (`cm_session`, `cm_ai_cfg`, `cm_pipe`) so next login starts fresh.
 */
export async function handleAuthWithdraw(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, fetchImpl, nowSeconds, refreshCoordinator } = resolved;

  if (!verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or missing Origin header rejected.",
      false
    );
  }

  const { session } = readSessionFromRequest(request, config);
  if (!session) {
    return errorResponse(
      401,
      "UNAUTHENTICATED",
      "Active authenticated session is required for account withdrawal.",
      false
    );
  }

  const providedCsrf = request.headers.get("x-csrf-token");
  if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Invalid or missing CSRF token.",
      false
    );
  }

  const now = nowSeconds();
  const refreshOutcome = await refreshCoordinator.ensureFreshSession({
    session,
    config,
    fetchImpl,
    nowSeconds: now,
  });

  if (refreshOutcome.status === "expired") {
    refreshCoordinator.clearSession(session.session_id);
    return errorResponse(
      401,
      "SESSION_EXPIRED",
      "Your session has expired. Please sign in again.",
      false,
      [buildClearSessionCookieHeader(config)]
    );
  }

  if (refreshOutcome.status === "unavailable") {
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication refresh service is temporarily unavailable.",
      true
    );
  }

  const activeSession = refreshOutcome.session;
  const rotatedCookies = refreshOutcome.rotated
    ? [buildSetSessionCookieHeader(activeSession, config)]
    : [];

  let workspaceId = (request.headers.get("x-workspace-id") || "").trim();
  let reason = "User requested account withdrawal";
  try {
    const bodyText = await request.text();
    const parsed = parseOptionalJsonObject(bodyText);
    if (
      !workspaceId &&
      typeof parsed?.workspace_id === "string" &&
      parsed.workspace_id.trim()
    ) {
      workspaceId = parsed.workspace_id.trim();
    }
    if (typeof parsed?.reason === "string" && parsed.reason.trim()) {
      reason = parsed.reason.trim().slice(0, 240);
    }
  } catch {
    // Keep defaults
  }

  const requestId =
    request.headers.get("x-request-id")?.trim() || crypto.randomUUID();

  // If workspace_id was omitted by caller, resolve it via Backend GET /v1/session?enrich_github=none
  if (!workspaceId) {
    const sessionHeaders: Record<string, string> = {
      Authorization: `Bearer ${activeSession.access_token}`,
      Accept: "application/json",
      "X-Request-ID": requestId,
    };
    if (config.originHmacSecret) {
      sessionHeaders[ORIGIN_AUTH_HEADER] = signOriginAuthHeader({
        secret: config.originHmacSecret,
        method: "GET",
        pathname: "/v1/session",
        timestampSeconds: now,
      });
    }
    try {
      const sessionResp = await fetchImpl(
        `${config.apiOrigin}/v1/session?enrich_github=none`,
        {
          method: "GET",
          cache: "no-store",
          headers: sessionHeaders,
        }
      );
      if (sessionResp.ok) {
        const sessionObj = parseOptionalJsonObject(await sessionResp.text());
        if (typeof sessionObj?.workspace_id === "string") {
          workspaceId = sessionObj.workspace_id.trim();
        }
      }
    } catch {
      return errorResponse(
        503,
        "BACKEND_UNAVAILABLE",
        "Account withdrawal backend is temporarily unavailable.",
        true,
        rotatedCookies,
        requestId
      );
    }
  }

  if (!workspaceId) {
    return errorResponse(
      400,
      "WORKSPACE_SCOPE_REQUIRED",
      "Could not determine active workspace for account withdrawal.",
      false,
      rotatedCookies,
      requestId
    );
  }

  const withdrawHeaders: Record<string, string> = {
    Authorization: `Bearer ${activeSession.access_token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Workspace-ID": workspaceId,
    "X-Request-ID": requestId,
  };
  if (config.originHmacSecret) {
    withdrawHeaders[ORIGIN_AUTH_HEADER] = signOriginAuthHeader({
      secret: config.originHmacSecret,
      method: "POST",
      pathname: "/v1/me/withdraw",
      timestampSeconds: now,
    });
  }

  let backendResp: Response;
  try {
    backendResp = await fetchImpl(`${config.apiOrigin}/v1/me/withdraw`, {
      method: "POST",
      cache: "no-store",
      headers: withdrawHeaders,
      body: JSON.stringify({ reason }),
    });
  } catch {
    return errorResponse(
      503,
      "BACKEND_UNAVAILABLE",
      "Account withdrawal backend is temporarily unavailable.",
      true,
      rotatedCookies,
      requestId
    );
  }

  const rawBody = await backendResp.text();
  const parsedBody = parseOptionalJsonObject(rawBody);
  const backendErrorCode = extractErrorCode(parsedBody);

  if (!backendResp.ok) {
    const backendErrorObj =
      parsedBody?.error && typeof parsedBody.error === "object"
        ? (parsedBody.error as Record<string, unknown>)
        : null;
    const msg =
      typeof backendErrorObj?.message === "string" &&
      backendErrorObj.message.trim()
        ? backendErrorObj.message.trim()
        : `Account withdrawal failed (HTTP ${backendResp.status}).`;
    return errorResponse(
      backendResp.status,
      backendErrorCode || "ACCOUNT_WITHDRAW_FAILED",
      msg,
      backendResp.status >= 500,
      rotatedCookies,
      requestId
    );
  }

  // Revoke all Supabase sessions globally on best-effort basis
  try {
    await fetchImpl(
      `${config.supabaseUrl}/auth/v1/logout?scope=global`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${activeSession.access_token}`,
          apikey: config.supabaseAnonKey,
          Accept: "application/json",
        },
      }
    );
  } catch {
    // Always clear local cookies once DB withdrawal succeeded
  }

  refreshCoordinator.clearSession(activeSession.session_id);
  return jsonPrivateResponse(
    {
      withdrawn: true,
      authenticated: false,
      purged_workspace_ids: Array.isArray(parsedBody?.purged_workspace_ids)
        ? parsedBody.purged_workspace_ids
        : [workspaceId],
    },
    200,
    [
      buildClearSessionCookieHeader(config),
      buildClearAiConfigCookieHeader(config),
      buildClearPipelineStateCookieHeader(config),
    ]
  );
}

/**
 * `GET /auth/session` — Returns non-secret session metadata + session-bound CSRF token
 * by calling Backend `GET /v1/session` server-to-server (OD010-2 / OD010-4 / OD010-5).
 */
export async function handleAuthSession(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, fetchImpl, nowSeconds, refreshCoordinator } = resolved;

  const { session, hadCookie } = readSessionFromRequest(request, config);
  if (!session) {
    const cookiesToSet = hadCookie
      ? [buildClearSessionCookieHeader(config)]
      : [];
    return jsonPrivateResponse(
      {
        authenticated: false,
        csrf_token: null,
        session: null,
      },
      200,
      cookiesToSet
    );
  }

  const now = nowSeconds();
  const refreshOutcome = await refreshCoordinator.ensureFreshSession({
    session,
    config,
    fetchImpl,
    nowSeconds: now,
  });

  if (refreshOutcome.status === "expired") {
    refreshCoordinator.clearSession(session.session_id);
    return jsonPrivateResponse(
      {
        authenticated: false,
        reason: "SESSION_EXPIRED",
        csrf_token: null,
        session: null,
      },
      200,
      [buildClearSessionCookieHeader(config)]
    );
  }

  if (refreshOutcome.status === "unavailable") {
    // OD010-5: Preserve web session cookie on transient auth outage
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication refresh service is temporarily unavailable.",
      true
    );
  }

  const activeSession = refreshOutcome.session;
  const setCookies = refreshOutcome.rotated
    ? [buildSetSessionCookieHeader(activeSession, config)]
    : [];

  const requestId =
    request.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  const upstreamHeaders: Record<string, string> = {
    Authorization: `Bearer ${activeSession.access_token}`,
    Accept: "application/json",
    "X-Request-ID": requestId,
  };
  if (
    activeSession.provider_token &&
    activeSession.provider_token.trim().length > 0 &&
    !/\s/.test(activeSession.provider_token.trim())
  ) {
    upstreamHeaders[EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER] =
      activeSession.provider_token.trim();
  }
  if (config.originHmacSecret) {
    upstreamHeaders[ORIGIN_AUTH_HEADER] = signOriginAuthHeader({
      secret: config.originHmacSecret,
      method: "GET",
      pathname: "/v1/session",
      timestampSeconds: now,
    });
  }

  let sessionUpstreamUrl = `${config.apiOrigin}/v1/session`;
  try {
    const incomingEnrich = new URL(request.url).searchParams
      .get("enrich_github")
      ?.trim()
      .toLowerCase();
    if (incomingEnrich === "cache_only" || incomingEnrich === "none") {
      sessionUpstreamUrl = `${config.apiOrigin}/v1/session?enrich_github=${incomingEnrich}`;
    }
  } catch {
    // Ignore malformed URL; fall back to base /v1/session
  }

  let backendResp: Response;
  try {
    backendResp = await fetchImpl(sessionUpstreamUrl, {
      method: "GET",
      cache: "no-store",
      headers: upstreamHeaders,
    });
  } catch {
    // OD010-5: Preserve session cookie on backend connectivity outage
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Session verification backend is temporarily unavailable.",
      true,
      setCookies,
      requestId
    );
  }

  const rawBody = await backendResp.text();
  const parsedBody = parseOptionalJsonObject(rawBody);
  const backendErrorCode = extractErrorCode(parsedBody);

  if (backendResp.status === 503) {
    // OD010-5: NEVER clear web session cookie on 503 AUTH_VERIFICATION_UNAVAILABLE
    return errorResponse(
      503,
      backendErrorCode || "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication verification is temporarily unavailable.",
      true,
      setCookies,
      requestId
    );
  }

  if (backendResp.status === 401) {
    if (backendErrorCode === "SESSION_TERMINATED") {
      refreshCoordinator.clearSession(activeSession.session_id);
      return errorResponse(
        401,
        "SESSION_TERMINATED",
        "Your session has been terminated. Please sign in again.",
        false,
        [buildClearSessionCookieHeader(config)],
        requestId
      );
    }
    return errorResponse(
      401,
      backendErrorCode || "UNAUTHORIZED",
      "Authentication failed.",
      false,
      setCookies,
      requestId
    );
  }

  if (!backendResp.ok || !parsedBody) {
    return errorResponse(
      backendResp.status >= 500 ? 503 : backendResp.status,
      backendErrorCode || "SESSION_LOOKUP_FAILED",
      "Failed to load authenticated session metadata.",
      backendResp.status >= 500,
      setCookies,
      requestId
    );
  }

  const csrfToken = deriveSessionCsrfToken(config.cookieSecret, activeSession);
  return jsonPrivateResponse(
    {
      authenticated: true,
      csrf_token: csrfToken,
      session: sanitizeBackendSessionPayload(parsedBody),
    },
    200,
    setCookies,
    { "X-Request-ID": requestId }
  );
}

/**
 * `GET|POST|PATCH|PUT|DELETE /bff/v1/[...path]` — Same-Origin BFF proxy to Backend API
 * with Origin+CSRF validation, single-flight refresh, server-only Bearer injection,
 * `X-CM-Origin-Auth` HMAC signing, and OD010-5 401/503 cookie discipline.
 */
export async function handleBffProxy(
  request: Request,
  pathSegments: string[],
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, fetchImpl, nowSeconds, refreshCoordinator } = resolved;

  const apiPathname = validateProxyPathSegments(pathSegments);
  if (!apiPathname) {
    return errorResponse(
      400,
      "INVALID_PROXY_PATH",
      "Proxy path contains unsafe or disallowed segments.",
      false
    );
  }

  // 0. Defense-in-depth Cloudflare Zero Trust Access verification for /bff/v1/dev/*
  if (apiPathname === "/v1/dev" || apiPathname.startsWith("/v1/dev/")) {
    const devEnv = deps?.env ?? process.env;
    const devConfig = loadDevAccessConfig(devEnv);
    const devDecision = await verifyDeveloperRequest(request, {
      env: devEnv,
      config: devConfig,
      fetchImpl: deps?.devAccessFetchImpl ?? deps?.fetchImpl,
      nowSeconds: deps?.nowSeconds ? deps.nowSeconds() : undefined,
      jwksCache: deps?.devAccessJwksCache,
    });
    if (!devDecision.ok) {
      return buildDevAccessDeniedResponse(devDecision, request, {
        teamDomain: devConfig.teamDomain,
      });
    }
  }

  const method = request.method.trim().toUpperCase();
  const isStateChanging = STATE_CHANGING_HTTP_METHODS.has(method);

  // 1. Cross-origin / missing Origin / Sec-Fetch-Site rejected fail-closed BEFORE backend
  if (isStateChanging && !verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or invalid Origin header rejected.",
      false
    );
  }

  // 2. Decrypt HttpOnly session cookie
  const { session, hadCookie } = readSessionFromRequest(request, config);
  if (!session) {
    return errorResponse(
      401,
      "SESSION_TERMINATED",
      "Authentication session is missing or invalid.",
      false,
      hadCookie ? [buildClearSessionCookieHeader(config)] : []
    );
  }

  // 3. Constant-time session-bound CSRF verification on mutations BEFORE backend
  if (isStateChanging) {
    const providedCsrf = request.headers.get("x-csrf-token");
    if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
      return errorResponse(
        403,
        "CSRF_VALIDATION_FAILED",
        "Missing or invalid X-CSRF-Token header.",
        false
      );
    }
  }

  // 4. Single-flight access token refresh (OD010-4)
  const now = nowSeconds();
  const refreshOutcome = await refreshCoordinator.ensureFreshSession({
    session,
    config,
    fetchImpl,
    nowSeconds: now,
  });

  if (refreshOutcome.status === "expired") {
    refreshCoordinator.clearSession(session.session_id);
    return errorResponse(
      401,
      "SESSION_TERMINATED",
      "Session expired. Please sign in again.",
      false,
      [buildClearSessionCookieHeader(config)]
    );
  }

  if (refreshOutcome.status === "unavailable") {
    // OD010-5: Preserve cookie and NEVER auto-retry POST
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication verification is temporarily unavailable.",
      true
    );
  }

  const activeSession = refreshOutcome.session;
  const setCookies = refreshOutcome.rotated
    ? [buildSetSessionCookieHeader(activeSession, config)]
    : [];

  // 5. Build server-to-API request (stripping Cookie, browser Authorization, and edge headers)
  const incomingUrl = new URL(request.url);
  const upstreamUrl = `${config.apiOrigin}${apiPathname}${incomingUrl.search}`;

  const upstreamHeaders = new Headers();
  for (const name of SAFE_FORWARDED_REQUEST_HEADERS) {
    const val = request.headers.get(name);
    if (val !== null && val.trim() !== "") {
      upstreamHeaders.set(name, val);
    }
  }
  upstreamHeaders.set("Authorization", `Bearer ${activeSession.access_token}`);
  if (
    activeSession.provider_token &&
    activeSession.provider_token.trim().length > 0 &&
    !/\s/.test(activeSession.provider_token.trim())
  ) {
    upstreamHeaders.set(
      EPHEMERAL_GITHUB_PUBLIC_TOKEN_HEADER,
      activeSession.provider_token.trim()
    );
  }
  if (config.originHmacSecret) {
    upstreamHeaders.set(
      ORIGIN_AUTH_HEADER,
      signOriginAuthHeader({
        secret: config.originHmacSecret,
        method,
        pathname: apiPathname, // STRICTLY without query string (OD-013 / T-507)
        timestampSeconds: now,
      })
    );
  }

  // R4-C1: Ephemeral BYOK AI config headers — NEVER forwarded from browser;
  // injected exclusively by the BFF from a valid user-bound `cm_ai_cfg` cookie
  // on allowlisted AI upstream paths only (including claim edit revalidation).
  if (isAiProxyAllowedPathname(apiPathname)) {
    const aiConfig = readAiConfigForSession(
      request,
      config,
      activeSession.user_sub
    );
    if (aiConfig) {
      upstreamHeaders.set(AI_PROVIDER_HEADER, aiConfig.provider);
      upstreamHeaders.set(AI_MODEL_HEADER, aiConfig.model);
      upstreamHeaders.set(AI_API_KEY_HEADER, aiConfig.api_key);
      upstreamHeaders.set(AI_CONSENT_ACK_HEADER, "true");
    }
  }

  let bodyBytes: ArrayBuffer | undefined;
  if (isStateChanging) {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > 0) {
      bodyBytes = buf;
    }
  }

  // 6. Single upstream call — NEVER auto-retry POST/mutations on 503 or network error
  let upstreamResp: Response;
  try {
    upstreamResp = await fetchImpl(upstreamUrl, {
      method,
      cache: "no-store",
      headers: upstreamHeaders,
      body: bodyBytes,
    });
  } catch {
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Backend API is temporarily unreachable.",
      true,
      setCookies
    );
  }

  const respHeaders = buildBasePrivateHeaders();
  for (const name of SAFE_FORWARDED_RESPONSE_HEADERS) {
    const val = upstreamResp.headers.get(name);
    if (val !== null) {
      respHeaders.set(name, val);
    }
  }

  // 7. OD010-5 response cookie discipline
  // Stream non-401 upstream response bodies directly without full arrayBuffer buffering.
  if (upstreamResp.status === 401) {
    const respBytes = await upstreamResp.arrayBuffer();
    const text = new TextDecoder().decode(respBytes);
    const parsed = parseOptionalJsonObject(text);
    if (extractErrorCode(parsed) === "SESSION_TERMINATED") {
      refreshCoordinator.clearSession(activeSession.session_id);
      respHeaders.append("Set-Cookie", buildClearSessionCookieHeader(config));
    } else {
      for (const cookie of setCookies) {
        respHeaders.append("Set-Cookie", cookie);
      }
    }
    return new Response(respBytes, {
      status: upstreamResp.status,
      headers: respHeaders,
    });
  }

  // Includes 503 AUTH_VERIFICATION_UNAVAILABLE: session cookie is preserved (never cleared!)
  for (const cookie of setCookies) {
    respHeaders.append("Set-Cookie", cookie);
  }

  const streamBody =
    upstreamResp.body !== null
      ? upstreamResp.body
      : await upstreamResp.arrayBuffer();
  return new Response(streamBody, {
    status: upstreamResp.status,
    headers: respHeaders,
  });
}

/**
 * `GET /auth/ai-config` — Returns non-secret BYOK AI connection status (`key_hint`,
 * `provider`, `model`, `updated_at`, and curated `presets`) bound to the active
 * `cm_session`. NEVER exposes the raw API key.
 */
export async function handleGetAiConfig(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config } = resolved;

  const { session } = readSessionFromRequest(request, config);
  if (!session) {
    return jsonPrivateResponse(buildUnconfiguredAiConfigPayload(), 200, [], {
      Vary: AI_CONFIG_VARY,
    });
  }

  const aiConfig = readAiConfigForSession(request, config, session.user_sub);
  if (!aiConfig) {
    return jsonPrivateResponse(buildUnconfiguredAiConfigPayload(), 200, [], {
      Vary: AI_CONFIG_VARY,
    });
  }

  return jsonPrivateResponse(buildConfiguredAiConfigPayload(aiConfig), 200, [], {
    Vary: AI_CONFIG_VARY,
  });
}

/**
 * `POST /auth/ai-config` — Validates Origin + CSRF + session + input, optionally
 * verifies the API key upstream via `POST /v1/ai-connections/test`, and persists
 * an encrypted `cm_ai_cfg` HttpOnly cookie bound to `activeSession.user_sub`.
 */
export async function handleSaveAiConfig(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, fetchImpl, nowSeconds, refreshCoordinator } = resolved;

  if (!verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or invalid Origin header rejected.",
      false
    );
  }

  const { session, hadCookie } = readSessionFromRequest(request, config);
  if (!session) {
    return errorResponse(
      401,
      "SESSION_TERMINATED",
      "Authentication session is missing or invalid.",
      false,
      hadCookie ? [buildClearSessionCookieHeader(config)] : []
    );
  }

  const providedCsrf = request.headers.get("x-csrf-token");
  if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Missing or invalid X-CSRF-Token header.",
      false
    );
  }

  let rawBodyText = "";
  try {
    rawBodyText = await request.text();
  } catch {
    return jsonPrivateResponse(
      {
        ok: false,
        error_code: "INVALID_REQUEST_BODY",
        message: "요청 본문을 읽을 수 없습니다.",
        latency_ms: null,
      },
      400,
      [],
      { Vary: AI_CONFIG_VARY }
    );
  }

  const parsedInput = parseOptionalJsonObject(rawBodyText);
  const validation = validateSaveAiConfigInput(parsedInput);
  if (!validation.ok) {
    return jsonPrivateResponse(
      {
        ok: false,
        error_code: validation.error_code,
        message: validation.message,
        latency_ms: null,
      },
      400,
      [],
      { Vary: AI_CONFIG_VARY }
    );
  }

  let effectiveApiKey = validation.apiKey ?? "";
  if (validation.useSavedKey) {
    const existingAi = readAiConfigForSession(request, config, session.user_sub);
    if (!existingAi || existingAi.provider !== validation.provider) {
      return jsonPrivateResponse(
        {
          ok: false,
          error_code: "SAVED_API_KEY_UNAVAILABLE",
          message:
            "저장된 동일 공급자의 API 키를 찾을 수 없습니다. API 키를 새로 입력해 주세요.",
          latency_ms: null,
        },
        400,
        [],
        { Vary: AI_CONFIG_VARY }
      );
    }
    effectiveApiKey = existingAi.api_key;
  }

  const now = nowSeconds();
  const refreshOutcome = await refreshCoordinator.ensureFreshSession({
    session,
    config,
    fetchImpl,
    nowSeconds: now,
  });

  if (refreshOutcome.status === "expired") {
    refreshCoordinator.clearSession(session.session_id);
    return errorResponse(
      401,
      "SESSION_TERMINATED",
      "Session expired. Please sign in again.",
      false,
      [buildClearSessionCookieHeader(config)]
    );
  }

  if (refreshOutcome.status === "unavailable") {
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication verification is temporarily unavailable.",
      true
    );
  }

  const activeSession = refreshOutcome.session;
  const setCookies = refreshOutcome.rotated
    ? [buildSetSessionCookieHeader(activeSession, config)]
    : [];

  const requestId =
    request.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  let latencyMs: number | null = null;

  if (validation.verifyBeforeSave) {
    const verifyPathname = "/v1/ai-connections/test";
    const upstreamHeaders = new Headers();
    upstreamHeaders.set("Authorization", `Bearer ${activeSession.access_token}`);
    upstreamHeaders.set("Accept", "application/json");
    upstreamHeaders.set("Content-Type", "application/json");
    upstreamHeaders.set("X-Request-ID", requestId);

    const workspaceId = request.headers.get("x-workspace-id")?.trim();
    if (workspaceId) {
      upstreamHeaders.set("X-Workspace-ID", workspaceId);
    }

    if (config.originHmacSecret) {
      upstreamHeaders.set(
        ORIGIN_AUTH_HEADER,
        signOriginAuthHeader({
          secret: config.originHmacSecret,
          method: "POST",
          pathname: verifyPathname,
          timestampSeconds: now,
        })
      );
    }

    upstreamHeaders.set(AI_PROVIDER_HEADER, validation.provider);
    upstreamHeaders.set(AI_MODEL_HEADER, validation.model);
    upstreamHeaders.set(AI_API_KEY_HEADER, effectiveApiKey);
    upstreamHeaders.set(AI_CONSENT_ACK_HEADER, "true");

    let upstreamResp: Response;
    try {
      upstreamResp = await fetchImpl(`${config.apiOrigin}${verifyPathname}`, {
        method: "POST",
        cache: "no-store",
        headers: upstreamHeaders,
        body: "{}",
      });
    } catch {
      return jsonPrivateResponse(
        {
          ok: false,
          error_code: "AI_UPSTREAM_ERROR",
          message: "API 키 연결 확인에 실패했습니다.",
          latency_ms: null,
        },
        502,
        setCookies,
        { Vary: AI_CONFIG_VARY, "X-Request-ID": requestId }
      );
    }

    const respText = await upstreamResp.text();
    const data = parseOptionalJsonObject(respText);
    const upstreamLatency =
      typeof data?.latency_ms === "number" && Number.isFinite(data.latency_ms)
        ? data.latency_ms
        : null;

    if (!upstreamResp.ok || data?.ok !== true) {
      const nestedError =
        data?.error &&
        typeof data.error === "object" &&
        !Array.isArray(data.error)
          ? (data.error as Record<string, unknown>)
          : null;
      const errorCode =
        (typeof data?.error_code === "string" && data.error_code.trim()) ||
        extractErrorCode(data) ||
        "AI_UPSTREAM_ERROR";
      const message =
        (typeof data?.message === "string" && data.message.trim()) ||
        (typeof nestedError?.message === "string" &&
          nestedError.message.trim()) ||
        "API 키 연결 확인에 실패했습니다.";

      const availableModels = Array.isArray(data?.available_models)
        ? data.available_models
            .filter(
              (m): m is string =>
                typeof m === "string" &&
                m.trim().length > 0 &&
                m.trim().length <= 80 &&
                /^[A-Za-z0-9._:/-]+$/.test(m.trim())
            )
            .map((m) => m.trim())
            .slice(0, 40)
        : [];

      return jsonPrivateResponse(
        {
          ok: false,
          error_code: errorCode,
          message,
          latency_ms: upstreamLatency,
          ...(availableModels.length > 0
            ? { available_models: availableModels }
            : {}),
        },
        400,
        setCookies,
        { Vary: AI_CONFIG_VARY, "X-Request-ID": requestId }
      );
    }

    latencyMs = upstreamLatency;
  }

  const envelope: AiConfigEnvelope = {
    provider: validation.provider,
    model: validation.model,
    api_key: effectiveApiKey,
    consent_acknowledged: true,
    user_sub: activeSession.user_sub,
    updated_at: new Date(now * 1000).toISOString(),
  };

  setCookies.push(buildSetAiConfigCookieHeader(envelope, config));

  return jsonPrivateResponse(
    {
      ok: true,
      ...buildConfiguredAiConfigPayload(envelope),
      latency_ms: latencyMs,
    },
    200,
    setCookies,
    { Vary: AI_CONFIG_VARY, "X-Request-ID": requestId }
  );
}

function sanitizeAiModelIdList(raw: unknown, maxItems = 20): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!isValidAiModelName(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * `POST /auth/ai-config/models` — Discovers live chat-capable models for a
 * provider via backend `POST /v1/ai-connections/models`, stripping deprecated
 * or retired models automatically. Uses either a transient `api_key` in the
 * request body or the user-bound encrypted `cm_ai_cfg` cookie when the provider
 * matches. NEVER echoes raw API keys.
 */
export async function handleListAiModels(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, fetchImpl, nowSeconds, refreshCoordinator } = resolved;

  if (!verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or invalid Origin header rejected.",
      false
    );
  }

  const { session, hadCookie } = readSessionFromRequest(request, config);
  if (!session) {
    return errorResponse(
      401,
      "SESSION_TERMINATED",
      "Authentication session is missing or invalid.",
      false,
      hadCookie ? [buildClearSessionCookieHeader(config)] : []
    );
  }

  const providedCsrf = request.headers.get("x-csrf-token");
  if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Missing or invalid X-CSRF-Token header.",
      false
    );
  }

  let rawBodyText = "";
  try {
    rawBodyText = await request.text();
  } catch {
    return jsonPrivateResponse(
      {
        ok: false,
        provider: null,
        models: [],
        default_model: null,
        deprecated_removed: [],
        current_model: null,
        current_model_available: null,
        recommended_model: null,
        source: "fallback",
        latency_ms: 0,
        error_code: "INVALID_REQUEST_BODY",
        message: "요청 본문을 읽을 수 없습니다.",
      },
      400,
      [],
      { Vary: AI_CONFIG_VARY }
    );
  }

  const parsedInput = rawBodyText.trim()
    ? parseOptionalJsonObject(rawBodyText)
    : {};
  if (!parsedInput) {
    return jsonPrivateResponse(
      {
        ok: false,
        provider: null,
        models: [],
        default_model: null,
        deprecated_removed: [],
        current_model: null,
        current_model_available: null,
        recommended_model: null,
        source: "fallback",
        latency_ms: 0,
        error_code: "INVALID_REQUEST_BODY",
        message: "요청 본문이 올바른 JSON 형식이 아닙니다.",
      },
      400,
      [],
      { Vary: AI_CONFIG_VARY }
    );
  }

  const savedAiConfig = readAiConfigForSession(request, config, session.user_sub);
  const rawProvider =
    typeof parsedInput.provider === "string"
      ? parsedInput.provider.trim().toLowerCase()
      : savedAiConfig?.provider ?? "";
  if (!isSupportedAiProvider(rawProvider)) {
    return jsonPrivateResponse(
      {
        ok: false,
        provider: null,
        models: [],
        default_model: null,
        deprecated_removed: [],
        current_model: null,
        current_model_available: null,
        recommended_model: null,
        source: "fallback",
        latency_ms: 0,
        error_code: "INVALID_AI_PROVIDER",
        message: "지원하지 않는 AI 제공자입니다.",
      },
      400,
      [],
      { Vary: AI_CONFIG_VARY }
    );
  }

  const provider: AiProviderId = rawProvider;
  const preset = getAiProviderPreset(provider);

  let requestedModel: string | null = null;
  if (typeof parsedInput.model === "string" && parsedInput.model.trim()) {
    const trimmedModel = parsedInput.model.trim();
    if (!isValidAiModelName(trimmedModel)) {
      return jsonPrivateResponse(
        {
          ok: false,
          provider,
          models: [...preset.models],
          default_model: preset.default_model,
          deprecated_removed: [],
          current_model: null,
          current_model_available: null,
          recommended_model: preset.default_model,
          source: "fallback",
          latency_ms: 0,
          error_code: "INVALID_AI_MODEL",
          message: "유효하지 않은 AI 모델 이름입니다.",
        },
        400,
        [],
        { Vary: AI_CONFIG_VARY }
      );
    }
    requestedModel = trimmedModel;
  } else if (savedAiConfig && savedAiConfig.provider === provider) {
    requestedModel = savedAiConfig.model;
  }

  let effectiveApiKey: string | null = null;
  if (typeof parsedInput.api_key === "string" && parsedInput.api_key.trim()) {
    const trimmedKey = parsedInput.api_key.trim();
    if (
      trimmedKey.length < AI_API_KEY_MIN_LENGTH ||
      trimmedKey.length > AI_API_KEY_MAX_LENGTH ||
      /\s/.test(trimmedKey)
    ) {
      return jsonPrivateResponse(
        {
          ok: false,
          provider,
          models: [...preset.models],
          default_model: preset.default_model,
          deprecated_removed: [],
          current_model: requestedModel,
          current_model_available: null,
          recommended_model: preset.default_model,
          source: "fallback",
          latency_ms: 0,
          error_code: "INVALID_AI_API_KEY",
          message: "API 키 형식이 올바르지 않습니다.",
        },
        400,
        [],
        { Vary: AI_CONFIG_VARY }
      );
    }
    effectiveApiKey = trimmedKey;
  } else if (savedAiConfig && savedAiConfig.provider === provider) {
    effectiveApiKey = savedAiConfig.api_key;
  }

  // Graceful fallback when user hasn't entered or saved an API key for this provider yet.
  if (!effectiveApiKey) {
    return jsonPrivateResponse(
      {
        ok: true,
        provider,
        models: [...preset.models],
        default_model: preset.default_model,
        deprecated_removed: [],
        current_model: requestedModel,
        current_model_available: null,
        recommended_model: preset.default_model,
        source: "fallback",
        latency_ms: 0,
        error_code: null,
        message:
          "API 키를 입력하면 공급자에서 실시간 사용 가능한 최신 모델 목록을 자동으로 조회합니다.",
      },
      200,
      [],
      { Vary: AI_CONFIG_VARY }
    );
  }

  const now = nowSeconds();
  const refreshOutcome = await refreshCoordinator.ensureFreshSession({
    session,
    config,
    fetchImpl,
    nowSeconds: now,
  });

  if (refreshOutcome.status === "expired") {
    refreshCoordinator.clearSession(session.session_id);
    return errorResponse(
      401,
      "SESSION_TERMINATED",
      "Session expired. Please sign in again.",
      false,
      [buildClearSessionCookieHeader(config)]
    );
  }

  if (refreshOutcome.status === "unavailable") {
    return errorResponse(
      503,
      "AUTH_VERIFICATION_UNAVAILABLE",
      "Authentication verification is temporarily unavailable.",
      true
    );
  }

  const activeSession = refreshOutcome.session;
  const setCookies = refreshOutcome.rotated
    ? [buildSetSessionCookieHeader(activeSession, config)]
    : [];

  const requestId =
    request.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  const modelsPathname = "/v1/ai-connections/models";
  const upstreamHeaders = new Headers();
  upstreamHeaders.set("Authorization", `Bearer ${activeSession.access_token}`);
  upstreamHeaders.set("Accept", "application/json");
  upstreamHeaders.set("Content-Type", "application/json");
  upstreamHeaders.set("X-Request-ID", requestId);

  const workspaceId = request.headers.get("x-workspace-id")?.trim();
  if (workspaceId) {
    upstreamHeaders.set("X-Workspace-ID", workspaceId);
  }

  if (config.originHmacSecret) {
    upstreamHeaders.set(
      ORIGIN_AUTH_HEADER,
      signOriginAuthHeader({
        secret: config.originHmacSecret,
        method: "POST",
        pathname: modelsPathname,
        timestampSeconds: now,
      })
    );
  }

  upstreamHeaders.set(AI_PROVIDER_HEADER, provider);
  upstreamHeaders.set(AI_API_KEY_HEADER, effectiveApiKey);
  upstreamHeaders.set(AI_CONSENT_ACK_HEADER, "true");
  if (requestedModel) {
    upstreamHeaders.set(AI_MODEL_HEADER, requestedModel);
  }

  let upstreamResp: Response;
  try {
    upstreamResp = await fetchImpl(`${config.apiOrigin}${modelsPathname}`, {
      method: "POST",
      cache: "no-store",
      headers: upstreamHeaders,
      body: "{}",
    });
  } catch {
    return jsonPrivateResponse(
      {
        ok: false,
        provider,
        models: [...preset.models],
        default_model: preset.default_model,
        deprecated_removed: [],
        current_model: requestedModel,
        current_model_available: null,
        recommended_model: preset.default_model,
        source: "fallback",
        latency_ms: 0,
        error_code: "AI_UPSTREAM_ERROR",
        message: "최신 모델 목록 조회 서버에 연결하지 못했습니다. 기본 추천 모델을 표시합니다.",
      },
      502,
      setCookies,
      { Vary: AI_CONFIG_VARY, "X-Request-ID": requestId }
    );
  }

  const respText = await upstreamResp.text();
  const data = parseOptionalJsonObject(respText);
  const sanitizedModels = sanitizeAiModelIdList(data?.models, 40);
  const sanitizedDeprecated = sanitizeAiModelIdList(data?.deprecated_removed, 40);
  const effectiveModels =
    sanitizedModels.length > 0 ? sanitizedModels : [...preset.models];
  const recommendedModel =
    typeof data?.recommended_model === "string" &&
    isValidAiModelName(data.recommended_model.trim())
      ? data.recommended_model.trim()
      : effectiveModels[0] ?? preset.default_model;
  const defaultModel =
    typeof data?.default_model === "string" &&
    isValidAiModelName(data.default_model.trim())
      ? data.default_model.trim()
      : recommendedModel;
  const latencyMs =
    typeof data?.latency_ms === "number" && Number.isFinite(data.latency_ms)
      ? Math.max(0, Math.round(data.latency_ms))
      : 0;

  if (!upstreamResp.ok || data?.ok === false) {
    const errorCode =
      (typeof data?.error_code === "string" && data.error_code.trim()) ||
      extractErrorCode(data) ||
      "AI_UPSTREAM_ERROR";
    const message =
      (typeof data?.message === "string" && data.message.trim()) ||
      "공급자에서 최신 모델 목록을 조회하지 못했습니다. API 키를 확인해 주세요.";

    return jsonPrivateResponse(
      {
        ok: false,
        provider,
        models: effectiveModels,
        default_model: defaultModel,
        deprecated_removed: sanitizedDeprecated,
        current_model: requestedModel,
        current_model_available:
          typeof data?.current_model_available === "boolean"
            ? data.current_model_available
            : null,
        recommended_model: recommendedModel,
        source: "fallback",
        latency_ms: latencyMs,
        error_code: errorCode,
        message,
      },
      upstreamResp.status >= 500 ? 502 : 200,
      setCookies,
      { Vary: AI_CONFIG_VARY, "X-Request-ID": requestId }
    );
  }

  return jsonPrivateResponse(
    {
      ok: true,
      provider,
      models: effectiveModels,
      default_model: defaultModel,
      deprecated_removed: sanitizedDeprecated,
      current_model: requestedModel,
      current_model_available:
        typeof data?.current_model_available === "boolean"
          ? data.current_model_available
          : null,
      recommended_model: recommendedModel,
      source: data?.source === "live" ? "live" : "fallback",
      latency_ms: latencyMs,
      error_code: null,
      message:
        (typeof data?.message === "string" && data.message.trim()) ||
        `실시간 사용 가능한 모델 ${effectiveModels.length}개를 불러왔습니다.`,
    },
    200,
    setCookies,
    { Vary: AI_CONFIG_VARY, "X-Request-ID": requestId }
  );
}

/**
 * `DELETE /auth/ai-config` — Enforces Origin + CSRF and immediately clears the
 * encrypted `cm_ai_cfg` cookie (`Max-Age=0`).
 */
export async function handleDeleteAiConfig(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config } = resolved;

  if (!verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or missing Origin header rejected.",
      false
    );
  }

  const { session } = readSessionFromRequest(request, config);
  const providedCsrf = request.headers.get("x-csrf-token");

  if (!session) {
    if (!providedCsrf || !providedCsrf.trim()) {
      return errorResponse(
        403,
        "CSRF_VALIDATION_FAILED",
        "Missing CSRF token.",
        false
      );
    }
  } else if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Invalid or missing CSRF token.",
      false
    );
  }

  return jsonPrivateResponse(
    {
      ok: true,
      ...buildUnconfiguredAiConfigPayload(),
    },
    200,
    [buildClearAiConfigCookieHeader(config)],
    { Vary: AI_CONFIG_VARY }
  );
}

/**
 * `GET /auth/pipeline-state` — Returns non-secret per-repository pipeline step
 * & rollback watermarks bound to the active `cm_session` (Hosted Zero-Storage compliant).
 */
export async function handleGetPipelineState(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config } = resolved;

  const { session } = readSessionFromRequest(request, config);
  if (!session) {
    return jsonPrivateResponse(buildEmptyPipelineStatePayload(), 200, [], {
      Vary: AI_CONFIG_VARY,
    });
  }

  const state = readPipelineStateForSession(request, config, session.user_sub);
  if (!state) {
    return jsonPrivateResponse(buildEmptyPipelineStatePayload(), 200, [], {
      Vary: AI_CONFIG_VARY,
    });
  }

  return jsonPrivateResponse(buildPipelineStateWirePayload(state), 200, [], {
    Vary: AI_CONFIG_VARY,
  });
}

/**
 * `PUT /auth/pipeline-state` — Validates Origin + CSRF + active session and
 * persists an encrypted HttpOnly `__Host-cm_pipe` / `cm_pipe` cookie containing
 * ONLY opaque repo UUIDs, step numbers (1..4), and PostgreSQL server timestamps.
 */
export async function handleSavePipelineState(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config, nowSeconds } = resolved;

  if (!verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or invalid Origin header rejected.",
      false
    );
  }

  const { session, hadCookie } = readSessionFromRequest(request, config);
  if (!session) {
    return errorResponse(
      401,
      "SESSION_TERMINATED",
      "Authentication session is missing or invalid.",
      false,
      hadCookie
        ? [
            buildClearSessionCookieHeader(config),
            buildClearPipelineStateCookieHeader(config),
          ]
        : []
    );
  }

  const providedCsrf = request.headers.get("x-csrf-token");
  if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Missing or invalid X-CSRF-Token header.",
      false
    );
  }

  let rawBodyText = "";
  try {
    rawBodyText = await request.text();
  } catch {
    return errorResponse(
      400,
      "INVALID_REQUEST_BODY",
      "요청 본문을 읽을 수 없습니다.",
      false
    );
  }

  const parsedInput = parseOptionalJsonObject(rawBodyText);
  const validation = validateSavePipelineStateInput(parsedInput);
  if (!validation.ok) {
    return errorResponse(
      400,
      validation.error_code,
      validation.message,
      false
    );
  }

  const existing = readPipelineStateForSession(request, config, session.user_sub);
  const nowIso = new Date(nowSeconds() * 1000).toISOString();
  const nextEnvelope = mergePipelineStateEnvelope(
    existing,
    validation,
    session.user_sub,
    nowIso
  );

  return jsonPrivateResponse(
    {
      ok: true,
      ...buildPipelineStateWirePayload(nextEnvelope),
    },
    200,
    [buildSetPipelineStateCookieHeader(nextEnvelope, config)],
    { Vary: AI_CONFIG_VARY }
  );
}

/**
 * `DELETE /auth/pipeline-state` — Enforces Origin + CSRF and clears the
 * encrypted `cm_pipe` cookie (`Max-Age=0`).
 */
export async function handleDeletePipelineState(
  request: Request,
  deps?: BffDependencies
): Promise<Response> {
  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    return handleConfigError(err);
  }
  const { config } = resolved;

  if (!verifyOriginAndFetchSite(request, config)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Cross-origin or missing Origin header rejected.",
      false
    );
  }

  const { session } = readSessionFromRequest(request, config);
  const providedCsrf = request.headers.get("x-csrf-token");

  if (!session) {
    if (!providedCsrf || !providedCsrf.trim()) {
      return errorResponse(
        403,
        "CSRF_VALIDATION_FAILED",
        "Missing CSRF token.",
        false
      );
    }
  } else if (!verifySessionCsrfToken(config.cookieSecret, session, providedCsrf)) {
    return errorResponse(
      403,
      "CSRF_VALIDATION_FAILED",
      "Invalid or missing CSRF token.",
      false
    );
  }

  return jsonPrivateResponse(
    {
      ok: true,
      ...buildEmptyPipelineStatePayload(),
    },
    200,
    [buildClearPipelineStateCookieHeader(config)],
    { Vary: AI_CONFIG_VARY }
  );
}
