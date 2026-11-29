#!/usr/bin/env node
/**
 * Idempotent Cloudflare Zero Trust Access provisioning & verification CLI for
 * Career Memory developer routes (`/dev`, `/api/dev`, `/bff/v1/dev`).
 *
 * Uses Cloudflare Zero Trust Free Plan (`₩0`, up to 50 seats) with the built-in
 * Email One-Time Pin (`onetimepin`) Identity Provider and strict email allowlist policies.
 *
 * Usage:
 *   CF_ACCESS_ALLOWED_EMAILS="dev@example.com" CF_ACCESS_TEAM_DOMAIN="career-memory" \
 *     node infra/cloudflare/scripts/configure-dev-access.mjs --dry-run
 *
 *   CLOUDFLARE_API_TOKEN="..." CLOUDFLARE_ACCOUNT_ID="..." \
 *     CF_ACCESS_ALLOWED_EMAILS="dev@example.com" \
 *     node infra/cloudflare/scripts/configure-dev-access.mjs [--verify]
 */

import { pathToFileURL } from "node:url";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TEAM_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const CF_ACCESS_SUFFIX = ".cloudflareaccess.com";

export const PROTECTED_DEV_APPS = [
  {
    key: "dev-ui",
    nameSuffix: "Console (/dev)",
    path: "/dev",
  },
  {
    key: "dev-api",
    nameSuffix: "API (/api/dev)",
    path: "/api/dev",
  },
  {
    key: "dev-bff",
    nameSuffix: "BFF (/bff/v1/dev)",
    path: "/bff/v1/dev",
  },
];

export function maskSecret(value, visibleTail = 4) {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    return "<not-set>";
  }
  if (trimmed.length <= visibleTail) {
    return "*".repeat(trimmed.length);
  }
  return `${"*".repeat(Math.min(12, trimmed.length - visibleTail))}${trimmed.slice(-visibleTail)}`;
}

export function normalizeTeamDomain(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    return null;
  }
  let host = trimmed.toLowerCase();
  if (/^https?:\/\//i.test(host)) {
    const parsed = new URL(host);
    if (parsed.protocol !== "https:") {
      throw new Error("CF_ACCESS_TEAM_DOMAIN must use https:// when a URL is supplied.");
    }
    host = parsed.hostname.toLowerCase();
  }
  const teamName = host.endsWith(CF_ACCESS_SUFFIX)
    ? host.slice(0, -CF_ACCESS_SUFFIX.length)
    : host;
  if (!TEAM_SUBDOMAIN_RE.test(teamName)) {
    throw new Error(`Invalid CF_ACCESS_TEAM_DOMAIN: "${raw}"`);
  }
  const teamDomain = `${teamName}${CF_ACCESS_SUFFIX}`;
  return {
    teamName,
    teamDomain,
    issuer: `https://${teamDomain}`,
    certsUrl: `https://${teamDomain}/cdn-cgi/access/certs`,
  };
}

export function parseAllowedEmails(raw) {
  const emails = new Set();
  for (const part of String(raw || "").split(",")) {
    const email = part.trim().toLowerCase();
    if (!email) {
      continue;
    }
    if (!EMAIL_RE.test(email)) {
      throw new Error(`Invalid email address in CF_ACCESS_ALLOWED_EMAILS: "${part.trim()}"`);
    }
    emails.add(email);
  }
  return [...emails].sort();
}

export function buildDesiredPlan(env = process.env) {
  const hostname = String(env.CF_ACCESS_HOSTNAME || "career-memory.site")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");

  if (!hostname || /[/?#\s]/.test(hostname)) {
    throw new Error(`Invalid CF_ACCESS_HOSTNAME: "${env.CF_ACCESS_HOSTNAME}"`);
  }

  const allowedEmails = parseAllowedEmails(env.CF_ACCESS_ALLOWED_EMAILS);
  if (allowedEmails.length === 0) {
    throw new Error(
      "CF_ACCESS_ALLOWED_EMAILS must contain at least one pre-registered developer email (comma-separated)."
    );
  }

  const team = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const sessionDuration = String(env.CF_ACCESS_SESSION_DURATION || "24h").trim() || "24h";
  const namePrefix =
    String(env.CF_ACCESS_APP_NAME_PREFIX || "Career Memory Developer").trim() ||
    "Career Memory Developer";

  const identityProvider = {
    name: "One-Time Pin (Email OTP)",
    type: "onetimepin",
    config: {},
  };

  const policyName = "Allow pre-registered Career Memory developers (Email OTP)";
  const includeRules = allowedEmails.map((email) => ({ email: { email } }));

  const applications = PROTECTED_DEV_APPS.map((spec) => ({
    key: spec.key,
    name: `${namePrefix} — ${spec.nameSuffix}`,
    domain: `${hostname}${spec.path}`,
    type: "self_hosted",
    session_duration: sessionDuration,
    auto_redirect_to_identity: true,
    http_only_cookie_attribute: true,
    same_site_cookie_attribute: "lax",
    app_launcher_visible: spec.key === "dev-ui",
    policy: {
      name: policyName,
      decision: "allow",
      precedence: 1,
      include: includeRules,
      exclude: [],
      require: [],
    },
  }));

  return {
    hostname,
    team,
    allowedEmails,
    sessionDuration,
    identityProvider,
    applications,
  };
}

function parseCliArgs(argv) {
  const args = new Set(argv);
  if (args.has("--help") || args.has("-h")) {
    return { mode: "help" };
  }
  const dryRun = args.has("--dry-run");
  const verify = args.has("--verify");
  if (dryRun && verify) {
    throw new Error("Cannot combine --dry-run and --verify in the same invocation.");
  }
  return {
    mode: dryRun ? "dry-run" : verify ? "verify" : "apply",
  };
}

function printUsage() {
  console.log(`Usage:
  node infra/cloudflare/scripts/configure-dev-access.mjs [--dry-run | --verify]

Environment variables:
  CF_ACCESS_ALLOWED_EMAILS    (required) Comma-separated pre-registered developer emails
  CLOUDFLARE_API_TOKEN        (required for apply/--verify) Zero Trust Access API token
  CLOUDFLARE_ACCOUNT_ID       (required for apply/--verify) Cloudflare account ID
  CF_ACCESS_TEAM_DOMAIN       (optional) Zero Trust team name or <team>.cloudflareaccess.com
  CF_ACCESS_HOSTNAME          (optional, default: career-memory.site)
  CF_ACCESS_SESSION_DURATION  (optional, default: 24h)
`);
}

async function cfRequest({ accountId, apiToken, method, path, body, fetchImpl = fetch }) {
  const url = `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}${path}`;
  const res = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  let parsed;
  try {
    parsed = await res.json();
  } catch {
    throw new Error(`Cloudflare API ${method} ${path} returned non-JSON HTTP ${res.status}`);
  }

  if (!res.ok || parsed?.success === false) {
    const errors = Array.isArray(parsed?.errors)
      ? parsed.errors.map((e) => `${e.code ?? "?"}: ${e.message ?? "unknown"}`).join("; ")
      : `HTTP ${res.status}`;
    throw new Error(`Cloudflare API ${method} ${path} failed: ${errors}`);
  }

  return parsed.result;
}

function extractPolicyEmails(policy) {
  const include = Array.isArray(policy?.include) ? policy.include : [];
  const emails = [];
  let hasEveryoneRule = false;
  for (const rule of include) {
    if (rule && typeof rule === "object") {
      if ("everyone" in rule) {
        hasEveryoneRule = true;
      }
      const email = rule?.email?.email;
      if (typeof email === "string" && email.trim()) {
        emails.push(email.trim().toLowerCase());
      }
    }
  }
  return {
    emails: [...new Set(emails)].sort(),
    hasEveryoneRule,
  };
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

async function runVerify({ accountId, apiToken, plan, fetchImpl = fetch }) {
  const findings = [];
  const idps = await cfRequest({
    accountId,
    apiToken,
    method: "GET",
    path: "/access/identity_providers",
    fetchImpl,
  });
  const otpIdp = (Array.isArray(idps) ? idps : []).find(
    (idp) => idp?.type === "onetimepin"
  );
  if (!otpIdp) {
    findings.push("Missing Cloudflare Access One-Time Pin (`onetimepin`) Identity Provider.");
  }

  const apps = await cfRequest({
    accountId,
    apiToken,
    method: "GET",
    path: "/access/apps",
    fetchImpl,
  });
  const appList = Array.isArray(apps) ? apps : [];
  const audTags = [];

  for (const desiredApp of plan.applications) {
    const existing = appList.find(
      (app) =>
        app?.type === "self_hosted" &&
        String(app?.domain || "").toLowerCase() === desiredApp.domain.toLowerCase()
    );
    if (!existing) {
      findings.push(`Missing Access self-hosted app for ${desiredApp.domain}.`);
      continue;
    }

    if (existing.aud) {
      audTags.push({ domain: desiredApp.domain, aud: existing.aud });
    }

    if (otpIdp) {
      const allowedIdps = Array.isArray(existing.allowed_idps) ? existing.allowed_idps : [];
      if (!allowedIdps.includes(otpIdp.id)) {
        findings.push(
          `Access app ${desiredApp.domain} does not restrict allowed_idps to One-Time Pin IdP (${otpIdp.id}).`
        );
      }
    }

    const policies = await cfRequest({
      accountId,
      apiToken,
      method: "GET",
      path: `/access/apps/${encodeURIComponent(existing.id)}/policies`,
      fetchImpl,
    });
    const allowPolicies = (Array.isArray(policies) ? policies : []).filter(
      (p) => p?.decision === "allow"
    );
    if (allowPolicies.length === 0) {
      findings.push(`Access app ${desiredApp.domain} has no allow policy.`);
      continue;
    }

    let matchedAllowlist = false;
    for (const policy of allowPolicies) {
      const { emails, hasEveryoneRule } = extractPolicyEmails(policy);
      if (hasEveryoneRule) {
        findings.push(
          `SECURITY DRIFT: Access app ${desiredApp.domain} policy "${policy.name}" allows everyone!`
        );
      }
      if (arraysEqual(emails, plan.allowedEmails)) {
        matchedAllowlist = true;
      }
    }
    if (!matchedAllowlist) {
      findings.push(
        `Access app ${desiredApp.domain} email allowlist does not match CF_ACCESS_ALLOWED_EMAILS (${plan.allowedEmails.length} email(s)).`
      );
    }
  }

  return {
    compliant: findings.length === 0,
    otpIdpId: otpIdp?.id ?? null,
    audTags,
    findings,
  };
}

async function runApply({ accountId, apiToken, plan, fetchImpl = fetch }) {
  // 1. Ensure One-Time Pin IdP exists
  const idps = await cfRequest({
    accountId,
    apiToken,
    method: "GET",
    path: "/access/identity_providers",
    fetchImpl,
  });
  let otpIdp = (Array.isArray(idps) ? idps : []).find(
    (idp) => idp?.type === "onetimepin"
  );
  if (!otpIdp) {
    otpIdp = await cfRequest({
      accountId,
      apiToken,
      method: "POST",
      path: "/access/identity_providers",
      body: plan.identityProvider,
      fetchImpl,
    });
  }

  // 2. Upsert Self-Hosted Access Applications & Email Allowlist Policies
  const existingApps = await cfRequest({
    accountId,
    apiToken,
    method: "GET",
    path: "/access/apps",
    fetchImpl,
  });
  const appList = Array.isArray(existingApps) ? existingApps : [];
  const results = [];

  for (const desiredApp of plan.applications) {
    const appPayload = {
      name: desiredApp.name,
      domain: desiredApp.domain,
      type: desiredApp.type,
      session_duration: desiredApp.session_duration,
      allowed_idps: [otpIdp.id],
      auto_redirect_to_identity: desiredApp.auto_redirect_to_identity,
      http_only_cookie_attribute: desiredApp.http_only_cookie_attribute,
      same_site_cookie_attribute: desiredApp.same_site_cookie_attribute,
      app_launcher_visible: desiredApp.app_launcher_visible,
    };

    const existing = appList.find(
      (app) =>
        app?.type === "self_hosted" &&
        String(app?.domain || "").toLowerCase() === desiredApp.domain.toLowerCase()
    );

    const savedApp = existing
      ? await cfRequest({
          accountId,
          apiToken,
          method: "PUT",
          path: `/access/apps/${encodeURIComponent(existing.id)}`,
          body: appPayload,
          fetchImpl,
        })
      : await cfRequest({
          accountId,
          apiToken,
          method: "POST",
          path: "/access/apps",
          body: appPayload,
          fetchImpl,
        });

    const policies = await cfRequest({
      accountId,
      apiToken,
      method: "GET",
      path: `/access/apps/${encodeURIComponent(savedApp.id)}/policies`,
      fetchImpl,
    });
    const existingPolicy = (Array.isArray(policies) ? policies : []).find(
      (p) => p?.name === desiredApp.policy.name || p?.decision === "allow"
    );

    const savedPolicy = existingPolicy
      ? await cfRequest({
          accountId,
          apiToken,
          method: "PUT",
          path: `/access/apps/${encodeURIComponent(savedApp.id)}/policies/${encodeURIComponent(existingPolicy.id)}`,
          body: desiredApp.policy,
          fetchImpl,
        })
      : await cfRequest({
          accountId,
          apiToken,
          method: "POST",
          path: `/access/apps/${encodeURIComponent(savedApp.id)}/policies`,
          body: desiredApp.policy,
          fetchImpl,
        });

    results.push({
      domain: savedApp.domain,
      appId: savedApp.id,
      aud: savedApp.aud,
      policyId: savedPolicy.id,
      action: existing ? "updated" : "created",
    });
  }

  return {
    otpIdpId: otpIdp.id,
    applications: results,
    combinedAudEnvValue: results.map((r) => r.aud).filter(Boolean).join(","),
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { mode } = parseCliArgs(argv);
  if (mode === "help") {
    printUsage();
    return 0;
  }

  const plan = buildDesiredPlan(env);
  const apiToken = String(env.CLOUDFLARE_API_TOKEN || "").trim();
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();

  if (mode === "dry-run") {
    const summary = {
      mode: "dry-run",
      credentials: {
        CLOUDFLARE_ACCOUNT_ID: maskSecret(accountId),
        CLOUDFLARE_API_TOKEN: maskSecret(apiToken),
      },
      teamDomain: plan.team?.teamDomain ?? "<set CF_ACCESS_TEAM_DOMAIN>",
      issuer: plan.team?.issuer ?? "<set CF_ACCESS_TEAM_DOMAIN>",
      certsUrl: plan.team?.certsUrl ?? "<set CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs",
      allowedEmailCount: plan.allowedEmails.length,
      allowedEmails: plan.allowedEmails,
      identityProvider: plan.identityProvider,
      applications: plan.applications,
      nextEnvTargets: {
        workerVarsOrSecrets: [
          "CF_ACCESS_TEAM_DOMAIN",
          "CF_ACCESS_AUD",
          "CF_ACCESS_ALLOWED_EMAILS",
        ],
        cmWebEnvVars: [
          "CAREER_MEMORY_DEV_ACCESS_MODE=cloudflare_access",
          "CAREER_MEMORY_CF_ACCESS_TEAM_DOMAIN",
          "CAREER_MEMORY_CF_ACCESS_AUD",
          "CAREER_MEMORY_DEV_ALLOWED_EMAILS",
        ],
      },
    };
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  if (!apiToken || !accountId) {
    throw new Error(
      "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required unless --dry-run is specified."
    );
  }

  if (mode === "verify") {
    const report = await runVerify({ accountId, apiToken, plan });
    console.log(
      JSON.stringify(
        {
          mode: "verify",
          accountId: maskSecret(accountId),
          ...report,
        },
        null,
        2
      )
    );
    return report.compliant ? 0 : 1;
  }

  const applied = await runApply({ accountId, apiToken, plan });
  console.log(
    JSON.stringify(
      {
        mode: "apply",
        accountId: maskSecret(accountId),
        teamDomain: plan.team?.teamDomain ?? null,
        ...applied,
      },
      null,
      2
    )
  );
  return 0;
}

const isDirectExecution =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((err) => {
      console.error(`[configure-dev-access] ERROR: ${err?.message || String(err)}`);
      process.exitCode = 1;
    });
}
