import { describe, expect, it } from "vitest";
import { MOCK_JOB_DETAILS } from "@/adapters/mock-dev-logs-adapter";
import type {
  DevJobListItem,
  DevTelemetrySpan,
} from "@/domain/dev-logs-models";
import {
  buildDevJobsQueryParams,
  computeWaterfallLayout,
  filterDevJobs,
  findHaltedStepLog,
  formatLatencyMs,
  formatPercent,
  formatStructuredStepLogJson,
  formatTimestampUtc,
  sortWaterfallRows,
  summarizeJobsMetrics,
} from "@/domain/dev-logs-presenter";

const SAMPLE_LIST_ITEMS: DevJobListItem[] = MOCK_JOB_DETAILS.map((detail) => ({
  job_id: detail.job.job_id,
  workspace_id: detail.job.workspace_id,
  job_type: detail.job.job_type,
  target_sync_run_id: detail.job.target_sync_run_id,
  repository_name: detail.job.repository_name,
  status: detail.job.status,
  raw_status: detail.job.raw_status,
  attempt: detail.job.attempt,
  max_attempts: detail.job.max_attempts,
  started_at: detail.job.started_at,
  completed_at: detail.job.completed_at,
  updated_at: detail.job.updated_at,
  total_latency_ms: detail.job.total_latency_ms,
  halted_step_name: detail.job.halted_step_name,
  error_code: detail.job.error_code,
  error_detail: detail.job.error_detail,
  step_count: detail.step_logs.length,
  failed_step_count: detail.step_logs.filter((s) => s.status === "FAIL").length,
  span_count: detail.spans.length,
  slowest_stage_name: detail.bottleneck_summary.slowest_span_name,
  slowest_stage_latency_ms: detail.bottleneck_summary.slowest_latency_ms,
}));

const REF_NOW = new Date("2026-11-29T04:45:00.000Z");

describe("dev-logs-presenter", () => {
  it("filters jobs by partial Job ID, keyword, status, date range, and relative presets", () => {
    // Partial Job ID match
    const byJobId = filterDevJobs(SAMPLE_LIST_ITEMS, { query: "8f3c2a19" }, REF_NOW);
    expect(byJobId.map((j) => j.job_id)).toEqual(["job-8f3c2a19-rate-limit"]);

    // Keyword match on error_code
    const byErrorCode = filterDevJobs(
      SAMPLE_LIST_ITEMS,
      { query: "policy_review_required" },
      REF_NOW
    );
    expect(byErrorCode.map((j) => j.job_id)).toEqual(["job-9a20e5c4-policy-stop"]);

    // Status filter
    const onlyFail = filterDevJobs(SAMPLE_LIST_ITEMS, { status: "FAIL" }, REF_NOW);
    expect(onlyFail.map((j) => j.job_id)).toEqual([
      "job-8f3c2a19-rate-limit",
      "job-9a20e5c4-policy-stop",
    ]);

    const onlySuccess = filterDevJobs(
      SAMPLE_LIST_ITEMS,
      { status: "SUCCESS" },
      REF_NOW
    );
    expect(onlySuccess.map((j) => j.job_id)).toEqual(["job-4d91b7e0-full-sync"]);

    const onlyRunning = filterDevJobs(
      SAMPLE_LIST_ITEMS,
      { status: "RUNNING" },
      REF_NOW
    );
    expect(onlyRunning.map((j) => j.job_id)).toEqual(["job-1c77d0a2-deletion-sweep"]);

    // Explicit date range (from ~ to)
    const nov27Only = filterDevJobs(
      SAMPLE_LIST_ITEMS,
      { fromDate: "2026-11-27", toDate: "2026-11-27", preset: "CUSTOM" },
      REF_NOW
    );
    expect(nov27Only.map((j) => j.job_id)).toEqual(["job-9a20e5c4-policy-stop"]);

    // Relative preset: 1H from 2026-11-29T04:45:00Z matches 04:12 and 04:40 jobs
    const last1h = filterDevJobs(SAMPLE_LIST_ITEMS, { preset: "1H" }, REF_NOW);
    expect(last1h.map((j) => j.job_id)).toEqual([
      "job-8f3c2a19-rate-limit",
      "job-1c77d0a2-deletion-sweep",
    ]);

    // Relative preset: 24H excludes 2026-11-27 job
    const last24h = filterDevJobs(SAMPLE_LIST_ITEMS, { preset: "24H" }, REF_NOW);
    expect(last24h.map((j) => j.job_id)).toEqual([
      "job-8f3c2a19-rate-limit",
      "job-4d91b7e0-full-sync",
      "job-1c77d0a2-deletion-sweep",
    ]);
  });

  it("computes proportional Waterfall layout, identifies bottleneck span, and aggregates category totals", () => {
    const failedDetail = MOCK_JOB_DETAILS[0];
    const layout = computeWaterfallLayout(
      failedDetail.spans,
      failedDetail.job.total_latency_ms,
      failedDetail.bottleneck_summary
    );

    expect(layout.totalDurationMs).toBe(12340);
    expect(layout.slowestSpanId).toBe("span-8f3c-05");
    expect(layout.slowestSpanName).toBe("github.fetch_pulls_page");
    expect(layout.slowestStageCategory).toBe("GITHUB_API");
    expect(layout.slowestLatencyMs).toBe(8420);
    expect(layout.slowestSharePercent).toBeCloseTo((8420 / 12340) * 100, 2);

    const bottleneckRow = layout.rows.find((r) => r.span.span_id === "span-8f3c-05");
    expect(bottleneckRow).toBeDefined();
    expect(bottleneckRow?.isBottleneck).toBe(true);
    expect(bottleneckRow?.offsetPercent).toBeCloseTo((3900 / 12340) * 100, 2);
    expect(bottleneckRow?.sharePercent).toBeCloseTo((8420 / 12340) * 100, 2);

    // Category breakdown is sorted descending by total latency
    expect(layout.categoryBreakdown[0]).toMatchObject({
      category: "GITHUB_API",
      totalLatencyMs: 9850,
      isTopCategory: true,
    });

    // Sort toggle: timeline vs latency_desc
    const byTimeline = sortWaterfallRows(layout.rows, "timeline");
    expect(byTimeline[0].span.span_id).toBe("span-8f3c-01");
    expect(byTimeline[byTimeline.length - 1].span.span_id).toBe("span-8f3c-05");

    const byLatencyDesc = sortWaterfallRows(layout.rows, "latency_desc");
    expect(byLatencyDesc[0].span.span_id).toBe("span-8f3c-05");
    expect(byLatencyDesc[1].span.span_id).toBe("span-8f3c-02");
  });

  it("handles zero-duration spans and empty span lists without NaN or Infinity", () => {
    const emptyLayout = computeWaterfallLayout([], 0, null);
    expect(emptyLayout.totalDurationMs).toBe(0);
    expect(emptyLayout.slowestSpanId).toBeNull();
    expect(emptyLayout.rows).toEqual([]);
    expect(Number.isNaN(emptyLayout.slowestSharePercent)).toBe(false);

    const zeroSpans: DevTelemetrySpan[] = [
      {
        span_id: "span-zero-1",
        job_id: "job-zero",
        stage_category: "AUTH",
        span_name: "auth.instant",
        started_at: "2026-11-29T00:00:00.000Z",
        ended_at: "2026-11-29T00:00:00.000Z",
        latency_ms: 0,
        offset_ms: 0,
        status: "SUCCESS",
        error_code: null,
        attributes: null,
      },
    ];
    const zeroLayout = computeWaterfallLayout(zeroSpans, 0, null);
    expect(zeroLayout.totalDurationMs).toBe(0);
    expect(zeroLayout.rows[0].offsetPercent).toBe(0);
    expect(zeroLayout.rows[0].barWidthPercent).toBe(0);
    expect(zeroLayout.rows[0].sharePercent).toBe(0);
    expect(Number.isFinite(zeroLayout.rows[0].sharePercent)).toBe(true);
  });

  it("locates the halted step and formats canonical structured JSON with all required fields", () => {
    const failedDetail = MOCK_JOB_DETAILS[0];
    const halted = findHaltedStepLog(failedDetail.job, failedDetail.step_logs);
    expect(halted).not.toBeNull();
    expect(halted?.step_name).toBe("STREAM_PULLS_PAGE");
    expect(halted?.status).toBe("FAIL");

    const jsonText = formatStructuredStepLogJson(halted!);
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      job_id: "job-8f3c2a19-rate-limit",
      timestamp: "2026-11-29T04:12:12.320Z",
      step_name: "STREAM_PULLS_PAGE",
      status: "FAIL",
      error_code: "RATE_LIMITED",
    });
    expect(String(parsed.error_detail)).toContain("HTTP 429");
  });

  it("builds API query params and formats latencies, percentages, UTC timestamps, and summary KPIs", () => {
    const params = buildDevJobsQueryParams(
      {
        query: "rate-limit",
        status: "FAIL",
        fromDate: "2026-11-28",
        toDate: "2026-11-29",
        preset: "CUSTOM",
      },
      { limit: 50, now: REF_NOW }
    );
    expect(params.get("q")).toBe("rate-limit");
    expect(params.get("status")).toBe("FAIL");
    expect(params.get("from_ts")).toBe("2026-11-28T00:00:00.000Z");
    expect(params.get("to_ts")).toBe("2026-11-29T23:59:59.999Z");
    expect(params.get("limit")).toBe("50");

    expect(formatLatencyMs(42)).toBe("42 ms");
    expect(formatLatencyMs(12340)).toBe("12.34 s");
    expect(formatLatencyMs(null)).toBe("—");
    expect(formatPercent(68.234)).toBe("68.2%");
    expect(formatTimestampUtc("2026-11-29T04:12:12.320Z")).toBe(
      "2026-11-29 04:12:12.320 UTC"
    );

    const kpis = summarizeJobsMetrics(SAMPLE_LIST_ITEMS);
    expect(kpis).toMatchObject({
      total: 4,
      failed: 2,
      succeeded: 1,
      running: 1,
      maxLatencyMs: 12340,
    });
    expect(kpis.successRatePercent).toBeCloseTo(33.33, 1);
  });
});
