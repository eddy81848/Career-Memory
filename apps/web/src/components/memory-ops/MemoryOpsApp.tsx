"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, FileCheck2, Trash2 } from "lucide-react";
import type {
  MemoryOpsAdapter,
  MemoryOpsHarnessControls,
} from "@/adapters/memory-ops-adapter";
import { MockMemoryOpsAdapter } from "@/adapters/mock-memory-ops-adapter";
import { generateUuidV4 } from "@/adapters/synthetic-http-transport";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  InfoTooltip,
} from "@/components/ui";
import type {
  DeletionJobStatusResponse,
  DeletionPreviewResponse,
  MemoryOpsError,
  MemoryOpsScenarioId,
  QuotaStatusResponse,
  SearchEntityType,
  SearchHit,
  SearchResponse,
  WorkspaceSourceResourceSummary,
} from "@/domain/memory-ops-models";
import {
  evaluateOperationPermissions,
  formatScenarioNotice,
  resolveDefaultSearchScope,
} from "@/domain/memory-ops-presenter";
import { DeletionJobReceiptPanel } from "./DeletionJobReceiptPanel";
import { MemoryOpsScenarioBar } from "./MemoryOpsScenarioBar";
import { MemorySearchPanel } from "./MemorySearchPanel";
import { QuotaBudgetBanner } from "./QuotaBudgetBanner";
import { SourceDeletionModal } from "./SourceDeletionModal";
import { BrandMark } from "@/components/ui/brand-mark";

export interface MemoryOpsAppProps {
  adapter?: MemoryOpsAdapter;
  harness?: MemoryOpsHarnessControls;
  initialScenario?: MemoryOpsScenarioId;
  initialRepositories?: WorkspaceSourceResourceSummary[];
  initialQuery?: string;
  /** Optional topbar-selected repository ID to pre-scope search & management. */
  preferredSourceResourceId?: string | null;
}

const DEFAULT_HTTP_REPOSITORIES: WorkspaceSourceResourceSummary[] = [
  {
    source_resource_id: "src_repo_ledger_01",
    repository_full_name: "seoyeon-lab-demo/ledger-engine",
    provider: "GITHUB",
    visibility: "PUBLIC",
    fence_active: false,
    deleted: false,
    active_deletion_job_id: null,
  },
];

export function MemoryOpsApp({
  adapter: injectedAdapter,
  harness: injectedHarness,
  initialScenario = "default_active",
  initialRepositories,
  initialQuery = "webhook",
  preferredSourceResourceId,
}: MemoryOpsAppProps) {
  const defaultAdapterRef = useRef<MockMemoryOpsAdapter | null>(null);
  if (!injectedAdapter && !defaultAdapterRef.current) {
    defaultAdapterRef.current = new MockMemoryOpsAdapter({
      latencyMs: 30,
      initialScenario,
    });
  }

  const adapter: MemoryOpsAdapter =
    injectedAdapter ?? defaultAdapterRef.current!;
  const harness: MemoryOpsHarnessControls | undefined =
    injectedHarness ??
    (injectedAdapter ? undefined : defaultAdapterRef.current ?? undefined);

  const [scenarioId, setScenarioId] = useState<MemoryOpsScenarioId>(
    harness?.getScenario() ?? initialScenario
  );
  const [repoCountMode, setRepoCountMode] = useState<"single" | "multi">(
    harness?.getRepositoryCountMode() ?? "multi"
  );
  const [repositories, setRepositories] = useState<
    WorkspaceSourceResourceSummary[]
  >(() =>
    initialRepositories
      ? [...initialRepositories]
      : harness
        ? harness.getRepositories()
        : [...DEFAULT_HTTP_REPOSITORIES]
  );

  // Quota state (T-503 / INF-06)
  const [quotaStatus, setQuotaStatus] = useState<QuotaStatusResponse | null>(
    null
  );
  const [isLoadingQuota, setIsLoadingQuota] = useState(true);
  const [disconnectNotice, setDisconnectNotice] = useState<string | null>(null);

  // Search state (OD-008 / T-501)
  const initialScope = useMemo(
    () => resolveDefaultSearchScope(repositories),
    // Only compute default on first mount; scenario changes update explicitly
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const [selectedSourceResourceId, setSelectedSourceResourceId] = useState<
    string | null
  >(() => {
    if (
      preferredSourceResourceId &&
      repositories.some(
        (r) => r.source_resource_id === preferredSourceResourceId
      )
    ) {
      return preferredSourceResourceId;
    }
    return initialScope.defaultSourceResourceId;
  });

  useEffect(() => {
    if (
      preferredSourceResourceId &&
      repositories.some(
        (r) => r.source_resource_id === preferredSourceResourceId
      )
    ) {
      setSelectedSourceResourceId(preferredSourceResourceId);
    }
  }, [preferredSourceResourceId, repositories]);
  const [queryText, setQueryText] = useState(initialQuery);
  const [selectedEntityTypes, setSelectedEntityTypes] = useState<
    SearchEntityType[]
  >([]);
  const [searchResults, setSearchResults] = useState<SearchHit[]>([]);
  const [searchResponseMeta, setSearchResponseMeta] = useState<Pick<
    SearchResponse,
    "scope" | "query_hash" | "index_version" | "ranking_version" | "next_cursor"
  > | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingNextPage, setIsLoadingNextPage] = useState(false);
  const [searchError, setSearchError] = useState<MemoryOpsError | null>(null);

  // Source Deletion Modal state (OD-003)
  const [deletionTargetRepoId, setDeletionTargetRepoId] = useState<
    string | null
  >(null);
  const [deletionPreview, setDeletionPreview] =
    useState<DeletionPreviewResponse | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [isConfirmingDeletion, setIsConfirmingDeletion] = useState(false);
  const [deletionAcknowledged, setDeletionAcknowledged] = useState(false);
  const [deletionConfirmError, setDeletionConfirmError] =
    useState<MemoryOpsError | null>(null);

  // Preserved Idempotency-Key across retries of the same deletion-confirm attempt
  const confirmIdempotencyKeyRef = useRef<string | null>(null);

  // Active Deletion Job Receipt state (T-502)
  const [activeDeletionJob, setActiveDeletionJob] =
    useState<DeletionJobStatusResponse | null>(null);
  const [isRefreshingReceipt, setIsRefreshingReceipt] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const selectedRepoObj = useMemo(
    () =>
      repositories.find(
        (r) => r.source_resource_id === selectedSourceResourceId
      ) ?? null,
    [repositories, selectedSourceResourceId]
  );

  const selectedRepoFencedOrDeleted = Boolean(
    selectedRepoObj && (selectedRepoObj.fence_active || selectedRepoObj.deleted)
  );

  const deletionTargetRepo = useMemo(
    () =>
      repositories.find((r) => r.source_resource_id === deletionTargetRepoId) ??
      null,
    [repositories, deletionTargetRepoId]
  );

  // --- Quota Load ---
  const loadQuotaStatus = useCallback(
    async (scopeRepoId?: string | null) => {
      setIsLoadingQuota(true);
      const res = await adapter.getQuotaStatus(
        scopeRepoId ? { source_resource_id: scopeRepoId } : undefined
      );
      if (!isMountedRef.current) return;
      setIsLoadingQuota(false);
      if (res.ok) {
        setQuotaStatus(res.data);
      }
    },
    [adapter]
  );

  // --- Search Execution ---
  const executeSearch = useCallback(
    async (params: {
      q: string;
      sourceResourceId: string | null;
      entityTypes: SearchEntityType[];
      cursor: string | null;
      append: boolean;
    }) => {
      const trimmed = params.q.trim();
      if (!trimmed) return;

      if (params.append) {
        setIsLoadingNextPage(true);
      } else {
        setIsSearching(true);
      }
      setSearchError(null);

      const res = await adapter.searchMemory({
        q: trimmed,
        source_resource_id: params.sourceResourceId,
        entity_types:
          params.entityTypes.length > 0 ? params.entityTypes : undefined,
        limit: 3,
        cursor: params.cursor,
      });

      if (!isMountedRef.current) return;
      setIsSearching(false);
      setIsLoadingNextPage(false);

      if (!res.ok) {
        setSearchError(res.error);
        return;
      }

      setSearchResponseMeta({
        scope: res.data.scope,
        query_hash: res.data.query_hash,
        index_version: res.data.index_version,
        ranking_version: res.data.ranking_version,
        next_cursor: res.data.next_cursor,
      });
      setSearchResults((prev) =>
        params.append ? [...prev, ...res.data.items] : res.data.items
      );
    },
    [adapter]
  );

  // --- Deletion Receipt Load ---
  const loadDeletionJobReceipt = useCallback(
    async (jobId: string) => {
      setIsRefreshingReceipt(true);
      const res = await adapter.getDeletionJobStatus(jobId);
      if (!isMountedRef.current) return;
      setIsRefreshingReceipt(false);

      if (res.ok) {
        setActiveDeletionJob(res.data);
        setRepositories((prev) =>
          prev.map((repo) => {
            if (repo.source_resource_id !== res.data.source_resource_id) {
              return repo;
            }
            return {
              ...repo,
              fence_active: res.data.fence_active,
              deleted: res.data.user_visible_state === "DELETED",
              active_deletion_job_id: res.data.deletion_job_id,
            };
          })
        );
      }
    },
    [adapter]
  );

  // --- Bootstrap on mount / scenario / repoCountMode change ---
  const bootstrapWorkspace = useCallback(
    async (
      nextRepos: WorkspaceSourceResourceSummary[],
      initialJobId: string | null
    ) => {
      const scopeRes = resolveDefaultSearchScope(nextRepos);
      const nextScopeId = scopeRes.defaultSourceResourceId;
      setSelectedSourceResourceId(nextScopeId);
      setSearchError(null);
      setDeletionTargetRepoId(null);
      setDeletionPreview(null);
      setDeletionConfirmError(null);
      setDeletionAcknowledged(false);
      setDisconnectNotice(null);
      setActionNotice(null);
      confirmIdempotencyKeyRef.current = null;

      await Promise.all([
        loadQuotaStatus(nextScopeId),
        executeSearch({
          q: initialQuery,
          sourceResourceId: nextScopeId,
          entityTypes: [],
          cursor: null,
          append: false,
        }),
        initialJobId
          ? loadDeletionJobReceipt(initialJobId)
          : Promise.resolve(setActiveDeletionJob(null)),
      ]);
    },
    [executeSearch, initialQuery, loadDeletionJobReceipt, loadQuotaStatus]
  );

  useEffect(() => {
    const initialJobId = harness?.getInitialActiveDeletionJobId() ?? null;
    void bootstrapWorkspace(repositories, initialJobId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter]);

  // --- Search Handlers ---
  const handleSelectSourceResource = (nextId: string | null) => {
    setSelectedSourceResourceId(nextId);
    setSearchError(null);
    const target = repositories.find((r) => r.source_resource_id === nextId);
    if (!target || (!target.fence_active && !target.deleted)) {
      void executeSearch({
        q: queryText,
        sourceResourceId: nextId,
        entityTypes: selectedEntityTypes,
        cursor: null,
        append: false,
      });
    } else {
      setSearchResults([]);
      setSearchResponseMeta(null);
    }
  };

  const handleToggleEntityType = (entityType: SearchEntityType) => {
    const nextTypes = selectedEntityTypes.includes(entityType)
      ? selectedEntityTypes.filter((t) => t !== entityType)
      : [...selectedEntityTypes, entityType];
    setSelectedEntityTypes(nextTypes);
    if (!selectedRepoFencedOrDeleted && queryText.trim()) {
      void executeSearch({
        q: queryText,
        sourceResourceId: selectedSourceResourceId,
        entityTypes: nextTypes,
        cursor: null,
        append: false,
      });
    }
  };

  const handleSubmitSearch = () => {
    if (selectedRepoFencedOrDeleted) return;
    void executeSearch({
      q: queryText,
      sourceResourceId: selectedSourceResourceId,
      entityTypes: selectedEntityTypes,
      cursor: null,
      append: false,
    });
  };

  const handleLoadNextPage = () => {
    if (!searchResponseMeta?.next_cursor || selectedRepoFencedOrDeleted) return;
    void executeSearch({
      q: queryText,
      sourceResourceId: selectedSourceResourceId,
      entityTypes: selectedEntityTypes,
      cursor: searchResponseMeta.next_cursor,
      append: true,
    });
  };

  const handleRestartSearchAfterCursorError = () => {
    if (selectedRepoFencedOrDeleted) return;
    setSearchError(null);
    void executeSearch({
      q: queryText,
      sourceResourceId: selectedSourceResourceId,
      entityTypes: selectedEntityTypes,
      cursor: null,
      append: false,
    });
  };

  // --- OD-003 Source Deletion Preview & Confirm Handlers ---
  const fetchDeletionPreview = async (sourceResourceId: string) => {
    setIsLoadingPreview(true);
    setDeletionConfirmError(null);
    setDeletionAcknowledged(false);
    // Fresh preview -> fresh Idempotency-Key for the upcoming confirm attempt
    confirmIdempotencyKeyRef.current = generateUuidV4();

    const res = await adapter.previewSourceDeletion(sourceResourceId);
    if (!isMountedRef.current) return;
    setIsLoadingPreview(false);

    if (!res.ok) {
      setDeletionConfirmError(res.error);
      return;
    }

    setDeletionPreview(res.data);
  };

  const handleOpenDeletionModal = (sourceResourceId: string) => {
    setDeletionTargetRepoId(sourceResourceId);
    setDeletionPreview(null);
    setDeletionConfirmError(null);
    setDeletionAcknowledged(false);
    void fetchDeletionPreview(sourceResourceId);
  };

  const handleConfirmSourceDeletion = async () => {
    if (!deletionPreview || !deletionAcknowledged || isConfirmingDeletion) {
      return;
    }
    setIsConfirmingDeletion(true);
    setDeletionConfirmError(null);

    if (!confirmIdempotencyKeyRef.current) {
      confirmIdempotencyKeyRef.current = generateUuidV4();
    }

    const res = await adapter.confirmSourceDeletion({
      source_resource_id: deletionPreview.source_resource_id,
      preview_token: deletionPreview.preview_token,
      expected_resource_version: deletionPreview.resource_version,
      expected_impact_scope_version: deletionPreview.impact_scope_version,
      acknowledge_irreversible_purge: true,
      idempotency_key: confirmIdempotencyKeyRef.current,
    });
    if (!isMountedRef.current) return;
    setIsConfirmingDeletion(false);

    if (!res.ok) {
      // On 409 DELETION_PREVIEW_EXPIRED / DELETION_PREVIEW_SCOPE_CHANGED: block deletion safely!
      setDeletionConfirmError(res.error);
      return;
    }

    // Immediate zero-window UI fence activation on 202!
    const { deletion_job_id, source_resource_id } = res.data;
    const confirmedRepoName =
      repositories.find((repo) => repo.source_resource_id === source_resource_id)
        ?.repository_full_name ?? "선택한 저장소";

    setRepositories((prev) =>
      prev.map((repo) =>
        repo.source_resource_id === source_resource_id
          ? {
              ...repo,
              fence_active: true,
              active_deletion_job_id: deletion_job_id,
            }
          : repo
      )
    );

    setDeletionTargetRepoId(null);
    setDeletionPreview(null);
    setDeletionAcknowledged(false);
    confirmIdempotencyKeyRef.current = null;
    setActionNotice(
      `${confirmedRepoName} 저장소의 영구 삭제가 접수되어 검색 및 내보내기 접근이 즉시 차단되었습니다.`
    );

    // Immediately remove fenced repo hits from displayed search results
    setSearchResults((prev) =>
      prev.filter((hit) => hit.source_resource_id !== source_resource_id)
    );

    await loadDeletionJobReceipt(deletion_job_id);
  };

  // --- Scenario & Harness Handlers ---
  const handleScenarioChange = (nextScenario: MemoryOpsScenarioId) => {
    if (!harness) return;
    harness.setScenario(nextScenario);
    const nextRepos = harness.getRepositories();
    setScenarioId(nextScenario);
    setRepositories(nextRepos);
    setQueryText(initialQuery);
    setSelectedEntityTypes([]);
    void bootstrapWorkspace(nextRepos, harness.getInitialActiveDeletionJobId());
  };

  const handleRepoCountModeChange = (mode: "single" | "multi") => {
    if (!harness) return;
    harness.setRepositoryCountMode(mode);
    const nextRepos = harness.getRepositories();
    setRepoCountMode(mode);
    setRepositories(nextRepos);
    setQueryText(initialQuery);
    setSelectedEntityTypes([]);
    void bootstrapWorkspace(nextRepos, harness.getInitialActiveDeletionJobId());
  };

  const handleReset = () => {
    if (!harness) return;
    harness.reset();
    const nextRepos = harness.getRepositories();
    setRepositories(nextRepos);
    setQueryText(initialQuery);
    setSelectedEntityTypes([]);
    void bootstrapWorkspace(nextRepos, harness.getInitialActiveDeletionJobId());
  };

  const handleSimulateAdvanceDeletion = () => {
    if (!harness || !activeDeletionJob) return;
    harness.advanceDeletionJob(activeDeletionJob.deletion_job_id);
    void loadDeletionJobReceipt(activeDeletionJob.deletion_job_id);
  };

  const scenarioNotice = formatScenarioNotice(
    scenarioId,
    harness?.getScenarioNotice() ?? null
  );

  return (
    <div className="page-shell" data-testid="memory-ops-root">
      <a href="#memory-ops-main" className="skip-link">
        본문으로 건너뛰기
      </a>

      <header className="page-header">
        <div className="page-header__inner page-header__inner--wide">
          <div className="page-header__nav-row">
            <div className="brand-row">
              <BrandMark />
              <div>
                <p className="brand-kicker">Career Memory</p>
                <h1 className="page-title">통합 검색 및 저장소 관리</h1>
              </div>
            </div>

            <nav className="action-row" aria-label="Career Memory 화면 이동">
              <Button variant="ghost" size="sm" asChild>
                <a href="/" data-testid="nav-to-import-link">
                  프로젝트 불러오기
                </a>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <a href="/event-review" data-testid="nav-to-event-review-link">
                  이벤트 검토
                </a>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <a href="/claim-review" data-testid="nav-to-claim-review-link">
                  성과 문장 검토
                </a>
              </Button>
            </nav>
          </div>
          <p className="page-lead">
            저장소별 경력 기록을 검색하고, 서비스 이용 한도와 저장소 데이터를
            안전하게 관리합니다.
          </p>
        </div>
      </header>

      <main
        id="memory-ops-main"
        className="main-content main-content--wide"
        tabIndex={-1}
      >
        {/* Quota / Budget / Pause Status Banner */}
        <QuotaBudgetBanner
          quotaStatus={quotaStatus}
          isLoading={isLoadingQuota}
          onRefreshQuota={() => void loadQuotaStatus(selectedSourceResourceId)}
          disconnectNotice={disconnectNotice}
          onTriggerDisconnectNotice={() =>
            setDisconnectNotice(
              "GitHub 계정 연결 해제는 이용 한도가 제한된 상태에서도 언제든 실행할 수 있습니다. 연결을 해제해도 기존 저장소 데이터는 자동으로 삭제되지 않으며, 아래 저장소 데이터 삭제 기능으로 별도 관리합니다."
            )
          }
        />

        {actionNotice && (
          <div
            className="inline-alert inline-alert--info"
            role="status"
            aria-live="polite"
            data-testid="memory-ops-action-notice"
          >
            {actionNotice}
          </div>
        )}

        {/* Workspace Memory Search Panel */}
        <MemorySearchPanel
          repositories={repositories}
          selectedSourceResourceId={selectedSourceResourceId}
          queryText={queryText}
          selectedEntityTypes={selectedEntityTypes}
          results={searchResults}
          lastResponseMeta={searchResponseMeta}
          isSearching={isSearching}
          isLoadingNextPage={isLoadingNextPage}
          searchError={searchError}
          scenarioNotice={scenarioNotice}
          selectedRepoFencedOrDeleted={selectedRepoFencedOrDeleted}
          onSelectSourceResourceId={handleSelectSourceResource}
          onChangeQueryText={setQueryText}
          onToggleEntityType={handleToggleEntityType}
          onSubmitSearch={handleSubmitSearch}
          onLoadNextPage={handleLoadNextPage}
          onRestartSearchAfterCursorError={handleRestartSearchAfterCursorError}
        />

        {/* Source Deletion Management Section */}
        <section
          aria-labelledby="source-deletion-section-heading"
          data-testid="source-deletion-management-section"
        >
          <Card>
            <CardHeader>
              <div className="onboarding-row__title-line">
                <CardTitle id="source-deletion-section-heading">
                  저장소 데이터 삭제
                </CardTitle>
                <InfoTooltip
                  label="저장소 데이터 삭제 정책 안내"
                  testId="source-deletion-info-tooltip"
                  content="저장소 삭제는 이용 한도가 제한된 상태에서도 항상 실행할 수 있습니다. 삭제를 확정하면 해당 저장소의 검색과 내보내기가 즉시 차단되며, 다른 독립 저장소와 공유 GitHub 계정 연결은 그대로 유지됩니다."
                />
              </div>
              <CardDescription>
                더 이상 보관하지 않을 저장소의 경력 기록을 영향 범위 확인 후
                영구 삭제할 수 있습니다.
              </CardDescription>
            </CardHeader>

            <CardContent>
              <div className="repo-ops-grid" data-testid="repo-ops-list">
                {repositories.map((repo) => {
                  const perms = evaluateOperationPermissions({
                    quotaStatus,
                    selectedRepoFenced: repo.fence_active,
                    selectedRepoDeleted: repo.deleted,
                  });

                  const statusTone = repo.deleted
                    ? "success"
                    : repo.fence_active
                      ? "warning"
                      : "info";

                  return (
                    <div
                      key={repo.source_resource_id}
                      className="subcard repo-ops-card"
                      data-testid={`repo-ops-card-${repo.source_resource_id}`}
                      data-fence-active={String(repo.fence_active)}
                      data-deleted={String(repo.deleted)}
                    >
                      <div className="subcard__header">
                        <div>
                          <h3 className="subcard__title">
                            {repo.repository_full_name}
                          </h3>
                          <p className="field-help">GitHub · 공개 저장소</p>
                        </div>
                        <Badge
                          tone={statusTone}
                          data-testid={`repo-status-badge-${repo.source_resource_id}`}
                        >
                          {repo.deleted
                            ? "삭제 완료"
                            : repo.fence_active
                              ? "삭제 진행 중"
                              : "활성 저장소"}
                        </Badge>
                      </div>

                      {perms.blockReason && (
                        <p
                          className="field-help"
                          data-testid={`repo-block-reason-${repo.source_resource_id}`}
                        >
                          {perms.blockReason}
                        </p>
                      )}

                      <div className="action-row">
                        <Button
                          variant="outline"
                          size="sm"
                          data-testid={`repo-high-cost-action-${repo.source_resource_id}`}
                          disabled={!perms.canRunHighCostOnSelectedRepo}
                          onClick={() =>
                            setActionNotice(
                              `${repo.repository_full_name} 저장소의 내보내기 및 재동기화 화면으로 이동할 수 있습니다.`
                            )
                          }
                        >
                          <Download className="ui-icon-xs" aria-hidden="true" />
                          내보내기 · 재동기화
                          {!perms.canRunHighCostOnSelectedRepo
                            ? " (제한됨)"
                            : ""}
                        </Button>

                        <Button
                          variant="danger"
                          size="sm"
                          data-testid={`open-source-deletion-${repo.source_resource_id}`}
                          disabled={!perms.canDeleteSelectedRepo}
                          onClick={() =>
                            handleOpenDeletionModal(repo.source_resource_id)
                          }
                        >
                          <Trash2 className="ui-icon-xs" aria-hidden="true" />
                          {repo.deleted
                            ? "삭제 완료됨"
                            : repo.fence_active
                              ? "삭제 진행 중"
                              : "저장소 데이터 삭제"}
                        </Button>

                        {repo.active_deletion_job_id && (
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`view-deletion-receipt-${repo.source_resource_id}`}
                            onClick={() =>
                              void loadDeletionJobReceipt(
                                repo.active_deletion_job_id!
                              )
                            }
                          >
                            <FileCheck2
                              className="ui-icon-xs"
                              aria-hidden="true"
                            />
                            삭제 진행 현황 보기
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        </section>

        {/* Live Deletion Job Receipt Panel */}
        {activeDeletionJob && (
          <DeletionJobReceiptPanel
            job={activeDeletionJob}
            repositoryName={
              repositories.find(
                (r) =>
                  r.source_resource_id === activeDeletionJob.source_resource_id
              )?.repository_full_name
            }
            isRefreshing={isRefreshingReceipt}
            canSimulateAdvance={Boolean(harness)}
            onRefreshReceipt={() =>
              void loadDeletionJobReceipt(activeDeletionJob.deletion_job_id)
            }
            onSimulateAdvance={handleSimulateAdvanceDeletion}
          />
        )}

        {/* Bottom-anchored Collapsible Prototype Simulator */}
        {harness && (
          <MemoryOpsScenarioBar
            scenarioId={scenarioId}
            repoCountMode={repoCountMode}
            disabled={isConfirmingDeletion || isLoadingPreview}
            onScenarioChange={handleScenarioChange}
            onRepoCountModeChange={handleRepoCountModeChange}
            onReset={handleReset}
          />
        )}

        {/* Source Deletion Preview & Confirm Modal */}
        {deletionTargetRepo && (
          <SourceDeletionModal
            repository={deletionTargetRepo}
            preview={deletionPreview}
            isLoadingPreview={isLoadingPreview}
            isConfirming={isConfirmingDeletion}
            acknowledged={deletionAcknowledged}
            confirmError={deletionConfirmError}
            onChangeAcknowledged={setDeletionAcknowledged}
            onRefreshPreview={() =>
              void fetchDeletionPreview(deletionTargetRepo.source_resource_id)
            }
            onConfirmDeletion={() => void handleConfirmSourceDeletion()}
            onClose={() => {
              setDeletionTargetRepoId(null);
              setDeletionPreview(null);
              setDeletionConfirmError(null);
              setDeletionAcknowledged(false);
            }}
          />
        )}
      </main>
    </div>
  );
}
