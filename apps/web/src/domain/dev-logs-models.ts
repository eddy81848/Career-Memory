export type DevJobStatus = "SUCCESS" | "FAIL" | "RUNNING" | "PENDING";

export type DevStepStatus = "SUCCESS" | "FAIL" | "RUNNING" | "PENDING";

export type DevSpanCategory =
  | "AUTH"
  | "GITHUB_API"
  | "CANONICALIZE_PARSE"
  | "DB_PERSIST"
  | "EVENT_BUILD"
  | "DERIVED_UNITS"
  | "DELETION";

export interface DevJobListItem {
  job_id: string;
  workspace_id: string;
  job_type: string;
  target_sync_run_id: string | null;
  repository_name: string | null;
  status: DevJobStatus;
  raw_status: string;
  attempt: number;
  max_attempts: number;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
  total_latency_ms: number | null;
  halted_step_name: string | null;
  error_code: string | null;
  error_detail: string | null;
  step_count: number;
  failed_step_count: number;
  span_count: number;
  slowest_stage_name: string | null;
  slowest_stage_latency_ms: number | null;
}

export interface DevJobsListResponse {
  items: DevJobListItem[];
  total_count: number;
  generated_at: string;
}

export interface DevJobHeader {
  job_id: string;
  workspace_id: string;
  job_type: string;
  target_sync_run_id: string | null;
  repository_name: string | null;
  status: DevJobStatus;
  raw_status: string;
  attempt: number;
  max_attempts: number;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
  total_latency_ms: number | null;
  halted_step_name: string | null;
  error_code: string | null;
  error_detail: string | null;
  checkpoint: Record<string, unknown> | null;
}

export interface DevStepLogEntry {
  log_id: string;
  job_id: string;
  timestamp: string;
  step_name: string;
  step_order: number;
  status: DevStepStatus;
  progress_percent: number | null;
  stage_progress_percent: number | null;
  error_code: string | null;
  error_detail: string | null;
  metrics: Record<string, unknown> | null;
}

export interface DevTelemetrySpan {
  span_id: string;
  job_id: string;
  stage_category: DevSpanCategory | string;
  span_name: string;
  started_at: string;
  ended_at: string;
  latency_ms: number;
  offset_ms: number;
  status: DevStepStatus;
  error_code: string | null;
  attributes: Record<string, unknown> | null;
}

export interface DevBottleneckSummary {
  slowest_span_id: string | null;
  slowest_span_name: string | null;
  slowest_stage_category: DevSpanCategory | string | null;
  slowest_latency_ms: number | null;
  category_totals_ms: Record<string, number>;
}

export interface DevJobDetailResponse {
  job: DevJobHeader;
  step_logs: DevStepLogEntry[];
  spans: DevTelemetrySpan[];
  bottleneck_summary: DevBottleneckSummary;
}

export type DevDateRangePreset = "ALL" | "1H" | "24H" | "7D" | "CUSTOM";

export interface DevJobsFilterState {
  query: string;
  status: "ALL" | DevJobStatus;
  fromDate: string;
  toDate: string;
  preset: DevDateRangePreset;
}

export type DevWaterfallSortMode = "timeline" | "latency_desc";

export interface WaterfallSpanRow {
  span: DevTelemetrySpan;
  offsetPercent: number;
  barWidthPercent: number;
  sharePercent: number;
  isBottleneck: boolean;
  categoryLabel: string;
  formattedLatency: string;
  formattedShare: string;
}

export interface CategoryLatencyRow {
  category: string;
  label: string;
  spanCount: number;
  totalLatencyMs: number;
  sharePercent: number;
  isTopCategory: boolean;
  formattedLatency: string;
  formattedShare: string;
}

export interface WaterfallLayout {
  totalDurationMs: number;
  slowestSpanId: string | null;
  slowestSpanName: string | null;
  slowestStageCategory: string | null;
  slowestLatencyMs: number;
  slowestSharePercent: number;
  rows: WaterfallSpanRow[];
  categoryBreakdown: CategoryLatencyRow[];
}

export interface StructuredStepLogJson {
  job_id: string;
  timestamp: string;
  step_name: string;
  status: DevStepStatus;
  error_code: string | null;
  error_detail: string | null;
  metrics?: Record<string, unknown> | null;
}

export type DevLogsErrorKind =
  | "access_denied"
  | "workspace_auth_required"
  | "not_found"
  | "network_error"
  | "server_error";

export interface DevLogsAdapterError {
  kind: DevLogsErrorKind;
  status: number;
  code: string;
  message: string;
  developerEmail?: string | null;
}

export type DevLogsResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: DevLogsAdapterError };
