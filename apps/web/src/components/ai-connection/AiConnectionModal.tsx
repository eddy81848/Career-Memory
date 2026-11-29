"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  broadcastAiConnectionUpdated,
  deleteAiConnectionConfig,
  saveAiConnectionConfig,
} from "@/adapters/ai-connection-client";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  InfoTooltip,
} from "@/components/ui";
import {
  AI_PROVIDER_KEY_PORTALS,
  DEFAULT_AI_PROVIDER_PRESETS,
  getAiProviderLabel,
  type AiConnectionStatus,
  type AiProviderId,
  type AiProviderPreset,
} from "@/domain/ai-connection-models";

export interface AiConnectionModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: AiConnectionStatus;
  onStatusChange: (nextStatus: AiConnectionStatus) => void;
  csrfToken?: string | null;
  fetchImpl?: typeof fetch;
}

const CUSTOM_MODEL_OPTION = "__custom__";

const CONSENT_TRANSMISSION_TEXT =
  "공개 저장소의 활동 요약 및 근거 텍스트가 선택한 외부 AI 제공자 API로 전송됨을 이해하고 동의합니다.";

const CONSENT_STORAGE_TEXT =
  "무료 티어 API 키 사용 시 제공자 정책에 따라 입력 내용이 모델 개선에 활용될 수 있으며, 키는 데이터베이스에 저장되지 않고 암호화된 세션 쿠키에만 보관됨을 확인했습니다.";

export function AiConnectionModal({
  open,
  onOpenChange,
  status,
  onStatusChange,
  csrfToken,
  fetchImpl,
}: AiConnectionModalProps) {
  const presets: AiProviderPreset[] = useMemo(
    () =>
      status.presets && status.presets.length > 0
        ? status.presets
        : DEFAULT_AI_PROVIDER_PRESETS,
    [status.presets]
  );

  const initialProvider: AiProviderId =
    status.provider && presets.some((p) => p.provider === status.provider)
      ? status.provider
      : presets[0]?.provider ?? "gemini";

  const [selectedProvider, setSelectedProvider] =
    useState<AiProviderId>(initialProvider);
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    const preset =
      presets.find((p) => p.provider === initialProvider) ?? presets[0];
    if (status.provider === initialProvider && status.model) {
      return preset?.models.includes(status.model)
        ? status.model
        : CUSTOM_MODEL_OPTION;
    }
    return preset?.default_model ?? "";
  });
  const [customModel, setCustomModel] = useState<string>(() => {
    const preset =
      presets.find((p) => p.provider === initialProvider) ?? presets[0];
    if (
      status.provider === initialProvider &&
      status.model &&
      preset &&
      !preset.models.includes(status.model)
    ) {
      return status.model;
    }
    return "";
  });

  // Strictly transient in-memory input state — cleared immediately on save or close
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [consentTransmission, setConsentTransmission] = useState(false);
  const [consentStorage, setConsentStorage] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [discoveredModelsByProvider, setDiscoveredModelsByProvider] = useState<
    Partial<Record<AiProviderId, string[]>>
  >({});

  const activePreset = useMemo(
    () =>
      presets.find((p) => p.provider === selectedProvider) ??
      presets[0] ??
      DEFAULT_AI_PROVIDER_PRESETS[0],
    [presets, selectedProvider]
  );

  const discoveredForProvider = useMemo(
    () => discoveredModelsByProvider[selectedProvider] ?? [],
    [discoveredModelsByProvider, selectedProvider]
  );

  const mergedModels = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const m of activePreset.models) {
      if (!seen.has(m)) {
        seen.add(m);
        list.push(m);
      }
    }
    for (const m of discoveredForProvider) {
      if (!seen.has(m)) {
        seen.add(m);
        list.push(m);
      }
    }
    return list;
  }, [activePreset.models, discoveredForProvider]);

  const prevOpenRef = useRef<boolean>(false);

  // Clear secret input & transient alerts ONLY on open/close transitions
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (!open) {
      setApiKey("");
      setShowKey(false);
      setConsentTransmission(false);
      setConsentStorage(false);
      setErrorMessage(null);
      setSuccessMessage(null);
      setDiscoveredModelsByProvider({});
      return;
    }

    if (!wasOpen && open) {
      const nextProvider: AiProviderId =
        status.provider && presets.some((p) => p.provider === status.provider)
          ? status.provider
          : presets[0]?.provider ?? "gemini";
      const nextPreset =
        presets.find((p) => p.provider === nextProvider) ?? presets[0];

      setSelectedProvider(nextProvider);
      if (status.provider === nextProvider && status.model && nextPreset) {
        if (nextPreset.models.includes(status.model)) {
          setSelectedModel(status.model);
          setCustomModel("");
        } else {
          setSelectedModel(CUSTOM_MODEL_OPTION);
          setCustomModel(status.model);
        }
      } else if (nextPreset) {
        setSelectedModel(nextPreset.default_model);
        setCustomModel("");
      }
      setApiKey("");
      setShowKey(false);
      setErrorMessage(null);
      setSuccessMessage(null);
    }
  }, [open, presets, status.model, status.provider]);

  const handleProviderChange = (provider: AiProviderId) => {
    setSelectedProvider(provider);
    const nextPreset = presets.find((p) => p.provider === provider);
    if (nextPreset) {
      setSelectedModel(nextPreset.default_model);
      setCustomModel("");
    }
    setErrorMessage(null);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setApiKey("");
      setShowKey(false);
    }
    onOpenChange(nextOpen);
  };

  const effectiveModel =
    selectedModel === CUSTOM_MODEL_OPTION
      ? customModel.trim()
      : selectedModel.trim();

  const canSubmit =
    !isSubmitting &&
    !isDisconnecting &&
    consentTransmission &&
    consentStorage &&
    apiKey.trim().length > 0 &&
    effectiveModel.length > 0;

  const handleSaveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    setIsSubmitting(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    const trimmedKey = apiKey.trim();
    const res = await saveAiConnectionConfig(
      {
        provider: selectedProvider,
        model: effectiveModel,
        api_key: trimmedKey,
        consent_acknowledged: true,
        verify_before_save: true,
      },
      { csrfToken, fetchImpl }
    );

    setIsSubmitting(false);

    if (!res.ok) {
      if (res.available_models && res.available_models.length > 0) {
        const discovered = res.available_models;
        setDiscoveredModelsByProvider((prev) => ({
          ...prev,
          [selectedProvider]: discovered,
        }));
      }
      setErrorMessage(res.message);
      return;
    }

    // Immediately clear raw API key from React component state
    setApiKey("");
    setShowKey(false);

    const updatedStatus: AiConnectionStatus = {
      configured: res.configured,
      provider: res.provider,
      model: res.model,
      key_hint: res.key_hint,
      consent_acknowledged: res.consent_acknowledged,
      updated_at: res.updated_at,
      presets: res.presets,
    };

    onStatusChange(updatedStatus);
    broadcastAiConnectionUpdated(updatedStatus);

    const latencyNote =
      typeof res.latency_ms === "number" && Number.isFinite(res.latency_ms)
        ? ` (응답 ${Math.round(res.latency_ms)}ms)`
        : "";
    setSuccessMessage(
      `AI 모델 연결이 확인되어 저장되었습니다${latencyNote}. 이제 핵심 사실 추출과 성과 문장 자동 생성을 바로 사용할 수 있습니다.`
    );
  };

  const handleDisconnect = async () => {
    if (isSubmitting || isDisconnecting) return;
    setIsDisconnecting(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    const res = await deleteAiConnectionConfig({ csrfToken, fetchImpl });
    setIsDisconnecting(false);

    if (!res.ok) {
      setErrorMessage(res.message);
      return;
    }

    setApiKey("");
    setShowKey(false);
    const clearedStatus: AiConnectionStatus = {
      configured: false,
      provider: null,
      model: null,
      key_hint: null,
      consent_acknowledged: false,
      updated_at: null,
      presets: res.presets,
    };

    onStatusChange(clearedStatus);
    broadcastAiConnectionUpdated(clearedStatus);
    setSuccessMessage(
      "AI 모델 연결을 해제했습니다. 암호화된 세션 쿠키에서 API 키가 삭제되었습니다."
    );
  };

  const connectedProviderLabel = getAiProviderLabel(status.provider, presets);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid="ai-connection-modal"
        style={{ maxWidth: 600 }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="section-header__title-wrap">
            <KeyRound className="ui-icon-sm" aria-hidden="true" />
            <DialogTitle>AI 모델 연결 (API 키)</DialogTitle>
            <InfoTooltip
              testId="ai-connection-security-tooltip"
              label="API 키 보관 보안 안내"
              content="입력하신 API 키는 브라우저 저장소(localStorage 등)나 데이터베이스에 저장되지 않으며, 서버의 암호화된 HttpOnly 세션 쿠키에만 보관됩니다."
            />
          </div>
          <DialogDescription>
            사용 중인 AI 제공자의 API 키를 연결하면 확정된 경력 활동에서 핵심
            사실을 추출하고 근거 기반 성과 문장 초안을 자동으로 작성할 수
            있습니다.
          </DialogDescription>
        </DialogHeader>

        {/* Active connection summary + disconnect */}
        {status.configured && (
          <section
            className="subcard"
            data-testid="ai-connected-summary"
            style={{
              background: "var(--tone-success-bg)",
              borderColor: "var(--tone-success-border)",
            }}
          >
            <div className="subcard__header">
              <div className="status-banner__badges">
                <Badge tone="success">
                  <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
                  연결됨
                </Badge>
                <span className="subcard__title">{connectedProviderLabel}</span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="ai-disconnect-button"
                disabled={isDisconnecting || isSubmitting}
                onClick={() => void handleDisconnect()}
              >
                {isDisconnecting ? (
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="ui-icon-xs" aria-hidden="true" />
                )}
                {isDisconnecting ? "연결 해제 중..." : "연결 해제"}
              </Button>
            </div>
            <dl
              className="meta-list meta-list--compact"
              style={{ borderTopColor: "var(--tone-success-border)" }}
            >
              <div>
                <dt>연결된 모델</dt>
                <dd className="mono" data-testid="ai-connected-model">
                  {status.model ?? "-"}
                </dd>
              </div>
              <div>
                <dt>등록된 키</dt>
                <dd className="mono" data-testid="ai-connected-key-hint">
                  {status.key_hint ?? "암호화 보관 중"}
                </dd>
              </div>
            </dl>
          </section>
        )}

        {/* Feedback Banners */}
        {successMessage && (
          <div
            className="status-banner status-banner--success"
            role="status"
            aria-live="polite"
            data-testid="ai-config-success"
          >
            <p className="status-banner__detail" style={{ fontWeight: 500 }}>
              {successMessage}
            </p>
          </div>
        )}

        {errorMessage && (
          <div
            className="inline-alert inline-alert--danger"
            role="alert"
            data-testid="ai-config-error"
          >
            <div>{errorMessage}</div>
            {discoveredForProvider.length > 0 && (
              <div
                data-testid="ai-discovered-models"
                style={{
                  marginTop: 8,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <span style={{ fontSize: "0.78rem", fontWeight: 500 }}>
                  이 API 키로 사용 가능한 모델 (클릭하여 선택):
                </span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {discoveredForProvider.map((modelName) => (
                    <button
                      key={modelName}
                      type="button"
                      className="mono"
                      data-testid={`ai-discovered-model-${modelName}`}
                      onClick={() => {
                        setSelectedModel(modelName);
                        setCustomModel("");
                        setErrorMessage(null);
                      }}
                      style={{
                        padding: "3px 8px",
                        fontSize: "0.75rem",
                        borderRadius: 6,
                        border: "1px solid currentColor",
                        background: "rgba(255, 255, 255, 0.7)",
                        color: "inherit",
                        cursor: "pointer",
                      }}
                    >
                      {modelName}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <form
          onSubmit={(e) => void handleSaveSubmit(e)}
          style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
        >
          {/* Provider selection cards */}
          <fieldset className="repo-fieldset">
            <legend className="field-label" style={{ marginBottom: 6 }}>
              1. AI 제공자 선택
            </legend>
            <div
              className="repo-list"
              role="radiogroup"
              aria-label="AI 제공자 선택"
              data-testid="ai-provider-list"
            >
              {presets.map((preset) => {
                const isSelected = preset.provider === selectedProvider;
                const portal = AI_PROVIDER_KEY_PORTALS[preset.provider];
                return (
                  <label
                    key={preset.provider}
                    className={`repo-option ${
                      isSelected ? "repo-option--selected" : ""
                    }`}
                    data-testid={`ai-provider-option-${preset.provider}`}
                    style={{ padding: "10px 12px" }}
                  >
                    <input
                      type="radio"
                      name="ai-provider"
                      className="repo-option__radio"
                      value={preset.provider}
                      checked={isSelected}
                      data-testid={`ai-provider-radio-${preset.provider}`}
                      onChange={() => handleProviderChange(preset.provider)}
                    />
                    <div className="repo-option__body">
                      <div className="repo-option__top">
                        <span className="repo-option__name">
                          {preset.label}
                        </span>
                        {portal && (
                          <a
                            href={portal.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="field-help"
                            data-testid={`ai-provider-portal-${preset.provider}`}
                            onClick={(e) => e.stopPropagation()}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              color: "var(--text-secondary)",
                              textDecoration: "underline",
                            }}
                          >
                            {portal.hostLabel}
                            <ExternalLink
                              className="ui-icon-xs"
                              aria-hidden="true"
                            />
                          </a>
                        )}
                      </div>
                      <p className="repo-option__meta">
                        {preset.free_tier_hint}
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {/* Model selector */}
          <div className="form-field">
            <label htmlFor="ai-model-select" className="field-label">
              2. 사용할 모델
            </label>
            <select
              id="ai-model-select"
              className="select-input"
              data-testid="ai-model-select"
              value={selectedModel}
              disabled={isSubmitting || isDisconnecting}
              onChange={(e) => {
                setSelectedModel(e.target.value);
                setErrorMessage(null);
              }}
            >
              {mergedModels.map((modelName) => {
                const isPresetDefault = modelName === activePreset.default_model;
                const isDiscoveredOnly = !activePreset.models.includes(modelName);
                return (
                  <option key={modelName} value={modelName}>
                    {modelName}
                    {isPresetDefault
                      ? " (기본 추천)"
                      : isDiscoveredOnly
                      ? " (계정 확인됨)"
                      : ""}
                  </option>
                );
              })}
              <option value={CUSTOM_MODEL_OPTION}>직접 입력...</option>
            </select>

            {selectedModel === CUSTOM_MODEL_OPTION && (
              <input
                type="text"
                className="text-input mono"
                data-testid="ai-custom-model-input"
                placeholder="예: gemini-3.5-flash-lite 또는 모델 식별자"
                value={customModel}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setCustomModel(e.target.value)}
                required
              />
            )}
          </div>

          {/* Masked API key input */}
          <div className="form-field">
            <label htmlFor="ai-api-key-input" className="field-label">
              3. API 키 입력
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                id="ai-api-key-input"
                type={showKey ? "text" : "password"}
                className="text-input mono"
                data-testid="ai-api-key-input"
                placeholder={
                  status.configured
                    ? "새 API 키를 입력하면 기존 연결을 교체합니다"
                    : `${activePreset.label} API 키를 붙여 넣어 주세요`
                }
                value={apiKey}
                autoComplete="off"
                spellCheck={false}
                disabled={isSubmitting || isDisconnecting}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setErrorMessage(null);
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                data-testid="ai-toggle-key-visibility"
                aria-label={showKey ? "API 키 숨기기" : "API 키 표시"}
                disabled={isSubmitting || isDisconnecting}
                onClick={() => setShowKey((prev) => !prev)}
              >
                {showKey ? (
                  <EyeOff className="ui-icon-xs" aria-hidden="true" />
                ) : (
                  <Eye className="ui-icon-xs" aria-hidden="true" />
                )}
              </Button>
            </div>
            <p className="field-help">
              키는 연결 테스트 직후 암호화된 세션 쿠키에만 저장되며, 화면을
              닫거나 저장하면 입력값은 즉시 메모리에서 비워집니다.
            </p>
          </div>

          {/* Two mandatory consent checkboxes */}
          <div
            className="detail-box detail-box--neutral"
            data-testid="ai-consent-section"
          >
            <div className="section-header__title-wrap" style={{ marginBottom: 4 }}>
              <ShieldCheck className="ui-icon-xs" aria-hidden="true" />
              <span className="field-label">필수 확인 및 동의</span>
            </div>
            <ul className="checkbox-list">
              <li>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={consentTransmission}
                    data-testid="ai-consent-transmission"
                    disabled={isSubmitting || isDisconnecting}
                    onChange={(e) => setConsentTransmission(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span>{CONSENT_TRANSMISSION_TEXT}</span>
                </label>
              </li>
              <li>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={consentStorage}
                    data-testid="ai-consent-storage"
                    disabled={isSubmitting || isDisconnecting}
                    onChange={(e) => setConsentStorage(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span>{CONSENT_STORAGE_TEXT}</span>
                </label>
              </li>
            </ul>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="ai-modal-close-button"
              disabled={isSubmitting || isDisconnecting}
              onClick={() => handleOpenChange(false)}
            >
              닫기
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-testid="ai-save-config-button"
              disabled={!canSubmit}
            >
              {isSubmitting && (
                <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
              )}
              {isSubmitting ? "연결 확인 중..." : "연결 테스트 후 저장"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
