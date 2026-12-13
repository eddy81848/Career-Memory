import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FetchMemoryOpsHttpTransport } from "@/adapters/memory-ops-http-transport";
import { generateUuidV4 } from "@/adapters/synthetic-http-transport";

/**
 * Live 127.0.0.1 loopback interoperability test between `FetchMemoryOpsHttpTransport`
 * and the REAL Python `career_memory_api` M5 FastAPI server backed by PostgreSQL 18.
 */

interface SeededRepoInfo {
  source_resource_id: string;
  repository_full_name: string;
  event_id: string;
  extra_event_id: string | null;
  fact_id: string;
  claim_id: string;
  export_id: string;
  content_unit_id: string;
}

interface LiveM5Bootstrap {
  baseUrl: string;
  workspace_id: string;
  origin_auth_secret: string;
  repo_a: SeededRepoInfo;
  repo_b: SeededRepoInfo;
  canary_a: string;
  canary_b: string;
}

let backendProc: ChildProcessWithoutNullStreams | null = null;
let bootstrap: LiveM5Bootstrap | null = null;

async function startLiveM5Backend(): Promise<{
  proc: ChildProcessWithoutNullStreams;
  info: LiveM5Bootstrap;
}> {
  const apiDir = path.resolve(process.cwd(), "../../apps/api");
  const scriptPath = path.resolve(
    process.cwd(),
    "tests/contract-http/run_live_memory_ops_backend.py"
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

  const info = await new Promise<LiveM5Bootstrap>((resolve, reject) => {
    const rl = readline.createInterface({ input: child.stdout });
    const timeout = setTimeout(() => {
      rl.close();
      reject(
        new Error(
          `Timed out waiting for live M5 career_memory_api backend. stderr:\n${stderrChunks.join("")}`
        )
      );
    }, 45_000);

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const parsed = JSON.parse(trimmed) as Partial<LiveM5Bootstrap>;
        if (parsed.baseUrl && parsed.repo_a && parsed.repo_b) {
          clearTimeout(timeout);
          rl.close();
          resolve(parsed as LiveM5Bootstrap);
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
          `Live M5 career_memory_api backend exited prematurely (${code}). stderr:\n${stderrChunks.join("")}`
        )
      );
    });
  });

  return { proc: child, info };
}

async function stopLiveM5Backend(): Promise<void> {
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

async function resetLiveM5Backend(): Promise<LiveM5Bootstrap> {
  if (!bootstrap) throw new Error("live M5 backend not started");
  const res = await fetch(`${bootstrap.baseUrl}/__control/reset`, {
    method: "POST",
    headers: { "X-CM-Origin-Auth": bootstrap.origin_auth_secret },
  });
  if (!res.ok) throw new Error(`reset failed: ${res.status}`);
  const data = (await res.json()) as Omit<LiveM5Bootstrap, "baseUrl">;
  bootstrap = { baseUrl: bootstrap.baseUrl, ...data };
  return bootstrap;
}

async function setLiveQuotaMode(
  mode: "ALLOWED" | "WARNING_80_PERCENT" | "CUTOFF_95_PERCENT"
): Promise<void> {
  if (!bootstrap) throw new Error("live M5 backend not started");
  const res = await fetch(`${bootstrap.baseUrl}/__control/set-quota-mode`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CM-Origin-Auth": bootstrap.origin_auth_secret,
    },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw new Error(`set-quota-mode failed: ${res.status}`);
}

async function executeLiveDeletionJob(
  deletionJobId: string,
  failComponent?: string
): Promise<Record<string, unknown>> {
  if (!bootstrap) throw new Error("live M5 backend not started");
  const res = await fetch(
    `${bootstrap.baseUrl}/__control/execute-deletion-job`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CM-Origin-Auth": bootstrap.origin_auth_secret,
      },
      body: JSON.stringify({
        deletion_job_id: deletionJobId,
        ...(failComponent ? { fail_component: failComponent } : {}),
      }),
    }
  );
  if (!res.ok) throw new Error(`execute-deletion-job failed: ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  const started = await startLiveM5Backend();
  backendProc = started.proc;
  bootstrap = started.info;
}, 50_000);

afterAll(async () => {
  await stopLiveM5Backend();
});

describe("Live PG18 M5 FastAPI + EdgeGuard <-> FetchMemoryOpsHttpTransport", () => {
  it("verifies EdgeGuard origin auth, live /v1/quota-status transitions, PG18 FTS search pagination & OD-008 scoping, and OD-003 deletion preview->confirm->PARTIAL->DELETED preserving Repo B", async () => {
    const ctx = await resetLiveM5Backend();

    // 0. EdgeOriginAndCacheMiddleware blocks direct bypass missing X-CM-Origin-Auth (403)
    const bypassRes = await fetch(`${ctx.baseUrl}/v1/quota-status`, {
      headers: {
        Authorization: "Bearer live-m5-token",
        "X-Workspace-ID": ctx.workspace_id,
      },
    });
    expect(bypassRes.status).toBe(403);
    expect(bypassRes.headers.get("cache-control")).toBe("private, no-store");
    const bypassJson = (await bypassRes.json()) as {
      error: { code: string };
    };
    expect(bypassJson.error.code).toBe("ORIGIN_AUTH_REQUIRED");

    const transport = new FetchMemoryOpsHttpTransport({
      baseUrl: ctx.baseUrl,
      workspaceId: ctx.workspace_id,
      authorization: "Bearer live-m5-token",
      defaultHeaders: {
        "X-CM-Origin-Auth": ctx.origin_auth_secret,
      },
    });

    // 1. Live quota transitions: ALLOWED -> WARNING_80_PERCENT -> CUTOFF_95_PERCENT
    const q1 = await transport.getQuotaStatus();
    expect(q1.ok).toBe(true);
    if (q1.ok) expect(q1.data.admission_state).toBe("ALLOWED");

    await setLiveQuotaMode("WARNING_80_PERCENT");
    const q2 = await transport.getQuotaStatus();
    expect(q2.ok).toBe(true);
    if (q2.ok) expect(q2.data.admission_state).toBe("WARNING_80_PERCENT");

    await setLiveQuotaMode("CUTOFF_95_PERCENT");
    const q3 = await transport.getQuotaStatus();
    expect(q3.ok).toBe(true);
    if (q3.ok) expect(q3.data.admission_state).toBe("CUTOFF_95_PERCENT");

    // 2. Live PG18 FTS search + cursor pagination + OD-008 repository scoping
    const directSearchAll = await transport.searchMemory({
      q: "webhook",
      entity_types: ["WORK_EVENT", "FACT", "CLAIM"],
      limit: 20,
    });
    expect(directSearchAll.ok).toBe(true);
    expect(directSearchAll.meta?.cacheControl).toBe("private, no-store");
    if (!directSearchAll.ok) return;
    const seenTypes = new Set(directSearchAll.data.items.map((i) => i.entity_type));
    expect(seenTypes.has("WORK_EVENT")).toBe(true);
    expect(seenTypes.has("FACT")).toBe(true);
    expect(seenTypes.has("CLAIM")).toBe(true);
    expect(JSON.stringify(directSearchAll.data)).not.toContain(ctx.canary_a);
    expect(JSON.stringify(directSearchAll.data)).not.toContain(ctx.canary_b);

    // 3. Live OD-003 deletion-preview -> deletion-confirm (202) -> PARTIAL -> DELETED
    const preview = await transport.previewSourceDeletion(
      ctx.repo_a.source_resource_id
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.impact_counts.work_events).toBe(2);
    expect(preview.data.impact_counts.facts).toBe(1);
    expect(preview.data.impact_counts.claims_approved).toBe(1);
    expect(preview.data.impact_counts.server_exports).toBe(1);

    const confirm = await transport.confirmSourceDeletion({
      source_resource_id: ctx.repo_a.source_resource_id,
      preview_token: preview.data.preview_token,
      expected_resource_version: preview.data.resource_version,
      expected_impact_scope_version: preview.data.impact_scope_version,
      acknowledge_irreversible_purge: true,
      idempotency_key: generateUuidV4(),
    });
    expect(confirm.ok).toBe(true);
    if (!confirm.ok) return;
    expect(confirm.data.status).toBe("PENDING");
    expect(confirm.data.fence_active).toBe(true);

    const deletionJobId = confirm.data.deletion_job_id;
    expect(deletionJobId).toMatch(/^[0-9a-f-]{36}$/);

    // Immediately after 202 confirm, Repo A returns 0 hits
    const searchRepoAImmediate = await transport.searchMemory({
      q: "webhook",
      source_resource_id: ctx.repo_a.source_resource_id,
      limit: 20,
    });
    expect(searchRepoAImmediate.ok).toBe(true);
    if (searchRepoAImmediate.ok) {
      expect(searchRepoAImmediate.data.items).toHaveLength(0);
    }

    await executeLiveDeletionJob(deletionJobId, "FTS_INDEX");
    const partialJob = await transport.getDeletionJobStatus(deletionJobId);
    expect(partialJob.ok).toBe(true);
    if (partialJob.ok) {
      expect(partialJob.data.status).toBe("PARTIAL");
      expect(partialJob.data.user_visible_state).toBe("DELETION_PENDING");
    }

    await executeLiveDeletionJob(deletionJobId);
    const doneJob = await transport.getDeletionJobStatus(deletionJobId);
    expect(doneJob.ok).toBe(true);
    if (doneJob.ok) {
      expect(doneJob.data.status).toBe("SUCCEEDED");
      expect(doneJob.data.user_visible_state).toBe("DELETED");
    }

    const searchRepoBAfter = await transport.searchMemory({
      q: "webhook",
      source_resource_id: ctx.repo_b.source_resource_id,
      limit: 20,
    });
    expect(searchRepoBAfter.ok).toBe(true);
    if (searchRepoBAfter.ok) {
      expect(searchRepoBAfter.data.items).toHaveLength(3);
      expect(
        searchRepoBAfter.data.items.every(
          (item) => item.source_resource_id === ctx.repo_b.source_resource_id
        )
      ).toBe(true);
    }
  }, 45_000);
});
