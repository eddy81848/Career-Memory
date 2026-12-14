import type {
  PipelineRepoStateEntry,
  PipelineStateWirePayload,
} from "@/server/bff/pipeline-state";

export type { PipelineRepoStateEntry, PipelineStateWirePayload };

export interface SavePipelineStatePatchInput {
  active_repo_id?: string | null;
  repo_id?: string;
  step?: 1 | 2 | 3 | 4;
  force_regenerate?: boolean;
  claims_after?: string | null;
  exports_after?: string | null;
  delete_repo_id?: string;
}

export interface SavePipelineStateClientResult {
  ok: boolean;
  state?: PipelineStateWirePayload;
  error?: string;
}

function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  if (fetchImpl) return fetchImpl;
  return (...args: Parameters<typeof fetch>) => globalThis.fetch(...args);
}

export async function fetchPipelineState(options?: {
  fetchImpl?: typeof fetch;
}): Promise<PipelineStateWirePayload | null> {
  const fn = resolveFetch(options?.fetchImpl);
  try {
    const res = await fn("/auth/pipeline-state", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<PipelineStateWirePayload>;
    return {
      active_repo_id:
        typeof data.active_repo_id === "string" ? data.active_repo_id : null,
      repos:
        data.repos && typeof data.repos === "object" && !Array.isArray(data.repos)
          ? (data.repos as Record<string, PipelineRepoStateEntry>)
          : {},
      updated_at: typeof data.updated_at === "string" ? data.updated_at : null,
    };
  } catch {
    return null;
  }
}

export async function savePipelineState(
  patch: SavePipelineStatePatchInput,
  options?: {
    csrfToken?: string | null;
    fetchImpl?: typeof fetch;
  }
): Promise<SavePipelineStateClientResult> {
  const fn = resolveFetch(options?.fetchImpl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (options?.csrfToken) {
    headers["X-CSRF-Token"] = options.csrfToken;
  }
  try {
    const res = await fn("/auth/pipeline-state", {
      method: "PUT",
      credentials: "same-origin",
      cache: "no-store",
      headers,
      body: JSON.stringify(patch),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const errObj =
        parsed && typeof parsed.error === "object" && parsed.error !== null
          ? (parsed.error as Record<string, unknown>)
          : null;
      return {
        ok: false,
        error:
          (typeof errObj?.message === "string" ? errObj.message : null) ??
          `파이프라인 상태 저장 실패 (HTTP ${res.status})`,
      };
    }
    return {
      ok: true,
      state: {
        active_repo_id:
          typeof parsed?.active_repo_id === "string"
            ? parsed.active_repo_id
            : null,
        repos:
          parsed?.repos &&
          typeof parsed.repos === "object" &&
          !Array.isArray(parsed.repos)
            ? (parsed.repos as Record<string, PipelineRepoStateEntry>)
            : {},
        updated_at:
          typeof parsed?.updated_at === "string" ? parsed.updated_at : null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : "파이프라인 상태 저장 중 네트워크 오류가 발생했습니다.",
    };
  }
}
