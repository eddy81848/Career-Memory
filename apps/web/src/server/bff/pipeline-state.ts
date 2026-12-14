import type { BffConfig } from "@/server/bff/config";
import {
  MAX_PIPELINE_STATE_REPOS,
  PIPELINE_STATE_COOKIE_AAD,
  decryptPipelineStateCookie,
  encryptPipelineStateCookie,
  isValidPipelineStateEnvelope,
  parseCookieHeader,
  serializeClearCookie,
  serializeCookie,
  timingSafeEqualStrings,
  type PipelineRepoStateEntry,
  type PipelineStateEnvelope,
} from "@/server/bff/crypto";

export {
  MAX_PIPELINE_STATE_REPOS,
  PIPELINE_STATE_COOKIE_AAD,
  decryptPipelineStateCookie,
  encryptPipelineStateCookie,
  isValidPipelineStateEnvelope,
  type PipelineRepoStateEntry,
  type PipelineStateEnvelope,
};

const SAFE_REPO_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export interface PipelineStateWirePayload {
  active_repo_id: string | null;
  repos: Record<string, PipelineRepoStateEntry>;
  updated_at: string | null;
}

export type SavePipelineStateValidationResult =
  | {
      ok: true;
      active_repo_id?: string | null;
      upsert_repo?: {
        repo_id: string;
        step: 1 | 2 | 3 | 4;
        force_regenerate: boolean;
        claims_after?: string | null;
        exports_after?: string | null;
      };
      delete_repo_id?: string;
    }
  | {
      ok: false;
      error_code: string;
      message: string;
    };

export function buildEmptyPipelineStatePayload(): PipelineStateWirePayload {
  return {
    active_repo_id: null,
    repos: {},
    updated_at: null,
  };
}

export function buildPipelineStateWirePayload(
  envelope: PipelineStateEnvelope
): PipelineStateWirePayload {
  return {
    active_repo_id: envelope.active_repo_id,
    repos: envelope.repos,
    updated_at: envelope.updated_at,
  };
}

function isValidIsoOrNull(value: unknown): value is string | null {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string" || value.length === 0 || value.length > 64) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

export function validateSavePipelineStateInput(
  raw: Record<string, unknown> | null
): SavePipelineStateValidationResult {
  if (!raw) {
    return {
      ok: false,
      error_code: "INVALID_REQUEST_BODY",
      message: "요청 본문이 올바른 JSON 형식이 아닙니다.",
    };
  }

  let activeRepoId: string | null | undefined;
  if ("active_repo_id" in raw) {
    if (raw.active_repo_id === null) {
      activeRepoId = null;
    } else if (
      typeof raw.active_repo_id === "string" &&
      SAFE_REPO_ID_RE.test(raw.active_repo_id.trim())
    ) {
      activeRepoId = raw.active_repo_id.trim();
    } else {
      return {
        ok: false,
        error_code: "INVALID_REPO_ID",
        message: "유효하지 않은 active_repo_id 형식입니다.",
      };
    }
  }

  let deleteRepoId: string | undefined;
  if (raw.delete_repo_id !== undefined && raw.delete_repo_id !== null) {
    if (
      typeof raw.delete_repo_id !== "string" ||
      !SAFE_REPO_ID_RE.test(raw.delete_repo_id.trim())
    ) {
      return {
        ok: false,
        error_code: "INVALID_REPO_ID",
        message: "유효하지 않은 delete_repo_id 형식입니다.",
      };
    }
    deleteRepoId = raw.delete_repo_id.trim();
  }

  let upsertRepo:
    | {
        repo_id: string;
        step: 1 | 2 | 3 | 4;
        force_regenerate: boolean;
        claims_after?: string | null;
        exports_after?: string | null;
      }
    | undefined;

  if (raw.repo_id !== undefined) {
    if (
      typeof raw.repo_id !== "string" ||
      !SAFE_REPO_ID_RE.test(raw.repo_id.trim())
    ) {
      return {
        ok: false,
        error_code: "INVALID_REPO_ID",
        message: "유효하지 않은 repo_id 형식입니다.",
      };
    }
    const step = raw.step;
    if (step !== 1 && step !== 2 && step !== 3 && step !== 4) {
      return {
        ok: false,
        error_code: "INVALID_STEP",
        message: "step은 1~4 사이의 정수여야 합니다.",
      };
    }
    const forceRegenerate =
      typeof raw.force_regenerate === "boolean" ? raw.force_regenerate : false;
    if (!isValidIsoOrNull(raw.claims_after)) {
      return {
        ok: false,
        error_code: "INVALID_WATERMARK",
        message: "claims_after 타임스탬프 형식이 올바르지 않습니다.",
      };
    }
    if (!isValidIsoOrNull(raw.exports_after)) {
      return {
        ok: false,
        error_code: "INVALID_WATERMARK",
        message: "exports_after 타임스탬프 형식이 올바르지 않습니다.",
      };
    }
    upsertRepo = {
      repo_id: raw.repo_id.trim(),
      step,
      force_regenerate: forceRegenerate,
      ...(raw.claims_after !== undefined
        ? { claims_after: raw.claims_after }
        : {}),
      ...(raw.exports_after !== undefined
        ? { exports_after: raw.exports_after }
        : {}),
    };
  }

  if (
    activeRepoId === undefined &&
    deleteRepoId === undefined &&
    upsertRepo === undefined
  ) {
    return {
      ok: false,
      error_code: "EMPTY_PIPELINE_STATE_PATCH",
      message: "업데이트할 파이프라인 상태 항목이 없습니다.",
    };
  }

  return {
    ok: true,
    ...(activeRepoId !== undefined ? { active_repo_id: activeRepoId } : {}),
    ...(upsertRepo ? { upsert_repo: upsertRepo } : {}),
    ...(deleteRepoId ? { delete_repo_id: deleteRepoId } : {}),
  };
}

export function readPipelineStateFromRequest(
  request: Request,
  config: BffConfig
): { pipelineState: PipelineStateEnvelope | null; hadCookie: boolean } {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const raw = cookies.get(config.pipelineStateCookieName);
  if (raw === undefined) {
    return { pipelineState: null, hadCookie: false };
  }
  const pipelineState = decryptPipelineStateCookie(raw, config.cookieSecret);
  return { pipelineState, hadCookie: true };
}

export function readPipelineStateForSession(
  request: Request,
  config: BffConfig,
  sessionUserSub: string
): PipelineStateEnvelope | null {
  const { pipelineState } = readPipelineStateFromRequest(request, config);
  if (!pipelineState) return null;
  if (!timingSafeEqualStrings(pipelineState.user_sub, sessionUserSub)) {
    return null;
  }
  return pipelineState;
}

export function mergePipelineStateEnvelope(
  existing: PipelineStateEnvelope | null,
  patch: Extract<SavePipelineStateValidationResult, { ok: true }>,
  userSub: string,
  nowIso: string
): PipelineStateEnvelope {
  const repos: Record<string, PipelineRepoStateEntry> = {
    ...(existing?.repos ?? {}),
  };
  let activeRepoId = existing?.active_repo_id ?? null;

  if (patch.delete_repo_id) {
    delete repos[patch.delete_repo_id];
    if (activeRepoId === patch.delete_repo_id) {
      activeRepoId = null;
    }
  }

  if (patch.upsert_repo) {
    const prevEntry = repos[patch.upsert_repo.repo_id];
    repos[patch.upsert_repo.repo_id] = {
      step: patch.upsert_repo.step,
      force_regenerate: patch.upsert_repo.force_regenerate,
      claims_after:
        patch.upsert_repo.claims_after !== undefined
          ? patch.upsert_repo.claims_after
          : prevEntry?.claims_after ?? null,
      exports_after:
        patch.upsert_repo.exports_after !== undefined
          ? patch.upsert_repo.exports_after
          : prevEntry?.exports_after ?? null,
      updated_at: nowIso,
    };
  }

  if (patch.active_repo_id !== undefined) {
    activeRepoId = patch.active_repo_id;
  }

  // Enforce strict cookie size bound by retaining the most recently updated MAX_PIPELINE_STATE_REPOS entries.
  const sortedEntries = Object.entries(repos).sort((a, b) =>
    b[1].updated_at.localeCompare(a[1].updated_at)
  );
  const boundedRepos: Record<string, PipelineRepoStateEntry> = {};
  for (const [repoId, entry] of sortedEntries.slice(0, MAX_PIPELINE_STATE_REPOS)) {
    boundedRepos[repoId] = entry;
  }

  return {
    user_sub: userSub,
    active_repo_id: activeRepoId,
    repos: boundedRepos,
    updated_at: nowIso,
  };
}

export function buildSetPipelineStateCookieHeader(
  envelope: PipelineStateEnvelope,
  config: BffConfig
): string {
  const encrypted = encryptPipelineStateCookie(envelope, config.cookieSecret);
  return serializeCookie({
    name: config.pipelineStateCookieName,
    value: encrypted,
    maxAgeSeconds: config.pipelineStateCookieMaxAgeSeconds,
    secure: config.cookieSecure,
    sameSite: "Lax",
  });
}

export function buildClearPipelineStateCookieHeader(config: BffConfig): string {
  return serializeClearCookie({
    name: config.pipelineStateCookieName,
    secure: config.cookieSecure,
  });
}
