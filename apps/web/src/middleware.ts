import { NextResponse, type NextRequest } from "next/server";
import {
  EDGE_AUTH_HEADER,
  verifyEdgeAuthHeader,
} from "@/server/bff/edge-auth";
import {
  VERIFIED_DEV_EMAIL_HEADER,
  buildDevAccessDeniedResponse,
  isProtectedDevPath,
  loadDevAccessConfig,
  verifyDeveloperRequest,
  type JwksCache,
} from "@/server/dev-access";

export interface MiddlewareDependencies {
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
  readonly nowSeconds?: number;
  readonly jwksCache?: JwksCache;
}

/**
 * Determines whether Cloudflare Zero Trust Access verification must be enforced
 * for protected developer routes (`/dev*`, `/api/dev*`, `/bff/v1/dev*`).
 *
 * Enforced fail-closed whenever any of the following holds:
 * - `NEXT_PUBLIC_API_MODE === "hosted"`
 * - `CAREER_MEMORY_REQUIRE_EDGE_AUTH === "true"`
 * - `CAREER_MEMORY_DEV_ACCESS_MODE === "cloudflare_access"`
 *
 * Allows local mock/prototype runs (including local Playwright builds where
 * `NODE_ENV === "production"` with `NEXT_PUBLIC_API_MODE=mock`) only when none
 * of the hosted/security flags are active.
 */
export function shouldEnforceDevAccess(
  env: Record<string, string | undefined> = process.env
): boolean {
  const apiMode = (env.NEXT_PUBLIC_API_MODE || "").trim().toLowerCase();
  const requireEdgeAuth = (env.CAREER_MEMORY_REQUIRE_EDGE_AUTH || "")
    .trim()
    .toLowerCase();
  const devAccessMode = (env.CAREER_MEMORY_DEV_ACCESS_MODE || "")
    .trim()
    .toLowerCase();

  return (
    apiMode === "hosted" ||
    requireEdgeAuth === "true" ||
    devAccessMode === "cloudflare_access"
  );
}

function denyDirectCloudRunBypass(
  code: string,
  message: string,
  status = 403
): NextResponse {
  return new NextResponse(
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
      },
    }
  );
}

export async function handleMiddlewareRequest(
  request: NextRequest,
  deps: MiddlewareDependencies = {}
): Promise<NextResponse> {
  const env = deps.env ?? process.env;
  const requireEdgeAuth =
    (env.CAREER_MEMORY_REQUIRE_EDGE_AUTH || "").trim().toLowerCase() === "true";

  if (requireEdgeAuth) {
    const masterSecret = (env.CAREER_MEMORY_ORIGIN_HMAC_SECRET || "").trim();
    if (!masterSecret) {
      return denyDirectCloudRunBypass(
        "EDGE_AUTH_MISCONFIGURED",
        "Edge origin authentication is required but not configured.",
        503
      );
    }

    const verified = await verifyEdgeAuthHeader({
      headerValue: request.headers.get(EDGE_AUTH_HEADER),
      masterOriginHmacSecret: masterSecret,
      method: request.method,
      pathname: request.nextUrl.pathname,
      nowSeconds: deps.nowSeconds,
    });

    if (!verified) {
      return denyDirectCloudRunBypass(
        "EDGE_ORIGIN_AUTH_REQUIRED",
        "Direct Cloud Run access is forbidden; use the official Cloudflare domain.",
        403
      );
    }
  }

  if (isProtectedDevPath(request.nextUrl.pathname)) {
    const forwardedHeaders = new Headers(request.headers);
    // Never trust client-supplied verified developer email headers.
    forwardedHeaders.delete(VERIFIED_DEV_EMAIL_HEADER);

    if (shouldEnforceDevAccess(env)) {
      const enforcedEnv: Record<string, string | undefined> = {
        ...env,
        CAREER_MEMORY_DEV_ACCESS_MODE: "cloudflare_access",
      };
      const devConfig = loadDevAccessConfig(enforcedEnv);
      const decision = await verifyDeveloperRequest(request, {
        env: enforcedEnv,
        config: devConfig,
        fetchImpl: deps.fetchImpl,
        nowSeconds: deps.nowSeconds,
        jwksCache: deps.jwksCache,
      });

      if (!decision.ok) {
        const denied = buildDevAccessDeniedResponse(decision, request, {
          teamDomain: devConfig.teamDomain,
        });
        return new NextResponse(denied.body, {
          status: denied.status,
          headers: denied.headers,
        });
      }

      forwardedHeaders.set(VERIFIED_DEV_EMAIL_HEADER, decision.identity.email);
    }

    return NextResponse.next({
      request: {
        headers: forwardedHeaders,
      },
    });
  }

  return NextResponse.next();
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  return handleMiddlewareRequest(request);
}

export const config = {
  matcher: ["/:path*"],
};
