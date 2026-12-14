"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DevJobsListQuery,
  DevLogsAdapter,
  DevLogsAdapterMode,
} from "@/adapters/dev-logs-adapter";
import { HttpDevLogsAdapter } from "@/adapters/http-dev-logs-adapter";
import { MockDevLogsAdapter } from "@/adapters/mock-dev-logs-adapter";
import { DevLogsWaterfall } from "@/components/dev-logs/DevLogsWaterfall";
import styles from "@/components/dev-logs/DevLogs.module.css";
import type {
  DevDateRangePreset,
  DevJobDetailResponse,
  DevJobListItem,
  DevJobsFilterState,
  DevJobStatus,
  DevLogsAdapterError,
} from "@/domain/dev-logs-models";
import {
  DEFAULT_DEV_JOBS_FILTER,
  filterDevJobs,
  findHaltedStepLog,
  formatJobStatusLabel,
  formatLatencyMs,
  formatPercent,
  formatStructuredStepLogJson,
  formatTimestampUtc,
  resolveEffectiveTimeBounds,
  summarizeJobsMetrics,
} from "@/domain/dev-logs-presenter";

export interface DevLogsAppProps {
  adapter?: DevLogsAdapter;
  authenticatedDeveloperEmail?: string | null;
  initialMode?: DevLogsAdapterMode;
  referenceNowIso?: string;
}

function createDefaultAdapter(mode?: DevLogsAdapterMode): DevLogsAdapter {
  const resolvedMode: DevLogsAdapterMode =
    mode ??
    ((process.env.NEXT_PUBLIC_API_MODE === "hosted"
      ? "hosted"
      : process.env.NEXT_PUBLIC_API_MODE === "live"
        ? "live"
        : "mock") as DevLogsAdapterMode);

  if (resolvedMode === "hosted" || resolvedMode === "live") {
    return new HttpDevLogsAdapter({ mode: resolvedMode });
  }
  return new MockDevLogsAdapter();
}

function getStatusBadgeClass(status: string): string {
  switch (status) {
    case "SUCCESS":
      return `${styles.statusBadge} ${styles.statusSuccess}`;
    case "FAIL":
      return `${styles.statusBadge} ${styles.statusFail}`;
    case "RUNNING":
      return `${styles.statusBadge} ${styles.statusRunning}`;
    default:
      return `${styles.statusBadge} ${styles.statusPending}`;
  }
}

function getModeLabel(mode: DevLogsAdapterMode): string {
  if (mode === "hosted") return "HOSTED BFF";
  if (mode === "live") return "LIVE PG18";
  return "LOCAL MOCK";
}

const DATE_PRESETS: ReadonlyArray<{
  id: Exclude<DevDateRangePreset, "CUSTOM">;
  label: string;
}> = [
  { id: "ALL", label: "전체" },
  { id: "1H", label: "최근 1시간" },
  { id: "24H", label: "최근 24시간" },
  { id: "7D", label: "최근 7일" },
];

export function DevLogsApp({
  adapter: injectedAdapter,
  authenticatedDeveloperEmail,
  initialMode,
  referenceNowIso,
}: DevLogsAppProps) {
  const adapter = useMemo(
    () => injectedAdapter ?? createDefaultAdapter(initialMode),
    [injectedAdapter, initialMode]
  );

  const [filter, setFilter] = useState<DevJobsFilterState>(
    DEFAULT_DEV_JOBS_FILTER
  );
  const [jobs, setJobs] = useState<DevJobListItem[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [generatedAt, setGeneratedAt] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [jobDetail, setJobDetail] = useState<DevJobDetailResponse | null>(null);

  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);
  const [accessDeniedError, setAccessDeniedError] =
    useState<DevLogsAdapterError | null>(null);
  const [workspaceAuthError, setWorkspaceAuthError] =
    useState<DevLogsAdapterError | null>(null);
  const [loadError, setLoadError] = useState<DevLogsAdapterError | null>(null);

  const [expandedStepIds, setExpandedStepIds] = useState<Set<string>>(
    () => new Set()
  );
  const [copiedStepId, setCopiedStepId] = useState<string | null>(null);

  const listSeqRef = useRef<number>(0);
  const detailSeqRef = useRef<number>(0);

  const resolveNow = useCallback((): Date => {
    if (referenceNowIso) {
      const parsed = Date.parse(referenceNowIso);
      if (!Number.isNaN(parsed)) {
        return new Date(parsed);
      }
    }
    return new Date();
  }, [referenceNowIso]);

  const loadJobDetail = useCallback(
    async (jobId: string) => {
      const seq = ++detailSeqRef.current;
      setLoadingDetail(true);
      const res = await adapter.getJobDetail(jobId);
      if (seq !== detailSeqRef.current) {
        return;
      }
      setLoadingDetail(false);

      if (!res.ok) {
        if (res.error.kind === "workspace_auth_required") {
          setWorkspaceAuthError(res.error);
          setAccessDeniedError(null);
          setJobDetail(null);
          return;
        }
        if (res.error.kind === "access_denied") {
          setAccessDeniedError(res.error);
          setWorkspaceAuthError(null);
          setJobDetail(null);
          return;
        }
        setLoadError(res.error);
        setJobDetail(null);
        return;
      }

      setWorkspaceAuthError(null);
      setLoadError(null);
      setJobDetail(res.data);

      const haltedStep = findHaltedStepLog(res.data.job, res.data.step_logs);
      if (haltedStep) {
        setExpandedStepIds(new Set([haltedStep.log_id]));
      } else if (res.data.step_logs.length > 0) {
        setExpandedStepIds(
          new Set([res.data.step_logs[res.data.step_logs.length - 1].log_id])
        );
      } else {
        setExpandedStepIds(new Set());
      }
    },
    [adapter]
  );

  const loadJobs = useCallback(
    async (currentFilter: DevJobsFilterState) => {
      const seq = ++listSeqRef.current;
      setLoadingList(true);
      setLoadError(null);

      const now = resolveNow();
      const { fromMs, toMs } = resolveEffectiveTimeBounds(currentFilter, now);
      const query: DevJobsListQuery = {
        q: currentFilter.query.trim() || undefined,
        status:
          currentFilter.status !== "ALL" ? currentFilter.status : undefined,
        from_ts: fromMs !== null ? new Date(fromMs).toISOString() : undefined,
        to_ts: toMs !== null ? new Date(toMs).toISOString() : undefined,
        limit: 100,
      };

      const res = await adapter.listJobs(query);
      if (seq !== listSeqRef.current) {
        return;
      }
      setLoadingList(false);

      if (!res.ok) {
        if (res.error.kind === "workspace_auth_required") {
          setWorkspaceAuthError(res.error);
          setAccessDeniedError(null);
          setJobs([]);
          setTotalCount(0);
          setJobDetail(null);
          return;
        }
        if (res.error.kind === "access_denied") {
          setAccessDeniedError(res.error);
          setWorkspaceAuthError(null);
          setJobs([]);
          setTotalCount(0);
          setJobDetail(null);
          return;
        }
        setLoadError(res.error);
        setJobs([]);
        setTotalCount(0);
        setSelectedJobId(null);
        setJobDetail(null);
        return;
      }

      setWorkspaceAuthError(null);
      setAccessDeniedError(null);
      // In hosted/live modes trust server-side filtering & total_count (avoid client timestamp mismatch dropping jobs)
      const isMockMode = adapter.mode === "mock";
      const displayItems = isMockMode
        ? filterDevJobs(res.data.items, currentFilter, now)
        : res.data.items;
      setJobs(displayItems);
      setTotalCount(
        isMockMode
          ? displayItems.length
          : typeof res.data.total_count === "number"
            ? res.data.total_count
            : displayItems.length
      );
      setGeneratedAt(res.data.generated_at);

      setSelectedJobId((prev) => {
        if (prev && displayItems.some((item) => item.job_id === prev)) {
          return prev;
        }
        return displayItems[0]?.job_id ?? null;
      });
    },
    [adapter, resolveNow]
  );

  useEffect(() => {
    void loadJobs(filter);
  }, [filter, loadJobs]);

  useEffect(() => {
    if (!selectedJobId) {
      setJobDetail(null);
      return;
    }
    void loadJobDetail(selectedJobId);
  }, [selectedJobId, loadJobDetail]);

  const handleRefresh = useCallback(() => {
    void loadJobs(filter);
    if (selectedJobId) {
      void loadJobDetail(selectedJobId);
    }
  }, [filter, loadJobs, loadJobDetail, selectedJobId]);

  const handleResetFilters = useCallback(() => {
    setFilter(DEFAULT_DEV_JOBS_FILTER);
  }, []);

  const handleToggleStep = useCallback((logId: string) => {
    setExpandedStepIds((prev) => {
      const next = new Set(prev);
      if (next.has(logId)) {
        next.delete(logId);
      } else {
        next.add(logId);
      }
      return next;
    });
  }, []);

  const handleCopyJson = useCallback(async (logId: string, jsonText: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setCopiedStepId(null);
        return;
      }
      await navigator.clipboard.writeText(jsonText);
      setCopiedStepId(logId);
      setTimeout(() => {
        setCopiedStepId((current) => (current === logId ? null : current));
      }, 1800);
    } catch {
      setCopiedStepId(null);
    }
  }, []);

  const metrics = useMemo(() => summarizeJobsMetrics(jobs), [jobs]);

  const haltedStep = useMemo(() => {
    if (!jobDetail) return null;
    return findHaltedStepLog(jobDetail.job, jobDetail.step_logs);
  }, [jobDetail]);

  const hasActiveFilter =
    Boolean(filter.query.trim()) ||
    filter.status !== "ALL" ||
    Boolean(filter.fromDate) ||
    Boolean(filter.toDate) ||
    filter.preset !== "ALL";

  const resolvedEmailLabel =
    authenticatedDeveloperEmail ||
    accessDeniedError?.developerEmail ||
    (adapter.mode === "mock" ? "local-dev@preview" : "Cloudflare Access");

  return (
    <div className={styles.consoleShell} data-testid="dev-logs-console">
      {/* Isolated Developer Console Header — zero end-user navigation */}
      <header className={styles.topHeader}>
        <div className={styles.headerBrand}>
          <span className={styles.brandMark} aria-hidden="true">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
          </span>
          <div className={styles.brandTitleGroup}>
            <h1 className={styles.brandTitle}>
              Career Memory Developer Console
            </h1>
            <span className={styles.routeTag}>/dev/logs</span>
            <span className={styles.modeTag}>{getModeLabel(adapter.mode)}</span>
          </div>
        </div>

        <div className={styles.headerActions}>
          <span
            className={styles.authBadge}
            data-testid="dev-logs-auth-email"
            title="Cloudflare Access 인증 개발자 컨텍스트"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
            {resolvedEmailLabel}
          </span>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={handleRefresh}
            disabled={loadingList || loadingDetail}
            data-testid="dev-logs-refresh-btn"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="23 4 23 10 17 10" />
              <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
            </svg>
            새로고침
          </button>
        </div>
      </header>

      <main className={styles.mainContainer}>
        {workspaceAuthError ? (
          <section
            className={styles.workspaceAuthCard}
            role="status"
            data-testid="dev-logs-workspace-auth-required"
          >
            <div className={styles.workspaceAuthHeader}>
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
                <polyline points="10 17 15 12 10 7" />
                <line x1="15" y1="12" x2="3" y2="12" />
              </svg>
              <h2 className={styles.accessDeniedTitle}>
                워크스페이스 세션 연결 필요
              </h2>
            </div>
            <p className={styles.accessDeniedMessage}>
              {workspaceAuthError.message}
            </p>
            <div className={styles.accessDeniedMeta}>
              <span>verified_developer: {resolvedEmailLabel}</span>
              <span>session_status: {workspaceAuthError.code}</span>
              <span>return_to: /dev/logs</span>
            </div>
            <div className={styles.workspaceAuthActions}>
              <a
                href="/auth/login?next=%2Fdev%2Flogs"
                className={styles.primaryButton}
                data-testid="dev-logs-workspace-login-cta"
              >
                워크스페이스 로그인으로 연결
              </a>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={handleRefresh}
              >
                세션 상태 다시 확인
              </button>
            </div>
          </section>
        ) : accessDeniedError ? (
          <section
            className={styles.accessDeniedCard}
            role="alert"
            data-testid="dev-logs-access-denied"
          >
            <div className={styles.accessDeniedHeader}>
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <h2 className={styles.accessDeniedTitle}>
                개발자 전용 콘솔 접근이 제한되었습니다 (HTTP{" "}
                {accessDeniedError.status})
              </h2>
            </div>
            <p className={styles.accessDeniedMessage}>
              {accessDeniedError.message}
            </p>
            <div className={styles.accessDeniedMeta}>
              <span>error_code: {accessDeniedError.code}</span>
              <span>
                gate: Cloudflare Access Email Allowlist (클라이언트 우회 불가)
              </span>
              {accessDeniedError.developerEmail && (
                <span>detected_email: {accessDeniedError.developerEmail}</span>
              )}
            </div>
            <div>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={handleRefresh}
              >
                인증 상태 다시 확인
              </button>
            </div>
          </section>
        ) : (
          <>
            {/* Filter Bar */}
            <section
              className={styles.filterCard}
              aria-label="작업 로그 검색 및 필터"
            >
              <div className={styles.filterRow}>
                <div className={`${styles.filterGroup} ${styles.filterGroupGrow}`}>
                  <label
                    htmlFor="dev-logs-search-input"
                    className={styles.filterLabel}
                  >
                    Job ID / 키워드 검색
                  </label>
                  <div className={styles.inputWrap}>
                    <span className={styles.inputIcon} aria-hidden="true">
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <circle cx="11" cy="11" r="8" />
                        <line x1="21" y1="21" x2="16.65" y2="16.65" />
                      </svg>
                    </span>
                    <input
                      id="dev-logs-search-input"
                      data-testid="dev-logs-search-input"
                      type="search"
                      className={styles.textInput}
                      placeholder="Job ID, 저장소명, 중단 단계명, 에러 코드 검색..."
                      value={filter.query}
                      onChange={(e) =>
                        setFilter((prev) => ({
                          ...prev,
                          query: e.target.value,
                        }))
                      }
                    />
                  </div>
                </div>

                <div className={styles.filterGroup}>
                  <label
                    htmlFor="dev-logs-status-filter"
                    className={styles.filterLabel}
                  >
                    상태 필터
                  </label>
                  <select
                    id="dev-logs-status-filter"
                    data-testid="dev-logs-status-filter"
                    className={styles.selectInput}
                    value={filter.status}
                    onChange={(e) =>
                      setFilter((prev) => ({
                        ...prev,
                        status: e.target.value as "ALL" | DevJobStatus,
                      }))
                    }
                  >
                    <option value="ALL">전체</option>
                    <option value="SUCCESS">성공 (SUCCESS)</option>
                    <option value="FAIL">실패 (FAIL)</option>
                    <option value="RUNNING">실행 중 (RUNNING)</option>
                    <option value="PENDING">대기 (PENDING)</option>
                  </select>
                </div>

                <div className={styles.filterGroup}>
                  <label
                    htmlFor="dev-logs-date-from"
                    className={styles.filterLabel}
                  >
                    시작일 (From)
                  </label>
                  <input
                    id="dev-logs-date-from"
                    data-testid="dev-logs-date-from"
                    type="date"
                    className={styles.dateInput}
                    value={filter.fromDate}
                    onChange={(e) =>
                      setFilter((prev) => ({
                        ...prev,
                        fromDate: e.target.value,
                        preset: e.target.value || prev.toDate ? "CUSTOM" : "ALL",
                      }))
                    }
                  />
                </div>

                <div className={styles.filterGroup}>
                  <label
                    htmlFor="dev-logs-date-to"
                    className={styles.filterLabel}
                  >
                    종료일 (To)
                  </label>
                  <input
                    id="dev-logs-date-to"
                    data-testid="dev-logs-date-to"
                    type="date"
                    className={styles.dateInput}
                    value={filter.toDate}
                    onChange={(e) =>
                      setFilter((prev) => ({
                        ...prev,
                        toDate: e.target.value,
                        preset: prev.fromDate || e.target.value ? "CUSTOM" : "ALL",
                      }))
                    }
                  />
                </div>
              </div>

              <div className={styles.presetRow}>
                <div className={styles.presetButtons}>
                  <span className={styles.presetLabel}>빠른 기간:</span>
                  {DATE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`dev-logs-preset-${preset.id}`}
                      className={`${styles.presetButton} ${
                        filter.preset === preset.id
                          ? styles.presetButtonActive
                          : ""
                      }`}
                      onClick={() =>
                        setFilter((prev) => ({
                          ...prev,
                          fromDate: "",
                          toDate: "",
                          preset: preset.id,
                        }))
                      }
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                {hasActiveFilter && (
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={handleResetFilters}
                    data-testid="dev-logs-reset-filters"
                  >
                    필터 초기화
                  </button>
                )}
              </div>
            </section>

            {loadError && (
              <div className={styles.errorAlertBar} role="alert">
                <span>
                  [{loadError.code}] {loadError.message}
                </span>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={handleRefresh}
                >
                  다시 시도
                </button>
              </div>
            )}

            {/* KPI Summary Strip */}
            <section className={styles.kpiStrip} aria-label="조회 작업 요약 지표">
              <div className={styles.kpiCard}>
                <span className={styles.kpiLabel}>조회된 작업</span>
                <span className={styles.kpiValue}>{metrics.total}</span>
                <span className={styles.kpiSub}>
                  실행 중 {metrics.running}건 · 전체 {totalCount}건
                </span>
              </div>
              <div className={styles.kpiCard}>
                <span className={styles.kpiLabel}>실패 작업 (FAIL)</span>
                <span
                  className={`${styles.kpiValue} ${
                    metrics.failed > 0 ? styles.kpiValueDanger : ""
                  }`}
                >
                  {metrics.failed}
                </span>
                <span className={styles.kpiSub}>
                  클릭 시 중단 단계 즉시 진단
                </span>
              </div>
              <div className={styles.kpiCard}>
                <span className={styles.kpiLabel}>완료 성공률</span>
                <span className={styles.kpiValue}>
                  {formatPercent(metrics.successRatePercent)}
                </span>
                <span className={styles.kpiSub}>
                  성공 {metrics.succeeded}건 / 실패 {metrics.failed}건
                </span>
              </div>
              <div className={styles.kpiCard}>
                <span className={styles.kpiLabel}>최대 소요 시간</span>
                <span className={styles.kpiValue}>
                  {formatLatencyMs(metrics.maxLatencyMs)}
                </span>
                <span className={styles.kpiSub}>
                  기준 시각 {generatedAt ? formatTimestampUtc(generatedAt) : "—"}
                </span>
              </div>
            </section>

            {/* 2-Panel Master-Detail Workspace */}
            <div className={styles.workspaceGrid}>
              {/* Master Job List */}
              <section
                className={styles.panelCard}
                aria-label="파이프라인 작업 목록"
              >
                <div className={styles.panelHeader}>
                  <h2 className={styles.panelTitle}>작업 목록</h2>
                  <span className={styles.panelMeta}>
                    {loadingList ? "불러오는 중..." : `${jobs.length}건`}
                  </span>
                </div>

                <div className={styles.jobList}>
                  {!loadingList && jobs.length === 0 ? (
                    <div className={styles.emptyState}>
                      조건에 일치하는 파이프라인 작업이 없습니다.
                    </div>
                  ) : (
                    jobs.map((job) => {
                      const isSelected = job.job_id === selectedJobId;
                      const rowClass = [
                        styles.jobRow,
                        job.status === "FAIL" ? styles.jobRowFail : "",
                        isSelected ? styles.jobRowSelected : "",
                      ]
                        .filter(Boolean)
                        .join(" ");

                      return (
                        <button
                          key={job.job_id}
                          type="button"
                          className={rowClass}
                          data-testid={`dev-logs-job-row-${job.job_id}`}
                          aria-pressed={isSelected}
                          onClick={() => setSelectedJobId(job.job_id)}
                        >
                          <div className={styles.jobRowTop}>
                            <span
                              className={styles.jobIdText}
                              title={job.job_id}
                            >
                              {job.job_id}
                            </span>
                            <span className={getStatusBadgeClass(job.status)}>
                              {job.status}
                            </span>
                          </div>
                          <div className={styles.jobRepoRow}>
                            <span>
                              {job.repository_name ?? "workspace-job"} ·{" "}
                              {job.job_type}
                            </span>
                            <span className={styles.jobLatencyText}>
                              {formatLatencyMs(job.total_latency_ms)}
                            </span>
                          </div>
                          <div className={styles.jobTimestampRow}>
                            <span>
                              {formatTimestampUtc(
                                job.started_at ?? job.updated_at
                              )}
                            </span>
                            <span>
                              steps {job.step_count} · spans {job.span_count}
                            </span>
                          </div>
                          {job.status === "FAIL" &&
                            (job.halted_step_name || job.error_code) && (
                              <div className={styles.jobRowErrorSnippet}>
                                <span>
                                  {job.halted_step_name ?? "UNKNOWN_STEP"}
                                </span>
                                {job.error_code && (
                                  <span>· {job.error_code}</span>
                                )}
                              </div>
                            )}
                        </button>
                      );
                    })
                  )}
                </div>
              </section>

              {/* Detail Diagnostics, Waterfall & Step Logs */}
              <div className={styles.detailColumn}>
                {loadingDetail && !jobDetail ? (
                  <section className={styles.panelCard}>
                    <div className={styles.emptyState}>
                      선택한 작업의 상세 로그 및 Waterfall을 불러오는 중입니다...
                    </div>
                  </section>
                ) : !jobDetail ? (
                  <section className={styles.panelCard}>
                    <div className={styles.emptyState}>
                      좌측 목록에서 작업을 선택하면 실패 진단, Waterfall 타임라인,
                      단계별 구조화 JSON 로그를 확인할 수 있습니다.
                    </div>
                  </section>
                ) : (
                  <>
                    {/* Immediate Failure Diagnosis Banner */}
                    {(jobDetail.job.status === "FAIL" ||
                      jobDetail.job.halted_step_name ||
                      jobDetail.job.error_code) && (
                      <section
                        className={styles.haltedBanner}
                        role="alert"
                        data-testid="dev-logs-halted-banner"
                      >
                        <div className={styles.haltedBannerTop}>
                          <div className={styles.haltedTitleRow}>
                            <svg
                              width="16"
                              height="16"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <circle cx="12" cy="12" r="10" />
                              <line x1="12" y1="8" x2="12" y2="12" />
                              <line x1="12" y1="16" x2="12.01" y2="16" />
                            </svg>
                            <h2 className={styles.haltedTitle}>
                              실패 원인 요약 (Halted Step Diagnosis)
                            </h2>
                          </div>
                          <span className={getStatusBadgeClass("FAIL")}>
                            {jobDetail.job.raw_status}
                          </span>
                        </div>

                        <div className={styles.haltedGrid}>
                          <div className={styles.haltedField}>
                            <span className={styles.haltedFieldLabel}>
                              중단된 단계 (halted_step_name)
                            </span>
                            <span className={styles.haltedFieldValue}>
                              {jobDetail.job.halted_step_name ??
                                haltedStep?.step_name ??
                                "UNKNOWN_STEP"}
                            </span>
                          </div>
                          <div className={styles.haltedField}>
                            <span className={styles.haltedFieldLabel}>
                              에러 코드 (error_code)
                            </span>
                            <span className={styles.haltedFieldValue}>
                              {jobDetail.job.error_code ??
                                haltedStep?.error_code ??
                                "UNSPECIFIED_ERROR"}
                            </span>
                          </div>
                          <div className={styles.haltedField}>
                            <span className={styles.haltedFieldLabel}>
                              발생 시각 (UTC)
                            </span>
                            <span
                              className={`${styles.haltedFieldValue} ${styles.tabular}`}
                            >
                              {formatTimestampUtc(
                                haltedStep?.timestamp ??
                                  jobDetail.job.completed_at ??
                                  jobDetail.job.updated_at
                              )}
                            </span>
                          </div>
                        </div>

                        {(jobDetail.job.error_detail ||
                          haltedStep?.error_detail) && (
                          <div className={styles.haltedDetailBox}>
                            {jobDetail.job.error_detail ??
                              haltedStep?.error_detail}
                          </div>
                        )}
                      </section>
                    )}

                    {/* Selected Job Metadata */}
                    <section
                      className={styles.panelCard}
                      aria-label="선택한 작업 기본 정보"
                    >
                      <div className={styles.panelHeader}>
                        <div>
                          <h2 className={`${styles.panelTitle} ${styles.mono}`}>
                            {jobDetail.job.job_id}
                          </h2>
                          <span className={styles.panelMeta}>
                            {jobDetail.job.repository_name ?? "workspace-job"} ·{" "}
                            {jobDetail.job.job_type}
                          </span>
                        </div>
                        <span
                          className={getStatusBadgeClass(jobDetail.job.status)}
                        >
                          {formatJobStatusLabel(jobDetail.job.status)}
                        </span>
                      </div>
                      <div className={styles.detailMetaGrid}>
                        <div className={styles.metaItem}>
                          <span className={styles.metaLabel}>시도 횟수</span>
                          <span className={`${styles.metaValue} ${styles.mono}`}>
                            {jobDetail.job.attempt} / {jobDetail.job.max_attempts}{" "}
                            ({jobDetail.job.raw_status})
                          </span>
                        </div>
                        <div className={styles.metaItem}>
                          <span className={styles.metaLabel}>총 소요 시간</span>
                          <span className={`${styles.metaValue} ${styles.mono}`}>
                            {formatLatencyMs(jobDetail.job.total_latency_ms)}
                          </span>
                        </div>
                        <div className={styles.metaItem}>
                          <span className={styles.metaLabel}>시작 시각 (UTC)</span>
                          <span className={`${styles.metaValue} ${styles.mono}`}>
                            {formatTimestampUtc(jobDetail.job.started_at)}
                          </span>
                        </div>
                        <div className={styles.metaItem}>
                          <span className={styles.metaLabel}>완료 시각 (UTC)</span>
                          <span className={`${styles.metaValue} ${styles.mono}`}>
                            {formatTimestampUtc(jobDetail.job.completed_at)}
                          </span>
                        </div>
                      </div>
                    </section>

                    {/* Telemetry Bottleneck Waterfall + Latency Table */}
                    <DevLogsWaterfall
                      spans={jobDetail.spans}
                      totalLatencyMs={jobDetail.job.total_latency_ms}
                      bottleneckSummary={jobDetail.bottleneck_summary}
                    />

                    {/* Step Logs & Structured JSON Viewer */}
                    <section
                      className={styles.panelCard}
                      aria-label="단계별 구조화 실행 로그"
                    >
                      <div className={styles.panelHeader}>
                        <div>
                          <h2 className={styles.panelTitle}>
                            세부 단계 실행 로그 (Step Logs &amp; Structured JSON)
                          </h2>
                          <span className={styles.panelMeta}>
                            총 {jobDetail.step_logs.length}단계 · 실패 단계 자동
                            포커스
                          </span>
                        </div>
                      </div>

                      <div className={styles.stepList}>
                        {jobDetail.step_logs.length === 0 ? (
                          <div className={styles.emptyState}>
                            기록된 단계별 로그가 없습니다.
                          </div>
                        ) : (
                          jobDetail.step_logs.map((step) => {
                            const isHaltedRow =
                              step.status === "FAIL" ||
                              (haltedStep !== null &&
                                step.log_id === haltedStep.log_id);
                            const isExpanded = expandedStepIds.has(step.log_id);
                            const structuredJson =
                              formatStructuredStepLogJson(step);

                            return (
                              <div
                                key={step.log_id}
                                className={`${styles.stepItem} ${
                                  isHaltedRow ? styles.stepItemHalted : ""
                                }`}
                                data-testid={`dev-logs-step-row-${step.step_name}`}
                                data-halted={isHaltedRow ? "true" : "false"}
                              >
                                <button
                                  type="button"
                                  className={styles.stepRowHeader}
                                  aria-expanded={isExpanded}
                                  onClick={() => handleToggleStep(step.log_id)}
                                >
                                  <div className={styles.stepRowLeft}>
                                    <span className={styles.stepOrderPill}>
                                      {step.step_order}
                                    </span>
                                    <span className={styles.stepName}>
                                      {step.step_name}
                                    </span>
                                    <span
                                      className={getStatusBadgeClass(
                                        step.status
                                      )}
                                    >
                                      {step.status}
                                    </span>
                                    {step.error_code && (
                                      <span
                                        className={`${styles.statusBadge} ${styles.statusFail}`}
                                      >
                                        {step.error_code}
                                      </span>
                                    )}
                                  </div>
                                  <div className={styles.stepRowRight}>
                                    <span className={styles.stepTimestamp}>
                                      {formatTimestampUtc(step.timestamp)}
                                    </span>
                                    <svg
                                      width="14"
                                      height="14"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      aria-hidden="true"
                                      style={{
                                        transform: isExpanded
                                          ? "rotate(180deg)"
                                          : "rotate(0deg)",
                                        transition: "transform 0.12s ease",
                                      }}
                                    >
                                      <polyline points="6 9 12 15 18 9" />
                                    </svg>
                                  </div>
                                </button>

                                {isExpanded && (
                                  <div className={styles.stepExpandedBody}>
                                    {step.error_detail && (
                                      <div className={styles.stepErrorInline}>
                                        <strong>
                                          {step.error_code ?? "ERROR"}:
                                        </strong>{" "}
                                        {step.error_detail}
                                      </div>
                                    )}
                                    <div className={styles.jsonToolbar}>
                                      <span className={styles.jsonLabel}>
                                        Structured JSON
                                      </span>
                                      <button
                                        type="button"
                                        className={styles.copyButton}
                                        onClick={() =>
                                          void handleCopyJson(
                                            step.log_id,
                                            structuredJson
                                          )
                                        }
                                      >
                                        {copiedStepId === step.log_id
                                          ? "복사됨"
                                          : "JSON 복사"}
                                      </button>
                                    </div>
                                    <pre
                                      className={styles.jsonPre}
                                      data-testid="dev-logs-step-json"
                                    >
                                      <code>{structuredJson}</code>
                                    </pre>
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    </section>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
