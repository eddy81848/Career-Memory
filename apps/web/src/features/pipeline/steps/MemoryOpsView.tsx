"use client";

import React, { useEffect, useMemo, useState } from "react";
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
}

type MemoryOpsTab = "search" | "deletion";

export function MemoryOpsView({
  adapter,
  repositories,
  onBackToPipeline,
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
  const [deletionJob, setDeletionJob] =
    useState<DeletionJobStatusResponse | null>(null);
  const [deletionError, setDeletionError] = useState<string | null>(null);

  useEffect(() => {
    if (publicRepos.length === 1 && !selectedRepoId) {
      setSelectedRepoId(publicRepos[0].repoId);
    }
    if (!deleteRepoId && publicRepos[0]) {
      setDeleteRepoId(publicRepos[0].repoId);
    }
  }, [publicRepos, selectedRepoId, deleteRepoId]);

  useEffect(() => {
    if (!adapter || activeTab !== "deletion") return;
    void adapter
      .getQuotaStatus({ source_resource_id: deleteRepoId || null })
      .then((res) => {
        if (res.ok) setQuota(res.data);
      });
  }, [adapter, activeTab, deleteRepoId]);

  const runSearch = async (cursor?: string | null) => {
    if (!adapter) return;
    setSearching(true);
    setSearchError(null);
    const res = await adapter.searchMemory({
      q: query.trim(),
      source_resource_id: selectedRepoId || null,
      entity_types: entityType === "ALL" ? undefined : [entityType],
      cursor: cursor ?? null,
      limit: 20,
    });
    setSearching(false);
    setSearchExecuted(true);
    if (!res.ok) {
      setSearchError(res.error.message);
      return;
    }
    setSearchHits((prev) =>
      cursor ? [...prev, ...res.data.items] : res.data.items
    );
    setNextCursor(res.data.next_cursor ?? null);
  };

  const handlePreviewDeletion = async () => {
    if (!adapter || !deleteRepoId) return;
    setPreviewLoading(true);
    setDeletionError(null);
    setPreview(null);
    setAckIrreversible(false);
    setConfirmKey(generateUuidV4());
    const res = await adapter.previewSourceDeletion(deleteRepoId);
    setPreviewLoading(false);
    if (!res.ok) {
      setDeletionError(res.error.message);
      return;
    }
    setPreview(res.data);
  };

  const handleConfirmDeletion = async () => {
    if (!adapter || !preview || !ackIrreversible) return;
    setDeleting(true);
    setDeletionError(null);
    const res = await adapter.confirmSourceDeletion({
      source_resource_id: preview.source_resource_id,
      preview_token: preview.preview_token,
      expected_resource_version: preview.resource_version,
      expected_impact_scope_version: preview.impact_scope_version,
      acknowledge_irreversible_purge: true,
      idempotency_key: confirmKey,
    });
    setDeleting(false);
    if (!res.ok) {
      setDeletionError(res.error.message);
      return;
    }
    const statusRes = await adapter.getDeletionJobStatus(res.data.deletion_job_id);
    if (statusRes.ok) {
      setDeletionJob(statusRes.data);
    }
    setPreview(null);
    setAckIrreversible(false);
  };

  const handlePollDeletion = async () => {
    if (!adapter || !deletionJob) return;
    const res = await adapter.getDeletionJobStatus(deletionJob.deletion_job_id);
    if (res.ok) setDeletionJob(res.data);
  };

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
                onChange={(e) => setSelectedRepoId(e.target.value)}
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
                onChange={(e) =>
                  setEntityType(e.target.value as "ALL" | SearchEntityType)
                }
                aria-label="엔티티 유형 필터"
              >
                <option value="ALL">전체 (Event + Claim)</option>
                <option value="WORK_EVENT">Work Event</option>
                <option value="CLAIM">승인된 Claim</option>
              </select>

              <input
                type="search"
                className="cm-input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="키워드 검색 (예: PostgreSQL, OAuth, Artifact Registry)..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void runSearch(null);
                }}
                data-testid="memory-search-input"
              />

              <Button
                type="button"
                variant="primary"
                disabled={searching}
                onClick={() => void runSearch(null)}
                data-testid="memory-search-submit-btn"
              >
                {searching ? (
                  <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                ) : (
                  <Search className="ui-icon-xs" aria-hidden="true" />
                )}
                검색
              </Button>
            </div>

            {searchError ? (
              <div className="cm-callout cm-callout--warning">
                <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                <span>{searchError}</span>
              </div>
            ) : null}

            {searchExecuted && searchHits.length === 0 ? (
              <p className="cm-muted" style={{ padding: "1rem 0" }}>
                조건에 일치하는 승인·활성 Career Memory 항목이 없습니다. (거절/삭제/STALE
                항목은 검색에서 자동 제외됩니다.)
              </p>
            ) : searchHits.length > 0 ? (
              <div className="cm-fact-list" data-testid="memory-search-results">
                {searchHits.map((hit) => (
                  <div key={`${hit.entity_type}_${hit.entity_id}`} className="cm-fact-card">
                    <div className="cm-fact-card__top">
                      <Badge tone={hit.entity_type === "CLAIM" ? "success" : "info"}>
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
            ) : (
              <p className="cm-muted" style={{ padding: "0.5rem 0" }}>
                키워드를 입력하고 검색 버튼을 눌러 승인된 Work Event · Fact · Claim을
                조회하세요.
              </p>
            )}

            {nextCursor ? (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={searching}
                  onClick={() => void runSearch(nextCursor)}
                >
                  더 불러오기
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
                  <Badge
                    tone={
                      quota.admission_state === "ALLOWED" ? "success" : "warning"
                    }
                  >
                    {quota.admission_state}
                  </Badge>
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
                  onChange={(e) => {
                    setDeleteRepoId(e.target.value);
                    setPreview(null);
                    setAckIrreversible(false);
                  }}
                  aria-label="삭제할 저장소 선택"
                  data-testid="deletion-repo-select"
                >
                  {publicRepos.map((r) => (
                    <option key={r.repoId} value={r.repoId}>
                      {r.fullName}
                    </option>
                  ))}
                </select>

                <Button
                  type="button"
                  variant="outline"
                  disabled={previewLoading || !deleteRepoId}
                  onClick={() => void handlePreviewDeletion()}
                  data-testid="deletion-preview-btn"
                >
                  {previewLoading ? (
                    <Loader2 className="ui-icon-xs cm-spin" aria-hidden="true" />
                  ) : null}
                  영향 범위 미리보기
                </Button>
              </div>

              {deletionError ? (
                <div className="cm-callout cm-callout--danger">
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
                    {preview.impact_counts.facts}건 · Claims{" "}
                    {preview.impact_counts.claims_draft +
                      preview.impact_counts.claims_edited +
                      preview.impact_counts.claims_approved}
                    건 (승인 {preview.impact_counts.claims_approved}건 · 사용자
                    편집본 {preview.impact_counts.claims_edited}건 포함) ·
                    Exports {preview.impact_counts.server_exports}건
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
                      {deleting ? "삭제 요청 중..." : "영구 삭제 실행"}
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
                      <CheckCircle2 className="ui-icon-xs" aria-hidden="true" /> 삭제
                      작업 상태: {deletionJob.user_visible_state} ({deletionJob.status})
                    </strong>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => void handlePollDeletion()}
                    >
                      <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                      상태 새로고침
                    </Button>
                  </div>
                  <div className="cm-atom-list" style={{ marginTop: "0.5rem" }}>
                    {deletionJob.components.map((r) => (
                      <Badge
                        key={r.component}
                        tone={r.status === "SUCCEEDED" ? "success" : "warning"}
                        className="mono"
                      >
                        {r.component}: {r.status}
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
