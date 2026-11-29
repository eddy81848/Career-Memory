# Cloudflare Edge & Zero Trust Access (`career-memory.site`)

This directory manages the `₩0` Free-Tier Cloudflare Edge Worker (`career-memory-edge`) and the declarative Cloudflare Zero Trust Access Email OTP (`onetimepin`) setup that protects Career Memory's developer routes (`/dev*`, `/api/dev*`, `/bff/v1/dev*`).

## 1. Two-Layer Defense-in-Depth Architecture

1. **Layer 1 — Cloudflare Zero Trust Access & Edge Worker (`infra/cloudflare/`)**
   - Cloudflare Zero Trust Free Plan (up to 50 seats, `₩0`) issues short-lived RS256 JWTs (`Cf-Access-Jwt-Assertion` / `CF_Authorization`) only after **One-Time Pin (Email OTP)** verification against a pre-registered email allowlist (`CF_ACCESS_ALLOWED_EMAILS`).
   - Protected routes:
     - `career-memory.site/dev` (covers `/dev` and `/dev/*`, including `/dev/logs`)
     - `career-memory.site/api/dev` (covers `/api/dev` and `/api/dev/*`)
     - `career-memory.site/bff/v1/dev` (covers `/bff/v1/dev` and `/bff/v1/dev/*`)
   - `infra/cloudflare/src/worker.mjs` enforces:
     - HTTP → HTTPS and `www.career-memory.site` → `https://career-memory.site` (`308`)
     - Hard-block on `/internal` and `/internal/*` (`403`)
     - Origin-lock HMAC signing (`X-CM-Edge-Auth`) toward `https://<masked-cloud-run-origin>`
     - Stripping any client-spoofed `X-CM-Verified-Dev-Email` header on all routes
     - Optional Edge-side RS256 JWKS verification (`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`) when `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` are configured
     - Forwarding `Cf-Access-Jwt-Assertion` untouched so `cm-web` performs independent Layer 2 verification
     - Forced `Cache-Control: private, no-store` and `CDN-Cache-Control: no-store` on all developer, auth, and BFF routes

2. **Layer 2 — Next.js Server-Side Verification (`apps/web/src/server/dev-access/`)**
   - Independently verifies `Cf-Access-Jwt-Assertion` using WebCrypto (`crypto.subtle`) RS256 JWKS verification (`iss`, `aud`, `exp`, `nbf`, `iat`, non-empty `email`, and `CAREER_MEMORY_DEV_ALLOWED_EMAILS`).
   - Fails closed (`cloudflare_access` mode forced) whenever `NODE_ENV=production` or `NEXT_PUBLIC_API_MODE=hosted`, even if `CAREER_MEMORY_DEV_ACCESS_MODE=local_dev` is present.

## 2. Provisioning & Verifying Cloudflare Zero Trust Access

All credentials are read strictly from environment variables and masked in output. Never commit API tokens, account IDs, or Cloud Run origin URLs to Git.

### Dry-Run (No Network Calls)

```bash
CF_ACCESS_ALLOWED_EMAILS="dev@example.com,ops@example.com" \
CF_ACCESS_TEAM_DOMAIN="career-memory" \
node infra/cloudflare/scripts/configure-dev-access.mjs --dry-run
```

### Live Apply (Idempotent Create / Update)

Requires a Cloudflare API token with `Account: Access: Apps and Policies: Edit` and `Account: Access: Organizations, Identity Providers, and Groups: Edit`.

```bash
CLOUDFLARE_API_TOKEN="<cf-api-token>" \
CLOUDFLARE_ACCOUNT_ID="<cf-account-id>" \
CF_ACCESS_TEAM_DOMAIN="<team-name>" \
CF_ACCESS_ALLOWED_EMAILS="dev@example.com,ops@example.com" \
node infra/cloudflare/scripts/configure-dev-access.mjs
```

Record the printed `combinedAudEnvValue` (comma-separated Access Application AUD tags) for both the Edge Worker and Cloud Run `cm-web`.

### Drift Verification

```bash
CLOUDFLARE_API_TOKEN="<cf-api-token>" \
CLOUDFLARE_ACCOUNT_ID="<cf-account-id>" \
CF_ACCESS_ALLOWED_EMAILS="dev@example.com,ops@example.com" \
node infra/cloudflare/scripts/configure-dev-access.mjs --verify
```

## 3. Environment Variables & Secrets Reference

### Cloudflare Edge Worker (`wrangler secret put`)

| Binding | Required | Purpose |
| --- | --- | --- |
| `CF_UPSTREAM_WEB_ORIGIN` | Yes | Masked upstream origin (`https://<masked-cloud-run-origin>`) |
| `CF_EDGE_AUTH_SECRET` | Yes | Derived `cm-cloudflare-edge-v1` HMAC subkey |
| `CF_ACCESS_TEAM_DOMAIN` | Recommended | `<team>.cloudflareaccess.com` (enables Layer 1 Edge JWT verification) |
| `CF_ACCESS_AUD` | Recommended | Comma-separated AUD tags from `configure-dev-access.mjs` |
| `CF_ACCESS_ALLOWED_EMAILS` | Optional | Extra Edge-side comma-separated email allowlist |

### Cloud Run `cm-web` (`apps/web/src/server/dev-access/`)

| Variable | Default / Production Behavior | Purpose |
| --- | --- | --- |
| `CAREER_MEMORY_DEV_ACCESS_MODE` | `cloudflare_access` (forced in prod/hosted) | Set to `local_dev` only on local non-production workstations |
| `CAREER_MEMORY_CF_ACCESS_TEAM_DOMAIN` | Required in `cloudflare_access` | `<team>` or `<team>.cloudflareaccess.com` |
| `CAREER_MEMORY_CF_ACCESS_AUD` | Required in `cloudflare_access` | Comma-separated Cloudflare Access Application AUD tags |
| `CAREER_MEMORY_DEV_ALLOWED_EMAILS` | Recommended | Comma-separated pre-registered developer emails (case-insensitive) |

## 4. Local Verification Commands

```bash
node --test infra/cloudflare/test/worker.test.mjs
CF_ACCESS_ALLOWED_EMAILS="dev@example.com" CF_ACCESS_TEAM_DOMAIN="career-memory" \
  node infra/cloudflare/scripts/configure-dev-access.mjs --dry-run
```
