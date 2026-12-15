"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  GitBranch,
  KeyRound,
  Loader2,
  LogOut,
  Pencil,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Unlink,
  User,
  UserX,
} from "lucide-react";
import {
  AI_PROVIDER_KEY_PORTALS,
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type FetchAiModelsResult,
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
    apiKey?: string;
    useSavedKey?: boolean;
  }) => Promise<SaveAiConfigResult>;
  onListAiModels?: (input: {
    provider: AiProviderId;
    apiKey?: string;
    model?: string;
  }) => Promise<FetchAiModelsResult>;
  onDisconnectLlm: () => Promise<{ ok: boolean; error?: string } | void>;
  onSignOut: () => Promise<void>;
  onWithdrawAccount?: () => Promise<{ ok: boolean; error?: string }>;
}

interface ProviderLiveCatalog {
  models: string[];
  defaultModel: string;
  deprecatedRemoved: string[];
  currentModelAvailable: boolean | null;
  recommendedModel: string;
  source: "live" | "fallback";
  message: string;
}

const MAX_QUICK_CHIPS = 8;

/**
 * Global Profile, GitHub Connection & 2-Step BYOK LLM Settings Modal.
 *
 * Step 1: Select provider & verify API key (or reuse saved HttpOnly cookie key for same provider)
 * Step 2: Pick from live available models for THAT exact key (deprecated auto-removed) -> 1-token test & save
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
  onListAiModels,
  onDisconnectLlm,
  onSignOut,
  onWithdrawAccount,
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
  const [useSavedKeyMode, setUseSavedKeyMode] = useState(false);
  const [verifiedKeySignature, setVerifiedKeySignature] = useState<string | null>(
    null
  );
  const [modelSearchQuery, setModelSearchQuery] = useState("");
  const [showManualModelInput, setShowManualModelInput] = useState(false);

  const [consentPublicSend, setConsentPublicSend] = useState(
    llm.consentAcknowledged
  );
  const [consentProviderPolicy, setConsentProviderPolicy] = useState(
    llm.consentAcknowledged
  );
  const [submitting, setSubmitting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [withdrawConfirmOpen, setWithdrawConfirmOpen] = useState(false);
  const [withdrawAck, setWithdrawAck] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [showEditForm, setShowEditForm] = useState(!llm.configured);
  const [errorState, setErrorState] = useState<{
    code: string;
    message: string;
    availableModels?: string[];
  } | null>(null);
  const [liveCatalogByProvider, setLiveCatalogByProvider] = useState<
    Partial<Record<AiProviderId, ProviderLiveCatalog>>
  >({});
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelSyncNote, setModelSyncNote] = useState<{
    tone: "info" | "warning" | "error";
    text: string;
    autoSwitched?: boolean;
  } | null>(null);

  const modelReqIdRef = useRef(0);
  const lastAutoKeyRef = useRef<string>("");
  const checkedConnectedOnOpenRef = useRef(false);
  const modelInputRef = useRef(modelInput);
  modelInputRef.current = modelInput;

  const requestLiveModels = useCallback(
    async (params: {
      provider: AiProviderId;
      apiKey?: string;
      model?: string;
      autoSwitchIfUnavailable?: boolean;
      silentFallback?: boolean;
      usingSavedKey?: boolean;
    }) => {
      if (!onListAiModels) return null;
      const reqId = ++modelReqIdRef.current;
      const trimmedKey = (params.apiKey ?? "").trim();
      setLoadingModels(true);
      try {
        const res = await onListAiModels({
          provider: params.provider,
          apiKey: trimmedKey || undefined,
          model: params.model,
        });
        if (reqId !== modelReqIdRef.current) return null;

        if (res.ok && res.source === "live" && res.models.length > 0) {
          const catalog: ProviderLiveCatalog = {
            models: res.models,
            defaultModel: res.default_model || res.models[0],
            deprecatedRemoved: res.deprecated_removed,
            currentModelAvailable: res.current_model_available,
            recommendedModel: res.recommended_model || res.models[0],
            source: "live",
            message: res.message,
          };
          setLiveCatalogByProvider((prev) => ({
            ...prev,
            [params.provider]: catalog,
          }));
          setVerifiedKeySignature(
            params.usingSavedKey
              ? `__saved__:${params.provider}`
              : trimmedKey
                ? `${params.provider}:${trimmedKey}`
                : null
          );

          const currentModelVal = (params.model ?? modelInputRef.current).trim();
          const currentAvailable =
            res.current_model_available !== null
              ? res.current_model_available
              : currentModelVal
                ? res.models.includes(currentModelVal)
                : false;

          if (
            params.autoSwitchIfUnavailable &&
            currentAvailable === false &&
            catalog.recommendedModel
          ) {
            setModelInput(catalog.recommendedModel);
            const switchedFrom = res.current_model || currentModelVal;
            setModelSyncNote({
              tone: "warning",
              autoSwitched: true,
              text: switchedFrom
                ? `기존 모델(${switchedFrom})은 이 API 키에서 지원되지 않거나 종료되어 권장 모델(${catalog.recommendedModel})로 자동 전환했습니다.`
                : `이 API 키에서 사용 가능한 모델 ${res.models.length}개를 불러왔습니다.`,
            });
          } else if (
            params.autoSwitchIfUnavailable &&
            !currentModelVal &&
            catalog.recommendedModel
          ) {
            setModelInput(catalog.recommendedModel);
            setModelSyncNote({
              tone: "info",
              text: `키 확인 완료: 이 API 키에서 사용 가능한 모델 ${res.models.length}개를 불러왔습니다.`,
            });
          } else if (res.deprecated_removed.length > 0) {
            setModelSyncNote({
              tone: "info",
              text: `키 확인 완료: 사용 가능 ${res.models.length}개 · 중단·비추천 모델 ${res.deprecated_removed.length}건 자동 제외`,
            });
          } else {
            setModelSyncNote({
              tone: "info",
              text: `키 확인 완료: 이 API 키에서 사용 가능한 모델 ${res.models.length}개를 불러왔습니다.`,
            });
          }
          return catalog;
        }

        if (!res.ok) {
          setVerifiedKeySignature(null);
          setModelSyncNote({
            tone: "error",
            text:
              res.message ||
              "API 키 확인에 실패했습니다. 키가 유효한지 다시 확인해 주세요.",
          });
        } else if (!params.silentFallback) {
          setModelSyncNote({
            tone: "info",
            text:
              res.message ||
              "API 키를 입력한 뒤 버튼을 누르면 이 키에서 사용 가능한 모델 목록을 불러옵니다.",
          });
        }
        return null;
      } catch {
        if (reqId === modelReqIdRef.current && !params.silentFallback) {
          setVerifiedKeySignature(null);
          setModelSyncNote({
            tone: "error",
            text: "모델 목록 조회 중 오류가 발생했습니다. 잠시 후 다시 시도하거나 모델 ID를 직접 입력해 주세요.",
          });
        }
        return null;
      } finally {
        if (reqId === modelReqIdRef.current) {
          setLoadingModels(false);
        }
      }
    },
    [onListAiModels]
  );

  const openEditForm = (options: {
    nextShowEdit: boolean;
    useSavedKey?: boolean;
    preferredModelOverride?: string;
  }) => {
    const nextProvider = llm.provider ?? "gemini";
    const nextPreset =
      presets.find((p) => p.provider === nextProvider) ?? presets[0];
    const cachedLive = liveCatalogByProvider[nextProvider];
    const allowSavedKey =
      Boolean(options.useSavedKey) &&
      llm.configured &&
      llm.provider === nextProvider;
    const autoRecommended =
      options.preferredModelOverride ??
      (cachedLive?.source === "live" &&
      cachedLive.currentModelAvailable === false
        ? cachedLive.recommendedModel
        : undefined);
    const nextModel =
      autoRecommended ??
      (llm.provider === nextProvider && llm.model
        ? llm.model
        : nextPreset.default_model);

    setSelectedProvider(nextProvider);
    setModelInput(nextModel);
    setApiKeyInput("");
    setShowKey(false);
    setUseSavedKeyMode(allowSavedKey);
    setModelSearchQuery("");
    setShowManualModelInput(false);
    setConsentPublicSend(allowSavedKey ? true : llm.consentAcknowledged);
    setConsentProviderPolicy(allowSavedKey ? true : llm.consentAcknowledged);
    setShowEditForm(options.nextShowEdit);
    setErrorState(null);

    if (allowSavedKey) {
      if (cachedLive?.source === "live" && cachedLive.models.length > 0) {
        setVerifiedKeySignature(`__saved__:${nextProvider}`);
        if (
          autoRecommended &&
          llm.model &&
          autoRecommended !== llm.model
        ) {
          setModelSyncNote({
            tone: "warning",
            autoSwitched: true,
            text: `기존 모델(${llm.model})은 지원이 종료되었거나 사용할 수 없어 최신 권장 모델(${autoRecommended})로 자동 전환했습니다.`,
          });
        } else {
          setModelSyncNote({
            tone: "info",
            text: `저장된 API 키(${llm.keyHint ?? "암호화됨"})에서 사용 가능한 모델 ${cachedLive.models.length}개 중 원하는 모델을 선택하세요.`,
          });
        }
      } else {
        setVerifiedKeySignature(null);
        setModelSyncNote(null);
        void requestLiveModels({
          provider: nextProvider,
          model: nextModel,
          autoSwitchIfUnavailable: !options.preferredModelOverride,
          silentFallback: false,
          usingSavedKey: true,
        });
      }
    } else {
      setVerifiedKeySignature(null);
      setModelSyncNote(null);
    }
  };

  // Security & sync: clear raw API key & transient verification state immediately on close
  useEffect(() => {
    if (!open) {
      modelReqIdRef.current += 1;
      lastAutoKeyRef.current = "";
      checkedConnectedOnOpenRef.current = false;
      setApiKeyInput("");
      setShowKey(false);
      setUseSavedKeyMode(false);
      setVerifiedKeySignature(null);
      setModelSearchQuery("");
      setShowManualModelInput(false);
      setErrorState(null);
      setModelSyncNote(null);
      setLoadingModels(false);
      setWithdrawConfirmOpen(false);
      setWithdrawAck(false);
      setWithdrawing(false);
      setWithdrawError(null);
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
    setUseSavedKeyMode(false);
    setVerifiedKeySignature(null);
    setModelSearchQuery("");
    setShowManualModelInput(false);
    setConsentPublicSend(llm.consentAcknowledged);
    setConsentProviderPolicy(llm.consentAcknowledged);
    setShowEditForm(!llm.configured);
    setErrorState(null);
    setModelSyncNote(null);
  }, [
    open,
    llm.configured,
    llm.provider,
    llm.model,
    llm.consentAcknowledged,
    presets,
  ]);

  // Automatically verify active model availability against provider `/models` using HttpOnly cookie
  // when the user opens the LLM settings tab while already connected.
  useEffect(() => {
    if (!open || activeTab !== "llm" || !llm.configured || !llm.provider) {
      return;
    }
    if (checkedConnectedOnOpenRef.current) return;
    checkedConnectedOnOpenRef.current = true;
    void requestLiveModels({
      provider: llm.provider,
      model: llm.model ?? undefined,
      autoSwitchIfUnavailable: false,
      silentFallback: true,
      usingSavedKey: true,
    });
  }, [
    open,
    activeTab,
    llm.configured,
    llm.provider,
    llm.model,
    requestLiveModels,
  ]);

  // Debounced live model discovery when user pastes/enters a fresh API key in Step 1.
  // Deliberately omits `modelInput` from deps so picking/editing a model never re-fetches `/models`.
  useEffect(() => {
    if (
      !open ||
      activeTab !== "llm" ||
      !showEditForm ||
      useSavedKeyMode ||
      !onListAiModels
    ) {
      return;
    }
    const trimmedKey = apiKeyInput.trim();
    if (trimmedKey.length < 16 || /\s/.test(trimmedKey)) {
      return;
    }
    const fullSignature = `${selectedProvider}:${trimmedKey}`;
    if (lastAutoKeyRef.current === fullSignature) {
      return;
    }
    const timer = window.setTimeout(() => {
      lastAutoKeyRef.current = fullSignature;
      void requestLiveModels({
        provider: selectedProvider,
        apiKey: trimmedKey,
        model: modelInputRef.current.trim() || undefined,
        autoSwitchIfUnavailable: true,
        silentFallback: true,
        usingSavedKey: false,
      });
    }, 600);
    return () => window.clearTimeout(timer);
  }, [
    open,
    activeTab,
    showEditForm,
    useSavedKeyMode,
    selectedProvider,
    apiKeyInput,
    onListAiModels,
    requestLiveModels,
  ]);

  const handleSelectProvider = (providerId: AiProviderId) => {
    modelReqIdRef.current += 1;
    lastAutoKeyRef.current = "";
    const switchingBackToSaved =
      useSavedKeyMode && llm.configured && llm.provider === providerId;
    setSelectedProvider(providerId);
    setUseSavedKeyMode(switchingBackToSaved);
    setVerifiedKeySignature(null);
    setModelSearchQuery("");
    setShowManualModelInput(false);

    const liveCatalog = liveCatalogByProvider[providerId];
    const preset = presets.find((p) => p.provider === providerId);
    if (switchingBackToSaved && liveCatalog?.source === "live") {
      setVerifiedKeySignature(`__saved__:${providerId}`);
      setModelInput(liveCatalog.recommendedModel || preset?.default_model || "");
    } else if (preset) {
      setModelInput(preset.default_model);
    }
    setApiKeyInput("");
    setShowKey(false);
    setErrorState(null);
    setModelSyncNote(null);
    setLoadingModels(false);
  };

  const handleDiscoverModelsClick = () => {
    const trimmedKey = apiKeyInput.trim();
    if (useSavedKeyMode) {
      if (!llm.configured || llm.provider !== selectedProvider) {
        setUseSavedKeyMode(false);
        return;
      }
      setErrorState(null);
      void requestLiveModels({
        provider: selectedProvider,
        model: modelInput.trim() || undefined,
        autoSwitchIfUnavailable: true,
        silentFallback: false,
        usingSavedKey: true,
      });
      return;
    }

    if (trimmedKey.length < 8 || /\s/.test(trimmedKey)) {
      setModelSyncNote({
        tone: "error",
        text: "먼저 유효한 API 키(공백 제외 8자 이상)를 입력해 주세요.",
      });
      return;
    }
    lastAutoKeyRef.current = `${selectedProvider}:${trimmedKey}`;
    setErrorState(null);
    void requestLiveModels({
      provider: selectedProvider,
      apiKey: trimmedKey,
      model: modelInput.trim() || undefined,
      autoSwitchIfUnavailable: true,
      silentFallback: false,
      usingSavedKey: false,
    });
  };

  const handleSubmitLlm = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedKey = apiKeyInput.trim();
    const effectiveUseSavedKey =
      useSavedKeyMode &&
      trimmedKey.length === 0 &&
      llm.configured &&
      llm.provider === selectedProvider;

    if (!effectiveUseSavedKey && !trimmedKey) {
      setErrorState({
        code: "MISSING_API_KEY",
        message: "1단계에서 API 키를 입력해 주세요.",
      });
      return;
    }
    const trimmedModel = modelInput.trim() || currentPreset.default_model;
    if (!trimmedModel) {
      setErrorState({
        code: "INVALID_AI_MODEL",
        message: "2단계에서 사용할 모델을 선택하거나 입력해 주세요.",
      });
      return;
    }
    if (!consentPublicSend || !consentProviderPolicy) {
      setErrorState({
        code: "CONSENT_REQUIRED",
        message:
          "외부 LLM 전송 및 공급자 정책 동의 체크박스를 모두 확인해 주세요.",
      });
      return;
    }

    setSubmitting(true);
    setErrorState(null);
    let result: SaveAiConfigResult;
    try {
      result = await onSaveLlm({
        provider: selectedProvider,
        model: trimmedModel,
        ...(effectiveUseSavedKey
          ? { useSavedKey: true }
          : { apiKey: trimmedKey }),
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
      if (result.available_models && result.available_models.length > 0) {
        setLiveCatalogByProvider((prev) => ({
          ...prev,
          [selectedProvider]: {
            models: result.available_models!,
            defaultModel: result.available_models![0],
            deprecatedRemoved:
              trimmedModel && !result.available_models!.includes(trimmedModel)
                ? [trimmedModel]
                : [],
            currentModelAvailable: trimmedModel
              ? result.available_models!.includes(trimmedModel)
              : null,
            recommendedModel: result.available_models![0],
            source: "live",
            message: `사용 가능한 최신 모델 ${result.available_models!.length}개를 확인했습니다.`,
          },
        }));
        setVerifiedKeySignature(
          effectiveUseSavedKey
            ? `__saved__:${selectedProvider}`
            : `${selectedProvider}:${trimmedKey}`
        );
      }
      setErrorState({
        code: result.error_code,
        message: result.message,
        availableModels: result.available_models,
      });
      return;
    }

    // Security: clear raw API key & visibility immediately from React memory
    lastAutoKeyRef.current = "";
    setApiKeyInput("");
    setShowKey(false);
    setUseSavedKeyMode(false);
    setVerifiedKeySignature(null);
    setShowManualModelInput(false);
    setShowEditForm(false);
    setModelSyncNote(null);
  };

  const portal = AI_PROVIDER_KEY_PORTALS[selectedProvider];
  const activeLiveCatalog = liveCatalogByProvider[selectedProvider];
  const connectedLiveCatalog = llm.provider
    ? liveCatalogByProvider[llm.provider]
    : undefined;

  const isKeyVerifiedForCurrent = useMemo(() => {
    if (!activeLiveCatalog || activeLiveCatalog.source !== "live" || activeLiveCatalog.models.length === 0) {
      return false;
    }
    if (useSavedKeyMode) {
      return (
        llm.configured &&
        llm.provider === selectedProvider &&
        verifiedKeySignature === `__saved__:${selectedProvider}`
      );
    }
    const trimmedKey = apiKeyInput.trim();
    return (
      trimmedKey.length > 0 &&
      verifiedKeySignature === `${selectedProvider}:${trimmedKey}`
    );
  }, [
    activeLiveCatalog,
    useSavedKeyMode,
    llm.configured,
    llm.provider,
    selectedProvider,
    verifiedKeySignature,
    apiKeyInput,
  ]);

  const liveModels = useMemo(
    () => (isKeyVerifiedForCurrent && activeLiveCatalog ? activeLiveCatalog.models : []),
    [isKeyVerifiedForCurrent, activeLiveCatalog]
  );

  const filteredLiveModels = useMemo(() => {
    const q = modelSearchQuery.trim().toLowerCase();
    if (!q) return liveModels;
    return liveModels.filter((m) => m.toLowerCase().includes(q));
  }, [liveModels, modelSearchQuery]);

  const quickChipModels = useMemo(() => {
    const base = filteredLiveModels.slice(0, MAX_QUICK_CHIPS);
    if (
      modelInput &&
      filteredLiveModels.includes(modelInput) &&
      !base.includes(modelInput)
    ) {
      return [modelInput, ...base.slice(0, MAX_QUICK_CHIPS - 1)];
    }
    return base;
  }, [filteredLiveModels, modelInput]);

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
                  disabled={busySignOut || withdrawing}
                  onClick={onSignOut}
                  data-testid="settings-signout-btn"
                >
                  {busySignOut ? (
                    <>
                      <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                      로그아웃 중...
                    </>
                  ) : (
                    <>
                      <LogOut className="ui-icon-xs" aria-hidden="true" />
                      로그아웃
                    </>
                  )}
                </Button>
              </div>

              {onWithdrawAccount ? (
                <div
                  className="cm-settings-card"
                  style={{
                    borderColor: "var(--cm-danger-border, #fecaca)",
                    background: "var(--cm-danger-surface, #fef2f2)",
                  }}
                >
                  <div className="cm-settings-card__row">
                    <div className="cm-settings-card__icon-title">
                      <UserX
                        className="ui-icon-sm"
                        style={{ color: "var(--cm-danger, #dc2626)" }}
                        aria-hidden="true"
                      />
                      <span className="cm-settings-card__title">
                        회원 탈퇴 (계정 초기화)
                      </span>
                    </div>
                    {!withdrawConfirmOpen ? (
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        disabled={busySignOut || withdrawing}
                        onClick={() => {
                          setWithdrawConfirmOpen(true);
                          setWithdrawAck(false);
                          setWithdrawError(null);
                        }}
                        data-testid="settings-withdraw-btn"
                      >
                        회원 탈퇴
                      </Button>
                    ) : null}
                  </div>
                  <p className="cm-settings-card__sub">
                    탈퇴하면 워크스페이스의 모든 저장소 연결, 작업 단위, 사실,
                    성과 문장, 내보내기 이력과 LLM API 키 설정이 삭제되며 즉시
                    로그아웃됩니다. 이후 같은 GitHub 계정으로 다시 로그인하면
                    처음부터 새로 시작할 수 있습니다.
                  </p>

                  {withdrawConfirmOpen ? (
                    <div
                      data-testid="settings-withdraw-modal"
                      style={{
                        marginTop: "10px",
                        paddingTop: "10px",
                        borderTop: "1px solid var(--cm-danger-border, #fecaca)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "10px",
                      }}
                    >
                      <label
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          gap: "8px",
                          fontSize: "0.84rem",
                          cursor: "pointer",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={withdrawAck}
                          disabled={withdrawing}
                          onChange={(e) => setWithdrawAck(e.target.checked)}
                          data-testid="settings-withdraw-ack-checkbox"
                          style={{ marginTop: "2px" }}
                        />
                        <span>
                          모든 프로젝트·작업 단위·성과 문장 기록이 삭제됨을
                          이해했으며 회원 탈퇴를 진행합니다.
                        </span>
                      </label>

                      {withdrawError ? (
                        <div
                          className="cm-banner cm-banner--danger"
                          role="alert"
                          data-testid="settings-withdraw-error"
                        >
                          <div className="cm-banner__left">
                            <AlertCircle
                              className="ui-icon-xs"
                              aria-hidden="true"
                            />
                            <span>{withdrawError}</span>
                          </div>
                        </div>
                      ) : null}

                      <div
                        style={{
                          display: "flex",
                          justifyContent: "flex-end",
                          gap: "8px",
                        }}
                      >
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={withdrawing}
                          onClick={() => {
                            setWithdrawConfirmOpen(false);
                            setWithdrawAck(false);
                            setWithdrawError(null);
                          }}
                        >
                          취소
                        </Button>
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          disabled={!withdrawAck || withdrawing}
                          data-testid="settings-withdraw-confirm-btn"
                          onClick={async () => {
                            if (!withdrawAck || withdrawing) return;
                            setWithdrawing(true);
                            setWithdrawError(null);
                            try {
                              const res = await onWithdrawAccount();
                              if (!res.ok) {
                                setWithdrawError(
                                  res.error ?? "회원 탈퇴 처리에 실패했습니다."
                                );
                              }
                            } catch (err) {
                              setWithdrawError(
                                err instanceof Error
                                  ? err.message
                                  : "회원 탈퇴 처리 중 오류가 발생했습니다."
                              );
                            } finally {
                              setWithdrawing(false);
                            }
                          }}
                        >
                          {withdrawing ? (
                            <>
                              <Loader2
                                className="ui-icon-xs ui-spin"
                                aria-hidden="true"
                              />
                              탈퇴 처리 중...
                            </>
                          ) : (
                            "영구 탈퇴 및 로그아웃"
                          )}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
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
                    {loadingModels ? (
                      <Badge tone="neutral">
                        <Loader2
                          className="ui-icon-xs ui-spin"
                          aria-hidden="true"
                        />
                        모델 상태 확인 중...
                      </Badge>
                    ) : connectedLiveCatalog?.source === "live" &&
                      connectedLiveCatalog.currentModelAvailable === true ? (
                      <Badge tone="success" data-testid="llm-connected-live-ok">
                        실시간 모델 활성 확인됨
                      </Badge>
                    ) : null}
                  </div>

                  {connectedLiveCatalog?.source === "live" &&
                  connectedLiveCatalog.currentModelAvailable === false ? (
                    <div
                      className="cm-model-deprecation-alert"
                      role="alert"
                      data-testid="llm-connected-deprecated-warning"
                    >
                      <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                      <div className="cm-model-deprecation-alert__body">
                        <p className="cm-model-deprecation-alert__title">
                          현재 연결된 모델({llm.model})은 지원이 종료되었거나
                          사용할 수 없습니다.
                        </p>
                        <p className="cm-model-deprecation-alert__msg">
                          최신 활성 모델{" "}
                          <strong className="mono">
                            {connectedLiveCatalog.recommendedModel}
                          </strong>
                          으로 변경해야 AI 생성이 정상 동작합니다. 저장된 키로
                          키 재입력 없이 바로 변경할 수 있습니다.
                        </p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            openEditForm({
                              nextShowEdit: true,
                              useSavedKey: true,
                              preferredModelOverride:
                                connectedLiveCatalog.recommendedModel,
                            })
                          }
                          data-testid="llm-switch-recommended-btn"
                        >
                          <Sparkles className="ui-icon-xs" aria-hidden="true" />
                          권장 모델({connectedLiveCatalog.recommendedModel})로
                          변경
                        </Button>
                      </div>
                    </div>
                  ) : null}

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
                          openEditForm({ nextShowEdit: true, useSavedKey: false });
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
                      {disconnecting ? (
                        <>
                          <Loader2
                            className="ui-icon-xs ui-spin"
                            aria-hidden="true"
                          />
                          해제 중...
                        </>
                      ) : (
                        <>
                          <Unlink className="ui-icon-xs" aria-hidden="true" />
                          연결 해제
                        </>
                      )}
                    </Button>
                    <div className="cm-inline-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          openEditForm({
                            nextShowEdit: true,
                            useSavedKey: true,
                          })
                        }
                        data-testid="llm-switch-model-btn"
                      >
                        <Sparkles className="ui-icon-xs" aria-hidden="true" />
                        모델 변경
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          openEditForm({
                            nextShowEdit: true,
                            useSavedKey: false,
                          })
                        }
                        data-testid="llm-change-key-btn"
                      >
                        공급자 · 키 변경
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
                  {/* STEP 1: Provider & API Key Verification */}
                  <section
                    className="cm-llm-step"
                    data-testid="llm-step-1-key"
                  >
                    <div className="cm-llm-step__header">
                      <div className="cm-llm-step__title-row">
                        <span
                          className={`cm-llm-step__badge ${
                            isKeyVerifiedForCurrent
                              ? "cm-llm-step__badge--done"
                              : ""
                          }`}
                          aria-hidden="true"
                        >
                          {isKeyVerifiedForCurrent ? (
                            <Check className="ui-icon-xs" />
                          ) : (
                            "1"
                          )}
                        </span>
                        <span className="cm-llm-step__title">
                          1단계 · 공급자 및 API 키 확인
                        </span>
                      </div>
                      {isKeyVerifiedForCurrent ? (
                        <Badge tone="success" data-testid="llm-key-verified-badge">
                          키 확인됨
                        </Badge>
                      ) : useSavedKeyMode ? (
                        <Badge tone="info">저장된 키 사용 중</Badge>
                      ) : null}
                    </div>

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

                    {useSavedKeyMode &&
                    llm.configured &&
                    llm.provider === selectedProvider ? (
                      <div
                        className="cm-saved-key-box"
                        data-testid="llm-using-saved-key-box"
                      >
                        <div className="cm-saved-key-box__info">
                          <KeyRound
                            className="ui-icon-sm cm-text-success"
                            aria-hidden="true"
                          />
                          <div>
                            <p className="cm-saved-key-box__title">
                              저장된 {currentPreset.label} 키 재사용 중{" "}
                              {llm.keyHint ? (
                                <code className="mono">({llm.keyHint})</code>
                              ) : null}
                            </p>
                            <p className="cm-saved-key-box__sub">
                              암호화된 HttpOnly 쿠키로 모델만 안전하게 변경합니다.
                            </p>
                          </div>
                        </div>
                        <div className="cm-inline-actions">
                          {onListAiModels ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={loadingModels}
                              onClick={handleDiscoverModelsClick}
                              data-testid="llm-refresh-models-btn"
                            >
                              {loadingModels ? (
                                <Loader2
                                  className="ui-icon-xs ui-spin"
                                  aria-hidden="true"
                                />
                              ) : (
                                <RefreshCw
                                  className="ui-icon-xs"
                                  aria-hidden="true"
                                />
                              )}
                              모델 새로고침
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setUseSavedKeyMode(false);
                              setVerifiedKeySignature(null);
                              setModelSyncNote(null);
                            }}
                            data-testid="llm-switch-to-new-key-btn"
                          >
                            다른 API 키 입력
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="cm-field">
                        <div className="cm-field__label-row">
                          <label
                            htmlFor="cm-llm-apikey"
                            className="cm-field__label"
                          >
                            {currentPreset.label} API 키
                          </label>
                          <a
                            href={portal.url}
                            target="_blank"
                            rel="noreferrer"
                            className="cm-inline-link"
                          >
                            {portal.hostLabel}에서 발급
                            <ExternalLink
                              className="ui-icon-xs"
                              aria-hidden="true"
                            />
                          </a>
                        </div>
                        <div className="cm-key-verify-row">
                          <div className="cm-input-group cm-key-verify-row__input">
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
                              placeholder="API 키 입력 후 오른쪽 버튼으로 사용 가능 모델 조회"
                              data-testid="llm-apikey-input"
                            />
                            <button
                              type="button"
                              className="cm-input-group__toggle"
                              aria-label={
                                showKey ? "API 키 숨기기" : "API 키 표시"
                              }
                              onClick={() => setShowKey((prev) => !prev)}
                            >
                              {showKey ? (
                                <EyeOff
                                  className="ui-icon-xs"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Eye className="ui-icon-xs" aria-hidden="true" />
                              )}
                            </button>
                          </div>
                          {onListAiModels ? (
                            <Button
                              type="button"
                              variant={
                                isKeyVerifiedForCurrent ? "outline" : "secondary"
                              }
                              size="sm"
                              disabled={
                                loadingModels || apiKeyInput.trim().length < 8
                              }
                              onClick={handleDiscoverModelsClick}
                              data-testid="llm-refresh-models-btn"
                            >
                              {loadingModels ? (
                                <>
                                  <Loader2
                                    className="ui-icon-xs ui-spin"
                                    aria-hidden="true"
                                  />
                                  확인 중...
                                </>
                              ) : isKeyVerifiedForCurrent ? (
                                <>
                                  <RefreshCw
                                    className="ui-icon-xs"
                                    aria-hidden="true"
                                  />
                                  다시 조회
                                </>
                              ) : (
                                <>
                                  <Sparkles
                                    className="ui-icon-xs"
                                    aria-hidden="true"
                                  />
                                  가능 모델 불러오기
                                </>
                              )}
                            </Button>
                          ) : null}
                        </div>
                        {llm.configured && llm.provider === selectedProvider ? (
                          <div className="cm-inline-actions">
                            <button
                              type="button"
                              className="cm-text-link-btn"
                              onClick={() =>
                                openEditForm({
                                  nextShowEdit: true,
                                  useSavedKey: true,
                                })
                              }
                            >
                              저장된 키({llm.keyHint})로 모델만 변경하기
                            </button>
                          </div>
                        ) : null}
                      </div>
                    )}

                    {modelSyncNote ? (
                      <p
                        className={`cm-model-sync-note cm-model-sync-note--${modelSyncNote.tone}`}
                        role={
                          modelSyncNote.tone === "error" ||
                          modelSyncNote.tone === "warning"
                            ? "status"
                            : undefined
                        }
                        data-testid={
                          modelSyncNote.autoSwitched
                            ? "llm-deprecated-auto-switched"
                            : "llm-model-sync-note"
                        }
                      >
                        {modelSyncNote.text}
                      </p>
                    ) : null}
                  </section>

                  {/* STEP 2: Key-Scoped Available Model Selection */}
                  <section
                    className={`cm-llm-step ${
                      !isKeyVerifiedForCurrent && !showManualModelInput
                        ? "cm-llm-step--muted"
                        : ""
                    }`}
                    data-testid="llm-step-2-model"
                  >
                    <div className="cm-llm-step__header">
                      <div className="cm-llm-step__title-row">
                        <span
                          className={`cm-llm-step__badge ${
                            isKeyVerifiedForCurrent && modelInput.trim()
                              ? "cm-llm-step__badge--done"
                              : ""
                          }`}
                          aria-hidden="true"
                        >
                          2
                        </span>
                        <span className="cm-llm-step__title">
                          2단계 · 이 API 키에서 사용 가능한 모델 선택
                        </span>
                      </div>
                      <div className="cm-field__actions">
                        {isKeyVerifiedForCurrent ? (
                          <Badge
                            tone="success"
                            data-testid="llm-live-models-badge"
                          >
                            사용 가능 {liveModels.length}개
                          </Badge>
                        ) : null}
                        <button
                          type="button"
                          className="cm-text-link-btn"
                          onClick={() =>
                            setShowManualModelInput((prev) => !prev)
                          }
                          data-testid="llm-manual-model-toggle"
                        >
                          <Pencil className="ui-icon-xs" aria-hidden="true" />
                          {showManualModelInput ? "직접 입력 닫기" : "직접 입력"}
                        </button>
                      </div>
                    </div>

                    {isKeyVerifiedForCurrent ? (
                      <div className="cm-field">
                        {liveModels.length > 6 ? (
                          <div className="cm-search-box">
                            <Search
                              className="ui-icon-xs cm-search-box__icon"
                              aria-hidden="true"
                            />
                            <input
                              type="search"
                              className="cm-search-input mono"
                              value={modelSearchQuery}
                              onChange={(e) =>
                                setModelSearchQuery(e.target.value)
                              }
                              placeholder={`모델 검색 (${liveModels.length}개 중 필터)...`}
                              data-testid="llm-model-search-input"
                            />
                          </div>
                        ) : null}

                        <select
                          aria-label="사용 가능한 모델 선택"
                          className="cm-select mono"
                          value={
                            liveModels.includes(modelInput) ? modelInput : ""
                          }
                          onChange={(e) => {
                            if (e.target.value) {
                              setModelInput(e.target.value);
                              if (errorState) setErrorState(null);
                            }
                          }}
                          data-testid="llm-model-select"
                        >
                          {!liveModels.includes(modelInput) && modelInput ? (
                            <option value="">
                              직접 입력됨: {modelInput}
                            </option>
                          ) : null}
                          {filteredLiveModels.map((m, idx) => (
                            <option key={m} value={m}>
                              {idx === 0 &&
                              m === activeLiveCatalog?.recommendedModel
                                ? `${m} (권장)`
                                : m}
                            </option>
                          ))}
                        </select>

                        <div
                          className="cm-chip-row"
                          data-testid="llm-model-chips"
                        >
                          {quickChipModels.map((m) => (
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
                              data-testid={`model-chip-${m}`}
                            >
                              {m}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : !showManualModelInput ? (
                      <div
                        className="cm-llm-step__locked-hint"
                        data-testid="llm-step-2-locked-hint"
                      >
                        <p>
                          1단계에서 API 키를 입력하고{" "}
                          <strong>가능 모델 불러오기</strong>를 누르면, 해당
                          키로 실제 사용 가능한 모델 목록(종료·미지원 모델 자동
                          제외)이 여기에 표시됩니다.
                        </p>
                        <p className="cm-muted">
                          현재 기본 선택값:{" "}
                          <code className="mono">{modelInput}</code> · 장애
                          상황이나 최신 프리뷰 모델이 필요하면 우측{" "}
                          <strong>직접 입력</strong>을 사용할 수 있습니다.
                        </p>
                      </div>
                    ) : null}

                    {showManualModelInput ? (
                      <div className="cm-field">
                        <label
                          htmlFor="cm-llm-model"
                          className="cm-field__label"
                        >
                          모델 ID 직접 입력
                        </label>
                        <input
                          id="cm-llm-model"
                          type="text"
                          className="cm-input mono"
                          value={modelInput}
                          onChange={(e) => {
                            setModelInput(e.target.value);
                            if (errorState) setErrorState(null);
                          }}
                          placeholder={currentPreset.default_model}
                          data-testid="llm-model-input"
                        />
                        {!isKeyVerifiedForCurrent ? (
                          <div
                            className="cm-chip-row"
                            data-testid="llm-model-chips"
                          >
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
                                data-testid={`model-chip-${m}`}
                              >
                                {m}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </section>

                  <div className="cm-security-strip">
                    <ShieldCheck
                      className="ui-icon-sm cm-text-success"
                      aria-hidden="true"
                    />
                    <span>
                      저장 시 선택한 모델로 실제 1-토큰 호출을 테스트해
                      무료·유료 할당량까지 검증하며, 키는 DB·로그·Web Storage에
                      저장되지 않고 암호화{" "}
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
                        onClick={() =>
                          openEditForm({ nextShowEdit: false, useSavedKey: false })
                        }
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
                      ) : useSavedKeyMode ? (
                        "연결 테스트 및 모델 변경"
                      ) : (
                        "연결 테스트 및 저장"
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
