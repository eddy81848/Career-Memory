/**
 * Request-level developer access guard and denial response builder for
 * `/dev*`, `/api/dev*`, and `/bff/v1/dev*` routes.
 */

import {
  CF_ACCESS_COOKIE_NAME,
  CF_ACCESS_JWT_HEADER,
  LOCAL_DEV_EMAIL_HEADER,
  isProductionOrHostedRuntime,
  loadDevAccessConfig,
  type DevAccessConfig,
  type DevAccessMode,
} from "./config";
import { verifyCloudflareAccessJwt, type JwksCache } from "./jwt-verifier";

export interface DeveloperIdentity {
  readonly email: string;
  readonly sub: string;
  readonly mode: DevAccessMode;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type DevAccessErrorCode =
  | "DEV_ACCESS_NOT_CONFIGURED"
  | "DEV_ACCESS_TOKEN_MISSING"
  | "DEV_ACCESS_TOKEN_INVALID"
  | "DEV_EMAIL_NOT_ALLOWLISTED";

export type DevAccessDecision =
  | {
      readonly ok: true;
      readonly identity: DeveloperIdentity;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 503;
      readonly code: DevAccessErrorCode;
      readonly message: string;
      readonly reason?: string;
    };

export interface DevAccessDependencies {
  readonly env?: Record<string, string | undefined>;
  readonly config?: DevAccessConfig;
  readonly fetchImpl?: typeof fetch;
  readonly nowSeconds?: number;
  readonly jwksCache?: JwksCache;
}

export interface BuildDevAccessDeniedOptions {
  readonly requestId?: string;
  readonly teamDomain?: string | null;
}

const BASE_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Cache-Control", "private, no-store"],
  ["CDN-Cache-Control", "no-store"],
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "no-referrer"],
  ["Vary", "Accept, Cookie, Cf-Access-Jwt-Assertion"],
];

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    if (key === name) {
      const value = part.slice(eqIndex + 1).trim();
      return value || null;
    }
  }
  return null;
}

/**
 * Extracts the Cloudflare Access JWT from `Cf-Access-Jwt-Assertion` (primary)
 * or the `CF_Authorization` cookie (browser fallback).
 */
export function extractAccessToken(request: Request): string | null {
  const headerToken = (request.headers.get(CF_ACCESS_JWT_HEADER) || "").trim();
  if (headerToken) {
    return headerToken;
  }
  return parseCookieValue(request.headers.get("cookie"), CF_ACCESS_COOKIE_NAME);
}

/**
 * Verifies whether the incoming HTTP request is authorized to access developer routes.
 * Fails closed whenever configuration, token, signature, claims, or email allowlist fail.
 */
export async function verifyDeveloperRequest(
  request: Request,
  deps: DevAccessDependencies = {}
): Promise<DevAccessDecision> {
  const runtimeEnv = deps.env ?? process.env;
  const config = deps.config ?? loadDevAccessConfig(runtimeEnv);
  const nowSeconds = deps.nowSeconds ?? Math.floor(Date.now() / 1000);

  // Defense-in-depth: never honor local_dev in production/hosted runtimes,
  // even if a caller constructed a custom DevAccessConfig object.
  const effectiveMode: DevAccessMode =
    config.mode === "local_dev" && !isProductionOrHostedRuntime(runtimeEnv)
      ? "local_dev"
      : "cloudflare_access";

  if (effectiveMode === "local_dev") {
    const headerEmail = (request.headers.get(LOCAL_DEV_EMAIL_HEADER) || "")
      .trim()
      .toLowerCase();
    const email =
      headerEmail && headerEmail.includes("@")
        ? headerEmail
        : config.localDevFallbackEmail;

    if (config.allowedEmails.size > 0 && !config.allowedEmails.has(email)) {
      return {
        ok: false,
        status: 403,
        code: "DEV_EMAIL_NOT_ALLOWLISTED",
        message: "Developer email is not authorized on the allowlist.",
        reason: "local_dev_email_not_allowlisted",
      };
    }

    return {
      ok: true,
      identity: {
        email,
        sub: `local-dev:${email}`,
        mode: "local_dev",
        issuedAt: nowSeconds,
        expiresAt: nowSeconds + 3600,
      },
    };
  }

  if (config.configError) {
    return {
      ok: false,
      status: 503,
      code: "DEV_ACCESS_NOT_CONFIGURED",
      message: "Cloudflare Access developer authentication is not configured.",
      reason: "config_error",
    };
  }

  const token = extractAccessToken(request);
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: "DEV_ACCESS_TOKEN_MISSING",
      message: "Cloudflare Access email authentication is required.",
      reason: "token_missing",
    };
  }

  const verified = await verifyCloudflareAccessJwt({
    token,
    config,
    fetchImpl: deps.fetchImpl,
    nowSeconds,
    jwksCache: deps.jwksCache,
  });

  if (!verified.ok) {
    const status =
      verified.code === "DEV_ACCESS_NOT_CONFIGURED" ? 503 : 403;
    return {
      ok: false,
      status,
      code: verified.code,
      message: verified.message,
      reason: verified.reason,
    };
  }

  return {
    ok: true,
    identity: {
      email: verified.claims.email,
      sub: verified.claims.sub,
      mode: "cloudflare_access",
      issuedAt: verified.claims.iat,
      expiresAt: verified.claims.exp,
    },
  };
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wantsHtmlResponse(request: Request): boolean {
  let pathname = "";
  try {
    pathname = new URL(request.url).pathname.toLowerCase();
  } catch {
    pathname = "";
  }
  if (pathname.startsWith("/api/") || pathname.startsWith("/bff/")) {
    return false;
  }
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("text/html");
}

function generateRequestId(request: Request, explicit?: string): string {
  const fromOption = (explicit || "").trim();
  if (fromOption) {
    return fromOption;
  }
  const fromHeader = (request.headers.get("x-request-id") || "").trim();
  if (fromHeader) {
    return fromHeader;
  }
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `req_${Date.now().toString(36)}`;
}

function describeKoreanNotice(code: DevAccessErrorCode): {
  title: string;
  description: string;
} {
  switch (code) {
    case "DEV_ACCESS_TOKEN_MISSING":
      return {
        title: "개발자 페이지 이메일 인증이 필요합니다",
        description:
          "이 페이지는 Cloudflare Zero Trust 이메일 인증(One-Time Pin)을 완료한 사전 등록 개발자만 접근할 수 있습니다.",
      };
    case "DEV_EMAIL_NOT_ALLOWLISTED":
      return {
        title: "사전 등록되지 않은 계정입니다",
        description:
          "이메일 인증은 확인되었으나 개발자 허용 목록(Allowlist)에 등록되어 있지 않습니다. 운영자에게 이메일 등록을 요청해 주세요.",
      };
    case "DEV_ACCESS_NOT_CONFIGURED":
      return {
        title: "개발자 접근 제어가 아직 구성되지 않았습니다",
        description:
          "보안을 위해 Cloudflare Access 검증 설정이 완료되기 전까지 개발자 페이지 접근이 차단됩니다.",
      };
    case "DEV_ACCESS_TOKEN_INVALID":
    default:
      return {
        title: "인증 토큰을 확인할 수 없습니다",
        description:
          "Cloudflare Access 인증 토큰이 만료되었거나 유효하지 않습니다. 다시 이메일 인증을 진행해 주세요.",
      };
  }
}

function renderDeniedHtml(params: {
  code: DevAccessErrorCode;
  status: number;
  requestId: string;
  teamDomain?: string | null;
}): string {
  const { title, description } = describeKoreanNotice(params.code);
  const safeCode = escapeHtml(params.code);
  const safeRequestId = escapeHtml(params.requestId);
  const safeStatus = String(params.status);
  const loginLink =
    params.teamDomain && params.teamDomain.endsWith(".cloudflareaccess.com")
      ? `<a class="btn" href="https://${escapeHtml(params.teamDomain)}">Cloudflare 이메일 인증으로 이동</a>`
      : "";

  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>접근 제한 | Career Memory Developer</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f172a;
      color: #e2e8f0;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 20px 45px rgba(0, 0, 0, 0.35);
    }
    .badge {
      display: inline-block;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(239, 68, 68, 0.16);
      color: #fca5a5;
      margin-bottom: 12px;
    }
    h1 { font-size: 20px; margin: 0 0 10px; line-height: 1.4; }
    p { font-size: 14px; line-height: 1.65; color: #cbd5e1; margin: 0 0 18px; }
    .meta {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: #94a3b8;
      background: #0f172a;
      border-radius: 8px;
      padding: 10px 12px;
      word-break: break-all;
    }
    .btn {
      display: inline-block;
      margin-top: 16px;
      padding: 10px 16px;
      border-radius: 8px;
      background: #2563eb;
      color: #ffffff;
      text-decoration: none;
      font-size: 14px;
      font-weight: 600;
    }
  </style>
</head>
<body>
  <main class="card" role="alert">
    <span class="badge">HTTP ${safeStatus} · ${safeCode}</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(description)}</p>
    <div class="meta">request_id: ${safeRequestId}</div>
    ${loginLink}
  </main>
</body>
</html>`;
}

/**
 * Builds a hardened `Response` for failed developer-access verification:
 * - Always attaches `Cache-Control: private, no-store`, `CDN-Cache-Control: no-store`,
 *   `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
 * - Returns a Korean HTML access-denied card for browser page navigations (`Accept: text/html`)
 *   and a standard JSON error envelope `{ error: { code, message, retryable: false, request_id } }`
 *   for API / JSON callers.
 */
export function buildDevAccessDeniedResponse(
  decision: Extract<DevAccessDecision, { readonly ok: false }>,
  request: Request,
  options: BuildDevAccessDeniedOptions = {}
): Response {
  const requestId = generateRequestId(request, options.requestId);
  const headers = new Headers();
  for (const [key, value] of BASE_SECURITY_HEADERS) {
    headers.set(key, value);
  }
  headers.set("X-Request-Id", requestId);

  if (wantsHtmlResponse(request)) {
    headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(
      renderDeniedHtml({
        code: decision.code,
        status: decision.status,
        requestId,
        teamDomain: options.teamDomain,
      }),
      {
        status: decision.status,
        headers,
      }
    );
  }

  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(
    JSON.stringify({
      error: {
        code: decision.code,
        message: decision.message,
        retryable: false,
        request_id: requestId,
      },
    }),
    {
      status: decision.status,
      headers,
    }
  );
}
