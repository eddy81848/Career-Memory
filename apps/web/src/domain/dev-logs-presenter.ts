import type {
  CategoryLatencyRow,
  DevBottleneckSummary,
  DevDateRangePreset,
  DevJobHeader,
  DevJobListItem,
  DevJobsFilterState,
  DevJobStatus,
  DevStepLogEntry,
  DevTelemetrySpan,
  DevWaterfallSortMode,
  StructuredStepLogJson,
  WaterfallLayout,
  WaterfallSpanRow,
} from "@/domain/dev-logs-models";

export const DEFAULT_DEV_JOBS_FILTER: DevJobsFilterState = {
  query: "",
  status: "ALL",
  fromDate: "",
  toDate: "",
  preset: "ALL",
};

const STAGE_CATEGORY_LABELS: Record<string, string> = {
  AUTH: "인증 / 권한 검증",
  GITHUB_API: "GitHub API 수집",
  CANONICALIZE_PARSE: "정규화 / 파싱",
  DB_PERSIST: "DB 저장 / 체크포인트",
  EVENT_BUILD: "이벤트 생성 / 클러스터링",
  DERIVED_UNITS: "파생 단위 / Fact·Claim",
  DELETION: "삭제 / Purge 처리",
};

const JOB_STATUS_LABELS: Record<string, string> = {
  SUCCESS: "성공 (SUCCESS)",
  FAIL: "실패 (FAIL)",
  RUNNING: "실행 중 (RUNNING)",
  PENDING: "대기 (PENDING)",
};

const PRESET_DURATION_MS: Record<Exclude<DevDateRangePreset, "ALL" | "CUSTOM">, number> = {
  "1H": 60 * 60 * 1000,
  "24H": 24 * 60 * 60 * 1000,
  "7D": 7 * 24 * 60 * 60 * 1000,
};

export function formatStageCategoryLabel(category: string): string {
  return STAGE_CATEGORY_LABELS[category] ?? category;
}

export function formatJobStatusLabel(status: DevJobStatus | string): string {
  return JOB_STATUS_LABELS[status] ?? status;
}

export function formatLatencyMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(2)} s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds - minutes * 60;
  return `${minutes}m ${remSeconds.toFixed(1)}s`;
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0.0%";
  }
  const clamped = Math.min(100, Math.max(0, value));
  return `${clamped.toFixed(1)}%`;
}

export function formatTimestampUtc(iso: string | null | undefined): string {
  if (!iso) {
    return "—";
  }
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso;
  }
  const date = new Date(parsed);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  const yyyy = date.getUTCFullYear();
  const mm = pad2(date.getUTCMonth() + 1);
  const dd = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const mi = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  const ms = pad3(date.getUTCMilliseconds());
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}.${ms} UTC`;
}

export function parseDateBoundaryMs(
  raw: string | undefined,
  boundary: "start" | "end"
): number | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = boundary === "start" ? "T00:00:00.000Z" : "T23:59:59.999Z";
    const parsed = Date.parse(`${trimmed}${suffix}`);
    return Number.isNaN(parsed) ? null : parsed;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export function resolveEffectiveTimeBounds(
  filter: Partial<DevJobsFilterState>,
  now: Date = new Date()
): { fromMs: number | null; toMs: number | null } {
  let fromMs = parseDateBoundaryMs(filter.fromDate, "start");
  const toMs = parseDateBoundaryMs(filter.toDate, "end");

  const preset = filter.preset;
  if (
    preset &&
    preset !== "ALL" &&
    preset !== "CUSTOM" &&
    fromMs === null
  ) {
    fromMs = now.getTime() - PRESET_DURATION_MS[preset];
  }

  return { fromMs, toMs };
}

export function buildDevJobsQueryParams(
  filter: Partial<DevJobsFilterState>,
  options?: { jobId?: string; limit?: number; now?: Date }
): URLSearchParams {
  const params = new URLSearchParams();
  const jobId = (options?.jobId ?? "").trim();
  const query = (filter.query ?? "").trim();

  if (jobId) {
    params.set("job_id", jobId);
  }
  if (query) {
    params.set("q", query);
  }
  if (filter.status && filter.status !== "ALL") {
    params.set("status", filter.status);
  }

  const { fromMs, toMs } = resolveEffectiveTimeBounds(filter, options?.now);
  if (fromMs !== null) {
    params.set("from_ts", new Date(fromMs).toISOString());
  }
  if (toMs !== null) {
    params.set("to_ts", new Date(toMs).toISOString());
  }
  if (options?.limit && options.limit > 0) {
    params.set("limit", String(options.limit));
  }
  return params;
}

export function filterDevJobs(
  jobs: readonly DevJobListItem[],
  filter: Partial<DevJobsFilterState>,
  now: Date = new Date()
): DevJobListItem[] {
  const normalizedQuery = (filter.query ?? "").trim().toLowerCase();
  const statusFilter = filter.status ?? "ALL";
  const { fromMs, toMs } = resolveEffectiveTimeBounds(filter, now);

  return jobs.filter((job) => {
    if (statusFilter !== "ALL" && job.status !== statusFilter) {
      return false;
    }

    if (fromMs !== null || toMs !== null) {
      const anchorIso = job.started_at ?? job.updated_at;
      const anchorMs = Date.parse(anchorIso);
      if (Number.isNaN(anchorMs)) {
        return false;
      }
      if (fromMs !== null && anchorMs < fromMs) {
        return false;
      }
      if (toMs !== null && anchorMs > toMs) {
        return false;
      }
    }

    if (normalizedQuery) {
      const haystack = [
        job.job_id,
        job.workspace_id,
        job.job_type,
        job.repository_name ?? "",
        job.status,
        job.raw_status,
        job.halted_step_name ?? "",
        job.error_code ?? "",
        job.error_detail ?? "",
        job.slowest_stage_name ?? "",
      ]
        .join(" ")
        .toLowerCase();

      if (!haystack.includes(normalizedQuery)) {
        return false;
      }
    }

    return true;
  });
}

function safeNonNegative(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return value;
}

export function computeWaterfallLayout(
  spans: readonly DevTelemetrySpan[],
  totalLatencyMs?: number | null,
  bottleneckSummary?: DevBottleneckSummary | null
): WaterfallLayout {
  const normalizedSpans = spans.map((span) => ({
    ...span,
    offset_ms: safeNonNegative(span.offset_ms),
    latency_ms: safeNonNegative(span.latency_ms),
  }));

  const maxSpanEndMs = normalizedSpans.reduce(
    (maxEnd, span) => Math.max(maxEnd, span.offset_ms + span.latency_ms),
    0
  );
  const declaredTotalMs = safeNonNegative(totalLatencyMs);
  const totalDurationMs = Math.max(declaredTotalMs, maxSpanEndMs);

  let slowestSpan: DevTelemetrySpan | null = null;
  if (bottleneckSummary?.slowest_span_id) {
    slowestSpan =
      normalizedSpans.find(
        (span) => span.span_id === bottleneckSummary.slowest_span_id
      ) ?? null;
  }
  if (!slowestSpan && normalizedSpans.length > 0) {
    slowestSpan = normalizedSpans.reduce((slowest, current) =>
      current.latency_ms > slowest.latency_ms ? current : slowest
    );
  }
  if (slowestSpan && slowestSpan.latency_ms <= 0) {
    slowestSpan = null;
  }

  const summaryLatencyMs = safeNonNegative(bottleneckSummary?.slowest_latency_ms);
  const useSummaryFallback = !slowestSpan && summaryLatencyMs > 0;
  const slowestSpanId =
    slowestSpan?.span_id ??
    (useSummaryFallback ? (bottleneckSummary?.slowest_span_id ?? null) : null);
  const slowestSpanName =
    slowestSpan?.span_name ??
    (useSummaryFallback ? (bottleneckSummary?.slowest_span_name ?? null) : null);
  const slowestStageCategory =
    slowestSpan?.stage_category ??
    (useSummaryFallback
      ? (bottleneckSummary?.slowest_stage_category ?? null)
      : null);
  const slowestLatencyMs =
    slowestSpan?.latency_ms ?? (useSummaryFallback ? summaryLatencyMs : 0);
  const slowestSharePercent =
    totalDurationMs > 0
      ? Math.min(100, (slowestLatencyMs / totalDurationMs) * 100)
      : 0;

  const rows: WaterfallSpanRow[] = normalizedSpans.map((span) => {
    const rawOffsetPercent =
      totalDurationMs > 0 ? (span.offset_ms / totalDurationMs) * 100 : 0;
    const offsetPercent = Math.min(100, Math.max(0, rawOffsetPercent));

    const rawSharePercent =
      totalDurationMs > 0 ? (span.latency_ms / totalDurationMs) * 100 : 0;
    const sharePercent = Math.min(100, Math.max(0, rawSharePercent));

    const maxAvailableWidth = Math.max(0, 100 - offsetPercent);
    const barWidthPercent =
      span.latency_ms <= 0 || totalDurationMs <= 0
        ? 0
        : Math.min(maxAvailableWidth, Math.max(1.2, sharePercent));

    const isBottleneck = Boolean(slowestSpanId && span.span_id === slowestSpanId);

    return {
      span,
      offsetPercent,
      barWidthPercent,
      sharePercent,
      isBottleneck,
      categoryLabel: formatStageCategoryLabel(span.stage_category),
      formattedLatency: formatLatencyMs(span.latency_ms),
      formattedShare: formatPercent(sharePercent),
    };
  });

  const spanCountByCategory = new Map<string, number>();
  const computedTotalsByCategory = new Map<string, number>();
  for (const span of normalizedSpans) {
    spanCountByCategory.set(
      span.stage_category,
      (spanCountByCategory.get(span.stage_category) ?? 0) + 1
    );
    computedTotalsByCategory.set(
      span.stage_category,
      (computedTotalsByCategory.get(span.stage_category) ?? 0) + span.latency_ms
    );
  }

  const sourceTotalsEntries: Array<[string, number]> =
    bottleneckSummary &&
    bottleneckSummary.category_totals_ms &&
    Object.keys(bottleneckSummary.category_totals_ms).length > 0
      ? Object.entries(bottleneckSummary.category_totals_ms).map(([k, v]) => [
          k,
          safeNonNegative(v),
        ])
      : Array.from(computedTotalsByCategory.entries());

  const categoryDenom =
    totalDurationMs > 0
      ? totalDurationMs
      : sourceTotalsEntries.reduce((sum, [, ms]) => sum + ms, 0);

  const sortedCategories = sourceTotalsEntries
    .filter(([, ms]) => ms >= 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const topCategoryName =
    sortedCategories.length > 0 && sortedCategories[0][1] > 0
      ? sortedCategories[0][0]
      : null;

  const categoryBreakdown: CategoryLatencyRow[] = sortedCategories.map(
    ([category, totalMs]) => {
      const sharePercent =
        categoryDenom > 0 ? Math.min(100, (totalMs / categoryDenom) * 100) : 0;
      return {
        category,
        label: formatStageCategoryLabel(category),
        spanCount: spanCountByCategory.get(category) ?? 0,
        totalLatencyMs: totalMs,
        sharePercent,
        isTopCategory: category === topCategoryName,
        formattedLatency: formatLatencyMs(totalMs),
        formattedShare: formatPercent(sharePercent),
      };
    }
  );

  return {
    totalDurationMs,
    slowestSpanId,
    slowestSpanName,
    slowestStageCategory,
    slowestLatencyMs,
    slowestSharePercent,
    rows,
    categoryBreakdown,
  };
}

export function sortWaterfallRows(
  rows: readonly WaterfallSpanRow[],
  mode: DevWaterfallSortMode
): WaterfallSpanRow[] {
  const copy = [...rows];
  if (mode === "latency_desc") {
    return copy.sort(
      (a, b) =>
        b.span.latency_ms - a.span.latency_ms ||
        a.span.offset_ms - b.span.offset_ms ||
        (a.span.span_name ?? "").localeCompare(b.span.span_name ?? "")
    );
  }
  return copy.sort(
    (a, b) =>
      a.span.offset_ms - b.span.offset_ms ||
      (a.span.started_at ?? "").localeCompare(b.span.started_at ?? "") ||
      (a.span.span_name ?? "").localeCompare(b.span.span_name ?? "")
  );
}

export function findHaltedStepLog(
  job: DevJobHeader,
  stepLogs: readonly DevStepLogEntry[]
): DevStepLogEntry | null {
  if (job.halted_step_name) {
    const exactFail = stepLogs.find(
      (step) =>
        step.step_name === job.halted_step_name && step.status === "FAIL"
    );
    if (exactFail) {
      return exactFail;
    }
  }
  const firstFail = stepLogs.find((step) => step.status === "FAIL");
  if (firstFail) {
    return firstFail;
  }
  if (job.halted_step_name) {
    return (
      stepLogs.find((step) => step.step_name === job.halted_step_name) ?? null
    );
  }
  return null;
}

export function buildStructuredStepLogPayload(
  step: DevStepLogEntry
): StructuredStepLogJson {
  const payload: StructuredStepLogJson = {
    job_id: step.job_id,
    timestamp: step.timestamp,
    step_name: step.step_name,
    status: step.status,
    error_code: step.error_code,
    error_detail: step.error_detail,
  };
  if (step.metrics && Object.keys(step.metrics).length > 0) {
    payload.metrics = step.metrics;
  }
  return payload;
}

export function formatStructuredStepLogJson(step: DevStepLogEntry): string {
  return JSON.stringify(buildStructuredStepLogPayload(step), null, 2);
}

export function summarizeJobsMetrics(jobs: readonly DevJobListItem[]): {
  total: number;
  failed: number;
  succeeded: number;
  running: number;
  successRatePercent: number;
  maxLatencyMs: number;
} {
  let failed = 0;
  let succeeded = 0;
  let running = 0;
  let maxLatencyMs = 0;

  for (const job of jobs) {
    if (job.status === "FAIL") failed += 1;
    else if (job.status === "SUCCESS") succeeded += 1;
    else if (job.status === "RUNNING") running += 1;
    const latency = safeNonNegative(job.total_latency_ms);
    if (latency > maxLatencyMs) {
      maxLatencyMs = latency;
    }
  }

  const terminalCount = succeeded + failed;
  const successRatePercent =
    terminalCount > 0 ? (succeeded / terminalCount) * 100 : 0;

  return {
    total: jobs.length,
    failed,
    succeeded,
    running,
    successRatePercent,
    maxLatencyMs,
  };
}
