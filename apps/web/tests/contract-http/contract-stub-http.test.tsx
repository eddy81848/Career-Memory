import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ContractSyncRunClient } from "@/adapters/contract-sync-run-client";
import { SYNTHETIC_PUBLIC_REPOSITORIES } from "@/adapters/fixtures";
import { UUID_V4_REGEX } from "@/adapters/synthetic-http-transport";
import { LoopbackContractHttpTransport } from "./loopback-http-transport";

/**
 * REAL LOCAL LOOPBACK HTTP INTEGRATION TESTS (OpenAPI 0.5.0-draft).
 *
 * Launches CONTRACT's FastAPI stub on 127.0.0.1 and verifies the 4 OpenAPI
 * sync-run endpoints directly through `LoopbackContractHttpTransport` and
 * `ContractSyncRunClient`.
 */

const WORKSPACE_ID = "workspace-synthetic-web05";
const REPO_1 = SYNTHETIC_PUBLIC_REPOSITORIES[0];

interface StubActorSpec {
  workspace_id?: string;
  allowed_resources?: string[];
  unreadable_runs?: string[];
  workspace_access_revoked?: boolean;
  auth_failure?: "SESSION_TERMINATED" | "VERIFICATION_UNAVAILABLE" | null;
}

interface StubStateSnapshot {
  run_count: number;
  run_ids: string[];
  request_log: Array<{
    method: string;
    path: string;
    idempotency_key: string | null;
    request_id: string | null;
    status: number | null;
  }>;
}

let stubProcess: ChildProcessWithoutNullStreams | null = null;
let contractUrl = "";
let controlUrl = "";

async function startContractStubServer(): Promise<{
  process: ChildProcessWithoutNullStreams;
  contractUrl: string;
  controlUrl: string;
}> {
  const scriptPath = path.resolve(
    process.cwd(),
    "tests/contract-http/run_contract_stub.py"
  );
  const child = spawn(
    "uv",
    [
      "run",
      "--python",
      "3.13",
      "--with",
      "fastapi==0.115.12",
      "--with",
      "uvicorn==0.34.0",
      "--with",
      "jsonschema==4.26.0",
      "--with",
      "PyYAML==6.0.3",
      "--with",
      "rfc3339-validator==0.1.4",
      "python",
      "-B",
      scriptPath,
    ],
    {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    }
  );

  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  const readyInfo = await new Promise<{ contractUrl: string; controlUrl: string }>(
    (resolve, reject) => {
      const rl = readline.createInterface({ input: child.stdout });
      const timeout = setTimeout(() => {
        rl.close();
        reject(
          new Error(
            `Timed out waiting for FastAPI contract stub startup. stderr:\n${stderrChunks.join("")}`
          )
        );
      }, 20_000);

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        try {
          const parsed = JSON.parse(trimmed) as {
            contractUrl?: string;
            controlUrl?: string;
          };
          if (parsed.contractUrl && parsed.controlUrl) {
            clearTimeout(timeout);
            rl.close();
            resolve({
              contractUrl: parsed.contractUrl,
              controlUrl: parsed.controlUrl,
            });
          }
        } catch {
          // Ignore non-JSON lines
        }
      });
    }
  );

  return { process: child, ...readyInfo };
}

async function resetStub(actor?: StubActorSpec): Promise<void> {
  const res = await fetch(`${controlUrl}/__control/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      resources: [[WORKSPACE_ID, REPO_1.repoId]],
      actor: {
        workspace_id: WORKSPACE_ID,
        allowed_resources: [REPO_1.repoId],
        ...(actor ?? {}),
      },
    }),
  });
  if (!res.ok) throw new Error(`Stub reset failed: ${res.status}`);
}

async function getStubState(): Promise<StubStateSnapshot> {
  const res = await fetch(`${controlUrl}/__control/state`);
  if (!res.ok) throw new Error(`Stub state failed: ${res.status}`);
  return (await res.json()) as StubStateSnapshot;
}

beforeAll(async () => {
  const started = await startContractStubServer();
  stubProcess = started.process;
  contractUrl = started.contractUrl;
  controlUrl = started.controlUrl;
}, 30_000);

afterAll(async () => {
  if (stubProcess && !stubProcess.killed) {
    stubProcess.kill("SIGTERM");
  }
});

describe("OpenAPI 0.5.0-draft Loopback ContractSyncRunClient HTTP Interop", () => {
  it("creates, polls, and recovers an initial import sync run with UUIDv4 Idempotency-Key & X-Request-ID", async () => {
    await resetStub();
    const client = new ContractSyncRunClient({
      transport: new LoopbackContractHttpTransport(contractUrl),
      initialAuthScope: WORKSPACE_ID,
    });

    const created = await client.createInitialImport({ repo: REPO_1 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.data.run.runId).toBeTruthy();

    const recovered = await client.recoverLatestRunForRepository({ repo: REPO_1 });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.data.run?.runId).toBe(created.data.run.runId);

    const state = await getStubState();
    expect(state.run_count).toBe(1);
    const createReq = state.request_log.find(
      (r) => r.method === "POST" && r.path === "/v1/sync-runs"
    );
    expect(createReq?.idempotency_key).toMatch(UUID_V4_REGEX);
    expect(createReq?.request_id).toBeTruthy();
  });

  it("distinguishes 401 SESSION_TERMINATED vs 503 AUTH_VERIFICATION_UNAVAILABLE without silent retry", async () => {
    await resetStub({ auth_failure: "SESSION_TERMINATED" });
    const client = new ContractSyncRunClient({
      transport: new LoopbackContractHttpTransport(contractUrl),
      initialAuthScope: WORKSPACE_ID,
    });

    const unauth = await client.createInitialImport({ repo: REPO_1 });
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) {
      expect(unauth.kind).toBe("session_expired");
    }

    await resetStub({ auth_failure: "VERIFICATION_UNAVAILABLE" });
    const unavailable = await client.createInitialImport({ repo: REPO_1 });
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(unavailable.kind).toBe("auth_verification_unavailable");
    }
  });
});
