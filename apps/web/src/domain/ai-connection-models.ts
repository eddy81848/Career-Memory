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
  api_key?: string;
  use_saved_key?: boolean;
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
  available_models?: string[];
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

export interface FetchAiModelsInput {
  provider: AiProviderId;
  api_key?: string;
  model?: string;
}

export interface FetchAiModelsResult {
  ok: boolean;
  provider: AiProviderId;
  models: string[];
  default_model: string;
  deprecated_removed: string[];
  current_model: string | null;
  current_model_available: boolean | null;
  recommended_model: string;
  source: "live" | "fallback";
  latency_ms: number;
  error_code: string | null;
  message: string;
}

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
