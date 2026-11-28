import type {
  DevJobDetailResponse,
  DevJobsListResponse,
  DevJobStatus,
  DevLogsResult,
} from "@/domain/dev-logs-models";

export type DevLogsAdapterMode = "mock" | "hosted" | "live";

export interface DevJobsListQuery {
  job_id?: string;
  status?: DevJobStatus;
  from_ts?: string;
  to_ts?: string;
  q?: string;
  limit?: number;
}

export interface DevLogsAdapter {
  readonly mode: DevLogsAdapterMode;
  listJobs(
    query?: DevJobsListQuery
  ): Promise<DevLogsResult<DevJobsListResponse>>;
  getJobDetail(jobId: string): Promise<DevLogsResult<DevJobDetailResponse>>;
}
