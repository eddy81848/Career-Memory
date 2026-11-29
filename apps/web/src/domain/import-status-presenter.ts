import type {
  ContractImportState,
  DerivedStageStatus,
  ImportPlanScopeViewModel,
  ImportProgressStageKey,
  ImportProgressStageStatus,
  ImportProgressStageViewModel,
  ImportRunProgressSnapshot,
  ImportRunViewModel,
  PublicRepositoryOption,
  StreamProgressViewModel,
} from "./view-models";

/**
 * Pure presentation helpers for T-205 initial import progress, structured
 * failure reasons, fixed plan scope, and policy/source block classification.
 */

export const DEFAULT_PLAN_BACKFILL_FROM = "2025-09-23";
export const DEFAULT_PLAN_CUTOFF_AT = "2026-10-05";
export const DEFAULT_PLAN_MAX_OBJECTS = 5000;

export interface StructuredFailureReasonInfo {
  code: string;
  label: string;
  description: string;
  isPolicyOrSourceBlock: boolean;
}

export function buildDefaultPlanScope(
  repo?: PublicRepositoryOption | null,
  observedAt?: string | null
): ImportPlanScopeViewModel {
  const cutoffDate =
    observedAt && observedAt.length >= 10
      ? observedAt.slice(0, 10)
      : repo?.lastPushedAt && repo.lastPushedAt.length >= 10
        ? repo.lastPushedAt.slice(0, 10)
        : DEFAULT_PLAN_CUTOFF_AT;

  return {
    backfillFrom: DEFAULT_PLAN_BACKFILL_FROM,
    cutoffAt: cutoffDate,
    windowLabel: "기본 최근 12개월 고정 계획",
    maxObjects: DEFAULT_PLAN_MAX_OBJECTS,
    storageClass: "PUBLIC_CLOUD",
    rawStorageMode: "NONE",
  };
}

export function resolveContractStatus(
  run: ImportRunViewModel
): ContractImportState {
  if (run.contractStatus) {
    return run.contractStatus;
  }
  switch (run.status) {
    case "running":
      return run.readiness.importReadyState === "pending"
        ? "PENDING"
        : "RUNNING";
    case "succeeded":
      return "SUCCESS";
    case "partial":
      return "PARTIAL";
    case "limit_reached":
      return "PARTIAL_WITH_LIMIT";
    case "canceled":
      return "CANCELED";
    case "failed":
    case "permission_revoked":
      return "FAILED";
  }
}

export function describeFailureReason(
  code?: string | null,
  sourceDrift?: boolean
): StructuredFailureReasonInfo | null {
  const normalizedCode = code?.trim() || (sourceDrift ? "PLAN_DRIFT" : "");
  if (!normalizedCode) {
    return null;
  }

  switch (normalizedCode) {
    case "PLAN_DRIFT":
    case "IMPORT_SOURCE_DRIFT":
      return {
        code: normalizedCode,
        label: "계획 변동 (PLAN_DRIFT)",
        description:
          "기본 브랜치·HEAD 변경 또는 2차 PR 열거 변동이 감지되어 고정 계획 스냅샷의 일관성을 유지할 수 없습니다.",
        isPolicyOrSourceBlock: false,
      };
    case "INCOMPLETE_PR_ASSOCIATION":
      return {
        code: normalizedCode,
        label: "PR 연결 미확정 (UNKNOWN PR 연결)",
        description:
          "커밋과 Pull Request 간의 연결 상태가 UNKNOWN으로 남아 있어 완전한 스냅샷으로 승격할 수 없습니다.",
        isPolicyOrSourceBlock: false,
      };
    case "CURSOR_CYCLE_DETECTED":
      return {
        code: normalizedCode,
        label: "페이지 커서 순환 감지 (CURSOR_CYCLE_DETECTED)",
        description:
          "GitHub 페이지네이션 응답에서 중복·순환 커서가 감지되어 안전을 위해 수집을 중단했습니다.",
        isPolicyOrSourceBlock: false,
      };
    case "MALFORMED_OR_PARTIAL_PAGE":
      return {
        code: normalizedCode,
        label: "비정상·불완전 페이지 응답 (MALFORMED_OR_PARTIAL_PAGE)",
        description:
          "공급자 페이지 응답 형식이 손상되었거나 불완전하여 해당 페이지를 커밋하지 않고 중단했습니다.",
        isPolicyOrSourceBlock: false,
      };
    case "RATE_LIMITED":
      return {
        code: normalizedCode,
        label: "GitHub API 호출 한도 초과 (RATE_LIMITED)",
        description:
          "GitHub API 요청 한도에 도달해 수집이 일시 중단되었습니다. 마지막 확정 커밋 페이지까지 안전하게 보존되었습니다.",
        isPolicyOrSourceBlock: false,
      };
    case "TRANSIENT_PROVIDER_ERROR":
      return {
        code: normalizedCode,
        label: "일시적 공급자 오류 (TRANSIENT_PROVIDER_ERROR)",
        description:
          "외부 공급자(GitHub)의 일시적 오류로 중단되었습니다. 안전 체크포인트가 확인된 경우 같은 계획에서 재개할 수 있습니다.",
        isPolicyOrSourceBlock: false,
      };
    case "SYNC_PARTIAL_WITH_LIMIT":
      return {
        code: normalizedCode,
        label: "초기 가져오기 항목 상한 도달 (SYNC_PARTIAL_WITH_LIMIT)",
        description:
          "고정 계획의 최대 항목 한도(max_objects, 기본 5,000건)에 도달하여 남은 범위가 수집되지 않았습니다.",
        isPolicyOrSourceBlock: false,
      };
    case "SOURCE_POLICY_BLOCKED":
    case "POLICY_REVIEW_REQUIRED":
      return {
        code: normalizedCode,
        label: "정책·공개 상태 확인 실패 (POLICY_REVIEW_REQUIRED)",
        description:
          "저장소가 비공개(Public → Private)로 전환되었거나 공개 정책 확인에 실패했습니다. GitHub 원본이 삭제된 것으로 처리하지 않고 차단했습니다.",
        isPolicyOrSourceBlock: true,
      };
    case "SOURCE_PERMISSION_REVOKED":
    case "MOCK_GITHUB_PERMISSION_REVOKED":
      return {
        code: normalizedCode,
        label: "GitHub 수집 권한 회수 (SOURCE_PERMISSION_REVOKED)",
        description:
          "GitHub OAuth App 최소 읽기 연결(read:user) 권한이 회수되어 원문 접근 및 후속 처리를 차단했습니다.",
        isPolicyOrSourceBlock: true,
      };
    default:
      return {
        code: normalizedCode,
        label: `구조화된 실패 사유 (${normalizedCode})`,
        description: `서버가 실패 사유 코드 ${normalizedCode}를 반환했습니다.`,
        isPolicyOrSourceBlock: false,
      };
  }
}

export function isPolicyOrSourceBlockedRun(run: ImportRunViewModel): boolean {
  if (
    run.readiness.processingStatus === "BLOCKED_POLICY" ||
    run.readiness.processingStatus === "BLOCKED_SOURCE"
  ) {
    return true;
  }
  if (run.status === "permission_revoked") {
    return true;
  }
  const code = run.failureReason ?? run.error?.code ?? null;
  return (
    code === "SOURCE_POLICY_BLOCKED" ||
    code === "POLICY_REVIEW_REQUIRED" ||
    code === "SOURCE_PERMISSION_REVOKED" ||
    code === "MOCK_GITHUB_PERMISSION_REVOKED"
  );
}

/**
 * Strips local fixture suffixes like `(합성 예시)` from display names for clean SaaS UI copy.
 */
export function sanitizeUserDisplayName(name: string): string {
  return name.replace(/\s*\(합성[^)]*\)/g, "").trim() || name;
}

/**
 * Strips local fixture prefixes like `합성 예제 공개 저장소: ` and legacy server
 * placeholder descriptions (`Allowlisted public [GitHub] repository (...)`).
 * Returns empty string when there is no meaningful repository description.
 */
export function sanitizeRepoDescription(description: string | null | undefined): string {
  if (!description) {
    return "";
  }
  const trimmed = description.replace(/^합성 예제 공개 저장소:\s*/g, "").trim();
  if (!trimmed) {
    return "";
  }
  if (/^Allowlisted public (?:GitHub )?repository\s*\([^)]*\)\.?$/i.test(trimmed)) {
    return "";
  }
  return trimmed;
}

/**
 * Strips legacy placeholder language strings like `Code` or `Unknown`.
 */
export function sanitizePrimaryLanguage(language: string | null | undefined): string {
  if (!language) {
    return "";
  }
  const trimmed = language.trim();
  if (!trimmed) {
    return "";
  }
  if (/^(code|unknown|n\/a|none)$/i.test(trimmed)) {
    return "";
  }
  return trimmed;
}

/**
 * Formats repository commit/PR counts according to Contract C3 `count_source`.
 * Returns `null` when counts are unknown or unavailable (so the UI hides them).
 */
export function formatRepositoryActivityCounts(
  repo: Pick<
    PublicRepositoryOption,
    | "countSource"
    | "estimatedCommits"
    | "estimatedPullRequests"
    | "estimatedCommitsNullable"
    | "estimatedPullRequestsNullable"
    | "latestImportReady"
  >
): string | null {
  const rawCommits =
    repo.estimatedCommitsNullable !== undefined
      ? repo.estimatedCommitsNullable
      : repo.estimatedCommits;
  const rawPrs =
    repo.estimatedPullRequestsNullable !== undefined
      ? repo.estimatedPullRequestsNullable
      : repo.estimatedPullRequests;

  const commits =
    typeof rawCommits === "number" &&
    Number.isFinite(rawCommits) &&
    rawCommits >= 0
      ? Math.floor(rawCommits)
      : null;
  const prs =
    typeof rawPrs === "number" && Number.isFinite(rawPrs) && rawPrs >= 0
      ? Math.floor(rawPrs)
      : null;

  if (commits === null || prs === null) {
    return null;
  }

  const effectiveSource =
    repo.countSource ??
    (commits > 0 || prs > 0
      ? repo.latestImportReady
        ? "IMPORTED"
        : "GITHUB_ESTIMATE"
      : "UNKNOWN");

  if (effectiveSource === "UNKNOWN") {
    return null;
  }

  const commitsText = commits.toLocaleString("ko-KR");
  const prsText = prs.toLocaleString("ko-KR");

  if (effectiveSource === "IMPORTED") {
    return `불러온 커밋 ${commitsText}개 · PR ${prsText}개`;
  }
  return `최근 12개월 커밋 약 ${commitsText}개 · PR 약 ${prsText}개`;
}

/**
 * Formats an ISO or date timestamp into human-readable Korean relative or
 * local date copy (e.g. `3일 전 업데이트`, `2025년 3월 12일 업데이트`).
 * Never exposes raw ISO-8601 strings; returns `null` when absent or unparseable.
 */
export function formatRelativeUpdatedAt(
  isoOrDate: string | null | undefined,
  nowMs: number = Date.now()
): string | null {
  if (!isoOrDate || !isoOrDate.trim()) {
    return null;
  }
  const parsedMs = Date.parse(isoOrDate.trim());
  if (!Number.isFinite(parsedMs)) {
    return null;
  }

  const diffMs = nowMs - parsedMs;
  if (diffMs < -5 * 60_000) {
    const formatted = new Intl.DateTimeFormat("ko-KR", {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(new Date(parsedMs));
    return `${formatted} 업데이트`;
  }

  if (diffMs < 60_000) {
    return "방금 업데이트";
  }

  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) {
    return `${minutes}분 전 업데이트`;
  }

  const hours = Math.floor(diffMs / 3_600_000);
  if (hours < 24) {
    return `${hours}시간 전 업데이트`;
  }

  const days = Math.floor(diffMs / 86_400_000);
  if (days < 30) {
    return `${days}일 전 업데이트`;
  }

  const months = Math.floor(days / 30);
  if (months < 12) {
    return `${months}개월 전 업데이트`;
  }

  const formatted = new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date(parsedMs));
  return `${formatted} 업데이트`;
}

export interface FormattedElapsedTime {
  clock: string;
  label: string;
  seconds: number;
}

function formatKoreanDuration(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}초`;
  }
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return secs > 0 ? `${mins}분 ${secs}초` : `${mins}분`;
}

export function formatElapsedTime(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
  nowMs: number,
  isRunning: boolean
): FormattedElapsedTime {
  const parsedStart = startedAt ? Date.parse(startedAt) : NaN;
  const startMs = Number.isFinite(parsedStart) ? parsedStart : nowMs;
  const parsedEnd = !isRunning && endedAt ? Date.parse(endedAt) : NaN;
  const endMs = !isRunning && Number.isFinite(parsedEnd) ? parsedEnd : nowMs;
  const seconds = Math.max(0, Math.floor((endMs - startMs) / 1000));

  const mins = String(Math.floor(seconds / 60)).padStart(2, "0");
  const secs = String(seconds % 60).padStart(2, "0");
  const clock = `${mins}:${secs}`;
  const korean = formatKoreanDuration(seconds);

  return {
    clock,
    label: isRunning ? `${clock} (${korean} 경과)` : `${clock} (총 ${korean} 소요)`,
    seconds,
  };
}

export interface ComputedImportProgress {
  overallPercent: number;
  stages: ImportProgressStageViewModel[];
  currentStageLabel: string;
  source: "server" | "deterministic";
}

const DEFAULT_STAGE_META: Array<{
  key: ImportProgressStageKey;
  label: string;
  weight: number;
}> = [
  { key: "repository_check", label: "저장소 확인", weight: 10 },
  { key: "commits_collection", label: "커밋 내역 수집", weight: 30 },
  { key: "pull_requests_analysis", label: "Pull Request 분석", weight: 25 },
  { key: "event_normalization", label: "경력 이벤트 구성", weight: 20 },
  { key: "search_indexing", label: "검색 색인 준비", weight: 15 },
];

function getStageStatusText(status: ImportProgressStageStatus): string {
  switch (status) {
    case "completed":
      return "완료";
    case "active":
      return "진행 중";
    case "failed":
      return "중단됨";
    case "blocked":
      return "확인 필요";
    case "pending":
      return "대기 중";
  }
}

function mapDerivedStatusToProgress(
  status: DerivedStageStatus | undefined,
  processingStatus: string | undefined
): { status: ImportProgressStageStatus; percent: number } {
  if (
    processingStatus === "BLOCKED_POLICY" ||
    processingStatus === "BLOCKED_SOURCE"
  ) {
    return { status: "blocked", percent: 0 };
  }
  switch (status) {
    case "ready":
      return { status: "completed", percent: 100 };
    case "in_progress":
      return { status: "active", percent: 55 };
    case "failed":
      return { status: "failed", percent: 0 };
    case "skipped":
      return { status: "blocked", percent: 0 };
    case "pending":
    case "not_started":
    default:
      return { status: "pending", percent: 0 };
  }
}

function findStream(
  streams: StreamProgressViewModel[] | undefined,
  candidates: string[]
): StreamProgressViewModel | undefined {
  if (!streams || streams.length === 0) return undefined;
  return streams.find((s) =>
    candidates.some((c) => s.type.toUpperCase().includes(c))
  );
}

function normalizeServerStageKey(rawKey: string): ImportProgressStageKey | null {
  const normalized = rawKey.trim().toLowerCase();
  if (normalized.includes("repo") || normalized.includes("plan") || normalized.includes("check")) {
    return "repository_check";
  }
  if (normalized.includes("commit")) {
    return "commits_collection";
  }
  if (normalized.includes("pr") || normalized.includes("pull")) {
    return "pull_requests_analysis";
  }
  if (normalized.includes("event") || normalized.includes("norm")) {
    return "event_normalization";
  }
  if (normalized.includes("index") || normalized.includes("search") || normalized.includes("timeline")) {
    return "search_indexing";
  }
  return null;
}

/**
 * Computes overall and per-stage progress (%).
 * Prefers server-reported `GET /v1/sync-runs/{id}/progress` snapshots when
 * available, and seamlessly falls back to deterministic calculation from
 * streams, contract status, readiness, and derived stages.
 */
export function computeImportProgress(
  run: ImportRunViewModel,
  serverProgress?: ImportRunProgressSnapshot | null
): ComputedImportProgress {
  const effectiveServer = serverProgress ?? run.progress ?? null;
  if (
    effectiveServer &&
    typeof effectiveServer.overallPercent === "number" &&
    Number.isFinite(effectiveServer.overallPercent)
  ) {
    const serverStageMap = new Map<
      ImportProgressStageKey,
      {
        label?: string;
        status?: ImportProgressStageStatus;
        percent: number;
        detail?: string;
      }
    >();
    if (Array.isArray(effectiveServer.stages)) {
      for (const stage of effectiveServer.stages) {
        const mappedKey = normalizeServerStageKey(stage.key);
        if (mappedKey) {
          serverStageMap.set(mappedKey, stage);
        }
      }
    }

    const stages: ImportProgressStageViewModel[] = DEFAULT_STAGE_META.map(
      (meta) => {
        const srv = serverStageMap.get(meta.key);
        const percent = srv
          ? Math.max(0, Math.min(100, Math.round(srv.percent)))
          : 0;
        const status: ImportProgressStageStatus =
          srv?.status ??
          (percent >= 100
            ? "completed"
            : percent > 0
              ? "active"
              : "pending");
        return {
          key: meta.key,
          label: srv?.label || meta.label,
          status,
          percent,
          statusLabel: getStageStatusText(status),
          detail: srv?.detail ?? "",
        };
      }
    );

    const activeStage =
      stages.find((s) => s.status === "active") ??
      stages.find((s) => s.status === "failed" || s.status === "blocked") ??
      stages[stages.length - 1];

    return {
      overallPercent: Math.max(
        0,
        Math.min(100, Math.round(effectiveServer.overallPercent))
      ),
      stages,
      currentStageLabel: activeStage?.label ?? "진행 중",
      source: "server",
    };
  }

  const contractStatus = resolveContractStatus(run);
  const eventStageRaw = run.readiness.derivedStages.find(
    (s) => s.key === "event_normalization"
  );
  const indexStageRaw = run.readiness.derivedStages.find(
    (s) => s.key === "timeline_indexing"
  );
  const commitStream = findStream(run.streams, ["COMMIT"]);
  const prStream = findStream(run.streams, ["PR", "PULL"]);
  const policyBlocked = isPolicyOrSourceBlockedRun(run);

  let repoCheck: Omit<ImportProgressStageViewModel, "key" | "label" | "statusLabel">;
  let commits: Omit<ImportProgressStageViewModel, "key" | "label" | "statusLabel">;
  let prs: Omit<ImportProgressStageViewModel, "key" | "label" | "statusLabel">;
  let events: Omit<ImportProgressStageViewModel, "key" | "label" | "statusLabel">;
  let indexing: Omit<ImportProgressStageViewModel, "key" | "label" | "statusLabel">;

  if (contractStatus === "PENDING") {
    repoCheck = {
      status: "active",
      percent: 45,
      detail: "저장소 공개 상태와 분석 대상을 확인하고 있습니다.",
    };
    commits = { status: "pending", percent: 0, detail: "저장소 확인 후 시작됩니다." };
    prs = { status: "pending", percent: 0, detail: "커밋 수집 후 분석됩니다." };
    events = { status: "pending", percent: 0, detail: "활동 내역 수집 후 정리됩니다." };
    indexing = { status: "pending", percent: 0, detail: "경력 이벤트 정리 후 준비됩니다." };
  } else if (contractStatus === "RUNNING") {
    repoCheck = {
      status: "completed",
      percent: 100,
      detail: `${run.repositoryFullName} 확인 완료`,
    };

    const commitPct = run.readiness.importReady
      ? 100
      : commitStream?.status === "SUCCESS" || commitStream?.status === "COMPLETE"
        ? 100
        : commitStream?.lastCommittedPage !== undefined
          ? Math.min(92, Math.max(20, commitStream.lastCommittedPage * 15))
          : 60;
    commits = {
      status: commitPct >= 100 ? "completed" : "active",
      percent: commitPct,
      detail:
        commitPct >= 100
          ? "최근 12개월 커밋 내역 수집 완료"
          : commitStream?.lastCommittedPage
            ? `${commitStream.lastCommittedPage}페이지까지 안전하게 수집했습니다.`
            : "최근 12개월 커밋 내역을 수집하고 있습니다.",
    };

    const prPct = run.readiness.importReady
      ? 100
      : prStream?.status === "SUCCESS" || prStream?.status === "COMPLETE"
        ? 100
        : prStream?.lastCommittedPage !== undefined
          ? Math.min(92, Math.max(18, prStream.lastCommittedPage * 18))
          : commitPct >= 100
            ? 50
            : 25;
    prs = {
      status: prPct >= 100 ? "completed" : "active",
      percent: prPct,
      detail:
        prPct >= 100
          ? "Pull Request 활동 분석 완료"
          : prStream?.lastCommittedPage
            ? `${prStream.lastCommittedPage}페이지까지 Pull Request를 분석했습니다.`
            : "Pull Request와 커밋 연관 관계를 분석하고 있습니다.",
    };

    const evMapped = mapDerivedStatusToProgress(
      eventStageRaw?.status,
      run.readiness.processingStatus
    );
    events = {
      status:
        evMapped.status === "pending" && run.readiness.importReady
          ? "active"
          : evMapped.status,
      percent:
        evMapped.status === "pending" && run.readiness.importReady
          ? 35
          : evMapped.percent,
      detail:
        eventStageRaw?.detail ||
        (run.readiness.importReady
          ? "수집된 활동을 경력 이벤트 후보로 정리하고 있습니다."
          : "활동 내역 수집이 끝나면 자동으로 시작됩니다."),
    };

    const idxMapped = mapDerivedStatusToProgress(
      indexStageRaw?.status,
      run.readiness.processingStatus
    );
    indexing = {
      status: idxMapped.status,
      percent: idxMapped.percent,
      detail:
        indexStageRaw?.detail ||
        "경력 이벤트 구성이 끝나면 검색 색인을 준비합니다.",
    };
  } else if (contractStatus === "SUCCESS") {
    repoCheck = {
      status: policyBlocked ? "blocked" : "completed",
      percent: 100,
      detail: policyBlocked
        ? "이후 공개 상태 또는 권한 변경이 감지되어 확인이 필요합니다."
        : `${run.repositoryFullName} 확인 완료`,
    };
    commits = {
      status: "completed",
      percent: 100,
      detail: run.summary
        ? `커밋 ${run.summary.commitsCaptured}건 수집 완료`
        : "커밋 내역 수집 완료",
    };
    prs = {
      status: "completed",
      percent: 100,
      detail: run.summary
        ? `Pull Request ${run.summary.pullRequestsCaptured}건 분석 완료`
        : "Pull Request 분석 완료",
    };

    const evMapped = mapDerivedStatusToProgress(
      eventStageRaw?.status ?? (run.readiness.derivedAllReady ? "ready" : "pending"),
      run.readiness.processingStatus
    );
    events = {
      status: evMapped.status,
      percent: evMapped.percent,
      detail:
        eventStageRaw?.detail ||
        (evMapped.status === "completed"
          ? "경력 이벤트 후보 정리가 완료되었습니다."
          : evMapped.status === "blocked"
            ? "정책 또는 권한 확인 후 이어서 처리할 수 있습니다."
            : "경력 이벤트 정리가 아직 완료되지 않았습니다."),
    };

    const idxMapped = mapDerivedStatusToProgress(
      indexStageRaw?.status ?? (run.readiness.derivedAllReady ? "ready" : "pending"),
      run.readiness.processingStatus
    );
    indexing = {
      status: idxMapped.status,
      percent: idxMapped.percent,
      detail:
        indexStageRaw?.detail ||
        (idxMapped.status === "completed"
          ? "검색 및 타임라인 조회가 준비되었습니다."
          : idxMapped.status === "blocked"
            ? "접근 제한으로 검색 색인 반영이 보류되었습니다."
            : "검색 색인 준비가 아직 완료되지 않았습니다."),
    };
  } else if (
    contractStatus === "PARTIAL" ||
    contractStatus === "PARTIAL_WITH_LIMIT"
  ) {
    repoCheck = {
      status: policyBlocked ? "blocked" : "completed",
      percent: 100,
      detail: `${run.repositoryFullName} 확인 완료`,
    };
    const commitPct = run.partialDetail
      ? Math.round(
          (run.partialDetail.importedCommits /
            Math.max(
              1,
              run.partialDetail.importedCommits + run.partialDetail.skippedCommits
            )) *
            100
        )
      : run.limitDetail
        ? Math.min(
            99,
            Math.round(
              (run.limitDetail.capturedCount /
                Math.max(1, run.limitDetail.capCount)) *
                100
            )
          )
        : commitStream?.lastCommittedPage
          ? Math.min(90, commitStream.lastCommittedPage * 15)
          : 65;

    const prPct = run.partialDetail
      ? Math.round(
          (run.partialDetail.importedPullRequests /
            Math.max(
              1,
              run.partialDetail.importedPullRequests +
                run.partialDetail.skippedPullRequests
            )) *
            100
        )
      : prStream?.lastCommittedPage
        ? Math.min(90, prStream.lastCommittedPage * 15)
        : 40;

    commits = {
      status: commitPct >= 100 ? "completed" : "failed",
      percent: Math.max(0, Math.min(100, commitPct)),
      detail: run.partialDetail
        ? `커밋 ${run.partialDetail.importedCommits}건 수집, ${run.partialDetail.skippedCommits}건 미수집`
        : "일부 커밋만 수집된 상태에서 중단되었습니다.",
    };
    prs = {
      status: prPct >= 100 ? "completed" : "failed",
      percent: Math.max(0, Math.min(100, prPct)),
      detail: run.partialDetail
        ? `Pull Request ${run.partialDetail.importedPullRequests}건 분석, ${run.partialDetail.skippedPullRequests}건 미완료`
        : "Pull Request 분석이 완료되지 못했습니다.",
    };
    events = {
      status: "blocked",
      percent: 0,
      detail: "전체 활동 내역이 모두 수집되어야 경력 이벤트로 정리됩니다.",
    };
    indexing = {
      status: "pending",
      percent: 0,
      detail: "이전 단계가 완료되지 않아 대기 중입니다.",
    };
  } else {
    // FAILED, CANCELED, permission_revoked
    repoCheck = {
      status: run.status === "permission_revoked" || policyBlocked ? "blocked" : "completed",
      percent: run.status === "permission_revoked" ? 50 : 100,
      detail:
        run.status === "permission_revoked"
          ? "GitHub 연결 권한이 회수되어 중단되었습니다."
          : `${run.repositoryFullName} 확인 완료`,
    };
    commits = {
      status: run.status === "canceled" ? "blocked" : "failed",
      percent: commitStream?.lastCommittedPage
        ? Math.min(80, commitStream.lastCommittedPage * 12)
        : 20,
      detail:
        run.status === "canceled"
          ? "요청이 취소되어 수집이 중단되었습니다."
          : "오류로 인해 커밋 수집이 중단되었습니다.",
    };
    prs = { status: "pending", percent: 0, detail: "실행되지 않았습니다." };
    events = { status: "pending", percent: 0, detail: "실행되지 않았습니다." };
    indexing = { status: "pending", percent: 0, detail: "실행되지 않았습니다." };
  }

  const rawStages = [repoCheck, commits, prs, events, indexing];
  const stages: ImportProgressStageViewModel[] = DEFAULT_STAGE_META.map(
    (meta, idx) => ({
      key: meta.key,
      label: meta.label,
      status: rawStages[idx].status,
      percent: rawStages[idx].percent,
      statusLabel: getStageStatusText(rawStages[idx].status),
      detail: rawStages[idx].detail,
    })
  );

  const weighted = DEFAULT_STAGE_META.reduce(
    (acc, meta, idx) => acc + (rawStages[idx].percent * meta.weight) / 100,
    0
  );
  const overallPercent =
    contractStatus === "RUNNING"
      ? Math.max(5, Math.min(99, Math.round(weighted)))
      : Math.max(0, Math.min(100, Math.round(weighted)));

  const currentStage =
    stages.find((s) => s.status === "active") ??
    stages.find((s) => s.status === "failed" || s.status === "blocked") ??
    stages[stages.length - 1];

  return {
    overallPercent,
    stages,
    currentStageLabel: currentStage.label,
    source: "deterministic",
  };
}
