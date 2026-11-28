import type {
  DevJobsListQuery,
  DevLogsAdapter,
} from "@/adapters/dev-logs-adapter";
import type {
  DevJobDetailResponse,
  DevJobsListResponse,
  DevLogsAdapterError,
  DevLogsResult,
} from "@/domain/dev-logs-models";

export interface HttpDevLogsAdapterOptions {
  mode: "hosted" | "live";
  fetchImpl?: typeof fetch;
  workspaceId?: string | null;
  accessToken?: string | null;
  hostedBasePath?: string;
  hostedFallbackBasePath?: string;
}

interface ParsedErrorEnvelope {
  code?: string;
  message?: string;
  developer_email?: string | null;
}

function parseErrorEnvelope(rawBody: string): ParsedErrorEnvelope | null {
  const trimmed = rawBody.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      parsed.error &&
      typeof parsed.error === "object" &&
      !Array.isArray(parsed.error)
    ) {
      const errObj = parsed.error as Record<string, unknown>;
      return {
        code: typeof errObj.code === "string" ? errObj.code : undefined,
        message:
          typeof errObj.message === "string" ? errObj.message : undefined,
        developer_email:
          typeof errObj.developer_email === "string"
            ? errObj.developer_email
            : null,
      };
    }
    if (
      parsed.detail &&
      typeof parsed.detail === "object" &&
      !Array.isArray(parsed.detail)
    ) {
      const detailObj = parsed.detail as Record<string, unknown>;
      return {
        code: typeof detailObj.code === "string" ? detailObj.code : undefined,
        message:
          typeof detailObj.message === "string" ? detailObj.message : undefined,
        developer_email:
          typeof detailObj.developer_email === "string"
            ? detailObj.developer_email
            : null,
      };
    }
    return {
      code: typeof parsed.code === "string" ? parsed.code : undefined,
      message:
        typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed.detail === "string"
            ? parsed.detail
            : undefined,
      developer_email:
        typeof parsed.developer_email === "string"
          ? parsed.developer_email
          : null,
    };
  } catch {
    return null;
  }
}

function buildAccessDeniedMessage(code: string, fallbackMessage?: string): string {
  if (fallbackMessage) {
    return fallbackMessage;
  }
  if (code === "DEV_ACCESS_TOKEN_MISSING") {
    return "Cloudflare Access 이메일 인증 토큰이 누락되었습니다. 허용된 개발자 계정으로 Cloudflare Access에 로그인한 뒤 다시 접근하세요.";
  }
  if (code === "DEV_EMAIL_NOT_ALLOWLISTED") {
    return "현재 인증된 이메일은 개발자 운영 콘솔 접근 허용 목록(Allowlist)에 포함되어 있지 않습니다.";
  }
  return "개발자 전용 콘솔 접근 권한이 거부되었습니다. Cloudflare Access 이메일 인증 상태를 확인하세요.";
}

function mapHttpError(status: number, rawBody: string): DevLogsAdapterError {
  const envelope = parseErrorEnvelope(rawBody);
  if (status === 401 || status === 403) {
    const code =
      envelope?.code ??
      (status === 401
        ? "DEV_ACCESS_TOKEN_MISSING"
        : "DEV_EMAIL_NOT_ALLOWLISTED");
    return {
      kind: "access_denied",
      status,
      code,
      message: buildAccessDeniedMessage(code, envelope?.message),
      developerEmail: envelope?.developer_email ?? null,
    };
  }

  if (status === 404) {
    return {
      kind: "not_found",
      status,
      code: envelope?.code ?? "JOB_NOT_FOUND",
      message:
        envelope?.message ?? "요청한 개발자 로그 리소스를 찾을 수 없습니다.",
    };
  }

  return {
    kind: "server_error",
    status,
    code: envelope?.code ?? `HTTP_${status}`,
    message:
      envelope?.message ??
      `개발자 로그 API 요청이 실패했습니다 (HTTP ${status}).`,
  };
}

function buildQueryString(query?: DevJobsListQuery): string {
  if (!query) return "";
  const params = new URLSearchParams();
  if (query.job_id) params.set("job_id", query.job_id);
  if (query.status) params.set("status", query.status);
  if (query.from_ts) params.set("from_ts", query.from_ts);
  if (query.to_ts) params.set("to_ts", query.to_ts);
  if (query.q) params.set("q", query.q);
  if (query.limit && query.limit > 0) params.set("limit", String(query.limit));
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

export class HttpDevLogsAdapter implements DevLogsAdapter {
  public readonly mode: "hosted" | "live";
  private readonly fetchImpl: typeof fetch;
  private readonly hostedBasePath: string;
  private readonly hostedFallbackBasePath: string;
  private cachedWorkspaceId: string | null;
  private cachedAccessToken: string | null;
  private sessionResolved = false;

  constructor(options: HttpDevLogsAdapterOptions) {
    this.mode = options.mode;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.hostedBasePath = (options.hostedBasePath ?? "/bff/v1/dev").replace(
      /\/+$/,
      ""
    );
    this.hostedFallbackBasePath = (
      options.hostedFallbackBasePath ?? "/api/dev"
    ).replace(/\/+$/, "");
    this.cachedWorkspaceId = options.workspaceId ?? null;
    this.cachedAccessToken = options.accessToken ?? null;
    if (this.cachedWorkspaceId && (this.mode === "hosted" || this.cachedAccessToken)) {
      this.sessionResolved = true;
    }
  }

  private async ensureAuthHeaders(): Promise<Record<string, string>> {
    if (!this.sessionResolved) {
      this.sessionResolved = true;
      if (this.mode === "hosted") {
        try {
          const res = await this.fetchImpl("/auth/session", {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            headers: { Accept: "application/json" },
          });
          if (res.ok) {
            const payload = (await res.json()) as {
              authenticated?: boolean;
              session?: { workspace_id?: string | null } | null;
            };
            if (payload.authenticated && payload.session?.workspace_id) {
              this.cachedWorkspaceId = payload.session.workspace_id;
            }
          }
        } catch {
          // Proceed without workspace binding; server-side Cloudflare Access gate enforces auth.
        }
      } else {
        for (const bootstrapPath of [
          "/local-dev/bootstrap",
          "/v1/local-dev/bootstrap",
        ]) {
          try {
            const res = await this.fetchImpl(bootstrapPath, {
              method: "GET",
              cache: "no-store",
              headers: { Accept: "application/json" },
            });
            if (res.ok) {
              const payload = (await res.json()) as {
                workspace_id?: string;
                access_token?: string;
              };
              if (payload.workspace_id) {
                this.cachedWorkspaceId = payload.workspace_id;
              }
              if (payload.access_token) {
                this.cachedAccessToken = payload.access_token;
              }
              break;
            }
          } catch {
            // Try fallback path or proceed with available headers
          }
        }
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.cachedWorkspaceId) {
      headers["X-Workspace-ID"] = this.cachedWorkspaceId;
    }
    if (this.mode === "live" && this.cachedAccessToken) {
      headers.Authorization = `Bearer ${this.cachedAccessToken}`;
    }
    return headers;
  }

  private async fetchJsonWithModeRouting<T>(
    subPath: string
  ): Promise<DevLogsResult<T>> {
    const headers = await this.ensureAuthHeaders();
    const requestInit: RequestInit = {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers,
    };

    const primaryUrl =
      this.mode === "hosted"
        ? `${this.hostedBasePath}${subPath}`
        : `/v1/dev${subPath}`;

    try {
      let res = await this.fetchImpl(primaryUrl, requestInit);
      let rawBody = await res.text();

      if (
        this.mode === "hosted" &&
        res.status === 404 &&
        this.hostedFallbackBasePath &&
        this.hostedFallbackBasePath !== this.hostedBasePath &&
        !parseErrorEnvelope(rawBody)?.code
      ) {
        const fallbackUrl = `${this.hostedFallbackBasePath}${subPath}`;
        res = await this.fetchImpl(fallbackUrl, requestInit);
        rawBody = await res.text();
      }

      if (!res.ok) {
        return {
          ok: false,
          error: mapHttpError(res.status, rawBody),
        };
      }

      const parsed = JSON.parse(rawBody) as T;
      return { ok: true, data: parsed };
    } catch (err) {
      return {
        ok: false,
        error: {
          kind: "network_error",
          status: 0,
          code: "NETWORK_ERROR",
          message:
            err instanceof Error
              ? err.message
              : "개발자 로그 서버와 통신할 수 없습니다.",
        },
      };
    }
  }

  public async listJobs(
    query?: DevJobsListQuery
  ): Promise<DevLogsResult<DevJobsListResponse>> {
    const qs = buildQueryString(query);
    return this.fetchJsonWithModeRouting<DevJobsListResponse>(`/jobs${qs}`);
  }

  public async getJobDetail(
    jobId: string
  ): Promise<DevLogsResult<DevJobDetailResponse>> {
    return this.fetchJsonWithModeRouting<DevJobDetailResponse>(
      `/jobs/${encodeURIComponent(jobId)}`
    );
  }
}
