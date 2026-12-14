import {
  AI_CONFIG_UPDATED_EVENT,
  createDefaultAiConnectionStatus,
  DEFAULT_AI_PROVIDER_PRESETS,
  isAiProviderId,
  type AiConnectionStatus,
  type AiProviderPreset,
  type DeleteAiConfigResult,
  type FetchAiModelsInput,
  type FetchAiModelsResult,
  type SaveAiConfigInput,
  type SaveAiConfigResult,
} from "@/domain/ai-connection-models";

/**
 * Same-origin BFF client for `/auth/ai-config` (Track A contract parity).
 *
 * Security invariants:
 * - Strictly same-origin requests with `credentials: "include"` and `cache: "no-store"`.
 * - Attaches `X-CSRF-Token` on state-changing `POST` and `DELETE` calls when provided.
 * - ZERO `localStorage`, `sessionStorage`, `document.cookie`, or console logging of API keys.
 * - Gracefully degrades on HTTP 404 or offline/demo mode to disconnected default presets.
 */

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function normalizePresets(raw: unknown): AiProviderPreset[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return DEFAULT_AI_PROVIDER_PRESETS;
  }

  const normalized: AiProviderPreset[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || !isAiProviderId(rec.provider)) continue;
    const fallback = DEFAULT_AI_PROVIDER_PRESETS.find(
      (p) => p.provider === rec.provider
    );
    const models = Array.isArray(rec.models)
      ? rec.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      : [];
    const defaultModel =
      typeof rec.default_model === "string" && rec.default_model.trim().length > 0
        ? rec.default_model.trim()
        : models[0] ?? fallback?.default_model ?? "";
    const effectiveModels =
      models.length > 0
        ? models.includes(defaultModel)
          ? models
          : [defaultModel, ...models]
        : fallback?.models ?? (defaultModel ? [defaultModel] : []);

    normalized.push({
      provider: rec.provider,
      label:
        typeof rec.label === "string" && rec.label.trim().length > 0
          ? rec.label.trim()
          : fallback?.label ?? rec.provider,
      default_model: defaultModel,
      models: effectiveModels,
      free_tier_hint:
        typeof rec.free_tier_hint === "string" && rec.free_tier_hint.trim().length > 0
          ? rec.free_tier_hint.trim()
          : fallback?.free_tier_hint ?? "",
    });
  }

  return normalized.length > 0 ? normalized : DEFAULT_AI_PROVIDER_PRESETS;
}

export function normalizeAiConnectionStatus(raw: unknown): AiConnectionStatus {
  const rec = asRecord(raw);
  if (!rec) return createDefaultAiConnectionStatus();

  const presets = normalizePresets(rec.presets);
  const configured = Boolean(rec.configured);
  const provider = configured && isAiProviderId(rec.provider) ? rec.provider : null;

  return {
    configured: configured && provider !== null,
    provider,
    model:
      configured && typeof rec.model === "string" && rec.model.trim().length > 0
        ? rec.model.trim()
        : null,
    key_hint:
      configured && typeof rec.key_hint === "string" && rec.key_hint.trim().length > 0
        ? rec.key_hint.trim()
        : null,
    consent_acknowledged: Boolean(rec.consent_acknowledged),
    updated_at:
      typeof rec.updated_at === "string" && rec.updated_at.trim().length > 0
        ? rec.updated_at
        : null,
    presets,
  };
}

async function parseJsonSafe(res: Response): Promise<JsonRecord | null> {
  try {
    const text = await res.text();
    if (!text.trim()) return null;
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

export interface AiConnectionRequestOptions {
  csrfToken?: string | null;
  workspaceId?: string | null;
  fetchImpl?: typeof fetch;
}

function getEffectiveFetch(fetchImpl?: typeof fetch): typeof fetch | null {
  if (fetchImpl) return fetchImpl;
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch.bind(globalThis);
  }
  return null;
}

export async function fetchAiConnectionStatus(
  options?: Pick<AiConnectionRequestOptions, "fetchImpl">
): Promise<AiConnectionStatus> {
  const effectiveFetch = getEffectiveFetch(options?.fetchImpl);
  if (!effectiveFetch) {
    return createDefaultAiConnectionStatus();
  }

  try {
    const res = await effectiveFetch("/auth/ai-config", {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
      },
    });

    if (res.status === 404 || !res.ok) {
      return createDefaultAiConnectionStatus();
    }

    const body = await parseJsonSafe(res);
    return normalizeAiConnectionStatus(body);
  } catch {
    // Graceful fallback in offline/demo/test environments
    return createDefaultAiConnectionStatus();
  }
}

export async function saveAiConnectionConfig(
  input: SaveAiConfigInput,
  options?: AiConnectionRequestOptions
): Promise<SaveAiConfigResult> {
  const effectiveFetch = getEffectiveFetch(options?.fetchImpl);
  if (!effectiveFetch) {
    return {
      ok: false,
      error_code: "FETCH_UNAVAILABLE",
      message: "네트워크 요청을 보낼 수 없는 환경입니다.",
    };
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (options?.csrfToken) {
    headers["X-CSRF-Token"] = options.csrfToken;
  }
  if (options?.workspaceId) {
    headers["X-Workspace-ID"] = options.workspaceId;
  }

  try {
    const res = await effectiveFetch("/auth/ai-config", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers,
      body: JSON.stringify({
        provider: input.provider,
        model: input.model,
        ...(input.use_saved_key
          ? { use_saved_key: true }
          : { api_key: input.api_key ?? "" }),
        consent_acknowledged: true,
        verify_before_save: true,
      }),
    });

    const body = await parseJsonSafe(res);

    if (!res.ok || body?.ok === false) {
      const nestedError =
        body?.error && typeof body.error === "object" && !Array.isArray(body.error)
          ? (body.error as Record<string, unknown>)
          : null;
      const errorCode =
        typeof body?.error_code === "string" && body.error_code.trim().length > 0
          ? body.error_code
          : typeof nestedError?.code === "string" && nestedError.code.trim().length > 0
            ? nestedError.code
            : `HTTP_${res.status}`;
      const message =
        typeof body?.message === "string" && body.message.trim().length > 0
          ? body.message
          : typeof nestedError?.message === "string" && nestedError.message.trim().length > 0
            ? nestedError.message
            : res.status === 404
              ? "현재 데모 환경에서는 API 키 저장 서버(/auth/ai-config)가 비활성화되어 있습니다."
              : "AI 모델 연결 확인에 실패했습니다. API 키와 선택한 모델을 다시 확인해 주세요.";
      const availableModels = Array.isArray(body?.available_models)
        ? body.available_models
            .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
            .map((m) => m.trim())
        : undefined;
      return {
        ok: false,
        error_code: errorCode,
        message,
        ...(availableModels && availableModels.length > 0
          ? { available_models: availableModels }
          : {}),
      };
    }

    const status = normalizeAiConnectionStatus(body);
    const latencyMs =
      typeof body?.latency_ms === "number" ? body.latency_ms : null;

    return {
      ...status,
      ok: true,
      latency_ms: latencyMs,
    };
  } catch {
    return {
      ok: false,
      error_code: "NETWORK_ERROR",
      message: "서버와 통신하지 못했습니다. 네트워크 상태를 확인한 뒤 다시 시도해 주세요.",
    };
  }
}

export async function deleteAiConnectionConfig(
  options?: AiConnectionRequestOptions
): Promise<DeleteAiConfigResult> {
  const effectiveFetch = getEffectiveFetch(options?.fetchImpl);
  if (!effectiveFetch) {
    return {
      ok: false,
      error_code: "FETCH_UNAVAILABLE",
      message: "네트워크 요청을 보낼 수 없는 환경입니다.",
    };
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options?.csrfToken) {
    headers["X-CSRF-Token"] = options.csrfToken;
  }
  if (options?.workspaceId) {
    headers["X-Workspace-ID"] = options.workspaceId;
  }

  try {
    const res = await effectiveFetch("/auth/ai-config", {
      method: "DELETE",
      credentials: "include",
      cache: "no-store",
      headers,
    });

    const body = await parseJsonSafe(res);

    if (!res.ok || body?.ok === false) {
      const nestedError =
        body?.error && typeof body.error === "object" && !Array.isArray(body.error)
          ? (body.error as Record<string, unknown>)
          : null;
      return {
        ok: false,
        error_code:
          typeof body?.error_code === "string" && body.error_code.trim().length > 0
            ? body.error_code
            : typeof nestedError?.code === "string" && nestedError.code.trim().length > 0
              ? nestedError.code
              : `HTTP_${res.status}`,
        message:
          typeof body?.message === "string" && body.message.trim().length > 0
            ? body.message
            : typeof nestedError?.message === "string" && nestedError.message.trim().length > 0
              ? nestedError.message
              : "AI 연결 해제 요청에 실패했습니다. 잠시 후 다시 시도해 주세요.",
      };
    }

    const normalized = normalizeAiConnectionStatus({
      ...body,
      configured: false,
      provider: null,
      model: null,
      key_hint: null,
      consent_acknowledged: false,
      updated_at: null,
    });

    return {
      ...normalized,
      ok: true,
    };
  } catch {
    return {
      ok: false,
      error_code: "NETWORK_ERROR",
      message: "서버와 통신하지 못했습니다. 잠시 후 다시 시도해 주세요.",
    };
  }
}

function buildFallbackModelsResult(
  input: FetchAiModelsInput,
  opts?: { errorCode?: string | null; message?: string }
): FetchAiModelsResult {
  const preset =
    DEFAULT_AI_PROVIDER_PRESETS.find((p) => p.provider === input.provider) ??
    DEFAULT_AI_PROVIDER_PRESETS[0];
  return {
    ok: !opts?.errorCode,
    provider: input.provider,
    models: [...preset.models],
    default_model: preset.default_model,
    deprecated_removed: [],
    current_model: input.model?.trim() || null,
    current_model_available: null,
    recommended_model: preset.default_model,
    source: "fallback",
    latency_ms: 0,
    error_code: opts?.errorCode ?? null,
    message:
      opts?.message ??
      "기본 추천 모델 목록을 표시합니다. API 키를 입력하면 실시간 목록을 조회합니다.",
  };
}

export async function fetchLiveAiModels(
  input: FetchAiModelsInput,
  options?: AiConnectionRequestOptions
): Promise<FetchAiModelsResult> {
  const effectiveFetch = getEffectiveFetch(options?.fetchImpl);
  if (!effectiveFetch) {
    return buildFallbackModelsResult(input, {
      errorCode: "FETCH_UNAVAILABLE",
      message: "네트워크 요청을 보낼 수 없는 환경입니다.",
    });
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (options?.csrfToken) {
    headers["X-CSRF-Token"] = options.csrfToken;
  }
  if (options?.workspaceId) {
    headers["X-Workspace-ID"] = options.workspaceId;
  }

  const payload: Record<string, string> = {
    provider: input.provider,
  };
  if (input.api_key?.trim()) {
    payload.api_key = input.api_key.trim();
  }
  if (input.model?.trim()) {
    payload.model = input.model.trim();
  }

  try {
    const res = await effectiveFetch("/auth/ai-config/models", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers,
      body: JSON.stringify(payload),
    });

    const body = await parseJsonSafe(res);
    const preset =
      DEFAULT_AI_PROVIDER_PRESETS.find((p) => p.provider === input.provider) ??
      DEFAULT_AI_PROVIDER_PRESETS[0];

    if (!body) {
      return buildFallbackModelsResult(input, {
        errorCode: res.ok ? null : `HTTP_${res.status}`,
        message:
          res.status === 404
            ? "현재 환경에서는 실시간 모델 조회 API(/auth/ai-config/models)가 비활성화되어 있습니다."
            : "모델 목록 응답을 해석하지 못해 기본 추천 모델을 표시합니다.",
      });
    }

    const models = Array.isArray(body.models)
      ? body.models
          .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          .map((m) => m.trim())
      : [...preset.models];
    const effectiveModels = models.length > 0 ? models : [...preset.models];
    const deprecatedRemoved = Array.isArray(body.deprecated_removed)
      ? body.deprecated_removed
          .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
          .map((m) => m.trim())
      : [];
    const recommendedModel =
      typeof body.recommended_model === "string" && body.recommended_model.trim()
        ? body.recommended_model.trim()
        : effectiveModels[0] ?? preset.default_model;
    const defaultModel =
      typeof body.default_model === "string" && body.default_model.trim()
        ? body.default_model.trim()
        : recommendedModel;

    const ok = res.ok && body.ok !== false;
    const errorCode =
      !ok && typeof body.error_code === "string" && body.error_code.trim()
        ? body.error_code.trim()
        : !ok
          ? `HTTP_${res.status}`
          : null;

    return {
      ok,
      provider: isAiProviderId(body.provider) ? body.provider : input.provider,
      models: effectiveModels,
      default_model: defaultModel,
      deprecated_removed: deprecatedRemoved,
      current_model:
        typeof body.current_model === "string" && body.current_model.trim()
          ? body.current_model.trim()
          : input.model?.trim() || null,
      current_model_available:
        typeof body.current_model_available === "boolean"
          ? body.current_model_available
          : null,
      recommended_model: recommendedModel,
      source: body.source === "live" ? "live" : "fallback",
      latency_ms:
        typeof body.latency_ms === "number" && Number.isFinite(body.latency_ms)
          ? Math.max(0, Math.round(body.latency_ms))
          : 0,
      error_code: errorCode,
      message:
        typeof body.message === "string" && body.message.trim()
          ? body.message.trim()
          : ok
            ? `사용 가능한 모델 ${effectiveModels.length}개를 불러왔습니다.`
            : "공급자에서 최신 모델 목록을 불러오지 못했습니다.",
    };
  } catch {
    return buildFallbackModelsResult(input, {
      errorCode: "NETWORK_ERROR",
      message: "서버와 통신하지 못해 기본 추천 모델을 표시합니다.",
    });
  }
}

export function broadcastAiConnectionUpdated(status: AiConnectionStatus): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<AiConnectionStatus>(AI_CONFIG_UPDATED_EVENT, {
      detail: status,
    })
  );
}

export function subscribeAiConnectionUpdated(
  listener: (status: AiConnectionStatus) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const customEvent = event as CustomEvent<AiConnectionStatus>;
    if (customEvent.detail) {
      listener(customEvent.detail);
    }
  };
  window.addEventListener(AI_CONFIG_UPDATED_EVENT, handler);
  return () => {
    window.removeEventListener(AI_CONFIG_UPDATED_EVENT, handler);
  };
}
