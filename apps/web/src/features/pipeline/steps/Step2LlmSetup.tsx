"use client";

import React, { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldCheck,
  Sparkles,
  Unlink,
} from "lucide-react";
import {
  AI_PROVIDER_KEY_PORTALS,
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import type { LlmConnectionConfig } from "../types";

export interface Step2LlmSetupProps {
  llm: LlmConnectionConfig;
  lockedRepoFullName: string | null;
  onSaveLlm: (input: {
    provider: AiProviderId;
    model: string;
    apiKey: string;
  }) => Promise<SaveAiConfigResult>;
  onDisconnectLlm: () => Promise<void>;
  onContinueNext: () => void;
}

export function Step2LlmSetup({
  llm,
  lockedRepoFullName,
  onSaveLlm,
  onDisconnectLlm,
  onContinueNext,
}: Step2LlmSetupProps) {
  const presets =
    llm.presets.length > 0 ? llm.presets : DEFAULT_AI_PROVIDER_PRESETS;

  const [selectedProvider, setSelectedProvider] = useState<AiProviderId>(
    llm.provider ?? "gemini"
  );
  const currentPreset = useMemo(
    () =>
      presets.find((p) => p.provider === selectedProvider) ?? presets[0],
    [presets, selectedProvider]
  );

  const [modelInput, setModelInput] = useState<string>(
    llm.provider === selectedProvider && llm.model
      ? llm.model
      : currentPreset.default_model
  );
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [consentPublicSend, setConsentPublicSend] = useState(
    llm.consentAcknowledged
  );
  const [consentProviderPolicy, setConsentProviderPolicy] = useState(
    llm.consentAcknowledged
  );
  const [submitting, setSubmitting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [errorState, setErrorState] = useState<{
    code: string;
    message: string;
    availableModels?: string[];
  } | null>(null);
  const [showEditForm, setShowEditForm] = useState(!llm.configured);

  const handleSelectProvider = (providerId: AiProviderId) => {
    setSelectedProvider(providerId);
    const preset = presets.find((p) => p.provider === providerId);
    if (preset) {
      setModelInput(preset.default_model);
    }
    setErrorState(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKeyInput.trim()) {
      setErrorState({
        code: "MISSING_API_KEY",
        message: "API 키를 입력해 주세요.",
      });
      return;
    }
    if (!consentPublicSend || !consentProviderPolicy) {
      setErrorState({
        code: "CONSENT_REQUIRED",
        message: "외부 LLM 전송 및 공급자 정책 동의 체크박스를 모두 확인해 주세요.",
      });
      return;
    }

    setSubmitting(true);
    setErrorState(null);
    const result = await onSaveLlm({
      provider: selectedProvider,
      model: modelInput.trim() || currentPreset.default_model,
      apiKey: apiKeyInput.trim(),
    });
    setSubmitting(false);

    if (!result.ok) {
      setErrorState({
        code: result.error_code,
        message: result.message,
        availableModels: result.available_models,
      });
      return;
    }

    // Security: clear raw API key from React component state immediately
    setApiKeyInput("");
    setShowEditForm(false);
  };

  const portal = AI_PROVIDER_KEY_PORTALS[selectedProvider];

  return (
    <section className="cm-step-canvas" data-testid="step-2-llm-setup">
      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">STEP 2 OF 5 · BYOK LLM API</p>
          <h1 className="cm-step-title">LLM API 키 연동 및 모델 검증</h1>
          <p className="cm-step-desc">
            사용할 AI 공급자와 API 키를 실시간 검증합니다. 키는 DB나 브라우저
            저장소에 남지 않고 사용자 세션 귀속 암호화 쿠키로만 보호됩니다.
          </p>
        </div>
      </div>

      {llm.configured && !showEditForm ? (
        <Card data-testid="llm-connected-summary">
          <CardContent>
            <div className="cm-connected-box">
              <div className="cm-connected-box__left">
                <CheckCircle2
                  className="ui-icon-sm cm-text-success"
                  aria-hidden="true"
                />
                <div>
                  <div className="cm-connected-box__badges">
                    <Badge tone="success">실시간 연결 검증 완료</Badge>
                    <Badge tone="neutral" className="mono">
                      {llm.provider?.toUpperCase()} · {llm.model}
                    </Badge>
                    {llm.keyHint ? (
                      <Badge tone="neutral" className="mono">
                        Key {llm.keyHint}
                      </Badge>
                    ) : null}
                  </div>
                  <h2 className="cm-connected-box__title">
                    AI 성과 문장 생성 모델이 준비되었습니다
                  </h2>
                  <p className="cm-connected-box__sub">
                    {llm.latencyMs
                      ? `연결 응답 속도 ${llm.latencyMs}ms · `
                      : ""}
                    {lockedRepoFullName
                      ? `고정된 레포지토리(${lockedRepoFullName}) 분석 단계로 이어서 진행할 수 있습니다.`
                      : "다음 단계에서 분석할 GitHub 공개 레포지토리를 선택합니다."}
                  </p>
                </div>
              </div>

              <div className="cm-connected-box__actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowEditForm(true)}
                  data-testid="llm-change-key-btn"
                >
                  키 · 모델 변경
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disconnecting}
                  onClick={async () => {
                    setDisconnecting(true);
                    await onDisconnectLlm();
                    setDisconnecting(false);
                    setShowEditForm(true);
                  }}
                >
                  <Unlink className="ui-icon-xs" aria-hidden="true" />
                  연결 해제
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  onClick={onContinueNext}
                  data-testid="step-2-continue-btn"
                >
                  Step 3 · 레포지토리로 이동
                  <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : (
        <form onSubmit={handleSubmit} className="cm-form-stack">
          <div className="cm-provider-grid" role="radiogroup" aria-label="LLM 공급자 선택">
            {presets.map((preset) => {
              const active = preset.provider === selectedProvider;
              return (
                <button
                  key={preset.provider}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`cm-provider-card ${active ? "cm-provider-card--active" : ""}`}
                  onClick={() => handleSelectProvider(preset.provider)}
                  data-testid={`provider-card-${preset.provider}`}
                >
                  <div className="cm-provider-card__top">
                    <span className="cm-provider-card__name">{preset.label}</span>
                    {preset.provider === "gemini" ? (
                      <Badge tone="info">추천</Badge>
                    ) : null}
                  </div>
                  <p className="cm-provider-card__hint">{preset.free_tier_hint}</p>
                  <span className="cm-provider-card__model mono">
                    기본: {preset.default_model}
                  </span>
                </button>
              );
            })}
          </div>

          <Card>
            <CardContent>
              <div className="cm-field-grid">
                <div className="cm-field">
                  <div className="cm-field__label-row">
                    <label htmlFor="cm-llm-model" className="cm-field__label">
                      모델 ID
                    </label>
                    <span className="cm-field__hint">
                      프리셋 선택 또는 직접 입력
                    </span>
                  </div>
                  <input
                    id="cm-llm-model"
                    type="text"
                    className="cm-input mono"
                    value={modelInput}
                    onChange={(e) => setModelInput(e.target.value)}
                    placeholder={currentPreset.default_model}
                    data-testid="llm-model-input"
                  />
                  <div className="cm-chip-row">
                    {currentPreset.models.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`cm-chip mono ${modelInput === m ? "cm-chip--active" : ""}`}
                        onClick={() => {
                          setModelInput(m);
                          setErrorState(null);
                        }}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="cm-field">
                  <div className="cm-field__label-row">
                    <label htmlFor="cm-llm-apikey" className="cm-field__label">
                      {currentPreset.label} API 키
                    </label>
                    <a
                      href={portal.url}
                      target="_blank"
                      rel="noreferrer"
                      className="cm-inline-link"
                    >
                      {portal.hostLabel}에서 발급
                      <ExternalLink className="ui-icon-xs" aria-hidden="true" />
                    </a>
                  </div>
                  <div className="cm-input-group">
                    <KeyRound
                      className="ui-icon-sm cm-input-group__icon"
                      aria-hidden="true"
                    />
                    <input
                      id="cm-llm-apikey"
                      type={showKey ? "text" : "password"}
                      autoComplete="off"
                      spellCheck={false}
                      className="cm-input cm-input--with-icon mono"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder="API 키를 붙여넣으세요 (전송 후 입력란 즉시 초기화)"
                      data-testid="llm-apikey-input"
                    />
                    <button
                      type="button"
                      className="cm-input-group__toggle"
                      aria-label={showKey ? "API 키 숨기기" : "API 키 표시"}
                      onClick={() => setShowKey((prev) => !prev)}
                    >
                      {showKey ? (
                        <EyeOff className="ui-icon-xs" aria-hidden="true" />
                      ) : (
                        <Eye className="ui-icon-xs" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {/* Security Assurance Box (N-02) */}
              <div className="cm-security-strip">
                <ShieldCheck className="ui-icon-sm cm-text-success" aria-hidden="true" />
                <span>
                  <strong>키 보안 보장:</strong> API 키는 서버 DB·로그·브라우저
                  LocalStorage에 절대 저장되지 않으며, AES-256-GCM 암호화{" "}
                  <code className="mono">HttpOnly</code> 쿠키로만 보호됩니다.
                </span>
              </div>

              {/* Mandatory Dual Consent Checkboxes (N-02) */}
              <div className="cm-consent-stack">
                <label className="cm-checkbox-row">
                  <input
                    type="checkbox"
                    checked={consentPublicSend}
                    onChange={(e) => setConsentPublicSend(e.target.checked)}
                    data-testid="llm-consent-transmission"
                  />
                  <span>
                    선택한 공개 저장소의 PR·커밋 요약 정보가 선택한 외부 LLM
                    공급자로 전송되며, 외부 전송 후 회수할 수 없음을 이해하고
                    동의합니다.
                  </span>
                </label>
                <label className="cm-checkbox-row">
                  <input
                    type="checkbox"
                    checked={consentProviderPolicy}
                    onChange={(e) => setConsentProviderPolicy(e.target.checked)}
                    data-testid="llm-consent-policy"
                  />
                  <span>
                    공급자 무료/유료 티어 사용량 한도 및 데이터 처리 정책을
                    확인했습니다.
                  </span>
                </label>
              </div>

              {errorState ? (
                <div
                  className="cm-error-callout"
                  role="alert"
                  data-testid="llm-error-callout"
                >
                  <AlertCircle className="ui-icon-sm" aria-hidden="true" />
                  <div className="cm-error-callout__body">
                    <p className="cm-error-callout__title">{errorState.code}</p>
                    <p className="cm-error-callout__msg">{errorState.message}</p>
                    {errorState.availableModels &&
                    errorState.availableModels.length > 0 ? (
                      <div
                        className="cm-discovered-models"
                        data-testid="llm-discovered-models"
                      >
                        <span className="cm-discovered-models__label">
                          사용 가능한 모델 (클릭하여 즉시 선택):
                        </span>
                        <div className="cm-chip-row">
                          {errorState.availableModels.map((modelId) => (
                            <button
                              key={modelId}
                              type="button"
                              className="cm-chip cm-chip--discovered mono"
                              onClick={() => {
                                setModelInput(modelId);
                                setErrorState(null);
                              }}
                              data-testid={`discovered-model-${modelId}`}
                            >
                              <Sparkles className="ui-icon-xs" aria-hidden="true" />
                              {modelId}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="cm-form-footer">
                {llm.configured ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setShowEditForm(false)}
                  >
                    취소
                  </Button>
                ) : (
                  <span className="cm-form-footer__note">
                    연결 테스트 통과 후 자동으로 다음 단계로 이동합니다.
                  </span>
                )}
                <Button
                  type="submit"
                  variant="primary"
                  disabled={submitting}
                  data-testid="llm-verify-save-btn"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                      API 키 연결 검증 중...
                    </>
                  ) : (
                    <>
                      API 키 검증 및 저장
                      <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                    </>
                  )}
                </Button>
              </div>
            </CardContent>
          </Card>
        </form>
      )}
    </section>
  );
}
