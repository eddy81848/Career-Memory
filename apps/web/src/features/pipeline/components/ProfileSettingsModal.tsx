"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  GitBranch,
  KeyRound,
  Loader2,
  LogOut,
  ShieldCheck,
  Sparkles,
  Unlink,
  User,
} from "lucide-react";
import {
  AI_PROVIDER_KEY_PORTALS,
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import type {
  AuthAccount,
  GitHubConnectionState,
  LlmConnectionConfig,
  SettingsTabId,
} from "../types";

export interface ProfileSettingsModalProps {
  open: boolean;
  activeTab: SettingsTabId;
  onTabChange: (tab: SettingsTabId) => void;
  onClose: () => void;
  account: AuthAccount | null;
  github: GitHubConnectionState;
  llm: LlmConnectionConfig;
  busySignOut: boolean;
  onSaveLlm: (input: {
    provider: AiProviderId;
    model: string;
    apiKey: string;
  }) => Promise<SaveAiConfigResult>;
  onDisconnectLlm: () => Promise<{ ok: boolean; error?: string } | void>;
  onSignOut: () => Promise<void>;
}

/**
 * Global Profile, GitHub Connection & BYOK LLM Settings Modal.
 * Decoupled from per-project pipelines so users can inspect account status or
 * swap LLM models/keys at any time without resetting project work.
 */
export function ProfileSettingsModal({
  open,
  activeTab,
  onTabChange,
  onClose,
  account,
  github,
  llm,
  busySignOut,
  onSaveLlm,
  onDisconnectLlm,
  onSignOut,
}: ProfileSettingsModalProps) {
  const presets =
    llm.presets.length > 0 ? llm.presets : DEFAULT_AI_PROVIDER_PRESETS;

  const [selectedProvider, setSelectedProvider] = useState<AiProviderId>(
    llm.provider ?? "gemini"
  );
  const currentPreset = useMemo(
    () => presets.find((p) => p.provider === selectedProvider) ?? presets[0],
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
  const [showEditForm, setShowEditForm] = useState(!llm.configured);
  const [errorState, setErrorState] = useState<{
    code: string;
    message: string;
    availableModels?: string[];
  } | null>(null);

  const resetFormFromLlm = (nextShowEdit: boolean) => {
    const nextProvider = llm.provider ?? "gemini";
    const nextPreset =
      presets.find((p) => p.provider === nextProvider) ?? presets[0];
    setSelectedProvider(nextProvider);
    setModelInput(
      llm.provider === nextProvider && llm.model
        ? llm.model
        : nextPreset.default_model
    );
    setApiKeyInput("");
    setShowKey(false);
    setConsentPublicSend(llm.consentAcknowledged);
    setConsentProviderPolicy(llm.consentAcknowledged);
    setShowEditForm(nextShowEdit);
    setErrorState(null);
  };

  // Security & sync: clear raw API key & showKey immediately on close, and sync with live status on open
  useEffect(() => {
    if (!open) {
      setApiKeyInput("");
      setShowKey(false);
      setErrorState(null);
      return;
    }
    const nextProvider = llm.provider ?? "gemini";
    const nextPreset =
      presets.find((p) => p.provider === nextProvider) ?? presets[0];
    setSelectedProvider(nextProvider);
    setModelInput(
      llm.provider === nextProvider && llm.model
        ? llm.model
        : nextPreset.default_model
    );
    setApiKeyInput("");
    setShowKey(false);
    setConsentPublicSend(llm.consentAcknowledged);
    setConsentProviderPolicy(llm.consentAcknowledged);
    setShowEditForm(!llm.configured);
    setErrorState(null);
  }, [open, llm.configured, llm.provider, llm.model, llm.consentAcknowledged, presets]);

  const handleSelectProvider = (providerId: AiProviderId) => {
    setSelectedProvider(providerId);
    const preset = presets.find((p) => p.provider === providerId);
    if (preset) setModelInput(preset.default_model);
    setApiKeyInput("");
    setShowKey(false);
    setErrorState(null);
  };

  const handleSubmitLlm = async (e: React.FormEvent) => {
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
    let result: SaveAiConfigResult;
    try {
      result = await onSaveLlm({
        provider: selectedProvider,
        model: modelInput.trim() || currentPreset.default_model,
        apiKey: apiKeyInput.trim(),
      });
    } catch (err) {
      setErrorState({
        code: "SAVE_FAILED",
        message:
          err instanceof Error
            ? err.message
            : "LLM 연결 검증 요청 중 오류가 발생했습니다.",
      });
      return;
    } finally {
      setSubmitting(false);
    }

    if (!result.ok) {
      setErrorState({
        code: result.error_code,
        message: result.message,
        availableModels: result.available_models,
      });
      return;
    }

    // Security: clear raw API key & visibility immediately from React memory
    setApiKeyInput("");
    setShowKey(false);
    setShowEditForm(false);
  };

  const portal = AI_PROVIDER_KEY_PORTALS[selectedProvider];

  return (
    <Dialog
      open={open}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <DialogContent
        className="cm-settings-modal"
        data-testid="profile-settings-modal"
      >
        <DialogHeader>
          <DialogTitle>프로필 및 연동 설정</DialogTitle>
          <DialogDescription>
            계정, GitHub 공개 읽기 권한, LLM API 키는 워크스페이스 전역 설정으로
            관리되며 변경해도 진행 중인 프로젝트 데이터는 유지됩니다.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(v) => onTabChange(v as SettingsTabId)}
        >
          <TabsList aria-label="설정 탭">
            <TabsTrigger value="profile" data-testid="settings-tab-profile">
              <User className="ui-icon-xs" aria-hidden="true" />
              계정 · GitHub 연동
            </TabsTrigger>
            <TabsTrigger value="llm" data-testid="settings-tab-llm">
              <KeyRound className="ui-icon-xs" aria-hidden="true" />
              LLM API 설정
              {llm.configured ? (
                <span className="cm-tab-dot cm-tab-dot--ok" aria-hidden="true" />
              ) : (
                <span className="cm-tab-dot cm-tab-dot--warn" aria-hidden="true" />
              )}
            </TabsTrigger>
          </TabsList>

          {/* Account & GitHub Tab */}
          <TabsContent value="profile">
            <div className="cm-settings-section" data-testid="settings-profile-panel">
              {account ? (
                <div className="cm-settings-card">
                  <div className="cm-settings-card__row">
                    <div className="cm-settings-profile-id">
                      <span className="cm-avatar cm-avatar--lg" aria-hidden="true">
                        {account.avatarInitials}
                      </span>
                      <div>
                        <p className="cm-settings-card__title">
                          {account.displayName}
                        </p>
                        <p className="cm-settings-card__sub mono">
                          {account.email}
                        </p>
                      </div>
                    </div>
                    <Badge tone="success">로그인됨</Badge>
                  </div>
                  <p className="cm-settings-card__meta">
                    워크스페이스: <strong className="mono">{account.workspaceName}</strong> ·
                    PKCE OAuth + 암호화 HttpOnly 세션 쿠키
                  </p>
                </div>
              ) : null}

              <div className="cm-settings-card">
                <div className="cm-settings-card__row">
                  <div className="cm-settings-card__icon-title">
                    <GitBranch className="ui-icon-sm" aria-hidden="true" />
                    <span className="cm-settings-card__title">
                      GitHub 공개 저장소 읽기 연동
                    </span>
                  </div>
                  <Badge
                    tone={github.status === "connected" ? "success" : "warning"}
                  >
                    {github.status === "connected" ? "연결됨" : "미연결"}
                  </Badge>
                </div>
                <p className="cm-settings-card__sub">
                  {github.accountHandle ? `${github.accountHandle} · ` : ""}
                  {github.scopeSummary}
                </p>
              </div>

              <div className="cm-settings-footer-row">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onTabChange("llm")}
                >
                  <KeyRound className="ui-icon-xs" aria-hidden="true" />
                  LLM API 키 설정 보기
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busySignOut}
                  onClick={onSignOut}
                  data-testid="settings-signout-btn"
                >
                  <LogOut className="ui-icon-xs" aria-hidden="true" />
                  로그아웃
                </Button>
              </div>
            </div>
          </TabsContent>

          {/* BYOK LLM API Tab */}
          <TabsContent value="llm">
            <div className="cm-settings-section" data-testid="settings-llm-panel">
              {llm.configured && !showEditForm ? (
                <div
                  className="cm-settings-card cm-settings-card--ok"
                  data-testid="llm-connected-summary"
                >
                  <div className="cm-settings-card__row">
                    <div className="cm-settings-card__icon-title">
                      <CheckCircle2
                        className="ui-icon-sm cm-text-success"
                        aria-hidden="true"
                      />
                      <span className="cm-settings-card__title">
                        LLM API 연결됨
                      </span>
                    </div>
                    <Badge tone="success" className="mono">
                      {llm.provider?.toUpperCase()} · {llm.model}
                    </Badge>
                  </div>

                  <div className="cm-chip-row">
                    {llm.keyHint ? (
                      <Badge tone="neutral" className="mono">
                        Key {llm.keyHint}
                      </Badge>
                    ) : null}
                    {llm.latencyMs != null ? (
                      <Badge tone="neutral" className="mono">
                        응답 {llm.latencyMs}ms
                      </Badge>
                    ) : null}
                    <Badge tone="neutral">HttpOnly 암호화 쿠키 보호</Badge>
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
                      </div>
                    </div>
                  ) : null}

                  <div className="cm-settings-footer-row">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={disconnecting}
                      onClick={async () => {
                        setDisconnecting(true);
                        setErrorState(null);
                        try {
                          const res = await onDisconnectLlm();
                          if (res && !res.ok) {
                            setErrorState({
                              code: "DISCONNECT_FAILED",
                              message:
                                res.error ?? "AI 연결 해제 요청에 실패했습니다.",
                            });
                            return;
                          }
                          resetFormFromLlm(true);
                        } catch (err) {
                          setErrorState({
                            code: "DISCONNECT_FAILED",
                            message:
                              err instanceof Error
                                ? err.message
                                : "AI 연결 해제 요청에 실패했습니다.",
                          });
                        } finally {
                          setDisconnecting(false);
                        }
                      }}
                      data-testid="llm-disconnect-btn"
                    >
                      <Unlink className="ui-icon-xs" aria-hidden="true" />
                      연결 해제
                    </Button>
                    <div className="cm-inline-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => resetFormFromLlm(true)}
                        data-testid="llm-change-key-btn"
                      >
                        키 · 모델 변경
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={onClose}
                        data-testid="settings-done-btn"
                      >
                        완료
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleSubmitLlm} className="cm-form-stack">
                  <div
                    className="cm-provider-grid"
                    role="radiogroup"
                    aria-label="LLM 공급자 선택"
                  >
                    {presets.map((preset) => {
                      const active = preset.provider === selectedProvider;
                      return (
                        <button
                          key={preset.provider}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`cm-provider-card ${
                            active ? "cm-provider-card--active" : ""
                          }`}
                          onClick={() => handleSelectProvider(preset.provider)}
                          data-testid={`provider-card-${preset.provider}`}
                        >
                          <div className="cm-provider-card__top">
                            <span className="cm-provider-card__name">
                              {preset.label}
                            </span>
                            {preset.provider === "gemini" ? (
                              <Badge tone="info">추천</Badge>
                            ) : null}
                          </div>
                          <p className="cm-provider-card__hint">
                            {preset.free_tier_hint}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  <div className="cm-field">
                    <div className="cm-field__label-row">
                      <label htmlFor="cm-llm-model" className="cm-field__label">
                        모델 ID
                      </label>
                      <span className="cm-field__hint">선택 또는 직접 입력</span>
                    </div>
                    <input
                      id="cm-llm-model"
                      type="text"
                      className="cm-input mono"
                      value={modelInput}
                      onChange={(e) => {
                        setModelInput(e.target.value);
                        if (errorState) setErrorState(null);
                      }}
                      data-testid="llm-model-input"
                    />
                    <div className="cm-chip-row">
                      {currentPreset.models.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`cm-chip mono ${
                            modelInput === m ? "cm-chip--active" : ""
                          }`}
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
                        onChange={(e) => {
                          setApiKeyInput(e.target.value);
                          if (errorState) setErrorState(null);
                        }}
                        placeholder="API 키 입력 (검증 후 입력란 즉시 비움)"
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

                  <div className="cm-security-strip">
                    <ShieldCheck
                      className="ui-icon-sm cm-text-success"
                      aria-hidden="true"
                    />
                    <span>
                      API 키는 DB·로그·LocalStorage에 저장되지 않고 암호화{" "}
                      <code className="mono">HttpOnly</code> 쿠키로만 보호됩니다.
                    </span>
                  </div>

                  <div className="cm-consent-stack">
                    <label className="cm-checkbox-row">
                      <input
                        type="checkbox"
                        checked={consentPublicSend}
                        onChange={(e) => {
                          setConsentPublicSend(e.target.checked);
                          if (errorState) setErrorState(null);
                        }}
                        data-testid="llm-consent-transmission"
                      />
                      <span>
                        선택한 공개 저장소의 활동 요약이 외부 LLM 공급자로
                        전송되며, 전송 후 회수할 수 없음을 이해하고 동의합니다.
                      </span>
                    </label>
                    <label className="cm-checkbox-row">
                      <input
                        type="checkbox"
                        checked={consentProviderPolicy}
                        onChange={(e) => {
                          setConsentProviderPolicy(e.target.checked);
                          if (errorState) setErrorState(null);
                        }}
                        data-testid="llm-consent-policy"
                      />
                      <span>
                        공급자 사용량 한도 및 데이터 처리 정책을 확인했습니다.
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
                        <p className="cm-error-callout__title">
                          {errorState.code}
                        </p>
                        <p className="cm-error-callout__msg">
                          {errorState.message}
                        </p>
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
                                  <Sparkles
                                    className="ui-icon-xs"
                                    aria-hidden="true"
                                  />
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
                        size="sm"
                        onClick={() => resetFormFromLlm(false)}
                      >
                        취소
                      </Button>
                    ) : (
                      <span className="cm-form-footer__note">
                        진행 중인 프로젝트 데이터는 영향을 받지 않습니다.
                      </span>
                    )}
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={submitting}
                      data-testid="llm-verify-save-btn"
                    >
                      {submitting ? (
                        <>
                          <Loader2
                            className="ui-icon-xs ui-spin"
                            aria-hidden="true"
                          />
                          연결 검증 중...
                        </>
                      ) : (
                        "API 키 검증 및 저장"
                      )}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
