"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ClipboardCopy,
  Download,
  Edit3,
  FileJson,
  FileText,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import { ClaimReviewApp } from "@/components/claim-review/ClaimReviewApp";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import {
  getAiProviderShortLabel,
  type AiConnectionStatus,
} from "@/domain/ai-connection-models";
import type {
  ClaimReviewWorkspaceGuard,
  ClaimSummaryItem,
  ExportDetailResponse,
  ExportFormat,
  ExportSummaryItem,
} from "@/domain/claim-review-models";
import {
  formatClaimStatusBadge,
  formatComputedVerificationBadge,
} from "@/domain/claim-review-presenter";

export interface BatchConfirmedEventItem {
  eventId: string;
  title: string;
  status: string;
  summaryLine?: string | null;
  anchorMode?: string;
}

export interface ProjectClaimBatchWorkspaceProps {
  adapter: ClaimReviewAdapter;
  repositoryLabel: string;
  sourceResourceId?: string | null;
  confirmedEvents: BatchConfirmedEventItem[];
  /** Optional subset of event IDs carried over from Step 2 selection */
  initialSelectedEventIds?: string[] | null;
  /** Controlled or initial step ("claims" = Step 3, "result" = Step 4) */
  step: "claims" | "result";
  onStepChange: (nextStep: "claims" | "result") => void;
  aiStatus: AiConnectionStatus;
  onOpenAiModal: () => void;
  onBackToEvents: () => void;
  aiCsrfToken?: string | null;
  aiFetchImpl?: typeof fetch;
}

interface BatchGenerationProgress {
  running: boolean;
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  currentTitle: string | null;
}

function triggerBrowserDownload(filename: string, content: string, mimeType: string): void {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return;
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  if (typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url);
  }
}

function buildPortfolioMarkdownText(
  repositoryLabel: string,
  entries: Array<{ event: BatchConfirmedEventItem; claim: ClaimSummaryItem }>
): string {
  const lines: string[] = [
    `# ${repositoryLabel} — 경력 성과 정리`,
    "",
    `총 ${entries.length}건의 검증된 경력 성과`,
    "",
  ];
  entries.forEach(({ event, claim }, idx) => {
    lines.push(`${idx + 1}. ${claim.claim_text}`);
    lines.push(`   - 근거 활동: ${event.title}`);
    if (event.summaryLine) {
      lines.push(`   - 활동 요약: ${event.summaryLine}`);
    }
    lines.push("");
  });
  return lines.join("\n").trim();
}

export function ProjectClaimBatchWorkspace({
  adapter,
  repositoryLabel,
  sourceResourceId,
  confirmedEvents,
  initialSelectedEventIds,
  step,
  onStepChange,
  aiStatus,
  onOpenAiModal,
  onBackToEvents,
  aiCsrfToken,
  aiFetchImpl,
}: ProjectClaimBatchWorkspaceProps) {
  const [showAllConfirmed, setShowAllConfirmed] = useState(
    !initialSelectedEventIds || initialSelectedEventIds.length === 0
  );
  const [isLoadingInitial, setIsLoadingInitial] = useState(true);
  const [claimsByEventId, setClaimsByEventId] = useState<
    Record<string, ClaimSummaryItem[]>
  >({});
  const [exportsList, setExportsList] = useState<ExportSummaryItem[]>([]);
  const [selectedEventIdsForFinal, setSelectedEventIdsForFinal] = useState<
    string[]
  >([]);
  const [eventErrors, setEventErrors] = useState<Record<string, string>>({});
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [batchProgress, setBatchProgress] = useState<BatchGenerationProgress>({
    running: false,
    total: 0,
    completed: 0,
    succeeded: 0,
    failed: 0,
    currentTitle: null,
  });
  const [singleGeneratingEventId, setSingleGeneratingEventId] = useState<
    string | null
  >(null);
  const [isApprovingForFinal, setIsApprovingForFinal] = useState(false);

  // Inline claim editing
  const [editingClaimId, setEditingClaimId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Deep single-event inspector drill-down
  const [inspectingEventId, setInspectingEventId] = useState<string | null>(
    null
  );

  // Step 4 Export / Copy state
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(
    null
  );
  const [latestExportDetail, setLatestExportDetail] =
    useState<ExportDetailResponse | null>(null);

  const isMountedRef = useRef(true);
  const cancelBatchRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cancelBatchRef.current = true;
    };
  }, []);

  const initialSubsetSet = useMemo(() => {
    if (!initialSelectedEventIds || initialSelectedEventIds.length === 0) {
      return null;
    }
    const valid = new Set(confirmedEvents.map((e) => e.eventId));
    const filtered = initialSelectedEventIds.filter((id) => valid.has(id));
    return filtered.length > 0 ? new Set(filtered) : null;
  }, [confirmedEvents, initialSelectedEventIds]);

  const visibleEvents = useMemo(() => {
    if (!showAllConfirmed && initialSubsetSet) {
      return confirmedEvents.filter((e) => initialSubsetSet.has(e.eventId));
    }
    return confirmedEvents;
  }, [confirmedEvents, initialSubsetSet, showAllConfirmed]);

  const loadAllClaimsAndExports = useCallback(async () => {
    setIsLoadingInitial(true);
    setGlobalError(null);
    const [claimsRes, exportsRes] = await Promise.all([
      adapter.listClaims({ include_superseded: false, limit: 100 }),
      adapter.listExports(),
    ]);
    if (!isMountedRef.current) return;

    if (claimsRes.ok) {
      const grouped: Record<string, ClaimSummaryItem[]> = {};
      for (const claim of claimsRes.data.items) {
        if (claim.status === "REJECTED" || claim.status === "SUPERSEDED") {
          continue;
        }
        if (!grouped[claim.event_id]) {
          grouped[claim.event_id] = [];
        }
        grouped[claim.event_id].push(claim);
      }
      // Prefer APPROVED, then newest version/updated_at
      for (const list of Object.values(grouped)) {
        list.sort((a, b) => {
          if (a.status === "APPROVED" && b.status !== "APPROVED") return -1;
          if (b.status === "APPROVED" && a.status !== "APPROVED") return 1;
          return (b.version ?? 0) - (a.version ?? 0);
        });
      }
      setClaimsByEventId(grouped);

      // Auto-select events that already have claims
      setSelectedEventIdsForFinal((prev) => {
        if (prev.length > 0) return prev;
        return visibleEvents
          .filter((ev) => (grouped[ev.eventId]?.length ?? 0) > 0)
          .map((ev) => ev.eventId);
      });
    } else {
      setGlobalError(claimsRes.error.message);
    }

    if (exportsRes.ok) {
      setExportsList(exportsRes.data.items);
    }
    setIsLoadingInitial(false);
  }, [adapter, visibleEvents]);

  useEffect(() => {
    void loadAllClaimsAndExports();
  }, [loadAllClaimsAndExports]);

  const primaryClaimForEvent = useCallback(
    (eventId: string): ClaimSummaryItem | null => {
      const list = claimsByEventId[eventId];
      return list && list.length > 0 ? list[0] : null;
    },
    [claimsByEventId]
  );

  const eventsWithClaim = useMemo(
    () => visibleEvents.filter((ev) => primaryClaimForEvent(ev.eventId) !== null),
    [primaryClaimForEvent, visibleEvents]
  );

  const pendingEvents = useMemo(
    () => visibleEvents.filter((ev) => primaryClaimForEvent(ev.eventId) === null),
    [primaryClaimForEvent, visibleEvents]
  );

  const selectedFinalEntries = useMemo(() => {
    const selectedSet = new Set(selectedEventIdsForFinal);
    const out: Array<{ event: BatchConfirmedEventItem; claim: ClaimSummaryItem }> =
      [];
    for (const ev of visibleEvents) {
      if (!selectedSet.has(ev.eventId)) continue;
      const claim = primaryClaimForEvent(ev.eventId);
      if (claim) {
        out.push({ event: ev, claim });
      }
    }
    return out;
  }, [primaryClaimForEvent, selectedEventIdsForFinal, visibleEvents]);

  const allGeneratedSelected =
    eventsWithClaim.length > 0 &&
    eventsWithClaim.every((ev) => selectedEventIdsForFinal.includes(ev.eventId));

  const toggleSelectAllGenerated = () => {
    if (allGeneratedSelected) {
      setSelectedEventIdsForFinal([]);
    } else {
      setSelectedEventIdsForFinal(eventsWithClaim.map((ev) => ev.eventId));
    }
  };

  const toggleEventSelection = (eventId: string) => {
    setSelectedEventIdsForFinal((prev) =>
      prev.includes(eventId)
        ? prev.filter((id) => id !== eventId)
        : [...prev, eventId]
    );
  };

  const generateOneEvent = useCallback(
    async (ev: BatchConfirmedEventItem): Promise<boolean> => {
      setEventErrors((prev) => {
        const next = { ...prev };
        delete next[ev.eventId];
        return next;
      });
      const res = await adapter.generateClaims({
        confirmed_event_id: ev.eventId,
      });
      if (!isMountedRef.current) return false;

      if (!res.ok) {
        setEventErrors((prev) => ({
          ...prev,
          [ev.eventId]: res.error.message,
        }));
        return false;
      }

      if (res.data.claims.length > 0) {
        setClaimsByEventId((prev) => ({
          ...prev,
          [ev.eventId]: [...res.data.claims, ...(prev[ev.eventId] ?? [])],
        }));
        setSelectedEventIdsForFinal((prev) =>
          prev.includes(ev.eventId) ? prev : [...prev, ev.eventId]
        );
        return true;
      }

      const reason =
        res.data.generation_status === "MANUAL_ONLY_BLOCKED"
          ? "AI 연결이 필요합니다. 상단 'AI 연결'에서 API 키를 등록해 주세요."
          : res.data.reason_code
            ? `성과 문장을 생성하지 못했습니다 (${res.data.reason_code}).`
            : "근거에서 성과 문장을 생성하지 못했습니다.";
      setEventErrors((prev) => ({ ...prev, [ev.eventId]: reason }));
      return false;
    },
    [adapter]
  );

  const handleBatchGeneratePending = async () => {
    if (!aiStatus.configured) {
      onOpenAiModal();
      return;
    }
    const targets = pendingEvents;
    if (targets.length === 0 || batchProgress.running) return;

    cancelBatchRef.current = false;
    setGlobalError(null);
    setActionNotice(null);
    setBatchProgress({
      running: true,
      total: targets.length,
      completed: 0,
      succeeded: 0,
      failed: 0,
      currentTitle: targets[0]?.title ?? null,
    });

    let succeeded = 0;
    let failed = 0;
    for (let i = 0; i < targets.length; i += 1) {
      if (cancelBatchRef.current || !isMountedRef.current) break;
      const ev = targets[i];
      setBatchProgress({
        running: true,
        total: targets.length,
        completed: i,
        succeeded,
        failed,
        currentTitle: ev.title,
      });
      const ok = await generateOneEvent(ev);
      if (ok) {
        succeeded += 1;
      } else {
        failed += 1;
      }
      if (!isMountedRef.current) return;
      setBatchProgress({
        running: true,
        total: targets.length,
        completed: i + 1,
        succeeded,
        failed,
        currentTitle: targets[i + 1]?.title ?? null,
      });
    }

    if (!isMountedRef.current) return;
    setBatchProgress((prev) => ({ ...prev, running: false, currentTitle: null }));
    if (succeeded > 0) {
      setActionNotice(
        failed > 0
          ? `성과 문장 ${succeeded}건 생성 완료 (${failed}건 실패 — 아래 개별 항목에서 재시도 가능).`
          : `성과 문장 ${succeeded}건을 일괄 생성했습니다. 최종 결과에 담을 항목을 확인한 뒤 다음 단계로 넘어가세요.`
      );
    } else if (failed > 0) {
      setGlobalError(
        "성과 문장 생성 중 오류가 발생했습니다. 각 항목의 오류 메시지를 확인해 주세요."
      );
    }
  };

  const handleGenerateSingle = async (ev: BatchConfirmedEventItem) => {
    if (!aiStatus.configured) {
      onOpenAiModal();
      return;
    }
    if (singleGeneratingEventId || batchProgress.running) return;
    setSingleGeneratingEventId(ev.eventId);
    setGlobalError(null);
    setActionNotice(null);
    const ok = await generateOneEvent(ev);
    if (!isMountedRef.current) return;
    setSingleGeneratingEventId(null);
    if (ok) {
      setActionNotice(`"${ev.title}"의 성과 문장을 생성했습니다.`);
    }
  };

  const handleSaveInlineEdit = async (
    eventId: string,
    claim: ClaimSummaryItem
  ) => {
    const trimmed = editingText.trim();
    if (!trimmed || isSavingEdit) return;
    setIsSavingEdit(true);
    setGlobalError(null);
    const res = await adapter.editClaim({
      claim_id: claim.claim_id,
      expected_version: claim.version,
      claim_text: trimmed,
      edit_reason: "일괄 검토 화면에서 성과 문장 다듬기",
    });
    if (!isMountedRef.current) return;
    setIsSavingEdit(false);
    if (!res.ok) {
      setEventErrors((prev) => ({ ...prev, [eventId]: res.error.message }));
      return;
    }
    setClaimsByEventId((prev) => ({
      ...prev,
      [eventId]: (prev[eventId] ?? []).map((c) =>
        c.claim_id === claim.claim_id
          ? {
              ...c,
              claim_text: res.data.claim_text,
              version: res.data.version,
              status: res.data.status,
              computed_verification: res.data.computed_verification,
            }
          : c
      ),
    }));
    setEditingClaimId(null);
    setEditingText("");
    setActionNotice("성과 문장 수정 내용을 저장했습니다.");
  };

  const handleProceedToFinalResult = async () => {
    if (selectedFinalEntries.length === 0 || isApprovingForFinal) return;
    setIsApprovingForFinal(true);
    setGlobalError(null);
    setActionNotice(null);

    const updatedMap: Record<string, ClaimSummaryItem> = {};
    let approvedNow = 0;
    let firstError: string | null = null;

    for (const { event, claim } of selectedFinalEntries) {
      if (claim.status === "APPROVED") {
        continue;
      }
      // Fetch detail to obtain latest version & support_graph_epoch if available
      let versionToApprove = claim.version;
      let epoch: string | number | undefined;
      const detailRes = await adapter.getClaimDetail(claim.claim_id);
      if (!isMountedRef.current) return;
      if (detailRes.ok) {
        versionToApprove = detailRes.data.version;
        epoch = detailRes.data.support_graph_epoch;
        if (detailRes.data.status === "APPROVED") {
          updatedMap[event.eventId] = {
            ...claim,
            status: "APPROVED",
            version: detailRes.data.version,
            computed_verification: detailRes.data.computed_verification,
          };
          continue;
        }
      }

      const approveRes = await adapter.approveClaim({
        claim_id: claim.claim_id,
        expected_version: versionToApprove,
        expected_support_graph_epoch: epoch,
        acknowledge_user_confirmed_atoms: true,
      });
      if (!isMountedRef.current) return;

      if (approveRes.ok) {
        approvedNow += 1;
        updatedMap[event.eventId] = {
          ...claim,
          status: approveRes.data.status,
          version: approveRes.data.version,
          computed_verification: approveRes.data.computed_verification,
        };
      } else {
        setEventErrors((prev) => ({
          ...prev,
          [event.eventId]: approveRes.error.message,
        }));
        if (!firstError) {
          firstError = `"${event.title}" 승인 실패: ${approveRes.error.message}`;
        }
      }
    }

    if (Object.keys(updatedMap).length > 0) {
      setClaimsByEventId((prev) => {
        const next = { ...prev };
        for (const [evId, updated] of Object.entries(updatedMap)) {
          next[evId] = (next[evId] ?? []).map((c) =>
            c.claim_id === updated.claim_id ? updated : c
          );
        }
        return next;
      });
    }

    setIsApprovingForFinal(false);
    if (firstError) {
      setGlobalError(firstError);
      return;
    }

    if (approvedNow > 0) {
      setActionNotice(
        `선택한 ${approvedNow}건의 성과 문장을 일괄 승인해 최종 결과물에 반영했습니다.`
      );
    }
    onStepChange("result");
  };

  const handleCopyFinalSummary = async () => {
    const text = buildPortfolioMarkdownText(repositoryLabel, selectedFinalEntries);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedNotice(true);
      window.setTimeout(() => {
        if (isMountedRef.current) setCopiedNotice(false);
      }, 2500);
    } catch {
      setGlobalError("클립보드 복사에 실패했습니다. 아래 Markdown 내보내기를 이용해 주세요.");
    }
  };

  const handleCreateExport = async (format: ExportFormat) => {
    const approvedEntries = selectedFinalEntries.filter(
      ({ claim }) => claim.status === "APPROVED"
    );
    if (approvedEntries.length === 0 || exportingFormat !== null) {
      setGlobalError("승인된 성과 문장이 1건 이상 있어야 내보낼 수 있습니다.");
      return;
    }

    setExportingFormat(format);
    setGlobalError(null);
    const hasUserConfirmed = approvedEntries.some(
      ({ claim }) => claim.computed_verification !== "SOURCE_VERIFIED"
    );
    const claimIds = approvedEntries.map(({ claim }) => claim.claim_id);
    const expectedClaimVersions: Record<string, number> = {};
    for (const { claim } of approvedEntries) {
      expectedClaimVersions[claim.claim_id] = claim.version;
    }

    const res = await adapter.createExport({
      format,
      claim_ids: claimIds,
      expected_claim_versions: expectedClaimVersions,
      export_policy: hasUserConfirmed
        ? "ALLOW_USER_CONFIRMED"
        : "SOURCE_VERIFIED_ONLY",
      source_resource_id: sourceResourceId ?? undefined,
    });
    if (!isMountedRef.current) return;
    setExportingFormat(null);

    if (!res.ok) {
      setGlobalError(res.error.message);
      return;
    }

    setLatestExportDetail(res.data);
    setExportsList((prev) => [
      {
        export_id: res.data.export_id,
        workspace_id: res.data.workspace_id,
        format: res.data.format,
        export_policy: res.data.export_policy,
        status: res.data.status,
        claim_ids: res.data.claim_ids,
        invalidation_reason: res.data.invalidation_reason,
        created_at: res.data.created_at,
      },
      ...prev.filter((item) => item.export_id !== res.data.export_id),
    ]);

    const safeRepo = repositoryLabel.replace(/[^A-Za-z0-9._-]+/g, "_");
    const ext = format === "MARKDOWN" ? "md" : "json";
    const mime =
      format === "MARKDOWN"
        ? "text/markdown;charset=utf-8"
        : "application/json;charset=utf-8";
    const fileContent =
      format === "MARKDOWN"
        ? res.data.rendered_markdown && res.data.rendered_markdown.trim()
          ? res.data.rendered_markdown
          : buildPortfolioMarkdownText(repositoryLabel, approvedEntries)
        : res.data.rendered_json
          ? JSON.stringify(res.data.rendered_json, null, 2)
          : JSON.stringify(
              {
                repository: repositoryLabel,
                export_id: res.data.export_id,
                claims: approvedEntries.map(({ event, claim }) => ({
                  claim_id: claim.claim_id,
                  event_title: event.title,
                  claim_text: claim.claim_text,
                  verification: claim.computed_verification,
                })),
              },
              null,
              2
            );
    triggerBrowserDownload(`career-memory-${safeRepo}.${ext}`, fileContent, mime);
    setActionNotice(
      `${format === "MARKDOWN" ? "Markdown (.md)" : "JSON (.json)"} 최종 결과물 파일을 내보냈습니다.`
    );
  };

  // Optional single-event deep inspector drill-down (preserves full atom/fact/provenance UI)
  if (inspectingEventId) {
    const inspectedEvent = visibleEvents.find(
      (e) => e.eventId === inspectingEventId
    );
    const guard: ClaimReviewWorkspaceGuard = {
      import_ready: true,
      import_status: "SUCCESS",
      policy_status: "ACTIVE",
      event_id: inspectingEventId,
      event_title: inspectedEvent?.title ?? "확정된 경력 이벤트",
      event_status: "CONFIRMED",
      repository_label: repositoryLabel,
      notice: null,
    };
    return (
      <div className="page-shell">
        <div
          style={{
            marginBottom: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Button
            variant="outline"
            size="sm"
            data-testid="back-to-batch-claims-button"
            onClick={() => {
              setInspectingEventId(null);
              void loadAllClaimsAndExports();
            }}
          >
            <ArrowLeft className="ui-icon-xs" aria-hidden="true" />
            프로젝트 일괄 검토 목록으로 돌아가기
          </Button>
          <span className="field-help">
            상세 근거·원자(Atom)·사실(Fact) 단위 검증 모드
          </span>
        </div>
        <ClaimReviewApp
          key={inspectingEventId}
          adapter={adapter}
          eventId={inspectingEventId}
          workspaceGuard={guard}
          aiStatus={aiStatus}
          onOpenAiModal={onOpenAiModal}
          aiCsrfToken={aiCsrfToken}
          aiFetchImpl={aiFetchImpl}
        />
      </div>
    );
  }

  // =========================================================================
  // STEP 4: 최종 프로젝트 결과물 한눈에 보기 (Portfolio & Export)
  // =========================================================================
  if (step === "result") {
    const finalEntries =
      selectedFinalEntries.length > 0
        ? selectedFinalEntries
        : eventsWithClaim
            .map((event) => {
              const claim = primaryClaimForEvent(event.eventId);
              return claim ? { event, claim } : null;
            })
            .filter(
              (
                item
              ): item is {
                event: BatchConfirmedEventItem;
                claim: ClaimSummaryItem;
              } => item !== null
            );

    const approvedCount = finalEntries.filter(
      ({ claim }) => claim.status === "APPROVED"
    ).length;

    return (
      <main className="page-shell" data-testid="final-project-result-view">
        <Card>
          <CardContent
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 16,
              paddingTop: 20,
            }}
          >
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    marginBottom: 6,
                  }}
                >
                  <Badge tone="success">
                    <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
                    최종 프로젝트 결과물
                  </Badge>
                  <span className="mono field-help">{repositoryLabel}</span>
                </div>
                <h1 className="page-title" style={{ margin: 0 }}>
                  이 프로젝트에서 만든 경력 성과 ({finalEntries.length}건)
                </h1>
                <p className="page-subtitle" style={{ marginTop: 4 }}>
                  선택·승인한 성과 문장을 한눈에 확인하고 이력서·포트폴리오용으로
                  바로 복사하거나 파일로 내보낼 수 있습니다.
                </p>
              </div>

              <div className="action-row" style={{ flexWrap: "wrap" }}>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="final-result-back-button"
                  onClick={() => onStepChange("claims")}
                >
                  <ArrowLeft className="ui-icon-xs" aria-hidden="true" />
                  이전 단계 (선택 수정)
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="final-result-copy-button"
                  disabled={finalEntries.length === 0}
                  onClick={() => void handleCopyFinalSummary()}
                >
                  {copiedNotice ? (
                    <Check className="ui-icon-xs" aria-hidden="true" />
                  ) : (
                    <ClipboardCopy className="ui-icon-xs" aria-hidden="true" />
                  )}
                  {copiedNotice ? "복사됨" : "전체 복사 (이력서용)"}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="final-result-export-md-button"
                  disabled={approvedCount === 0 || exportingFormat !== null}
                  onClick={() => void handleCreateExport("MARKDOWN")}
                >
                  {exportingFormat === "MARKDOWN" ? (
                    <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  ) : (
                    <FileText className="ui-icon-xs" aria-hidden="true" />
                  )}
                  Markdown (.md) 저장
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="final-result-export-json-button"
                  disabled={approvedCount === 0 || exportingFormat !== null}
                  onClick={() => void handleCreateExport("JSON")}
                >
                  {exportingFormat === "JSON" ? (
                    <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  ) : (
                    <FileJson className="ui-icon-xs" aria-hidden="true" />
                  )}
                  JSON (.json) 저장
                </Button>
              </div>
            </div>

            {actionNotice && (
              <div
                className="status-banner status-banner--success"
                role="status"
                data-testid="final-result-notice"
              >
                <p className="status-banner__detail" style={{ margin: 0 }}>
                  {actionNotice}
                </p>
              </div>
            )}

            {globalError && (
              <div
                className="inline-alert inline-alert--danger"
                role="alert"
                data-testid="final-result-error"
              >
                {globalError}
              </div>
            )}

            {finalEntries.length === 0 ? (
              <div className="empty-state" data-testid="final-result-empty">
                <p className="empty-state__title">
                  최종 결과물에 포함된 성과 문장이 아직 없습니다
                </p>
                <p className="empty-state__body">
                  이전 단계에서 성과 문장을 생성하고 원하는 항목을 선택한 뒤 다시
                  이동해 주세요.
                </p>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => onStepChange("claims")}
                >
                  <ArrowLeft className="ui-icon-xs" aria-hidden="true" />
                  성과 문장 생성·선택 단계로 이동
                </Button>
              </div>
            ) : (
              <ol
                data-testid="final-result-claims-list"
                style={{
                  listStyle: "none",
                  margin: 0,
                  padding: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                {finalEntries.map(({ event, claim }, idx) => {
                  const verBadge = formatComputedVerificationBadge(
                    claim.computed_verification
                  );
                  const stBadge = formatClaimStatusBadge(claim.status);
                  return (
                    <li
                      key={claim.claim_id}
                      data-testid={`final-claim-item-${event.eventId}`}
                      style={{
                        border: "1px solid var(--border-default)",
                        borderRadius: "var(--radius-md)",
                        padding: "16px 18px",
                        background: "var(--bg-surface)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                          }}
                        >
                          <span
                            className="mono"
                            style={{
                              fontWeight: 700,
                              fontSize: "0.8rem",
                              color: "var(--accent-primary)",
                            }}
                          >
                            {String(idx + 1).padStart(2, "0")}
                          </span>
                          <Badge tone={stBadge.tone}>{stBadge.label}</Badge>
                          <Badge tone={verBadge.tone}>{verBadge.label}</Badge>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setInspectingEventId(event.eventId)}
                        >
                          <Search className="ui-icon-xs" aria-hidden="true" />
                          근거 상세
                        </Button>
                      </div>

                      <p
                        style={{
                          margin: 0,
                          fontSize: "1rem",
                          lineHeight: 1.65,
                          fontWeight: 500,
                          color: "var(--text-primary)",
                        }}
                      >
                        {claim.claim_text}
                      </p>

                      <div
                        className="field-help"
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 8,
                          alignItems: "center",
                        }}
                      >
                        <span>출처 활동: {event.title}</span>
                        {event.summaryLine && (
                          <span>· {event.summaryLine}</span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}

            {(latestExportDetail || exportsList.length > 0) && (
              <section
                className="subcard"
                data-testid="final-export-history"
                style={{ marginTop: 4 }}
              >
                <div className="subcard__header">
                  <span className="subcard__title">
                    <Download className="ui-icon-xs" aria-hidden="true" /> 최근
                    내보내기 기록 ({exportsList.length}건)
                  </span>
                </div>
                <ul
                  style={{
                    listStyle: "none",
                    margin: 0,
                    padding: 0,
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  {exportsList.slice(0, 5).map((exp) => (
                    <li
                      key={exp.export_id}
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        justifyContent: "space-between",
                        gap: 8,
                        fontSize: "0.8125rem",
                        color: "var(--text-secondary)",
                      }}
                    >
                      <span>
                        <strong>{exp.format}</strong> · {exp.claim_ids.length}건 포함
                        ({exp.export_policy})
                      </span>
                      <span className="mono">{exp.export_id.slice(0, 8)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </CardContent>
        </Card>
      </main>
    );
  }

  // =========================================================================
  // STEP 3: 성과 문장 일괄 생성 · 한눈에 검토 · 선택
  // =========================================================================
  const progressPct =
    batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  return (
    <main className="page-shell" data-testid="project-claim-batch-workspace">
      <Card data-testid="batch-claim-summary-card">
        <CardContent
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 14,
            paddingTop: 20,
          }}
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <div>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 8,
                  marginBottom: 6,
                }}
              >
                <Badge tone="info">3단계 · 일괄 생성 및 선택</Badge>
                <span className="mono field-help">{repositoryLabel}</span>
                {initialSubsetSet && !showAllConfirmed && (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="show-all-confirmed-events-button"
                    onClick={() => setShowAllConfirmed(true)}
                  >
                    전체 확정 이벤트 보기 ({confirmedEvents.length}건)
                  </Button>
                )}
              </div>
              <h1 className="page-title" style={{ margin: 0 }}>
                성과 문장 일괄 생성 · 한눈에 검토
              </h1>
              <p className="page-subtitle" style={{ marginTop: 4 }}>
                확정한 활동들의 성과 문장을 한 번에 생성하고, 최종 결과물에 담을
                항목만 체크한 뒤 다음 단계로 넘어가세요.
              </p>
            </div>

            <div className="action-row" style={{ flexWrap: "wrap" }}>
              <Button
                variant="ghost"
                size="sm"
                data-testid="batch-back-to-events-button"
                disabled={batchProgress.running || isApprovingForFinal}
                onClick={onBackToEvents}
              >
                <ArrowLeft className="ui-icon-xs" aria-hidden="true" />
                이전: 이벤트 선택
              </Button>

              {!aiStatus.configured ? (
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="batch-connect-ai-button"
                  onClick={onOpenAiModal}
                >
                  <KeyRound className="ui-icon-xs" aria-hidden="true" />
                  AI 연결하고 일괄 생성하기
                </Button>
              ) : pendingEvents.length > 0 ? (
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="batch-generate-claims-button"
                  disabled={
                    batchProgress.running ||
                    isApprovingForFinal ||
                    isLoadingInitial
                  }
                  onClick={() => void handleBatchGeneratePending()}
                >
                  {batchProgress.running ? (
                    <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  ) : (
                    <Sparkles className="ui-icon-xs" aria-hidden="true" />
                  )}
                  {batchProgress.running
                    ? `생성 중 (${batchProgress.completed}/${batchProgress.total})`
                    : `미생성 ${pendingEvents.length}건 한 번에 생성 (${getAiProviderShortLabel(aiStatus.provider)})`}
                </Button>
              ) : null}

              <Button
                variant={
                  selectedFinalEntries.length > 0 && pendingEvents.length === 0
                    ? "primary"
                    : "secondary"
                }
                size="sm"
                data-testid="proceed-to-final-result-button"
                disabled={
                  selectedFinalEntries.length === 0 ||
                  batchProgress.running ||
                  isApprovingForFinal
                }
                onClick={() => void handleProceedToFinalResult()}
              >
                {isApprovingForFinal ? (
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                ) : null}
                {isApprovingForFinal
                  ? "선택 항목 승인 중..."
                  : `선택한 ${selectedFinalEntries.length}건으로 최종 결과물 보기`}
                {!isApprovingForFinal && (
                  <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>

          {/* Live Batch Progress Bar */}
          {batchProgress.running && (
            <div
              className="status-banner status-banner--info"
              role="status"
              aria-live="polite"
              data-testid="batch-generation-progress"
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  marginBottom: 6,
                }}
              >
                <strong>
                  AI 성과 문장 일괄 생성 중 ({batchProgress.completed} /{" "}
                  {batchProgress.total} · {progressPct}%)
                </strong>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="cancel-batch-generation-button"
                  onClick={() => {
                    cancelBatchRef.current = true;
                  }}
                >
                  <Square className="ui-icon-xs" aria-hidden="true" />
                  중단
                </Button>
              </div>
              {batchProgress.currentTitle && (
                <p className="field-help" style={{ margin: "0 0 6px 0" }}>
                  현재 처리 중: {batchProgress.currentTitle}
                </p>
              )}
              <div
                style={{
                  height: 6,
                  borderRadius: 9999,
                  background: "var(--border-default)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    width: `${progressPct}%`,
                    height: "100%",
                    background: "var(--accent-primary)",
                    transition: "width 200ms ease",
                  }}
                />
              </div>
            </div>
          )}

          {actionNotice && (
            <div
              className="status-banner status-banner--success"
              role="status"
              data-testid="batch-action-notice"
            >
              <p className="status-banner__detail" style={{ margin: 0 }}>
                {actionNotice}
              </p>
            </div>
          )}

          {globalError && (
            <div
              className="inline-alert inline-alert--danger"
              role="alert"
              data-testid="batch-global-error"
            >
              {globalError}
            </div>
          )}

          {/* Selection & KPI Bar */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: "10px 12px",
              borderRadius: "var(--radius-md)",
              background: "var(--bg-subtle)",
              border: "1px solid var(--border-default)",
            }}
          >
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                fontSize: "0.84rem",
                fontWeight: 600,
                cursor: eventsWithClaim.length > 0 ? "pointer" : "not-allowed",
              }}
            >
              <input
                type="checkbox"
                data-testid="batch-select-all-claims"
                checked={allGeneratedSelected}
                disabled={eventsWithClaim.length === 0 || batchProgress.running}
                onChange={toggleSelectAllGenerated}
              />
              <span>생성된 성과 문장 전체 선택</span>
            </label>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 12,
                fontSize: "0.8125rem",
                color: "var(--text-secondary)",
              }}
            >
              <span>
                대상 이벤트 <strong>{visibleEvents.length}건</strong>
              </span>
              <span>
                생성 완료 <strong>{eventsWithClaim.length}건</strong>
              </span>
              <span>
                최종 포함 선택{" "}
                <strong>{selectedFinalEntries.length}건</strong>
              </span>
            </div>
          </div>

          {/* One-Glance Event + Claim List */}
          {isLoadingInitial ? (
            <div
              className="status-banner status-banner--info"
              role="status"
              data-testid="batch-claims-loading"
            >
              <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />{" "}
              확정된 이벤트의 기존 성과 문장을 불러오는 중입니다...
            </div>
          ) : (
            <div
              data-testid="batch-claim-list"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              {visibleEvents.map((ev) => {
                const claim = primaryClaimForEvent(ev.eventId);
                const isSelected = selectedEventIdsForFinal.includes(ev.eventId);
                const isGeneratingThis =
                  singleGeneratingEventId === ev.eventId ||
                  (batchProgress.running &&
                    batchProgress.currentTitle === ev.title);
                const errMsg = eventErrors[ev.eventId];
                const isEditingThis =
                  claim !== null && editingClaimId === claim.claim_id;

                return (
                  <article
                    key={ev.eventId}
                    data-testid={`batch-event-card-${ev.eventId}`}
                    style={{
                      border: isSelected
                        ? "1px solid var(--accent-primary)"
                        : "1px solid var(--border-default)",
                      borderRadius: "var(--radius-md)",
                      padding: "14px 16px",
                      background: isSelected
                        ? "var(--bg-surface)"
                        : "var(--bg-subtle)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: 12,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          gap: 10,
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label={`${ev.title} 최종 결과물에 포함`}
                          data-testid={`batch-claim-checkbox-${ev.eventId}`}
                          checked={isSelected}
                          disabled={!claim || batchProgress.running}
                          onChange={() => toggleEventSelection(ev.eventId)}
                          style={{ marginTop: 4 }}
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            style={{
                              display: "flex",
                              flexWrap: "wrap",
                              alignItems: "center",
                              gap: 6,
                              marginBottom: 4,
                            }}
                          >
                            <strong style={{ fontSize: "0.9rem" }}>
                              {ev.title}
                            </strong>
                            {claim ? (
                              <>
                                <Badge
                                  tone={
                                    formatClaimStatusBadge(claim.status).tone
                                  }
                                >
                                  {formatClaimStatusBadge(claim.status).label}
                                </Badge>
                                <Badge
                                  tone={
                                    formatComputedVerificationBadge(
                                      claim.computed_verification
                                    ).tone
                                  }
                                >
                                  {
                                    formatComputedVerificationBadge(
                                      claim.computed_verification
                                    ).label
                                  }
                                </Badge>
                              </>
                            ) : isGeneratingThis ? (
                              <Badge tone="info">생성 중...</Badge>
                            ) : (
                              <Badge tone="neutral">미생성</Badge>
                            )}
                          </div>
                          {ev.summaryLine && (
                            <p
                              className="field-help"
                              style={{ margin: 0 }}
                            >
                              {ev.summaryLine}
                            </p>
                          )}
                        </div>
                      </div>

                      <div
                        className="action-row"
                        style={{ flexShrink: 0, flexWrap: "wrap" }}
                      >
                        {claim && !isEditingThis && (
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`batch-edit-claim-${ev.eventId}`}
                            disabled={batchProgress.running}
                            onClick={() => {
                              setEditingClaimId(claim.claim_id);
                              setEditingText(claim.claim_text);
                            }}
                          >
                            <Edit3 className="ui-icon-xs" aria-hidden="true" />
                            수정
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          data-testid={`batch-generate-one-${ev.eventId}`}
                          disabled={
                            batchProgress.running ||
                            singleGeneratingEventId !== null
                          }
                          onClick={() => void handleGenerateSingle(ev)}
                        >
                          {isGeneratingThis ? (
                            <Loader2
                              className="ui-icon-xs ui-spin"
                              aria-hidden="true"
                            />
                          ) : claim ? (
                            <RefreshCw
                              className="ui-icon-xs"
                              aria-hidden="true"
                            />
                          ) : (
                            <Sparkles
                              className="ui-icon-xs"
                              aria-hidden="true"
                            />
                          )}
                          {claim ? "다시 생성" : "이 항목 생성"}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid={`batch-inspect-event-${ev.eventId}`}
                          disabled={batchProgress.running}
                          onClick={() => setInspectingEventId(ev.eventId)}
                        >
                          <Search className="ui-icon-xs" aria-hidden="true" />
                          상세 근거
                        </Button>
                      </div>
                    </div>

                    {/* Claim Text or Inline Editor */}
                    {isEditingThis && claim ? (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                          paddingLeft: 26,
                        }}
                      >
                        <textarea
                          className="text-input"
                          rows={3}
                          value={editingText}
                          onChange={(e) => setEditingText(e.target.value)}
                          disabled={isSavingEdit}
                        />
                        <div className="action-row">
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={isSavingEdit || !editingText.trim()}
                            onClick={() =>
                              void handleSaveInlineEdit(ev.eventId, claim)
                            }
                          >
                            {isSavingEdit ? "저장 중..." : "수정 저장"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isSavingEdit}
                            onClick={() => {
                              setEditingClaimId(null);
                              setEditingText("");
                            }}
                          >
                            <X className="ui-icon-xs" aria-hidden="true" />
                            취소
                          </Button>
                        </div>
                      </div>
                    ) : claim ? (
                      <p
                        data-testid={`batch-claim-text-${ev.eventId}`}
                        style={{
                          margin: 0,
                          paddingLeft: 26,
                          fontSize: "0.95rem",
                          lineHeight: 1.6,
                          color: "var(--text-primary)",
                        }}
                      >
                        {claim.claim_text}
                      </p>
                    ) : (
                      <p
                        className="field-help"
                        style={{ margin: 0, paddingLeft: 26 }}
                      >
                        아직 성과 문장이 생성되지 않았습니다. 상단 일괄 생성 또는
                        오른쪽 &apos;이 항목 생성&apos; 버튼을 눌러 주세요.
                      </p>
                    )}

                    {errMsg && (
                      <div
                        className="inline-alert inline-alert--danger"
                        role="alert"
                        data-testid={`batch-event-error-${ev.eventId}`}
                        style={{ marginLeft: 26 }}
                      >
                        {errMsg}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
