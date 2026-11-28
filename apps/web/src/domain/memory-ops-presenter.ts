import type { BadgeTone, ProgressTone } from "@/components/ui";
import type {
  CircuitBreakerState,
  DeletionComponent,
  DeletionComponentStatus,
  DeletionImpactCounts,
  DeletionJobStatusResponse,
  DeletionUserVisibleState,
  MemoryOpsScenarioId,
  QuotaAdmissionState,
  QuotaMeterItem,
  QuotaMeterStatus,
  QuotaMetricKind,
  QuotaPauseState,
  QuotaStatusResponse,
  SearchEntityType,
  SearchHit,
  SearchQueryInput,
  WorkspaceSourceResourceSummary,
} from "./memory-ops-models";

/**
 * Pure presentation & invariant helpers for Workspace Memory Search (OD-008),
 * Source Deletion Preview/Confirm & Receipts (OD-003), and Quota/Pause UI (T-503 / INF-06).
 */

export interface BadgeDescriptor {
  label: string;
  tone: BadgeTone;
  badgeClass:
    | "badge--neutral"
    | "badge--info"
    | "badge--success"
    | "badge--warning"
    | "badge--danger";
}

export const PROHIBITED_PROJECT_SCOPE_KEYS = new Set([
  "project_id",
  "projectid",
  "project_ids",
  "projectids",
]);

export const SEARCH_ENTITY_TYPE_ORDER: readonly SearchEntityType[] = [
  "WORK_EVENT",
  "FACT",
  "CLAIM",
];

export const DELETION_COMPONENT_ORDER: readonly DeletionComponent[] = [
  "JOBS_AND_OUTBOX",
  "EXPORTS",
  "FTS_INDEX",
  "EPHEMERAL_CACHE",
  "AUTHORITATIVE_DOMAIN",
];

export interface MemoryOpsScenarioDescriptor {
  id: MemoryOpsScenarioId;
  label: string;
  shortDescription: string;
}

export const MEMORY_OPS_SCENARIOS: readonly MemoryOpsScenarioDescriptor[] = [
  {
    id: "default_active",
    label: "1. 기본 정상 운영",
    shortDescription:
      "저장소별 경력 기록 검색, 삭제 영향 미리보기, 정상 이용 한도 상태를 확인합니다.",
  },
  {
    id: "index_lag_filtered",
    label: "2. 만료·제외 항목 자동 필터링",
    shortDescription:
      "검색 색인 반영 전 제외되었거나 오래된 기록을 자동으로 걸러내고 최신 기록만 보여줍니다.",
  },
  {
    id: "cursor_version_drift",
    label: "3. 검색 목록 버전 갱신 복구",
    shortDescription:
      "다음 페이지 조회 시 검색 인덱스가 변경되었을 때 '처음부터 다시 검색'으로 안전하게 복구합니다.",
  },
  {
    id: "quota_warning_80",
    label: "4. 이용 한도 80% 임박 안내",
    shortDescription:
      "사용량 80% 도달 시 한도 임박 배너와 무료 대안 안내를 표시하며 모든 기능을 계속 이용할 수 있습니다.",
  },
  {
    id: "quota_cutoff_95_paused",
    label: "5. 이용 한도 95% 도달 · 일시 제한 (삭제 유지)",
    shortDescription:
      "고비용 작업은 일시 제한되지만 유료 자동 전환은 없으며, 저장소 삭제와 계정 연결 해제는 유지됩니다.",
  },
  {
    id: "deletion_scope_changed_409",
    label: "6. 삭제 대상 변경 감지 및 재조회",
    shortDescription:
      "미리보기 이후 저장소 기록이 변경되면 삭제를 안전하게 중단하고 영향 범위를 다시 조회합니다.",
  },
  {
    id: "deletion_partial_pending",
    label: "7. 저장소 삭제 진행 중 (일부 단계 재시도)",
    shortDescription:
      "5단계 삭제 중 일부 단계가 재시도 대기 중인 진행률과 접근 차단 상태를 확인합니다.",
  },
  {
    id: "deletion_completed",
    label: "8. 저장소 영구 삭제 완료 (100%)",
    shortDescription:
      "모든 단계 정리가 완료된 삭제 영수증을 확인하며, 다른 독립 저장소는 영향 없이 유지됩니다.",
  },
];

export function formatScenarioNotice(
  scenarioId: MemoryOpsScenarioId,
  rawNotice: string | null
): string | null {
  if (!rawNotice) return null;
  switch (scenarioId) {
    case "index_lag_filtered":
      return "최신 기록 검증이 적용되어 제외되었거나 오래된 후보 2건을 걸러내고 최신 경력 기록 3건만 표시했습니다.";
    case "cursor_version_drift":
      return "검색 목록 버전 갱신 시뮬레이션: 첫 페이지 조회 후 '다음 결과 더 보기'를 누르면 목록 갱신 안내가 표시되며, '처음부터 다시 검색'으로 안전하게 복구할 수 있습니다.";
    case "deletion_scope_changed_409":
      return "삭제 대상 변경 감지 시뮬레이션: 첫 번째 삭제 확정 시 변경 사항이 감지되어 삭제가 중단됩니다. '영향 범위 다시 조회' 후 확정하면 삭제가 정상 접수됩니다.";
    default:
      return rawNotice
        .replace(/\b(?:M5|OD-\d+|T-\d+[A-Z]?|INF-\d+)\b/g, "")
        .replace(/\(\s*\)/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();
  }
}

export function formatFreeAlternativeText(raw: string): string {
  return raw
    .replace(/\((?:OD-\d+|T-\d+[A-Z]?|INF-\d+)\)/g, "")
    .replace(/\b(?:OD-\d+|T-\d+[A-Z]?|INF-\d+)\b/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// =============================================================================
// OD-008 Zero-project_id Search Query Builder & Scope Resolution
// =============================================================================

export function assertNoProjectIdInRecord(
  record: Record<string, unknown> | null | undefined
): void {
  if (!record) return;
  for (const [key, value] of Object.entries(record)) {
    if (PROHIBITED_PROJECT_SCOPE_KEYS.has(key.trim().toLowerCase())) {
      throw new Error(
        `OD-008 violation: prohibited scope parameter "${key}" cannot be sent by client.`
      );
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      assertNoProjectIdInRecord(value as Record<string, unknown>);
    }
  }
}

export function buildSafeSearchQueryParams(
  input: SearchQueryInput & Record<string, unknown>
): URLSearchParams {
  assertNoProjectIdInRecord(input);
  const trimmedQ = input.q.trim();
  if (!trimmedQ) {
    throw new Error("검색어는 비어 있을 수 없습니다.");
  }

  const params = new URLSearchParams();
  params.set("q", trimmedQ);

  if (input.source_resource_id && input.source_resource_id.trim()) {
    params.set("source_resource_id", input.source_resource_id.trim());
  }

  if (Array.isArray(input.entity_types) && input.entity_types.length > 0) {
    const seen = new Set<SearchEntityType>();
    for (const et of input.entity_types) {
      if (!seen.has(et)) {
        seen.add(et);
        params.append("entity_types", et);
      }
    }
  }

  const limit = input.limit ?? 20;
  const clampedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  params.set("limit", String(clampedLimit));

  if (input.cursor && input.cursor.trim()) {
    params.set("cursor", input.cursor.trim());
  }

  return params;
}

export interface SearchScopeResolution {
  autoSelectedSingleRepo: boolean;
  defaultSourceResourceId: string | null;
  activeRepositories: WorkspaceSourceResourceSummary[];
}

export function resolveDefaultSearchScope(
  repositories: WorkspaceSourceResourceSummary[]
): SearchScopeResolution {
  const activeRepositories = repositories.filter(
    (repo) => !repo.fence_active && !repo.deleted
  );
  if (activeRepositories.length === 1) {
    return {
      autoSelectedSingleRepo: true,
      defaultSourceResourceId: activeRepositories[0].source_resource_id,
      activeRepositories,
    };
  }
  return {
    autoSelectedSingleRepo: false,
    defaultSourceResourceId: null,
    activeRepositories,
  };
}

export function formatSearchEntityLabel(entityType: SearchEntityType): string {
  switch (entityType) {
    case "WORK_EVENT":
      return "경력 이벤트";
    case "FACT":
      return "핵심 사실";
    case "CLAIM":
      return "성과 문장";
  }
}

export function formatSearchEntityBadge(
  entityType: SearchEntityType
): BadgeDescriptor {
  switch (entityType) {
    case "WORK_EVENT":
      return {
        label: "경력 이벤트",
        tone: "info",
        badgeClass: "badge--info",
      };
    case "FACT":
      return {
        label: "핵심 사실",
        tone: "neutral",
        badgeClass: "badge--neutral",
      };
    case "CLAIM":
      return {
        label: "성과 문장",
        tone: "success",
        badgeClass: "badge--success",
      };
  }
}

export function buildSearchHitDrilldownHref(hit: SearchHit): {
  href: string;
  label: string;
} {
  if (hit.entity_type === "WORK_EVENT") {
    return {
      href: `/event-review?event_id=${encodeURIComponent(hit.entity_id)}`,
      label: "이벤트 검토로 이동",
    };
  }
  if (hit.entity_type === "FACT") {
    return {
      href: `/claim-review?fact_id=${encodeURIComponent(hit.entity_id)}`,
      label: "성과 문장 검토에서 확인",
    };
  }
  return {
    href: `/claim-review?claim_id=${encodeURIComponent(hit.entity_id)}`,
    label: "성과 문장 검토로 이동",
  };
}

export function formatSearchScore(score: number): string {
  if (!Number.isFinite(score)) return "0.00";
  return score.toFixed(2);
}

// =============================================================================
// OD-003 Source Deletion Impact & Component Receipt Presenters
// =============================================================================

export interface DeletionImpactRow {
  key: keyof DeletionImpactCounts;
  label: string;
  count: number;
  highRisk: boolean;
  description: string;
}

export function buildDeletionImpactRows(
  counts: DeletionImpactCounts
): DeletionImpactRow[] {
  return [
    {
      key: "claims_approved",
      label: "승인된 성과 문장",
      count: counts.claims_approved,
      highRisk: true,
      description: "최종 승인한 성과 문장이 영구 삭제됩니다.",
    },
    {
      key: "claims_edited",
      label: "직접 수정한 성과 문장",
      count: counts.claims_edited,
      highRisk: true,
      description: "직접 문구를 편집한 성과 문장이 영구 삭제됩니다.",
    },
    {
      key: "claims_draft",
      label: "초안 성과 문장",
      count: counts.claims_draft,
      highRisk: false,
      description: "검토 대기 중이거나 초안 상태인 성과 문장이 삭제됩니다.",
    },
    {
      key: "claims_historical_versions",
      label: "성과 문장 이전 버전 이력",
      count: counts.claims_historical_versions,
      highRisk: true,
      description: "수정 이전의 과거 성과 문장 버전 이력이 모두 파기됩니다.",
    },
    {
      key: "server_exports",
      label: "서버 저장 내보내기 파일",
      count: counts.server_exports,
      highRisk: true,
      description: "서버에 보관된 내보내기 문서와 기록이 즉시 삭제됩니다.",
    },
    {
      key: "work_events",
      label: "경력 이벤트",
      count: counts.work_events,
      highRisk: false,
      description: "추출·병합·분할된 모든 경력 이벤트가 삭제됩니다.",
    },
    {
      key: "facts",
      label: "핵심 사실",
      count: counts.facts,
      highRisk: false,
      description: "추출되거나 직접 확인한 핵심 사실 기록이 삭제됩니다.",
    },
    {
      key: "contributions",
      label: "역할 및 기여 기록",
      count: counts.contributions,
      highRisk: false,
      description: "저장소 활동에서 도출된 역할과 기여도 기록이 삭제됩니다.",
    },
    {
      key: "search_index_entries",
      label: "검색 인덱스 항목",
      count: counts.search_index_entries,
      highRisk: false,
      description: "검색에 사용되던 비원문 인덱스 항목이 제거됩니다.",
    },
    {
      key: "ephemeral_cache_entries",
      label: "임시 조회 캐시",
      count: counts.ephemeral_cache_entries,
      highRisk: false,
      description: "빠른 조회를 위해 보관하던 임시 캐시가 즉시 비워집니다.",
    },
  ];
}

export function sumDeletionImpactCounts(counts: DeletionImpactCounts): number {
  return (
    counts.work_events +
    counts.facts +
    counts.contributions +
    counts.claims_draft +
    counts.claims_edited +
    counts.claims_approved +
    counts.claims_historical_versions +
    counts.search_index_entries +
    counts.ephemeral_cache_entries +
    counts.server_exports
  );
}

export function formatDeletionUserVisibleStateBadge(
  state: DeletionUserVisibleState,
  internalStatus?: DeletionJobStatusResponse["status"]
): BadgeDescriptor {
  if (state === "DELETED") {
    return {
      label: "영구 삭제 완료",
      tone: "success",
      badgeClass: "badge--success",
    };
  }
  if (state === "DELETION_FAILED") {
    return {
      label: "삭제 지연 · 재시도 필요",
      tone: "danger",
      badgeClass: "badge--danger",
    };
  }
  if (internalStatus === "PARTIAL") {
    return {
      label: "삭제 진행 중 (일부 재시도)",
      tone: "warning",
      badgeClass: "badge--warning",
    };
  }
  return {
    label: "삭제 진행 중",
    tone: "warning",
    badgeClass: "badge--warning",
  };
}

export function formatDeletionComponentLabel(
  component: DeletionComponent
): string {
  switch (component) {
    case "JOBS_AND_OUTBOX":
      return "대기 중인 동기화 작업 취소";
    case "EXPORTS":
      return "서버 저장 내보내기 파일 삭제";
    case "FTS_INDEX":
      return "검색 인덱스 기록 제거";
    case "EPHEMERAL_CACHE":
      return "임시 조회 캐시 비우기";
    case "AUTHORITATIVE_DOMAIN":
      return "저장된 경력 기록 영구 파기";
  }
}

export function formatDeletionComponentStatusBadge(
  status: DeletionComponentStatus
): BadgeDescriptor {
  switch (status) {
    case "SUCCEEDED":
      return {
        label: "완료",
        tone: "success",
        badgeClass: "badge--success",
      };
    case "FAILED":
      return {
        label: "재시도 대기",
        tone: "danger",
        badgeClass: "badge--danger",
      };
    case "RUNNING":
      return {
        label: "정리 중",
        tone: "info",
        badgeClass: "badge--info",
      };
    case "PENDING":
      return {
        label: "대기 중",
        tone: "warning",
        badgeClass: "badge--warning",
      };
  }
}

export interface DeletionReceiptSummary {
  totalComponents: number;
  succeededCount: number;
  failedCount: number;
  pendingOrRunningCount: number;
  totalPurgedCount: number;
  progressPercent: number;
  incompleteComponents: DeletionComponent[];
  isPartialPending: boolean;
  isFullyDeleted: boolean;
}

export function summarizeDeletionReceipt(
  job: DeletionJobStatusResponse
): DeletionReceiptSummary {
  let succeededCount = 0;
  let failedCount = 0;
  let pendingOrRunningCount = 0;
  let totalPurgedCount = 0;
  const incompleteComponents: DeletionComponent[] = [];

  for (const item of job.components) {
    totalPurgedCount += item.purged_count;
    if (item.status === "SUCCEEDED") {
      succeededCount += 1;
    } else if (item.status === "FAILED") {
      failedCount += 1;
      incompleteComponents.push(item.component);
    } else {
      pendingOrRunningCount += 1;
      incompleteComponents.push(item.component);
    }
  }

  const totalComponents = job.components.length;
  const progressPercent =
    totalComponents > 0
      ? Math.round((succeededCount / totalComponents) * 100)
      : 0;

  return {
    totalComponents,
    succeededCount,
    failedCount,
    pendingOrRunningCount,
    totalPurgedCount,
    progressPercent,
    incompleteComponents,
    isPartialPending:
      job.user_visible_state === "DELETION_PENDING" &&
      (job.status === "PARTIAL" || failedCount > 0 || pendingOrRunningCount > 0),
    isFullyDeleted:
      job.user_visible_state === "DELETED" && job.status === "SUCCEEDED",
  };
}

// =============================================================================
// T-503 / INF-06 Quota, Budget & Pause Status Presenters
// =============================================================================

export function formatQuotaAdmissionBadge(
  state: QuotaAdmissionState
): BadgeDescriptor {
  switch (state) {
    case "ALLOWED":
      return {
        label: "정상 이용 가능",
        tone: "success",
        badgeClass: "badge--success",
      };
    case "WARNING_80_PERCENT":
      return {
        label: "한도 임박",
        tone: "warning",
        badgeClass: "badge--warning",
      };
    case "CUTOFF_95_PERCENT":
      return {
        label: "일시 제한됨",
        tone: "danger",
        badgeClass: "badge--danger",
      };
    case "PAUSED":
      return {
        label: "일시 제한됨",
        tone: "danger",
        badgeClass: "badge--danger",
      };
  }
}

export function formatQuotaPauseBadge(state: QuotaPauseState): BadgeDescriptor {
  switch (state) {
    case "ACTIVE":
      return {
        label: "정상 운영 중",
        tone: "success",
        badgeClass: "badge--success",
      };
    case "PAUSED_QUOTA":
      return {
        label: "한도 도달로 일시 중단",
        tone: "danger",
        badgeClass: "badge--danger",
      };
    case "PAUSED_CIRCUIT_BREAKER":
      return {
        label: "시스템 보호로 일시 중단",
        tone: "danger",
        badgeClass: "badge--danger",
      };
    case "PAUSED_OPERATOR":
      return {
        label: "점검으로 일시 중단",
        tone: "warning",
        badgeClass: "badge--warning",
      };
  }
}

export function formatCircuitBreakerBadge(
  state: CircuitBreakerState
): BadgeDescriptor {
  switch (state) {
    case "CLOSED":
      return {
        label: "연동 정상",
        tone: "success",
        badgeClass: "badge--success",
      };
    case "HALF_OPEN":
      return {
        label: "연동 점검 중",
        tone: "warning",
        badgeClass: "badge--warning",
      };
    case "OPEN":
      return {
        label: "일시 제한됨",
        tone: "danger",
        badgeClass: "badge--danger",
      };
  }
}

export function formatQuotaMeterStatusBadge(
  status: QuotaMeterStatus
): BadgeDescriptor {
  switch (status) {
    case "OK":
      return {
        label: "정상 이용 가능",
        tone: "success",
        badgeClass: "badge--success",
      };
    case "WARNING":
      return {
        label: "한도 임박",
        tone: "warning",
        badgeClass: "badge--warning",
      };
    case "CUTOFF":
      return {
        label: "일시 제한됨",
        tone: "danger",
        badgeClass: "badge--danger",
      };
  }
}

export function resolveQuotaMeterProgressTone(
  status: QuotaMeterStatus
): ProgressTone {
  switch (status) {
    case "OK":
      return "success";
    case "WARNING":
      return "warning";
    case "CUTOFF":
      return "danger";
  }
}

export function formatQuotaMetricLabel(kind: QuotaMetricKind): string {
  switch (kind) {
    case "IMPORT_OBJECTS":
      return "불러온 활동 항목";
    case "PROVIDER_REQUESTS":
      return "GitHub 연동 요청";
    case "REFETCH_BYTES":
      return "임시 원본 조회 용량";
    case "EXPORT_BUILDS":
      return "문서 내보내기 횟수";
    case "SEARCH_QUERIES":
      return "검색 요청 횟수";
    case "ESTIMATED_COST_KRW":
      return "예상 이용 비용";
    case "LLM_TOKENS":
      return "AI 분석 토큰 사용량";
  }
}

export function formatUtilizationPercent(percent: number): string {
  if (!Number.isFinite(percent)) return "0.0%";
  const clamped = Math.max(0, Math.min(999.9, percent));
  return `${clamped.toFixed(1)}%`;
}

export function computeMeterBarWidthPercent(meter: QuotaMeterItem): number {
  if (!Number.isFinite(meter.utilization_percent)) return 0;
  return Math.max(0, Math.min(100, meter.utilization_percent));
}

export function formatRetryAfterDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  if (seconds < 60) {
    return `${Math.ceil(seconds)}초 후 다시 시도 가능`;
  }
  const minutes = Math.ceil(seconds / 60);
  return `약 ${minutes}분 후 다시 시도 가능`;
}

export interface MemoryOpsOperationPermissions {
  highCostOperationsAllowed: boolean;
  canSearchSelectedRepo: boolean;
  canRunHighCostOnSelectedRepo: boolean;
  canDeleteSelectedRepo: boolean;
  canDisconnectAccount: boolean;
  paidFallbackAllowed: false;
  blockReason: string | null;
}

export function evaluateOperationPermissions(params: {
  quotaStatus: QuotaStatusResponse | null;
  selectedRepoFenced: boolean;
  selectedRepoDeleted: boolean;
}): MemoryOpsOperationPermissions {
  const quota = params.quotaStatus;
  const highCostAllowedByQuota = quota ? quota.high_cost_operations_allowed : true;
  const safetyAllowed = quota ? quota.safety_operations_allowed : true;

  let blockReason: string | null = null;
  if (params.selectedRepoDeleted) {
    blockReason =
      "선택한 저장소는 영구 삭제되어 검색과 내보내기 작업이 비활성화되었습니다.";
  } else if (params.selectedRepoFenced) {
    blockReason =
      "선택한 저장소는 삭제가 진행 중이어서 검색과 내보내기 접근이 즉시 차단되었습니다.";
  } else if (!highCostAllowedByQuota && quota) {
    blockReason =
      "무료 이용 한도에 도달해 고비용 작업이 일시 제한되었습니다. 유료 요금으로 자동 전환되지 않으며, 저장소 삭제와 계정 연결 해제는 계속 이용할 수 있습니다.";
  }

  return {
    highCostOperationsAllowed: highCostAllowedByQuota,
    canSearchSelectedRepo:
      !params.selectedRepoFenced && !params.selectedRepoDeleted,
    canRunHighCostOnSelectedRepo:
      highCostAllowedByQuota &&
      !params.selectedRepoFenced &&
      !params.selectedRepoDeleted,
    // Safety operations (OD-003 deletion & account disconnect) remain enabled even under 95% cutoff/pause!
    canDeleteSelectedRepo:
      safetyAllowed && !params.selectedRepoFenced && !params.selectedRepoDeleted,
    canDisconnectAccount: safetyAllowed,
    paidFallbackAllowed: false,
    blockReason,
  };
}
