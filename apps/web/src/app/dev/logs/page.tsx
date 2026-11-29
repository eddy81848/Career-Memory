import React from "react";
import { headers } from "next/headers";
import type { DevLogsAdapterMode } from "@/adapters/dev-logs-adapter";
import { DevLogsApp } from "@/components/dev-logs/DevLogsApp";
import styles from "@/components/dev-logs/DevLogs.module.css";
import { shouldEnforceDevAccess } from "@/middleware";
import {
  DEFAULT_LOCAL_DEV_EMAIL,
  loadDevAccessConfig,
  verifyDeveloperRequest,
} from "@/server/dev-access";

export const dynamic = "force-dynamic";

function resolveRuntimeMode(): DevLogsAdapterMode {
  const mode = (process.env.NEXT_PUBLIC_API_MODE || "mock")
    .trim()
    .toLowerCase();
  if (mode === "hosted") return "hosted";
  if (mode === "live") return "live";
  return "mock";
}

function resolveLocalDevEmail(): string {
  const configured = (process.env.CAREER_MEMORY_LOCAL_DEV_EMAIL || "")
    .trim()
    .toLowerCase();
  return configured && configured.includes("@")
    ? configured
    : DEFAULT_LOCAL_DEV_EMAIL;
}

export default async function DevLogsPage() {
  const initialMode = resolveRuntimeMode();
  const incomingHeaders = await headers();

  if (shouldEnforceDevAccess(process.env)) {
    const enforcedEnv: Record<string, string | undefined> = {
      ...process.env,
      CAREER_MEMORY_DEV_ACCESS_MODE: "cloudflare_access",
    };
    const devConfig = loadDevAccessConfig(enforcedEnv);
    const requestHeaders = new Headers();
    incomingHeaders.forEach((value, key) => {
      requestHeaders.append(key, value);
    });
    const verificationRequest = new Request(
      "https://career-memory.internal/dev/logs",
      {
        method: "GET",
        headers: requestHeaders,
      }
    );

    const decision = await verifyDeveloperRequest(verificationRequest, {
      env: enforcedEnv,
      config: devConfig,
    });

    if (!decision.ok) {
      return (
        <main className={styles.mainContainer}>
          <section
            className={styles.accessDeniedCard}
            role="alert"
            data-testid="dev-logs-server-denied"
          >
            <div className={styles.accessDeniedHeader}>
              <h1 className={styles.accessDeniedTitle}>
                개발자 전용 콘솔 접근이 차단되었습니다 (HTTP {decision.status})
              </h1>
            </div>
            <p className={styles.accessDeniedMessage}>{decision.message}</p>
            <div className={styles.accessDeniedMeta}>
              <span>error_code: {decision.code}</span>
              <span>gate: Cloudflare Access Server Component Guard</span>
            </div>
            {devConfig.teamDomain &&
              devConfig.teamDomain.endsWith(".cloudflareaccess.com") && (
                <div>
                  <a
                    href={`https://${devConfig.teamDomain}`}
                    className={styles.primaryButton}
                  >
                    Cloudflare 이메일 인증으로 이동
                  </a>
                </div>
              )}
          </section>
        </main>
      );
    }

    return (
      <DevLogsApp
        initialMode={initialMode}
        authenticatedDeveloperEmail={decision.identity.email}
      />
    );
  }

  return (
    <DevLogsApp
      initialMode={initialMode}
      authenticatedDeveloperEmail={resolveLocalDevEmail()}
    />
  );
}
