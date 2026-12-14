import type { BffConfig } from "@/server/bff/config";
import {
  AI_CONFIG_COOKIE_AAD,
  AI_MODEL_NAME_RE,
  AI_PROVIDER_IDS,
  decryptAiConfigCookie,
  encryptAiConfigCookie,
  isValidAiConfigEnvelope,
  isValidAiModelName,
  parseCookieHeader,
  serializeClearCookie,
  serializeCookie,
  timingSafeEqualStrings,
  type AiConfigEnvelope,
  type AiProviderId,
} from "@/server/bff/crypto";

export {
  AI_CONFIG_COOKIE_AAD,
  AI_MODEL_NAME_RE,
  AI_PROVIDER_IDS,
  decryptAiConfigCookie,
  encryptAiConfigCookie,
  isValidAiConfigEnvelope,
  isValidAiModelName,
  type AiConfigEnvelope,
  type AiProviderId,
};

export const AI_API_KEY_MIN_LENGTH = 8;
export const AI_API_KEY_MAX_LENGTH = 256;

export interface AiProviderPreset {
  readonly provider: AiProviderId;
  readonly label: string;
  readonly default_model: string;
  readonly models: readonly string[];
  readonly free_tier_hint: string;
}

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    provider: "gemini",
    label: "Google Gemini (AI Studio)",
    default_model: "gemini-3.5-flash-lite",
    models: [
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-3.8-flash",
    ],
    free_tier_hint: "분당 25만 토큰 · 한국어·JSON 안정성 최상",
  },
  {
    provider: "groq",
    label: "Groq",
    default_model: "openai/gpt-oss-120b",
    models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
    free_tier_hint: "일 1,000회 · 초고속 응답",
  },
  {
    provider: "cerebras",
    label: "Cerebras",
    default_model: "gpt-oss-120b",
    models: ["gpt-oss-120b", "qwen-3.8-27b", "inkling-2-small"],
    free_tier_hint: "일 100만 토큰 · 초고속 추론",
  },
  {
    provider: "openai",
    label: "OpenAI",
    default_model: "gpt-6-luna",
    models: ["gpt-6-luna", "gpt-6.2-sol"],
    free_tier_hint: "OpenAI Platform API 키 사용",
  },
] as const;

export function getAiProviderPreset(provider: AiProviderId): AiProviderPreset {
  return (
    AI_PROVIDER_PRESETS.find((preset) => preset.provider === provider) ??
    AI_PROVIDER_PRESETS[0]
  );
}

export interface AiConfigStatusPayload {
  configured: boolean;
  provider: AiProviderId | null;
  model: string | null;
  key_hint: string | null;
  consent_acknowledged: boolean;
  updated_at: string | null;
  presets: readonly AiProviderPreset[];
}

export type SaveAiConfigValidationResult =
  | {
      ok: true;
      provider: AiProviderId;
      model: string;
      apiKey: string | null;
      useSavedKey: boolean;
      consentAcknowledged: true;
      verifyBeforeSave: boolean;
    }
  | {
      ok: false;
      error_code: string;
      message: string;
    };

/**
 * Returns a non-sensitive masked hint for an API key (e.g. `AIza...9xQp`).
 * Never exposes the raw API key.
 */
export function maskApiKeyHint(apiKey: string): string {
  const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
  if (trimmed.length < 12) {
    return "****";
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function buildUnconfiguredAiConfigPayload(): AiConfigStatusPayload {
  return {
    configured: false,
    provider: null,
    model: null,
    key_hint: null,
    consent_acknowledged: false,
    updated_at: null,
    presets: AI_PROVIDER_PRESETS,
  };
}

export function buildConfiguredAiConfigPayload(
  envelope: AiConfigEnvelope
): AiConfigStatusPayload {
  return {
    configured: true,
    provider: envelope.provider,
    model: envelope.model,
    key_hint: maskApiKeyHint(envelope.api_key),
    consent_acknowledged: true,
    updated_at: envelope.updated_at,
    presets: AI_PROVIDER_PRESETS,
  };
}

export function isSupportedAiProvider(value: unknown): value is AiProviderId {
  return (
    typeof value === "string" &&
    (AI_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export function validateSaveAiConfigInput(
  raw: Record<string, unknown> | null
): SaveAiConfigValidationResult {
  if (!raw) {
    return {
      ok: false,
      error_code: "INVALID_REQUEST_BODY",
      message: "요청 본문이 올바른 JSON 형식이 아닙니다.",
    };
  }

  if (raw.consent_acknowledged !== true) {
    return {
      ok: false,
      error_code: "AI_CONSENT_REQUIRED",
      message: "외부 LLM 전송 및 개인정보 처리 안내에 동의해 주세요.",
    };
  }

  const rawProvider =
    typeof raw.provider === "string" ? raw.provider.trim().toLowerCase() : "";
  if (!isSupportedAiProvider(rawProvider)) {
    return {
      ok: false,
      error_code: "INVALID_AI_PROVIDER",
      message: "지원하지 않는 AI 제공자입니다.",
    };
  }

  const rawModel = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!isValidAiModelName(rawModel)) {
    return {
      ok: false,
      error_code: "INVALID_AI_MODEL",
      message: "유효하지 않은 AI 모델 이름입니다.",
    };
  }

  const rawApiKey = typeof raw.api_key === "string" ? raw.api_key.trim() : "";
  const useSavedKey = raw.use_saved_key === true && rawApiKey.length === 0;
  if (!useSavedKey) {
    if (
      rawApiKey.length < AI_API_KEY_MIN_LENGTH ||
      rawApiKey.length > AI_API_KEY_MAX_LENGTH ||
      /\s/.test(rawApiKey)
    ) {
      return {
        ok: false,
        error_code: "INVALID_AI_API_KEY",
        message: "API 키 형식이 올바르지 않습니다.",
      };
    }
  }

  const verifyBeforeSave = raw.verify_before_save !== false;

  return {
    ok: true,
    provider: rawProvider,
    model: rawModel,
    apiKey: useSavedKey ? null : rawApiKey,
    useSavedKey,
    consentAcknowledged: true,
    verifyBeforeSave,
  };
}

export function readAiConfigFromRequest(
  request: Request,
  config: BffConfig
): { aiConfig: AiConfigEnvelope | null; hadCookie: boolean } {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const raw = cookies.get(config.aiConfigCookieName);
  if (raw === undefined) {
    return { aiConfig: null, hadCookie: false };
  }
  const aiConfig = decryptAiConfigCookie(raw, config.cookieSecret);
  return { aiConfig, hadCookie: true };
}

/**
 * Reads and decrypts `cm_ai_cfg` ONLY if it is valid, has `consent_acknowledged === true`,
 * and is bound to the exact active `userSub`.
 */
export function readAiConfigForSession(
  request: Request,
  config: BffConfig,
  userSub: string
): AiConfigEnvelope | null {
  if (!userSub) return null;
  const { aiConfig } = readAiConfigFromRequest(request, config);
  if (!aiConfig) return null;
  if (aiConfig.consent_acknowledged !== true) return null;
  if (!timingSafeEqualStrings(aiConfig.user_sub, userSub)) return null;
  return aiConfig;
}

export function buildSetAiConfigCookieHeader(
  envelope: AiConfigEnvelope,
  config: BffConfig
): string {
  const encrypted = encryptAiConfigCookie(envelope, config.cookieSecret);
  return serializeCookie({
    name: config.aiConfigCookieName,
    value: encrypted,
    secure: config.cookieSecure,
    maxAgeSeconds: config.aiConfigCookieMaxAgeSeconds,
    sameSite: "Lax",
  });
}

export function buildClearAiConfigCookieHeader(config: BffConfig): string {
  return serializeClearCookie({
    name: config.aiConfigCookieName,
    secure: config.cookieSecure,
  });
}
