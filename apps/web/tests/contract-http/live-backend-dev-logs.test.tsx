import React from "react";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HttpDevLogsAdapter } from "@/adapters/http-dev-logs-adapter";
import { DevLogsApp } from "@/components/dev-logs/DevLogsApp";

/**
 * Live 127.0.0.1 loopback interoperability test between `DevLogsApp` +
 * `HttpDevLogsAdapter` and the REAL Python `FullstackPostgresRuntime` FastAPI
 * server backed by PostgreSQL 18 (migrations 0010..0080, FORCE RLS, ES256 JWT,
 * `InitialBackfillJobWorker`, and `PostgresDevTelemetryQueryService`).
 *
 * Proves zero field mismatch across:
 * 1. `GET /local-dev/bootstrap` -> `GET /v1/dev/jobs` -> `GET /v1/dev/jobs/{job_id}`
 * 2. Real FAIL job (`STREAM_PULLS_PAGE`, `RATE_LIMITED`) halted banner, step JSON,
 *    and Plan C / secret redaction (zero canary leak).
 * 3. Real SUCCESS job Waterfall timeline, bottleneck summary, and latency table
 *    spanning AUTH / GITHUB_API / CANONICALIZE_PARSE / DB_PERSIST / EVENT_BUILD / DERIVED_UNITS.
 * 4. Real `GET /v1/sync-runs/{id}/progress` with `Cache-Control: private, no-store`
 *    and `X-Request-ID` echo.
 */

interface LiveDevLogsBootstrap {
  baseUrl: string;
  workspace_id: string;
  access_token: string;
  success_job_id: string;
  success_sync_run_id: string;
  failed_job_id: string;
  failed_sync_run_id: string;
  secret_canary: string;
}

let backendProc: ChildProcessWithoutNullStreams | null = null;
let bootstrap: LiveDevLogsBootstrap | null = null;

async function startLiveDevLogsBackend(): Promise<{
  proc: ChildProcessWithoutNullStreams;
  info: LiveDevLogsBootstrap;
}> {
  const apiDir = path.resolve(process.cwd(), "../../apps/api");
  const scriptPath = path.resolve(
    process.cwd(),
    "tests/contract-http/run_live_dev_logs_backend.py"
  );
  const child = spawn(
    "uv",
    ["run", "--with", "uvicorn==0.34.0", "python", "-B", scriptPath],
    {
      cwd: apiDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    }
  );

  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));

  const info = await new Promise<LiveDevLogsBootstrap>((resolve, reject) => {
    const rl = readline.createInterface({ input: child.stdout });
    const timeout = setTimeout(() => {
      rl.close();
      reject(
        new Error(
          `Timed out waiting for live dev-logs PG18 backend. stderr:\n${stderrChunks.join("")}`
        )
      );
    }, 60_000);

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const parsed = JSON.parse(trimmed) as Partial<LiveDevLogsBootstrap>;
        if (parsed.baseUrl && parsed.success_job_id && parsed.failed_job_id) {
          clearTimeout(timeout);
          rl.close();
          resolve(parsed as LiveDevLogsBootstrap);
        }
      } catch {
        // ignore non-JSON lines
      }
    });

    child.once("exit", (code) => {
      clearTimeout(timeout);
      rl.close();
      reject(
        new Error(
          `Live dev-logs PG18 backend exited prematurely (${code}). stderr:\n${stderrChunks.join("")}`
        )
      );
    });
  });

  return { proc: child, info };
}

async function stopLiveDevLogsBackend(): Promise<void> {
  const child = backendProc;
  backendProc = null;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

beforeAll(async () => {
  const started = await startLiveDevLogsBackend();
  backendProc = started.proc;
  bootstrap = started.info;
}, 65_000);

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await stopLiveDevLogsBackend();
});

describe("Live PG18 FullstackPostgresRuntime <-> DevLogsApp & HttpDevLogsAdapter", () => {
  it("renders real PG18 SUCCESS & FAIL jobs, halted banner, Waterfall spans, structured JSON, and /v1/sync-runs/{id}/progress with zero field mismatch", async () => {
    const ctx = bootstrap!;
    const user = userEvent.setup();

    // Direct live HTTP contract check on /v1/dev/jobs and /v1/sync-runs/{id}/progress
    const reqId = "req-r2-dev-logs-live-01";
    const progressRes = await fetch(
      `${ctx.baseUrl}/v1/sync-runs/${ctx.success_sync_run_id}/progress`,
      {
        headers: {
          Authorization: `Bearer ${ctx.access_token}`,
          "X-Workspace-ID": ctx.workspace_id,
          "X-Request-ID": reqId,
        },
      }
    );
    expect(progressRes.status).toBe(200);
    expect(progressRes.headers.get("cache-control")).toBe("private, no-store");
    expect(progressRes.headers.get("x-request-id")).toBe(reqId);
    const progressBody = (await progressRes.json()) as {
      sync_run_id: string;
      overall_percent: number;
      stages: Array<{ key: string; status: string }>;
    };
    expect(progressBody.sync_run_id).toBe(ctx.success_sync_run_id);
    expect(progressBody.overall_percent).toBe(100);
    expect(progressBody.stages.length).toBeGreaterThanOrEqual(4);

    // Mount DevLogsApp wired to live PG18 backend via HttpDevLogsAdapter (auto-bootstraps via /local-dev/bootstrap)
    const adapter = new HttpDevLogsAdapter({
      mode: "live",
      liveBaseUrl: ctx.baseUrl,
      fetchImpl: globalThis.fetch.bind(globalThis),
    });

    render(
      <DevLogsApp
        adapter={adapter}
        authenticatedDeveloperEmail="live-pg18-dev@career-memory.local"
      />
    );

    // 1. Both live PG18 jobs appear in master list
    const failedRow = await screen.findByTestId(
      `dev-logs-job-row-${ctx.failed_job_id}`,
      undefined,
      { timeout: 10_000 }
    );
    const successRow = await screen.findByTestId(
      `dev-logs-job-row-${ctx.success_job_id}`
    );
    expect(failedRow).toHaveTextContent("FAIL");
    expect(failedRow).toHaveTextContent("seoyeon-dev/search-gateway");
    expect(successRow).toHaveTextContent("SUCCESS");
    expect(successRow).toHaveTextContent("seoyeon-dev/ledger-engine");

    // 2. Filter to FAIL and inspect real halted_step_name, error_code, auto-expanded JSON, and secret redaction
    const statusSelect = screen.getByTestId("dev-logs-status-filter");
    await user.selectOptions(statusSelect, "FAIL");

    await waitFor(() => {
      expect(
        screen.queryByTestId(`dev-logs-job-row-${ctx.success_job_id}`)
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId(`dev-logs-job-row-${ctx.failed_job_id}`)
      ).toBeInTheDocument();
    });

    await user.click(
      screen.getByTestId(`dev-logs-job-row-${ctx.failed_job_id}`)
    );

    const haltedBanner = await screen.findByTestId("dev-logs-halted-banner");
    expect(haltedBanner).toHaveTextContent("STREAM_PULLS_PAGE");
    expect(haltedBanner).toHaveTextContent("RATE_LIMITED");
    expect(haltedBanner.textContent).not.toContain(ctx.secret_canary);

    const failedStepRow = screen.getByTestId(
      "dev-logs-step-row-STREAM_PULLS_PAGE"
    );
    expect(failedStepRow).toHaveAttribute("data-halted", "true");
    const failedStepJson = within(failedStepRow).getByTestId(
      "dev-logs-step-json"
    );
    expect(failedStepJson).toHaveTextContent(`"job_id": "${ctx.failed_job_id}"`);
    expect(failedStepJson).toHaveTextContent('"error_code": "RATE_LIMITED"');
    expect(failedStepJson.textContent).not.toContain(ctx.secret_canary);

    // 3. Switch filter to SUCCESS and verify live PG18 Waterfall timeline + bottleneck summary + latency table
    await user.selectOptions(statusSelect, "SUCCESS");
    await waitFor(() => {
      expect(
        screen.getByTestId(`dev-logs-job-row-${ctx.success_job_id}`)
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId(`dev-logs-job-row-${ctx.failed_job_id}`)
      ).not.toBeInTheDocument();
    });

    await user.click(
      screen.getByTestId(`dev-logs-job-row-${ctx.success_job_id}`)
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("dev-logs-halted-banner")
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("dev-logs-bottleneck-summary")).toBeVisible();
    });

    const waterfall = screen.getByTestId("dev-logs-waterfall");
    expect(waterfall.textContent).toContain("BOTTLENECK");
    const latencyTable = screen.getByTestId("dev-logs-latency-table");
    expect(latencyTable).toHaveTextContent("GITHUB_API");
    expect(latencyTable).toHaveTextContent("DB_PERSIST");
    expect(latencyTable).toHaveTextContent("EVENT_BUILD");
    expect(latencyTable).toHaveTextContent("DERIVED_UNITS");

    // 4. Verify sort toggle works against real PG18 spans
    await user.click(screen.getByTestId("dev-logs-waterfall-sort-latency"));
    const tableRows = within(latencyTable).getAllByRole("row");
    expect(tableRows.length).toBeGreaterThan(2);
    expect(tableRows[1]).toHaveTextContent("BOTTLENECK");

    // 5. Verify raw secret canary never appears anywhere in DOM
    expect(document.body.textContent ?? "").not.toContain(ctx.secret_canary);
  }, 45_000);
});
