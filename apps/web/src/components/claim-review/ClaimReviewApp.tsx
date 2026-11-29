"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyRound, Loader2, RefreshCw, ShieldCheck, Sparkles } from "lucide-react";
import {
  fetchAiConnectionStatus,
  subscribeAiConnectionUpdated,
} from "@/adapters/ai-connection-client";
import type {
  ClaimReviewAdapter,
  ClaimReviewHarnessControls,
  EphemeralResolutionOverrideMode,
} from "@/adapters/claim-review-adapter";
import { MockClaimReviewAdapter } from "@/adapters/mock-claim-review-adapter";
import { AiConnectionModal } from "@/components/ai-connection/AiConnectionModal";
import {
  Badge,
  Button,
  Card,
  CardContent,
  DisclosureAccordion,
  InfoTooltip,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import {
  createDefaultAiConnectionStatus,
  getAiProviderLabel,
  getAiProviderShortLabel,
  type AiConnectionStatus,
} from "@/domain/ai-connection-models";
import type {
  ClaimDetailResponse,
  ClaimGenerationResponse,
  ClaimReviewError,
  ClaimReviewScenarioId,
  ClaimReviewWorkspaceGuard,
  ClaimSummaryItem,
  ClaimSupportsResponse,
  ExportDetailResponse,
  ExportFormat,
  ExportPolicy,
  ExportSummaryItem,
  FactSummaryItem,
  FactSupportItem,
} from "@/domain/claim-review-models";
import {
  evaluateWorkspaceGuard,
  formatClaimAtomCountsSummary,
  formatClaimStatusBadge,
  formatComputedVerificationBadge,
  formatFreeAlternativeLabel,
  MANUAL_MODE_NOTICE,
} from "@/domain/claim-review-presenter";
import { ClaimReviewDetailPanel } from "./ClaimReviewDetailPanel";
import { ClaimReviewScenarioBar } from "./ClaimReviewScenarioBar";
import { ExportPanel } from "./ExportPanel";
import { FactReviewPanel } from "./FactReviewPanel";
import { BrandMark } from "@/components/ui/brand-mark";

export interface ClaimReviewAppProps {
  adapter?: ClaimReviewAdapter;
  harness?: ClaimReviewHarnessControls;
  eventId?: string;
  initialScenario?: ClaimReviewScenarioId;
  workspaceGuard?: ClaimReviewWorkspaceGuard;
  aiStatus?: AiConnectionStatus;
  onOpenAiModal?: () => void;
  aiCsrfToken?: string | null;
  aiFetchImpl?: typeof fetch;
}

type ActiveSectionTab = "claims" | "facts" | "exports";

const DEFAULT_GUARD: ClaimReviewWorkspaceGuard = {
  import_ready: true,
  import_status: "SUCCESS",
  policy_status: "ACTIVE",
  event_id: "evt_comp_301",
  event_title: "결제 Webhook 서명 검증 및 리플레이 방어 체계 구축",
  event_status: "CONFIRMED",
  repository_label: "seoyeon-lab-demo/ledger-engine",
  notice: null,
};

export function ClaimReviewApp({
  adapter: injectedAdapter,
  harness: injectedHarness,
  eventId = "evt_comp_301",
  initialScenario = "default_grounded",
  workspaceGuard: injectedGuard,
  aiStatus: injectedAiStatus,
  onOpenAiModal,
  aiCsrfToken,
  aiFetchImpl,
}: ClaimReviewAppProps) {
  const defaultAdapterRef = useRef<MockClaimReviewAdapter | null>(null);
  if (!injectedAdapter && !defaultAdapterRef.current) {
    defaultAdapterRef.current = new MockClaimReviewAdapter({
      latencyMs: 60,
      initialScenario,
      eventId,
    });
  }

  const adapter: ClaimReviewAdapter =
    injectedAdapter ?? defaultAdapterRef.current!;
  const harness: ClaimReviewHarnessControls | undefined =
    injectedHarness ??
    (injectedAdapter ? undefined : defaultAdapterRef.current ?? undefined);

  const isExternallyManagedAi = onOpenAiModal !== undefined;
  const [localAiStatus, setLocalAiStatus] = useState<AiConnectionStatus>(() =>
    injectedAiStatus ?? createDefaultAiConnectionStatus()
  );
  const [localAiModalOpen, setLocalAiModalOpen] = useState(false);
  const effectiveAiStatus = injectedAiStatus ?? localAiStatus;

  const [scenarioId, setScenarioId] = useState<ClaimReviewScenarioId>(
    harness?.getScenario() ?? initialScenario
  );
  const [ephemeralOverride, setEphemeralOverride] =
    useState<EphemeralResolutionOverrideMode>(
      harness?.getEphemeralResolutionOverride() ?? "DEFAULT"
    );
  const [activeTab, setActiveTab] = useState<ActiveSectionTab>("claims");

  // Claims state
  const [claims, setClaims] = useState<ClaimSummaryItem[]>([]);
  const [selectedClaimId, setSelectedClaimId] = useState<string | null>(null);
  const [claimDetailsById, setClaimDetailsById] = useState<
    Record<string, ClaimDetailResponse>
  >({});
  const [claimSupportsById, setClaimSupportsById] = useState<
    Record<string, ClaimSupportsResponse>
  >({});

  // Facts state
  const [facts, setFacts] = useState<FactSummaryItem[]>([]);
  const [factSupportsById, setFactSupportsById] = useState<
    Record<string, FactSupportItem[] | undefined>
  >({});
  const [loadingFactSupportsId, setLoadingFactSupportsId] = useState<
    string | null
  >(null);

  // Exports state
  const [exportsList, setExportsList] = useState<ExportSummaryItem[]>([]);
  const [selectedExport, setSelectedExport] =
    useState<ExportDetailResponse | null>(null);

  // UI feedback & non-optimistic mutation state
  const [isLoadingClaims, setIsLoadingClaims] = useState(true);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [isLoadingSupports, setIsLoadingSupports] = useState(false);
  const [inFlightAction, setInFlightAction] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [activeError, setActiveError] = useState<ClaimReviewError | null>(null);
  const [generationBanner, setGenerationBanner] =
    useState<ClaimGenerationResponse | null>(null);

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Load & subscribe to /auth/ai-config when ClaimReviewApp manages AI status standalone
  useEffect(() => {
    const unsubscribe = subscribeAiConnectionUpdated((nextStatus) => {
      if (isMountedRef.current) {
        setLocalAiStatus(nextStatus);
      }
    });

    if (injectedAiStatus !== undefined || isExternallyManagedAi) {
      return unsubscribe;
    }

    let active = true;
    void fetchAiConnectionStatus({ fetchImpl: aiFetchImpl }).then((next) => {
      if (active && isMountedRef.current) {
        setLocalAiStatus(next);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [aiFetchImpl, injectedAiStatus, isExternallyManagedAi]);

  // Keep local demo/mock harness aware of AI connection state
  useEffect(() => {
    harness?.setAiConnected?.(effectiveAiStatus.configured);
    if (effectiveAiStatus.configured) {
      setGenerationBanner((prev) =>
        prev?.generation_status === "MANUAL_ONLY_BLOCKED" ? null : prev
      );
    }
  }, [effectiveAiStatus.configured, harness]);

  const handleOpenAiModal = useCallback(() => {
    if (onOpenAiModal) {
      onOpenAiModal();
    } else {
      setLocalAiModalOpen(true);
    }
  }, [onOpenAiModal]);

  const guard: ClaimReviewWorkspaceGuard = useMemo(() => {
    if (injectedGuard) return injectedGuard;
    if (harness) return harness.getWorkspaceGuard(eventId);
    return { ...DEFAULT_GUARD, event_id: eventId };
  }, [injectedGuard, harness, eventId, scenarioId]);

  const workspaceGate = useMemo(() => evaluateWorkspaceGuard(guard), [guard]);

  const loadClaimDetailAndSupports = useCallback(
    async (claimId: string) => {
      setIsLoadingDetail(true);
      setIsLoadingSupports(true);
      const [detailRes, supportsRes] = await Promise.all([
        adapter.getClaimDetail(claimId),
        adapter.getClaimSupports(claimId),
      ]);
      if (!isMountedRef.current) return;
      setIsLoadingDetail(false);
      setIsLoadingSupports(false);

      if (detailRes.ok) {
        setClaimDetailsById((prev) => ({
          ...prev,
          [claimId]: detailRes.data,
        }));
      } else {
        setActiveError(detailRes.error);
      }
      if (supportsRes.ok) {
        setClaimSupportsById((prev) => ({
          ...prev,
          [claimId]: supportsRes.data,
        }));
      }
    },
    [adapter]
  );

  const loadAllWorkspaceData = useCallback(
    async (options?: {
      preserveClaimId?: string | null;
      clearError?: boolean;
    }) => {
      if (!workspaceGate.canEnter) {
        setIsLoadingClaims(false);
        return;
      }
      setIsLoadingClaims(true);
      if (options?.clearError) {
        setActiveError(null);
      }

      const [claimsRes, factsRes, exportsRes] = await Promise.all([
        adapter.listClaims({ event_id: guard.event_id, include_superseded: false }),
        adapter.listFacts({ event_id: guard.event_id, include_superseded: false }),
        adapter.listExports(),
      ]);
      if (!isMountedRef.current) return;
      setIsLoadingClaims(false);

      if (claimsRes.ok) {
        const items = claimsRes.data.items;
        setClaims(items);
        const preferred =
          options?.preserveClaimId !== undefined
            ? options.preserveClaimId
            : selectedClaimId;
        const nextClaimId =
          preferred && items.some((c) => c.claim_id === preferred)
            ? preferred
            : items[0]?.claim_id ?? null;
        setSelectedClaimId(nextClaimId);
        if (nextClaimId) {
          await loadClaimDetailAndSupports(nextClaimId);
        }
      } else {
        setActiveError(claimsRes.error);
      }

      if (factsRes.ok) {
        setFacts(factsRes.data.items);
      }
      if (exportsRes.ok) {
        setExportsList(exportsRes.data.items);
      }
    },
    [
      adapter,
      guard.event_id,
      loadClaimDetailAndSupports,
      selectedClaimId,
      workspaceGate.canEnter,
    ]
  );

  useEffect(() => {
    void loadAllWorkspaceData({ clearError: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter, guard.event_id, scenarioId]);

  const selectedClaimDetail = selectedClaimId
    ? claimDetailsById[selectedClaimId] ?? null
    : null;
  const selectedClaimSupports = selectedClaimId
    ? claimSupportsById[selectedClaimId] ?? null
    : null;

  // --- Claim Generation (POST /v1/claims/generations) ---

  const handleGenerateClaims = async () => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("generate");
    setActiveError(null);
    setActionNotice(null);
    setGenerationBanner(null);

    const res = await adapter.generateClaims({
      confirmed_event_id: guard.event_id,
      input_fact_ids: facts
        .filter((f) => f.status === "SUPPORTED" || f.status === "USER_CONFIRMED")
        .map((f) => f.fact_id),
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setGenerationBanner(res.data);
    if (res.data.generation_status === "SUCCEEDED") {
      const firstNew = res.data.claims[0];
      if (res.data.claims.length > 0) {
        setClaimDetailsById((prev) => {
          const next = { ...prev };
          for (const claim of res.data.claims) {
            next[claim.claim_id] = claim;
          }
          return next;
        });
      }
      setFactSupportsById({});
      setActiveTab("claims");
      setActionNotice(
        res.data.claims.length > 0
          ? `새 성과 문장 초안 ${res.data.claims.length}건이 생성되었으며 핵심 사실 목록을 함께 갱신했습니다.`
          : "생성 작업이 완료되어 성과 문장과 핵심 사실 목록을 새로고침했습니다."
      );
      await loadAllWorkspaceData({
        preserveClaimId: firstNew?.claim_id ?? selectedClaimId,
      });
    }
  };

  // --- Fact Extraction (POST /v1/facts/extractions) ---

  const handleExtractFacts = async () => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    if (!effectiveAiStatus.configured) {
      handleOpenAiModal();
      return;
    }
    if (!adapter.extractEventFacts) {
      setActionNotice(
        "현재 환경에서는 자동 핵심 사실 추출 기능을 사용할 수 없습니다."
      );
      return;
    }

    setInFlightAction("extract_facts");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.extractEventFacts({
      event_id: guard.event_id,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    if (res.data.extraction_status === "MANUAL_ONLY_BLOCKED") {
      setActionNotice(
        res.data.reason_message ??
          "AI 모델 연결을 먼저 완료한 뒤 핵심 사실 추출을 실행해 주세요."
      );
      handleOpenAiModal();
      return;
    }

    setFactSupportsById({});
    const count = res.data.extracted_count ?? res.data.facts.length;
    setActionNotice(
      count > 0
        ? `AI가 핵심 사실 ${count}건을 추출해 목록에 반영했습니다.`
        : "새로 추가할 핵심 사실이 없어 현재 목록을 유지했습니다."
    );
    await loadAllWorkspaceData({ preserveClaimId: selectedClaimId });
  };

  // --- Non-Optimistic Claim Mutations ---

  const handleEditClaim = async (params: {
    claim: ClaimDetailResponse;
    claim_text: string;
    edit_reason: string;
  }) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("edit_claim");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.editClaim({
      claim_id: params.claim.claim_id,
      expected_version: params.claim.version,
      claim_text: params.claim_text,
      edit_reason: params.edit_reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    // Non-optimistic: follow up with GET /v1/claims/{new_claim_id} and show Needs Revalidation!
    const newId = res.data.claim_id;
    setActionNotice(
      `새 초안 버전(v${res.data.version})이 저장되었습니다. 승인하려면 '원문 근거 다시 확인'을 실행해 주세요.`
    );
    await loadAllWorkspaceData({ preserveClaimId: newId });
  };

  const handleRevalidateClaim = async (claim: ClaimDetailResponse) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("revalidate");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.revalidateClaim({
      claim_id: claim.claim_id,
      expected_version: claim.version,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setClaimDetailsById((prev) => ({ ...prev, [res.data.claim_id]: res.data }));
    const verLabel = formatComputedVerificationBadge(
      res.data.computed_verification
    ).label;
    setActionNotice(
      `원문 근거 확인이 완료되었습니다. 자동 검증 등급: ${verLabel}.`
    );
    await loadAllWorkspaceData({ preserveClaimId: res.data.claim_id });
  };

  const handleApproveClaim = async (params: {
    claim: ClaimDetailResponse;
    acknowledge_user_confirmed_atoms: boolean;
  }) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("approve");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.approveClaim({
      claim_id: params.claim.claim_id,
      expected_version: params.claim.version,
      expected_support_graph_epoch: params.claim.support_graph_epoch,
      acknowledge_user_confirmed_atoms: params.acknowledge_user_confirmed_atoms,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setClaimDetailsById((prev) => ({ ...prev, [res.data.claim_id]: res.data }));
    const verLabel = formatComputedVerificationBadge(
      res.data.computed_verification
    ).label;
    setActionNotice(
      `성과 문장(v${res.data.version})을 승인했습니다. 자동 검증 등급은 '${verLabel}'으로 유지됩니다.`
    );
    await loadAllWorkspaceData({ preserveClaimId: res.data.claim_id });
  };

  const handleRejectClaim = async (params: {
    claim: ClaimDetailResponse;
    reason: string;
  }) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("reject_claim");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.rejectClaim({
      claim_id: params.claim.claim_id,
      expected_version: params.claim.version,
      reason: params.reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setClaimDetailsById((prev) => ({ ...prev, [res.data.claim_id]: res.data }));
    setActionNotice("선택한 성과 문장을 목록에서 제외했습니다.");
    await loadAllWorkspaceData({ preserveClaimId: res.data.claim_id });
  };

  // --- Fact Review Handlers ---

  const handleLoadFactSupports = async (factId: string) => {
    setLoadingFactSupportsId(factId);
    const res = await adapter.getFactSupports(factId);
    if (!isMountedRef.current) return;
    setLoadingFactSupportsId(null);
    if (res.ok) {
      setFactSupportsById((prev) => ({ ...prev, [factId]: res.data.items }));
    } else {
      setActiveError(res.error);
    }
  };

  const handleApproveFact = async (fact: FactSummaryItem) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("approve_fact");
    setActiveError(null);
    setActionNotice(null);
    const res = await adapter.approveFact({
      fact_id: fact.fact_id,
      expected_version: fact.version,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);
    if (!res.ok) {
      setActiveError(res.error);
      return;
    }
    setActionNotice("핵심 사실을 직접 확인 상태로 승인했습니다.");
    await loadAllWorkspaceData({ preserveClaimId: selectedClaimId });
  };

  const handleRejectFact = async (fact: FactSummaryItem, reason: string) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("reject_fact");
    setActiveError(null);
    setActionNotice(null);
    const res = await adapter.rejectFact({
      fact_id: fact.fact_id,
      expected_version: fact.version,
      reason,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);
    if (!res.ok) {
      setActiveError(res.error);
      return;
    }
    setActionNotice("선택한 핵심 사실을 제외했습니다.");
    await loadAllWorkspaceData({ preserveClaimId: selectedClaimId });
  };

  const handleEditFact = async (params: {
    fact: FactSummaryItem;
    predicate: string;
    object_text: string;
  }) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("edit_fact");
    setActiveError(null);
    setActionNotice(null);
    const res = await adapter.editFact({
      fact_id: params.fact.fact_id,
      expected_version: params.fact.version,
      predicate: params.predicate,
      object_text: params.object_text,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);
    if (!res.ok) {
      setActiveError(res.error);
      return;
    }
    setActionNotice(
      `기존 기록을 유지한 채 새 핵심 사실 버전(v${res.data.fact.version})이 저장되었습니다.`
    );
    await loadAllWorkspaceData({ preserveClaimId: selectedClaimId });
  };

  // --- Export Handlers ---

  const handleCreateExport = async (params: {
    format: ExportFormat;
    export_policy: ExportPolicy;
    claim_ids: string[];
    expected_claim_versions: Record<string, number>;
  }) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("create_export");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.createExport({
      format: params.format,
      export_policy: params.export_policy,
      claim_ids: params.claim_ids,
      expected_claim_versions: params.expected_claim_versions,
    });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    setSelectedExport(res.data);
    setActionNotice(
      `원문 인용 없이 출처 정보만 포함된 ${res.data.format === "MARKDOWN" ? "Markdown" : "JSON"} 내보내기를 생성했습니다.`
    );
    await loadAllWorkspaceData({ preserveClaimId: selectedClaimId });
  };

  const handleSelectExport = async (exportId: string) => {
    const res = await adapter.getExportDetail(exportId);
    if (!isMountedRef.current) return;
    if (res.ok) {
      setSelectedExport(res.data);
    } else {
      setActiveError(res.error);
    }
  };

  const handleDeleteExport = async (exportId: string) => {
    if (inFlightAction !== null || workspaceGate.mutationsLocked) return;
    setInFlightAction("delete_export");
    setActiveError(null);
    setActionNotice(null);

    const res = await adapter.deleteExport({ export_id: exportId });
    if (!isMountedRef.current) return;
    setInFlightAction(null);

    if (!res.ok) {
      setActiveError(res.error);
      return;
    }

    if (selectedExport?.export_id === exportId) {
      setSelectedExport(null);
    }
    setActionNotice("선택한 내보내기 항목을 삭제했습니다.");
    await loadAllWorkspaceData({ preserveClaimId: selectedClaimId });
  };

  // --- 409 Non-Destructive Conflict Recovery (Zero Auto-POST!) ---

  const handleReloadLatestClaim = async () => {
    const targetId = activeError?.conflictDetails?.claim_id ?? selectedClaimId;
    setActiveError(null);
    setActionNotice(
      "최신 성과 문장과 연결 근거를 다시 불러왔습니다. 변경 내용을 확인한 뒤 직접 다시 적용해 주세요."
    );
    await loadAllWorkspaceData({
      preserveClaimId: targetId,
      clearError: true,
    });
  };

  // --- Harness Controls ---

  const handleScenarioChange = (nextScenario: ClaimReviewScenarioId) => {
    if (!harness) return;
    harness.setScenario(nextScenario);
    setScenarioId(nextScenario);
    setEphemeralOverride("DEFAULT");
    setClaimDetailsById({});
    setClaimSupportsById({});
    setFactSupportsById({});
    setSelectedExport(null);
    setGenerationBanner(null);
    setActionNotice(null);
    setActiveError(null);
  };

  const handleEphemeralOverrideChange = (
    mode: EphemeralResolutionOverrideMode
  ) => {
    if (!harness) return;
    harness.setEphemeralResolutionOverride(mode);
    setEphemeralOverride(mode);
  };

  const handleSimulateConcurrentClaimUpdate = () => {
    if (!harness || !selectedClaimId) return;
    harness.simulateConcurrentClaimUpdate(selectedClaimId);
    setActionNotice(
      "동시 수정 시뮬레이션이 준비되었습니다. 지금 편집·승인·근거 재확인을 시도하면 충돌 복구 안내가 표시됩니다."
    );
  };

  const handleReset = () => {
    if (!harness) return;
    harness.reset();
    setEphemeralOverride("DEFAULT");
    setClaimDetailsById({});
    setClaimSupportsById({});
    setFactSupportsById({});
    setSelectedExport(null);
    setGenerationBanner(null);
    setActionNotice(null);
    setActiveError(null);
    void loadAllWorkspaceData({ preserveClaimId: null, clearError: true });
  };

  const is409Conflict =
    activeError !== null &&
    (activeError.kind === "version_conflict" ||
      activeError.kind === "support_incomplete" ||
      activeError.kind === "source_revision_mismatch" ||
      activeError.httpStatus === 409);

  return (
    <div className="page-shell" data-testid="claim-review-root">
      <a href="#claim-review-main" className="skip-link">
        본문으로 건너뛰기
      </a>

      <header className="page-header">
        <div className="page-header__inner page-header__inner--wide">
          <div className="page-header__nav-row">
            <div className="brand-row">
              <BrandMark />
              <div>
                <p className="brand-kicker">Career Memory</p>
                <h1 className="page-title">성과 문장 및 근거 검토</h1>
              </div>
            </div>
            <div className="action-row">
              {!isExternallyManagedAi && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="ai-connection-button"
                  onClick={handleOpenAiModal}
                >
                  {effectiveAiStatus.configured ? (
                    <>
                      <span
                        aria-hidden="true"
                        data-testid="ai-connection-status-dot"
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: "9999px",
                          background: "var(--tone-success-fill)",
                          display: "inline-block",
                          flexShrink: 0,
                        }}
                      />
                      {`AI 연결됨 · ${getAiProviderShortLabel(effectiveAiStatus.provider)}`}
                    </>
                  ) : (
                    <>
                      <KeyRound className="ui-icon-xs" aria-hidden="true" />
                      AI 연결
                    </>
                  )}
                </Button>
              )}
              <Button asChild variant="outline" size="sm">
                <a href="/search" data-testid="open-memory-ops-link">
                  검색 및 관리
                </a>
              </Button>
              <Button asChild variant="outline" size="sm">
                <a href="/event-review" data-testid="back-to-event-review-link">
                  이벤트 검토로 돌아가기
                </a>
              </Button>
              <Button asChild variant="ghost" size="sm">
                <a href="/" data-testid="back-to-import-link">
                  프로젝트 불러오기
                </a>
              </Button>
            </div>
          </div>
          <p className="page-lead">
            확정한 경력 활동({guard.event_title})의 성과 문장과 핵심 사실을 원문
            근거와 대조해 검토하고, 이력서용 문서로 안전하게 내보냅니다.
          </p>
        </div>
      </header>

      <main
        id="claim-review-main"
        className="main-content main-content--wide"
        tabIndex={-1}
      >
        {/* Entry Guard: SUCCESS + import_ready=true */}
        {!workspaceGate.canEnter ? (
          <section
            className="status-banner status-banner--danger"
            role="alert"
            data-testid="claim-review-entry-guard-blocked"
          >
            <div className="status-banner__top">
              <Badge tone="danger">가져오기 완료 필요</Badge>
            </div>
            <h2 className="status-banner__headline">
              프로젝트 가져오기가 완료된 뒤 성과 문장을 검토할 수 있습니다
            </h2>
            <p className="status-banner__detail">{workspaceGate.lockReason}</p>
            <div className="action-row">
              <Button asChild variant="primary" size="sm">
                <a href="/">가져오기 상태 확인하기</a>
              </Button>
            </div>
          </section>
        ) : (
          <>
            {/* Policy Block / Deletion Fence Banner */}
            {workspaceGate.lockCode === "POLICY_BLOCKED" && (
              <div
                className="status-banner status-banner--danger"
                role="alert"
                data-testid="claim-policy-blocked-banner"
              >
                <div className="status-banner__top">
                  <Badge tone="danger">저장소 접근 제한</Badge>
                </div>
                <p className="status-banner__headline">
                  저장소 공개 설정 변경 또는 권한 제한으로 편집·승인·내보내기 및
                  원문 열람이 잠겼습니다
                </p>
                <p className="status-banner__detail">
                  {workspaceGate.lockReason}
                </p>
                {workspaceGate.technicalNotice && (
                  <DisclosureAccordion title="제한 사유 기술 정보 자세히 보기">
                    <p className="status-banner__meta mono">
                      {workspaceGate.technicalNotice}
                    </p>
                  </DisclosureAccordion>
                )}
              </div>
            )}

            {workspaceGate.lockCode === "DELETION_PENDING" && (
              <div
                className="status-banner status-banner--warning"
                role="alert"
                data-testid="claim-deletion-pending-banner"
              >
                <div className="status-banner__top">
                  <Badge tone="warning">삭제 진행 중</Badge>
                </div>
                <p className="status-banner__headline">
                  데이터 삭제가 진행 중이어서 편집·승인·내보내기 및 원문 열람이
                  잠겼습니다
                </p>
                <p className="status-banner__detail">
                  {workspaceGate.lockReason}
                </p>
                {workspaceGate.technicalNotice && (
                  <DisclosureAccordion title="삭제 잠금 기술 정보 자세히 보기">
                    <p className="status-banner__meta mono">
                      {workspaceGate.technicalNotice}
                    </p>
                  </DisclosureAccordion>
                )}
              </div>
            )}

            {/* Overview + Mode Notice + Navigation Tabs */}
            <Card aria-label="성과 문장 검토 개요 및 탭">
              <CardContent>
                <div className="event-inbox-topbar">
                  <div>
                    <span className="step-kicker">
                      확정된 경력 활동 · {guard.repository_label}
                    </span>
                    <h2
                      className="section-title"
                      data-testid="claim-event-heading"
                    >
                      {guard.event_title}
                    </h2>
                    <div
                      className="section-header__title-wrap"
                      style={{ marginTop: 6, flexWrap: "wrap" }}
                      data-testid="claim-manual-mode-notice"
                    >
                      {effectiveAiStatus.configured ? (
                        <>
                          <span
                            aria-hidden="true"
                            data-testid="claim-ai-connected-dot"
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: "9999px",
                              background: "var(--tone-success-fill)",
                              display: "inline-block",
                              flexShrink: 0,
                            }}
                          />
                          <span
                            className="field-help"
                            style={{
                              color: "var(--tone-success-text)",
                              fontWeight: 500,
                            }}
                          >
                            {`AI 연결됨 · ${getAiProviderLabel(
                              effectiveAiStatus.provider,
                              effectiveAiStatus.presets
                            )}${
                              effectiveAiStatus.model
                                ? ` (${effectiveAiStatus.model})`
                                : ""
                            }`}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid="claim-open-ai-modal-button"
                            onClick={handleOpenAiModal}
                          >
                            설정 변경
                          </Button>
                        </>
                      ) : (
                        <>
                          <ShieldCheck className="ui-icon-xs" aria-hidden="true" />
                          <span className="field-help">
                            {MANUAL_MODE_NOTICE}
                          </span>
                          <InfoTooltip
                            testId="claim-manual-mode-tooltip"
                            label="작성 모드 및 보안 정책 안내"
                            content="API 키를 연결하지 않으면 외부 AI 모델로 코드나 원문을 전송하지 않습니다. 직접 문장을 작성하거나 AI API 키를 연결해 자동 생성 기능을 사용할 수 있습니다."
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid="claim-open-ai-modal-button"
                            onClick={handleOpenAiModal}
                          >
                            <KeyRound className="ui-icon-xs" aria-hidden="true" />
                            AI API 키 연결
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="action-row">
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="generate-claims-button"
                      disabled={
                        workspaceGate.mutationsLocked || inFlightAction !== null
                      }
                      onClick={() => void handleGenerateClaims()}
                    >
                      {inFlightAction === "generate" ? (
                        <Loader2
                          className="ui-icon-xs ui-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <Sparkles className="ui-icon-xs" aria-hidden="true" />
                      )}
                      {inFlightAction === "generate"
                        ? "성과 문장 생성 중..."
                        : "새 문장 초안 생성"}
                    </Button>
                  </div>
                </div>

                {/* Section Tabs */}
                <Tabs
                  value={activeTab}
                  onValueChange={(val) => setActiveTab(val as ActiveSectionTab)}
                >
                  <TabsList
                    aria-label="성과 문장 검토 영역 전환"
                    data-testid="claim-review-tabs"
                  >
                    <TabsTrigger
                      value="claims"
                      data-testid="tab-grounded-claims"
                    >
                      성과 문장 ({claims.length})
                    </TabsTrigger>
                    <TabsTrigger
                      value="facts"
                      data-testid="tab-canonical-facts"
                    >
                      핵심 사실 ({facts.length})
                    </TabsTrigger>
                    <TabsTrigger
                      value="exports"
                      data-testid="tab-zero-quote-exports"
                    >
                      내보내기 ({exportsList.length})
                    </TabsTrigger>
                  </TabsList>
                </Tabs>

                {/* Live AI Generation / Fact Extraction In-Flight Progress Banner */}
                {inFlightAction === "generate" && (
                  <div
                    className="inline-alert inline-alert--info"
                    role="status"
                    aria-live="polite"
                    data-testid="claim-generation-in-flight"
                    style={{ display: "flex", alignItems: "center", gap: 8 }}
                  >
                    <Loader2
                      className="ui-icon-xs ui-spin"
                      aria-hidden="true"
                    />
                    <span>
                      AI가 근거를 분석해 성과 문장을 작성하고 있습니다...
                    </span>
                  </div>
                )}

                {inFlightAction === "extract_facts" && (
                  <div
                    className="inline-alert inline-alert--info"
                    role="status"
                    aria-live="polite"
                    data-testid="fact-extraction-in-flight"
                    style={{ display: "flex", alignItems: "center", gap: 8 }}
                  >
                    <Loader2
                      className="ui-icon-xs ui-spin"
                      aria-hidden="true"
                    />
                    <span>
                      AI가 활동 기록에서 핵심 사실을 추출하고 있습니다...
                    </span>
                  </div>
                )}

                {/* MANUAL_ONLY_BLOCKED / Generation Result Banner */}
                {generationBanner &&
                  generationBanner.generation_status ===
                    "MANUAL_ONLY_BLOCKED" && (
                    <div
                      className="status-banner status-banner--warning"
                      role="status"
                      data-testid="manual-only-blocked-banner"
                    >
                      <div className="status-banner__top">
                        <Badge tone="warning">수동 작성 모드</Badge>
                      </div>
                      <p className="status-banner__headline">
                        {MANUAL_MODE_NOTICE}
                      </p>
                      <p className="status-banner__detail">
                        외부 AI 자동 생성 호출 없이 안전하게 중단되었습니다. AI
                        API 키를 연결하거나 아래 무료 대안 중 하나를 이용해 계속
                        작업할 수 있습니다.
                      </p>
                      <div className="action-row">
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          data-testid="manual-only-connect-ai-button"
                          onClick={handleOpenAiModal}
                        >
                          <KeyRound className="ui-icon-xs" aria-hidden="true" />
                          AI API 키 연결하기
                        </Button>
                      </div>
                      <ul
                        className="bullet-list"
                        data-testid="manual-only-free-alternatives"
                      >
                        {generationBanner.free_alternatives.map((alt) => (
                          <li key={alt}>{formatFreeAlternativeLabel(alt)}</li>
                        ))}
                      </ul>
                      <DisclosureAccordion
                        title="생성 정책 기술 정보 자세히 보기"
                        testId="manual-only-tech-accordion"
                      >
                        <p className="status-banner__meta mono">
                          status={generationBanner.generation_status}
                          {generationBanner.reason_code
                            ? ` · reason_code=${generationBanner.reason_code}`
                            : ""}
                        </p>
                        {generationBanner.reason_message && (
                          <p className="status-banner__meta">
                            {generationBanner.reason_message}
                          </p>
                        )}
                      </DisclosureAccordion>
                    </div>
                  )}

                {generationBanner &&
                  generationBanner.generation_status === "DRAFT_INVALID" && (
                    <div
                      className="status-banner status-banner--danger"
                      role="alert"
                      data-testid="generation-draft-invalid-banner"
                    >
                      <p className="status-banner__headline">
                        생성된 초안이 근거 형식 검증을 통과하지 못했습니다
                      </p>
                      <p className="status-banner__detail">
                        근거 범위를 벗어난 내용이 포함되어 저장되지 않았습니다.
                        핵심 사실을 확인한 뒤 문장을 직접 편집해 주세요.
                      </p>
                    </div>
                  )}

                {/* Action Feedback Notice */}
                {actionNotice && !activeError && (
                  <div
                    className="inline-alert inline-alert--info"
                    role="status"
                    aria-live="polite"
                    data-testid="claim-action-notice"
                  >
                    {actionNotice}
                  </div>
                )}

                {/* 409 Non-Destructive Conflict Recovery Banner (Zero Auto-POST!) */}
                {is409Conflict && activeError && (
                  <div
                    className="status-banner status-banner--warning"
                    role="alert"
                    aria-live="assertive"
                    data-testid="claim-conflict-recovery-banner"
                    data-error-code={activeError.code}
                  >
                    <div className="status-banner__top">
                      <Badge tone="warning">동시 수정 충돌</Badge>
                      {activeError.conflictDetails?.current_version !==
                        undefined && (
                        <span
                          className="run-id-chip"
                          data-testid="claim-conflict-latest-meta"
                        >
                          최신 버전 v
                          {activeError.conflictDetails.current_version}
                        </span>
                      )}
                    </div>
                    <p className="status-banner__headline">
                      다른 곳에서 문장이 먼저 변경되어 저장을 중단했습니다
                    </p>
                    <p className="status-banner__detail">
                      변경 내용이 덮어쓰이지 않도록 자동으로 다시 전송하지
                      않았습니다. 최신 문장을 불러온 뒤 확인하고 다시 적용해
                      주세요.
                    </p>
                    <div className="action-row">
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="reload-latest-claim-button"
                        onClick={() => void handleReloadLatestClaim()}
                      >
                        <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                        최신 문장 불러오기
                      </Button>
                    </div>
                    <DisclosureAccordion
                      title="충돌 기술 정보 자세히 보기"
                      testId="claim-conflict-tech-accordion"
                    >
                      <p className="status-banner__meta mono">
                        HTTP 409 · {activeError.code}
                        {activeError.conflictDetails?.current_status
                          ? ` · status=${activeError.conflictDetails.current_status}`
                          : ""}
                      </p>
                      <p className="status-banner__meta">{activeError.message}</p>
                    </DisclosureAccordion>
                  </div>
                )}

                {/* Non-409 Error Banner */}
                {activeError && !is409Conflict && (
                  <div
                    className="status-banner status-banner--danger"
                    role="alert"
                    data-testid="claim-error-banner"
                    data-error-code={activeError.code}
                  >
                    <div className="status-banner__top">
                      <Badge tone="danger">요청 처리 오류</Badge>
                    </div>
                    <p className="status-banner__headline">
                      요청을 처리하는 중 문제가 발생했습니다. 잠시 후 다시
                      시도해 주세요.
                    </p>
                    <DisclosureAccordion title="오류 상세 정보 자세히 보기">
                      <p className="status-banner__meta mono">
                        {activeError.code}: {activeError.message}
                      </p>
                    </DisclosureAccordion>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Tab 1: Grounded Claims Master-Detail */}
            {activeTab === "claims" && (
              <div className="event-inbox-grid" data-testid="claims-workspace">
                <section
                  className="card event-list-pane"
                  aria-label="성과 문장 목록"
                  data-testid="claim-list-pane"
                >
                  <div className="subcard__header">
                    <div className="section-header__title-wrap">
                      <h3 className="subcard__title">
                        성과 문장 ({claims.length}건)
                      </h3>
                      <InfoTooltip
                        label="목록 표시 안내"
                        content="각 문장의 검토 상태(승인됨·검토 대기 등)와 자동 검증 등급(원문 근거 확인됨 등)을 구분해 표시합니다."
                      />
                    </div>
                  </div>
                  {isLoadingClaims ? (
                    <p className="field-help">성과 문장을 불러오는 중입니다...</p>
                  ) : claims.length === 0 ? (
                    <p className="field-help">
                      등록된 성과 문장이 없습니다. 상단에서 초안 생성을
                      시도하거나 핵심 사실을 먼저 확인해 주세요.
                    </p>
                  ) : (
                    <ul className="event-list" data-testid="claim-list">
                      {claims.map((item) => {
                        const isSelected = item.claim_id === selectedClaimId;
                        const statusB = formatClaimStatusBadge(item.status);
                        const verB = formatComputedVerificationBadge(
                          item.computed_verification
                        );
                        return (
                          <li
                            key={item.claim_id}
                            className={`event-list-item ${
                              isSelected ? "event-list-item--selected" : ""
                            }`}
                            data-testid={`claim-list-item-${item.claim_id}`}
                          >
                            <button
                              type="button"
                              className="event-list-item__body"
                              data-testid={`select-claim-${item.claim_id}`}
                              onClick={() => {
                                setSelectedClaimId(item.claim_id);
                                setActiveError(null);
                                void loadClaimDetailAndSupports(item.claim_id);
                              }}
                            >
                              <div className="status-banner__badges">
                                <Badge tone={statusB.tone}>
                                  {statusB.label}
                                </Badge>
                                <Badge tone={verB.tone}>{verB.label}</Badge>
                                <Badge tone="neutral">v{item.version}</Badge>
                              </div>
                              <span className="event-list-item__title">
                                {item.claim_text}
                              </span>
                              <span className="event-list-item__meta">
                                {formatClaimAtomCountsSummary(item)}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                <ClaimReviewDetailPanel
                  adapter={adapter}
                  claim={selectedClaimDetail}
                  supports={selectedClaimSupports}
                  isLoadingDetail={isLoadingDetail}
                  isLoadingSupports={isLoadingSupports}
                  mutationsLocked={workspaceGate.mutationsLocked}
                  inFlightAction={inFlightAction}
                  onEditClaim={(params) => void handleEditClaim(params)}
                  onRevalidateClaim={(c) => void handleRevalidateClaim(c)}
                  onApproveClaim={(params) => void handleApproveClaim(params)}
                  onRejectClaim={(params) => void handleRejectClaim(params)}
                />
              </div>
            )}

            {/* Tab 2: Key Facts */}
            {activeTab === "facts" && (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "var(--space-3)",
                }}
              >
                <div
                  className="run-actions-panel"
                  data-testid="fact-extraction-toolbar"
                >
                  <div className="retry-policy-summary">
                    <span className="field-label">
                      AI 핵심 사실 자동 추출
                    </span>
                    <span className="field-help">
                      {facts.length === 0
                        ? effectiveAiStatus.configured
                          ? "아직 추출된 핵심 사실이 없습니다. 연결된 AI 모델로 경력 활동의 핵심 사실을 바로 추출할 수 있습니다."
                          : "아직 추출된 핵심 사실이 없습니다. AI API 키를 연결하면 활동 근거에서 핵심 사실을 자동으로 추출합니다."
                        : effectiveAiStatus.configured
                          ? "연결된 AI 모델로 활동 근거에서 누락된 핵심 사실을 추가로 추출할 수 있습니다."
                          : "AI API 키를 연결하면 경력 활동에서 핵심 사실을 자동으로 추출해 검토할 수 있습니다."}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant={facts.length === 0 ? "primary" : "outline"}
                    size="sm"
                    data-testid="extract-facts-button"
                    disabled={
                      workspaceGate.mutationsLocked || inFlightAction !== null
                    }
                    onClick={() => void handleExtractFacts()}
                  >
                    {inFlightAction === "extract_facts" ? (
                      <Loader2
                        className="ui-icon-xs ui-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Sparkles className="ui-icon-xs" aria-hidden="true" />
                    )}
                    {inFlightAction === "extract_facts"
                      ? "핵심 사실 추출 중..."
                      : "AI로 핵심 사실 추출"}
                  </Button>
                </div>

                <FactReviewPanel
                  adapter={adapter}
                  facts={facts}
                  supportsByFactId={factSupportsById}
                  loadingSupportsForId={loadingFactSupportsId}
                  mutationsLocked={workspaceGate.mutationsLocked}
                  isMutating={inFlightAction !== null}
                  onLoadFactSupports={(fid) => void handleLoadFactSupports(fid)}
                  onApproveFact={(f) => void handleApproveFact(f)}
                  onRejectFact={(f, reason) => void handleRejectFact(f, reason)}
                  onEditFact={(params) => void handleEditFact(params)}
                />
              </div>
            )}

            {/* Tab 3: Zero-Quote Markdown / JSON Export */}
            {activeTab === "exports" && (
              <ExportPanel
                claims={claims}
                exportsList={exportsList}
                selectedExport={selectedExport}
                mutationsLocked={workspaceGate.mutationsLocked}
                isBusy={inFlightAction !== null}
                onCreateExport={(params) => void handleCreateExport(params)}
                onSelectExport={(eid) => void handleSelectExport(eid)}
                onDeleteExport={(eid) => void handleDeleteExport(eid)}
              />
            )}
          </>
        )}

        {harness && (
          <ClaimReviewScenarioBar
            scenarioId={scenarioId}
            ephemeralOverride={ephemeralOverride}
            selectedClaimId={selectedClaimId}
            disabled={inFlightAction !== null}
            onScenarioChange={handleScenarioChange}
            onEphemeralOverrideChange={handleEphemeralOverrideChange}
            onSimulateConcurrentClaimUpdate={handleSimulateConcurrentClaimUpdate}
            onReset={handleReset}
          />
        )}
      </main>

      {!isExternallyManagedAi && (
        <AiConnectionModal
          open={localAiModalOpen}
          onOpenChange={setLocalAiModalOpen}
          status={effectiveAiStatus}
          onStatusChange={setLocalAiStatus}
          csrfToken={aiCsrfToken}
          fetchImpl={aiFetchImpl}
        />
      )}
    </div>
  );
}
