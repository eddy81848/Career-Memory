/**
 * Domain models and presets for BYOK LLM API Key connection
 * via encrypted HttpOnly cookie BFF endpoints (`/auth/ai-config`).
 *
 * Security invariants:
 * - Raw API keys are NEVER persisted in localStorage, sessionStorage,
 *   IndexedDB, URL parameters, or browser-readable cookies.
 * - API keys are held only transiently in React component input state
 *   until submitted over same-origin HTTPS/HTTP and cleared immediately.
 */

export type AiProviderId = "gemini" | "groq" | "cerebras" | "openai";

export interface AiProviderPreset {
  provider: AiProviderId;
  label: string;
  default_model: string;
  models: string[];
  free_tier_hint: string;
}

export interface AiConnectionStatus {
  configured: boolean;
  provider: AiProviderId | null;
  model: string | null;
  key_hint: string | null;
  consent_acknowledged: boolean;
  updated_at: string | null;
  presets: AiProviderPreset[];
}

export interface SaveAiConfigInput {
  provider: AiProviderId;
  model: string;
  api_key: string;
  consent_acknowledged: true;
  verify_before_save: true;
}

export interface SaveAiConfigSuccessResponse extends AiConnectionStatus {
  ok: true;
  latency_ms?: number | null;
}

export interface SaveAiConfigErrorResponse {
  ok: false;
  error_code: string;
  message: string;
}

export type SaveAiConfigResult =
  | SaveAiConfigSuccessResponse
  | SaveAiConfigErrorResponse;

export interface DeleteAiConfigSuccessResponse extends AiConnectionStatus {
  ok: true;
}

export type DeleteAiConfigResult =
  | DeleteAiConfigSuccessResponse
  | SaveAiConfigErrorResponse;

export interface AiProviderKeyPortal {
  url: string;
  hostLabel: string;
  shortLabel: string;
}

export const AI_CONFIG_UPDATED_EVENT = "cm:ai-config-updated";

export const AI_PROVIDER_IDS: readonly AiProviderId[] = [
  "gemini",
  "groq",
  "cerebras",
  "openai",
] as const;

export const AI_PROVIDER_KEY_PORTALS: Record<AiProviderId, AiProviderKeyPortal> = {
  gemini: {
    url: "https://aistudio.google.com/apikey",
    hostLabel: "aistudio.google.com",
    shortLabel: "Gemini",
  },
  groq: {
    url: "https://console.groq.com/keys",
    hostLabel: "console.groq.com",
    shortLabel: "Groq",
  },
  cerebras: {
    url: "https://cloud.cerebras.ai/",
    hostLabel: "cloud.cerebras.ai",
    shortLabel: "Cerebras",
  },
  openai: {
    url: "https://platform.openai.com/api-keys",
    hostLabel: "platform.openai.com",
    shortLabel: "OpenAI",
  },
};

export const DEFAULT_AI_PROVIDER_PRESETS: AiProviderPreset[] = [
  {
    provider: "gemini",
    label: "Google Gemini (AI Studio)",
    default_model: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
    free_tier_hint: "무료 티어 제공 · Google AI Studio에서 바로 발급",
  },
  {
    provider: "groq",
    label: "Groq",
    default_model: "llama-3.3-70b-versatile",
    models: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "qwen/qwen3-32b"],
    free_tier_hint: "무료 개발자 티어 · 빠른 응답 속도",
  },
  {
    provider: "cerebras",
    label: "Cerebras",
    default_model: "llama-3.3-70b",
    models: ["llama-3.3-70b", "llama3.1-8b", "qwen-3-32b"],
    free_tier_hint: "무료 개발자 티어 · 초고속 토큰 생성",
  },
  {
    provider: "openai",
    label: "OpenAI",
    default_model: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4.1-mini", "gpt-4.1-nano"],
    free_tier_hint: "선불 크레딧 기반 · 경량 모델 소액 사용 가능",
  },
];

export function isAiProviderId(value: unknown): value is AiProviderId {
  return (
    typeof value === "string" &&
    (AI_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export function createDefaultAiConnectionStatus(
  presets: AiProviderPreset[] = DEFAULT_AI_PROVIDER_PRESETS
): AiConnectionStatus {
  return {
    configured: false,
    provider: null,
    model: null,
    key_hint: null,
    consent_acknowledged: false,
    updated_at: null,
    presets: presets.length > 0 ? presets : DEFAULT_AI_PROVIDER_PRESETS,
  };
}

export function getAiProviderShortLabel(provider: AiProviderId | null): string {
  if (!provider) return "AI";
  return AI_PROVIDER_KEY_PORTALS[provider]?.shortLabel ?? provider;
}

export function getAiProviderLabel(
  provider: AiProviderId | null,
  presets: AiProviderPreset[] = DEFAULT_AI_PROVIDER_PRESETS
): string {
  if (!provider) return "미연결";
  const matched =
    presets.find((p) => p.provider === provider) ??
    DEFAULT_AI_PROVIDER_PRESETS.find((p) => p.provider === provider);
  return matched?.label ?? getAiProviderShortLabel(provider);
}
