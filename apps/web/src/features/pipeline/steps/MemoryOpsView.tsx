"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Database,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import type { MemoryOpsAdapter } from "@/adapters/memory-ops-adapter";
import { generateUuidV4 } from "@/adapters/synthetic-http-transport";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import type {
  DeletionJobStatusResponse,
  DeletionPreviewResponse,
  QuotaStatusResponse,
  SearchEntityType,
  SearchHit,
} from "@/domain/memory-ops-models";
import type { RepositoryCandidate } from "../types";

export interface MemoryOpsViewProps {
  adapter: MemoryOpsAdapter | null;
  repositories: RepositoryCandidate[];
  onBackToPipeline: () => void;
  onSourceDeleted?: (sourceResourceId: string) => Promise<void> | void;
}

type MemoryOpsTab = "search" | "deletion";

interface ExecutedSearchSnapshot {
  q: string;
  sourceResourceId: string | null;
  entityType: "ALL" | SearchEntityType;
}

function isDeletionJobInFlight(status: string | undefined): boolean {
  return status === "PENDING" || status === "RUNNING" || status === "PARTIAL";
}

export function MemoryOpsView({
  adapter,
  repositories,
  onBackToPipeline,
  onSourceDeleted,
}: MemoryOpsViewProps) {
  const publicRepos = useMemo(
    () => repositories.filter((r) => r.visibility === "public"),
    [repositories]
  );

  // Notion 검색과 삭제 UX: auto-select when 1 repository exists and show its name
  const [selectedRepoId, setSelectedRepoId] = useState<string>(
    publicRepos.length === 1 ? publicRepos[0].repoId : ""
  );
  const [activeTab, setActiveTab] = useState<MemoryOpsTab>("search");

  // Search state (OD-008: workspace + optional source_resource_id, strictly NO project_id)
  const [query, setQuery] = useState("");
  const [entityType, setEntityType] = useState<"ALL" | SearchEntityType>("ALL");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [executedSnapshot, setExecutedSnapshot] =
    useState<ExecutedSearchSnapshot | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchExecuted, setSearchExecuted] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Quota & Source Deletion state (OD-003 + T-503)
  const [quota, setQuota] = useState<QuotaStatusResponse | null>(null);
  const [deleteRepoId, setDeleteRepoId] = useState<string>(
    publicRepos[0]?.repoId ?? ""
  );
  const [preview, setPreview] = useState<DeletionPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [ackIrreversible, setAckIrreversible] = useState(false);
  const [confirmKey, setConfirmKey] = useState<string>(() => generateUuidV4());
  const [deleting, setDeleting] = useState(false);
  const [pollingJob, setPollingJob] = useState(false);
  const [deletionJob, setDeletionJob] =
    useState<DeletionJobStatusResponse | null>(null);
  const [deletionError, setDeletionError] = useState<string | null>(null);
  const notifiedDeletedJobsRef = useRef<Set<string>>(new Set());

  // Reconcile selectedRepoId and deleteRepoId strictly against live publicRepos membership
  useEffect(() => {
    const repoIds = new Set(publicRepos.map((r) => r.repoId));
    if (selectedRepoId && !repoIds.has(selectedRepoId)) {
      setSelectedRepoId(publicRepos.length === 1 ? publicRepos[0].repoId : "");
      setNextCursor(null);
    } else if (publicRepos.length === 1 && !selectedRepoId) {
      setSelectedRepoId(publicRepos[0].repoId);
    }

    if (deleteRepoId && !repoIds.has(deleteRepoId)) {
      setDeleteRepoId(publicRepos[0]?.repoId ?? "");
      setPreview(null);
      setAckIrreversible(false);
      setDeletionError(null);
    } else if (!deleteRepoId && publicRepos[0]) {
      setDeleteRepoId(publicRepos[0].repoId);
    }
  }, [publicRepos, selectedRepoId, deleteRepoId]);

  const refreshQuota = useCallback(
    async (repoId: string, isCancelled?: () => boolean) => {
      if (!adapter) return;
      try {
        const res = await adapter.getQuotaStatus({
          source_resource_id: repoId || null,
        });
        if (isCancelled?.()) return;
        if (res.ok) setQuota(res.data);
      } catch {
        // Non-blocking quota fetch
      }
    },
    [adapter]
  );

  useEffect(() => {
    if (!adapter || activeTab !== "deletion") return;
    let cancelled = false;
    void refreshQuota(deleteRepoId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [adapter, activeTab, deleteRepoId, refreshQuota]);

  const notifyParentIfCompleted = useCallback(
    async (job: DeletionJobStatusResponse) => {
      const completed =
        job.status === "SUCCEEDED" || job.user_visible_state === "DELETED";
      if (!completed) return;
      if (notifiedDeletedJobsRef.current.has(job.deletion_job_id)) return;
      notifiedDeletedJobsRef.current.add(job.deletion_job_id);
      // Query workspace-level quota ("") rather than the just-deleted repository id
      await refreshQuota("");
      if (onSourceDeleted) {
        await onSourceDeleted(job.source_resource_id);
      }
    },
    [onSourceDeleted, refreshQuota]
  );

  // Automatic bounded polling for in-flight OD-003 deletion jobs with unmount cleanup
  useEffect(() => {
    if (!adapter || !deletionJob || !isDeletionJobInFlight(deletionJob.status)) {
      return;
    }
    let cancelled = false;
    let inFlight = false;
    let ticks = 0;
    const maxTicks = deletionJob.status === "PARTIAL" ? 6 : 40;
    const jobId = deletionJob.deletion_job_id;
    const interval = window.setInterval(async () => {
      if (cancelled || inFlight) return;
      ticks += 1;
      if (ticks > maxTicks) {
        window.clearInterval(interval);
        if (!cancelled) {
          setDeletionError(
            "삭제 작업이 백그라운드에서 계속 진행 중입니다. 잠시 후 '상태 새로고침' 버튼을 눌러 최신 상태를 확인해 주세요."
          );
        }
        return;
      }
      inFlight = true;
      try {
        const res = await adapter.getDeletionJobStatus(jobId);
        if (cancelled) return;
        if (res.ok) {
          setDeletionJob(res.data);
          setDeletionError(null);
          await notifyParentIfCompleted(res.data);
        } else {
          setDeletionError(res.error.message);
        }
      } catch (err) {
        if (!cancelled) {
          setDeletionError(
            err instanceof Error
              ? err.message
              : "삭제 작업 상태를 확인하는 중 오류가 발생했습니다."
          );
        }
      } finally {
        inFlight = false;
      }
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [adapter, deletionJob?.deletion_job_id, deletionJob?.status, notifyParentIfCompleted]);

  const runSearch = async (cursor?: string | null) => {
    if (!adapter) return;
    const effective =
      cursor && executedSnapshot
        ? executedSnapshot
        : {
            q: query.trim(),
            sourceResourceId: selectedRepoId || null,
            entityType,
          };

    if (!effective.q) {
      setSearchError("검색어를 입력해 주세요.");
      return;
    }

    setSearching(true);
    setSearchError(null);
    try {
      const res = await adapter.searchMemory({
        q: effective.q,
        source_resource_id: effective.sourceResourceId,
        entity_types:
          effective.entityType === "ALL" ? undefined : [effective.entityType],
        cursor: cursor ?? null,
        limit: 20,
      });
      setSearchExecuted(true);
      if (!res.ok) {
        setSearchError(res.error.message);
        if (!cursor) {
          setSearchHits([]);
          setNextCursor(null);
          setExecutedSnapshot(null);
        } else if (res.error.code === "INVALID_SEARCH_CURSOR") {
          setNextCursor(null);
        }
        return;
      }
      setExecutedSnapshot(effective);
      setSearchHits((prev) =>
        cursor ? [...prev, ...res.data.items] : res.data.items
      );
      setNextCursor(res.data.next_cursor ?? null);
    } catch (err) {
      setSearchExecuted(true);
      setSearchError(
        err instanceof Error ? err.message : "검색 요청 중 오류가 발생했습니다."
      );
      if (!cursor) {
        setSearchHits([]);
        setNextCursor(null);
        setExecutedSnapshot(null);
      }
    } finally {
      setSearching(false);
    }
  };

  const handlePreviewDeletion = async () => {
    if (!adapter || !deleteRepoId) return;
    setPreviewLoading(true);
    setDeletionError(null);
    setPreview(null);
    setAckIrreversible(false);
    setConfirmKey(generateUuidV4());
    try {
      const res = await adapter.previewSourceDeletion(deleteRepoId);
      if (!res.ok) {
        setDeletionError(res.error.message);
        return;
      }
      setPreview(res.data);
    } catch (err) {
      setDeletionError(
        err instanceof Error
          ? err.message
          : "삭제 영향 미리보기 조회 중 오류가 발생했습니다."
      );
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmDeletion = async () => {
    if (!adapter || !preview || !ackIrreversible) return;
    setDeleting(true);
    setDeletionError(null);
    try {
      const res = await adapter.confirmSourceDeletion({
        source_resource_id: preview.source_resource_id,
        preview_token: preview.preview_token,
        expected_resource_version: preview.resource_version,
        expected_impact_scope_version: preview.impact_scope_version,
        acknowledge_irreversible_purge: true,
        idempotency_key: confirmKey,
      });
      if (!res.ok) {
        setDeletionError(res.error.message);
        // OD-003: expired or scope-changed preview token cannot be reused — require fresh preview & ack
        if (
          res.error.kind === "deletion_preview_expired" ||
          res.error.kind === "deletion_preview_scope_changed" ||
          res.error.httpStatus === 409
        ) {
          setPreview(null);
          setAckIrreversible(false);
          setConfirmKey(generateUuidV4());
        }
        return;
      }
      const deletedRepoId = preview.source_resource_id;
      setPreview(null);
      setAckIrreversible(false);
      setConfirmKey(generateUuidV4());

      const statusRes = await adapter.getDeletionJobStatus(
        res.data.deletion_job_id
      );
      if (statusRes.ok) {
        setDeletionJob(statusRes.data);
        await notifyParentIfCompleted(statusRes.data);
      } else {
        setDeletionError(statusRes.error.message);
        // Even if immediate status read failed, deletion fence is now active on server
        if (onSourceDeleted) {
          await onSourceDeleted(deletedRepoId);
        }
      }
    } catch (err) {
      setDeletionError(
        err instanceof Error
          ? err.message
          : "삭제 실행 요청 중 오류가 발생했습니다."
      );
    } finally {
      setDeleting(false);
    }
  };

  const handlePollDeletion = async () => {
    if (!adapter || !deletionJob || pollingJob) return;
    setPollingJob(true);
    setDeletionError(null);
    try {
      const res = await adapter.getDeletionJobStatus(
        deletionJob.deletion_job_id
      );
      if (res.ok) {
        setDeletionJob(res.data);
        await notifyParentIfCompleted(res.data);
      } else {
        setDeletionError(res.error.message);
      }
    } catch (err) {
      setDeletionError(
        err instanceof Error
          ? err.message
          : "삭제 상태 새로고침 중 오류가 발생했습니다."
      );
    } finally {
      setPollingJob(false);
    }
  };

  const quotaTone =
    quota?.admission_state === "ALLOWED"
      ? "success"
      : quota?.admission_state === "WARNING_80_PERCENT"
        ? "warning"
        : "danger";

  return (
    <section className="cm-hub-view" data-testid="memory-ops-view">
      <header className="cm-hub-header">
        <div>
          <span className="cm-step-eyebrow">
            WORKSPACE MEMORY SEARCH &amp; DATA LIFECYCLE (M5 · OD-003 · OD-008)
          </span>
          <h1 className="cm-step-title">승인 메모리 검색 및 저장소 삭제 관리</h1>
          <p className="cm-step-subtitle">
            승인·검증된 Work Event와 Career Claim을 PostgreSQL FTS로 검색하고,
            OD-003 정책에 따라 저장소별 영향 미리보기 후 안전하게 삭제를 실행·추적합니다.
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={onBackToPipeline}
          data-testid="memory-ops-back-btn"
        >
          <ArrowLeft className="ui-icon-xs" aria-hidden="true" />
          워크스페이스로 돌아가기
        </Button>
      </header>

      <div className="cm-filter-pills" role="tablist" style={{ marginBottom: "1rem" }}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "search"}
          className={`cm-filter-pill ${
            activeTab === "search" ? "cm-filter-pill--active" : ""
          }`}
          onClick={() => setActiveTab("search")}
          data-testid="memory-ops-tab-search"
        >
          <Search className="ui-icon-xs" aria-hidden="true" />
          승인 메모리 FTS 검색 (UC-07)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "deletion"}
          className={`cm-filter-pill ${
            activeTab === "deletion" ? "cm-filter-pill--active" : ""
          }`}
          onClick={() => setActiveTab("deletion")}
          data-testid="memory-ops-tab-deletion"
        >
          <Trash2 className="ui-icon-xs" aria-hidden="true" />
          저장소 삭제 · 할당량 관리 (UC-09)
        </button>
      </div>

      {!adapter ? (
        <Card>
          <CardContent style={{ padding: "1.5rem" }}>
            <p className="cm-muted">
              메모리 검색·삭제 어댑터가 초기화되지 않았습니다. 로그인 상태를 확인해 주세요.
            </p>
          </CardContent>
        </Card>
      ) : activeTab === "search" ? (
        <Card>
          <CardContent className="cm-modal-stack" style={{ padding: "1.25rem" }}>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "0.65rem",
                alignItems: "center",
              }}
            >
              <select
                className="cm-input"
                style={{ width: "auto", minWidth: 220 }}
                value={selectedRepoId}
                onChange={(e) => {
                  setSelectedRepoId(e.target.value);
                  setNextCursor(null);
                }}
                aria-label="검색 대상 저장소 (source_resource_id)"
                data-testid="memory-search-repo-select"
              >
                {publicRepos.length !== 1 ? (
                  <option value="">전체 공개 저장소 (워크스페이스)</option>
                ) : null}
                {publicRepos.map((r) => (
                  <option key={r.repoId} value={r.repoId}>
                    {r.fullName}
                  </option>
                ))}
              </select>

              <select
                className="cm-input"
                style={{ width: "auto" }}
                value={entityType}
                onChange={(e) => {
                  setEntityType(e.target.value as "ALL" | SearchEntityType);
                  setNextCursor(null);
                }}
                aria-label="엔티티 유형 필터"
              >
                <option value="ALL">전체 (Event · Fact · Claim)</option>
                <option value="WORK_EVENT">Work Event</option>
                <option value="FACT">핵심 Fact</option>
                <option value="CLAIM">승인된 Claim</option>
              </select>

              <input
                type="search"
                className="cm-input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="키워드 검색 (예: PostgreSQL, OAuth, Artifact Registry)..."
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setNextCursor(null);
                  if (searchError) setSearchError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void runSearch(null);
                }}
                data-testid="memory-search-input"
              />

              <Button
                type="button"
                variant="primary"
                disabled={searching || !query.trim()}
                onClick={() => void runSearch(null)}
                data-testid="memory-search-submit-btn"
              >
                {searching ? (
                  <>
                    <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                    검색 중...
                  </>
                ) : (
                  <>
                    <Search className="ui-icon-xs" aria-hidden="true" />
                    검색
                  </>
                )}
              </Button>
            </div>

            {searchError ? (
              <div className="cm-callout cm-callout--warning" role="alert">
                <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                <span>{searchError}</span>
              </div>
            ) : null}

            {searchExecuted && searchHits.length === 0 && !searchError ? (
              <p className="cm-muted" style={{ padding: "1rem 0" }}>
                조건에 일치하는 승인·활성 Career Memory 항목이 없습니다. (거절/삭제/STALE
                항목은 검색에서 자동 제외됩니다.)
              </p>
            ) : searchHits.length > 0 ? (
              <div className="cm-fact-list" data-testid="memory-search-results">
                {searchHits.map((hit) => (
                  <div
                    key={`${hit.entity_type}_${hit.entity_id}`}
                    className="cm-fact-card"
                  >
                    <div className="cm-fact-card__top">
                      <Badge
                        tone={hit.entity_type === "CLAIM" ? "success" : "info"}
                      >
                        {hit.entity_type === "CLAIM"
                          ? "승인된 Claim"
                          : hit.entity_type === "FACT"
                            ? "핵심 Fact"
                            : "Work Event"}
                      </Badge>
                      <span className="cm-muted mono">
                        score {hit.score.toFixed(2)} · {hit.entity_id.slice(0, 10)}
                      </span>
                    </div>
                    <p className="cm-fact-card__text">{hit.title_or_summary}</p>
                  </div>
                ))}
              </div>
            ) : !searchError ? (
              <p className="cm-muted" style={{ padding: "0.5rem 0" }}>
                키워드를 입력하고 검색 버튼을 눌러 승인된 Work Event · Fact · Claim을
                조회하세요.
              </p>
            ) : null}

            {nextCursor ? (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={searching}
                  onClick={() => void runSearch(nextCursor)}
                >
                  {searching ? (
                    <>
                      <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                      불러오는 중...
                    </>
                  ) : (
                    "더 불러오기"
                  )}
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : (
        <div className="cm-modal-stack">
          {/* Quota / Budget Card (T-503) */}
          {quota ? (
            <Card>
              <CardContent className="cm-modal-stack" style={{ padding: "1.25rem" }}>
                <div className="cm-fact-card__top">
                  <strong>
                    <Database className="ui-icon-xs" aria-hidden="true" /> 워크스페이스
                    비용·할당량 가드 (T-503)
                  </strong>
                  <Badge tone={quotaTone}>{quota.admission_state}</Badge>
                </div>
                <div className="cm-atom-list">
                  {quota.meters.map((m) => (
                    <Badge key={m.metric_kind} tone="neutral" className="mono">
                      {m.metric_kind}: {m.used_value}/{m.hard_cutoff_limit}
                    </Badge>
                  ))}
                </div>
              </CardContent>
            </Card>
          ) : null}

          {/* OD-003 Source Deletion Preview -> Confirm -> Receipt Tracking */}
          <Card>
            <CardContent className="cm-modal-stack" style={{ padding: "1.25rem" }}>
              <div className="cm-callout cm-callout--warning">
                <ShieldAlert className="ui-icon-sm" aria-hidden="true" />
                <div className="cm-callout__body">
                  <strong>OD-003 저장소 삭제 정책:</strong> 저장소를 삭제하면 해당
                  저장소에서 생성된 Work Event·Fact·승인된 Claim(서버 편집본 포함)·Export
                  기록이 모두 영구 삭제되며, 이미 내려받은 로컬 파일은 회수할 수 없습니다.
                </div>
              </div>

              <div className="cm-inline-actions" style={{ flexWrap: "wrap" }}>
                <select
                  className="cm-input"
                  style={{ width: "auto", minWidth: 260 }}
                  value={deleteRepoId}
                  disabled={publicRepos.length === 0}
                  onChange={(e) => {
                    setDeleteRepoId(e.target.value);
                    setPreview(null);
                    setAckIrreversible(false);
                    setDeletionError(null);
                  }}
                  aria-label="삭제할 저장소 선택"
                  data-testid="deletion-repo-select"
                >
                  {publicRepos.length === 0 ? (
                    <option value="">삭제 가능한 공개 저장소가 없습니다</option>
                  ) : null}
                  {publicRepos.map((r) => (
                    <option key={r.repoId} value={r.repoId}>
                      {r.fullName}
                    </option>
                  ))}
                </select>

                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    previewLoading || !deleteRepoId || publicRepos.length === 0
                  }
                  onClick={() => void handlePreviewDeletion()}
                  data-testid="deletion-preview-btn"
                >
                  {previewLoading ? (
                    <>
                      <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                      영향 범위 계산 중...
                    </>
                  ) : (
                    "영향 범위 미리보기"
                  )}
                </Button>
              </div>

              {deletionError ? (
                <div className="cm-callout cm-callout--danger" role="alert">
                  <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                  <span>{deletionError}</span>
                </div>
              ) : null}

              {preview ? (
                <div
                  className="cm-event-detail-box"
                  data-testid="deletion-preview-panel"
                >
                  <h4>
                    삭제 영향 미리보기 —{" "}
                    {publicRepos.find(
                      (r) => r.repoId === preview.source_resource_id
                    )?.fullName ?? preview.source_resource_id}
                  </h4>
                  <p className="cm-muted">
                    Work Events {preview.impact_counts.work_events}건 · Facts{" "}
                    {preview.impact_counts.facts}건 · Claims 초안{" "}
                    {preview.impact_counts.claims_draft}건 · 승인{" "}
                    {preview.impact_counts.claims_approved}건 (사용자 편집본{" "}
                    {preview.impact_counts.claims_edited}건 포함) · Exports{" "}
                    {preview.impact_counts.server_exports}건
                  </p>
                  <p className="cm-muted">
                    * 다른 저장소 데이터는 유지되지만, 이미 다운로드한 파일은 회수할 수
                    없습니다. (미리보기 만료: {preview.expires_at})
                  </p>
                  <label
                    className="cm-select-all-label"
                    style={{ marginTop: "0.75rem" }}
                  >
                    <input
                      type="checkbox"
                      checked={ackIrreversible}
                      onChange={(e) => setAckIrreversible(e.target.checked)}
                      data-testid="deletion-ack-checkbox"
                    />
                    <span>
                      위 영향 범위(서버 편집본 포함)가 영구 삭제되며 되돌릴 수 없음을
                      확인했습니다.
                    </span>
                  </label>
                  <div className="cm-inline-actions" style={{ marginTop: "0.75rem" }}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={deleting}
                      onClick={() => {
                        setPreview(null);
                        setAckIrreversible(false);
                      }}
                    >
                      취소 (무변경)
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={!ackIrreversible || deleting}
                      onClick={() => void handleConfirmDeletion()}
                      data-testid="deletion-confirm-btn"
                    >
                      {deleting ? (
                        <>
                          <Loader2
                            className="ui-icon-xs cm-spin"
                            aria-hidden="true"
                          />
                          삭제 요청 중...
                        </>
                      ) : (
                        "영구 삭제 실행"
                      )}
                    </Button>
                  </div>
                </div>
              ) : null}

              {deletionJob ? (
                <div
                  className="cm-event-detail-box"
                  data-testid="deletion-job-status-panel"
                >
                  <div className="cm-fact-card__top">
                    <strong>
                      {deletionJob.status === "SUCCEEDED" ? (
                        <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
                      ) : deletionJob.status === "FAILED" ? (
                        <AlertTriangle className="ui-icon-xs" aria-hidden="true" />
                      ) : (
                        <Loader2
                          className="ui-icon-xs cm-spin"
                          aria-hidden="true"
                        />
                      )}{" "}
                      삭제 작업 상태: {deletionJob.user_visible_state} (
                      {deletionJob.status})
                    </strong>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pollingJob}
                      onClick={() => void handlePollDeletion()}
                    >
                      <RefreshCw
                        className={`ui-icon-xs ${pollingJob ? "cm-spin" : ""}`}
                        aria-hidden="true"
                      />
                      {pollingJob ? "확인 중..." : "상태 새로고침"}
                    </Button>
                  </div>
                  <div className="cm-atom-list" style={{ marginTop: "0.5rem" }}>
                    {deletionJob.components.map((r) => (
                      <Badge
                        key={r.component}
                        tone={
                          r.status === "SUCCEEDED"
                            ? "success"
                            : r.status === "FAILED"
                              ? "danger"
                              : "warning"
                        }
                        className="mono"
                        title={r.last_error_code ?? undefined}
                      >
                        {r.component}: {r.status}
                        {r.last_error_code ? ` (${r.last_error_code})` : ""}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>
        </div>
      )}
    </section>
  );
}
