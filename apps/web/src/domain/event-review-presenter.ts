import type { BadgeTone } from "@/components/ui";
import type {
  ActivitySummaryDto,
  AnchorMode,
  BulkConfirmOutcome,
  EventReviewError,
  EventReviewScenarioMeta,
  ReviewFlagCode,
  SplitPartitionInput,
  WorkEventDetailResponse,
  WorkEventStatus,
  WorkEventSummaryItem,
} from "./event-review-models";

/**
 * Pure presentation & validation helpers for Event Review UX
 * (Product Spec §5~8, EV-007, EV-010, T-304B, ER-004).
 */

export interface ReviewFlagMeta {
  code: ReviewFlagCode;
  label: string;
  description: string;
  tone: "warning" | "info" | "danger";
}

export const REVIEW_FLAG_CATALOG: Record<ReviewFlagCode, ReviewFlagMeta> = {
  AMBIGUOUS_AUTHOR_IDENTITY: {
    code: "AMBIGUOUS_AUTHOR_IDENTITY",
    label: "작성자 확인 필요",
    description:
      "커밋이나 Pull Request 작성자 정보가 완전히 일치하지 않습니다. 본인 기여 범위인지 확인해 주세요.",
    tone: "warning",
  },
  DIRECT_COMMIT_ASSOCIATION_CONFIRMATION_NEEDED: {
    code: "DIRECT_COMMIT_ASSOCIATION_CONFIRMATION_NEEDED",
    label: "연결된 Pull Request 미확인",
    description:
      "기본 브랜치에 직접 반영된 커밋으로, 연결된 Pull Request가 확인되지 않았습니다. 독립된 작업인지 확인해 주세요.",
    tone: "warning",
  },
  GENERIC_TITLE_OR_SUMMARY: {
    code: "GENERIC_TITLE_OR_SUMMARY",
    label: "제목 보완 권장",
    description:
      "제목이 짧거나 일반적인 표현(fix, update 등)으로 되어 있습니다. 내용 편집으로 구체적인 작업 제목을 보완해 보세요.",
    tone: "info",
  },
  MIXED_PURPOSE_SIGNALS: {
    code: "MIXED_PURPOSE_SIGNALS",
    label: "복합 작업 신호 감지",
    description:
      "서로 다른 영역이나 독립된 변경 신호가 함께 감지되었습니다. 자동으로 나누지 않았으니 필요하면 범위 나누기로 분리해 보세요.",
    tone: "warning",
  },
  MULTIPLE_LINKED_ISSUES: {
    code: "MULTIPLE_LINKED_ISSUES",
    label: "참고 이슈 여러 건 연결됨",
    description:
      "2건 이상의 이슈가 참고 활동으로 함께 언급되었습니다. 하나의 경력 이벤트로 정리할 수 있는지 확인해 주세요.",
    tone: "info",
  },
  PARTIAL_SOURCE_SKIPPED: {
    code: "PARTIAL_SOURCE_SKIPPED",
    label: "일부 변경 파일 생략됨",
    description:
      "대용량 패치 등 보관 정책에 따라 일부 부속 변경 파일이 생략되었습니다. 핵심 근거를 확인한 뒤 확정해 주세요.",
    tone: "warning",
  },
  REVIEW_REQUIRED_MULTI_PARENT: {
    code: "REVIEW_REQUIRED_MULTI_PARENT",
    label: "병합 커밋 여부 확인 필요",
    description:
      "여러 브랜치가 합쳐진 커밋입니다. 단일 작업 단위로 남길지 확인한 뒤 확정하거나 제외해 주세요.",
    tone: "warning",
  },
};

export const EVENT_REVIEW_SCENARIOS: EventReviewScenarioMeta[] = [
  {
    id: "default_inbox",
    label: "기본 활동 목록 (Pull Request · 커밋 · 직접 묶은 활동 · 분리 규칙)",
    shortDescription:
      "Pull Request, 기본 브랜치 커밋, 직접 묶은 활동, 분리 유지 규칙을 모두 검토·편집·분할·통합·해제해 볼 수 있습니다.",
  },
  {
    id: "regeneration_partial_failure",
    label: "활동 통합 성공 · 성과 문장 재생성 부분 실패",
    shortDescription:
      "통합 저장 성공과 연결된 성과 문장 재생성 실패 상태를 구분해 안내합니다.",
  },
  {
    id: "conflict_on_next_mutation",
    label: "동시 수정 충돌 시뮬레이션 (버전 충돌)",
    shortDescription:
      "다음 확정·편집·통합·해제 시 동시 수정 충돌을 반환해 자동 덮어쓰기 없는 안전 복구를 확인합니다.",
  },
  {
    id: "policy_blocked",
    label: "정책 확인 필요로 변경 제한 (공개→비공개 전환)",
    shortDescription:
      "삭제가 아닌 정책 확인 필요 상태로 표시하고 편집·확정·분할·통합·해제 액션을 즉시 비활성화합니다.",
  },
  {
    id: "deletion_pending",
    label: "삭제 진행 중 잠금 상태",
    shortDescription:
      "데이터 삭제 진행 중 상태를 표시하고 모든 변경 액션을 즉시 차단합니다.",
  },
  {
    id: "empty_no_eligible_events",
    label: "정상 빈 상태 (검토할 활동 0건)",
    shortDescription:
      "불러오기가 완료되었으나 검토 대상 Pull Request와 커밋이 0건인 정상 빈 상태를 안내합니다.",
  },
  {
    id: "association_unknown_incomplete",
    label: "Pull Request 연결 확인 미완료 상태",
    shortDescription:
      "커밋의 Pull Request 연결 확인이 끝나지 않아 이벤트 생성이 보류된 상태를 정상 빈 상태와 구분해 안내합니다.",
  },
];

export function formatEventStatusLabel(status: WorkEventStatus): {
  label: string;
  badgeClass: string;
  tone: BadgeTone;
} {
  switch (status) {
    case "CANDIDATE":
      return { label: "검토 대기", badgeClass: "badge--info", tone: "info" };
    case "CONFIRMED":
      return { label: "확정됨", badgeClass: "badge--success", tone: "success" };
    case "REJECTED":
      return { label: "제외됨", badgeClass: "badge--neutral", tone: "neutral" };
    case "STALE":
      return {
        label: "재확인 필요",
        badgeClass: "badge--warning",
        tone: "warning",
      };
    case "SUPERSEDED":
      return {
        label: "통합·대체됨",
        badgeClass: "badge--neutral",
        tone: "neutral",
      };
  }
}

export function formatAnchorModeBadge(
  event: Pick<
    WorkEventSummaryItem,
    "anchor_mode" | "composite_summary" | "direct_commit_badge"
  >
): {
  label: string;
  badgeClass: string;
  tone: BadgeTone;
} {
  switch (event.anchor_mode) {
    case "DIRECT_COMMIT":
      return {
        label: "커밋 이력 기반",
        badgeClass: "badge--warning",
        tone: "warning",
      };
    case "USER_COMPOSITE":
      return {
        label: "직접 묶은 활동",
        badgeClass: "badge--info",
        tone: "info",
      };
    case "PR_SEGMENT":
      return {
        label: "Pull Request 분할",
        badgeClass: "badge--info",
        tone: "info",
      };
    case "PR":
    default:
      return {
        label: "Pull Request 기반",
        badgeClass: "badge--neutral",
        tone: "neutral",
      };
  }
}

export function formatEvidenceRelationLabel(relationType: string): string {
  switch (relationType) {
    case "PRIMARY_ANCHOR":
      return "대표 활동";
    case "PR_COMMIT":
      return "포함된 커밋";
    case "PR_REVIEW":
      return "코드 리뷰";
    case "USER_ADDED":
      return "직접 추가";
    default:
      return "핵심 근거";
  }
}

export function formatContextRelationLabel(relationType: string): string {
  switch (relationType) {
    case "ISSUE_REFERENCE":
      return "이슈 참조";
    case "SHARED_ISSUE_HINT":
      return "관련 이슈";
    case "MENTION":
      return "활동 언급";
    default:
      return "참고 활동";
  }
}

export function formatReviewActionLabel(action: string): string {
  switch (action) {
    case "CREATE_CANDIDATE":
      return "후보 생성";
    case "CONFIRM":
      return "확정";
    case "EDIT":
      return "내용 편집";
    case "REJECT":
      return "제외";
    case "SPLIT":
      return "범위 나누기";
    case "MERGE":
      return "활동 통합";
    case "DISSOLVE":
      return "통합 해제";
    default:
      return action;
  }
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const datePart = iso.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    return datePart.replace(/-/g, ".");
  }
  return iso;
}

export function isEventMutationBlockedByPolicyOrDeletion(
  event: Pick<WorkEventSummaryItem, "policy_state"> | null | undefined
): boolean {
  if (!event) {
    return false;
  }
  return (
    event.policy_state.status === "POLICY_BLOCKED" ||
    event.policy_state.status === "DELETION_PENDING" ||
    event.policy_state.status === "SOURCE_ACCOUNT_REVOKED"
  );
}

/**
 * EV-010 single logical event counting invariant:
 * Active top-level count includes active PR, PR_SEGMENT, DIRECT_COMMIT,
 * and USER_COMPOSITE (each USER_COMPOSITE counts as exactly 1 logical Event),
 * strictly excluding SUPERSEDED merged/split history members.
 */
export function computeActiveTopLevelCount(
  items: WorkEventSummaryItem[]
): number {
  return items.filter(
    (item) => item.is_active_top_level && item.status !== "SUPERSEDED"
  ).length;
}

export function isMergeableAnchorMode(mode: AnchorMode): boolean {
  return mode === "PR" || mode === "PR_SEGMENT" || mode === "DIRECT_COMMIT";
}

export interface MergeSelectionValidationResult {
  valid: boolean;
  code:
    | "OK"
    | "TOO_FEW_EVENTS"
    | "NESTED_COMPOSITE_FORBIDDEN"
    | "INACTIVE_OR_SUPERSEDED"
    | "CROSS_REPOSITORY_FORBIDDEN"
    | "POLICY_OR_DELETION_BLOCKED"
    | "CANNOT_LINK_CONFLICT";
  reason: string | null;
  conflictingPair?: [string, string];
  affectedImpact: {
    fact_count: number;
    claim_count: number;
    export_count: number;
  };
}

export function validateMergeSelection(
  selectedEvents: WorkEventSummaryItem[],
  detailsById: Record<string, WorkEventDetailResponse | undefined>
): MergeSelectionValidationResult {
  const affectedImpact = selectedEvents.reduce(
    (acc, item) => {
      const detail = detailsById[item.event_id];
      return {
        fact_count: acc.fact_count + (detail?.downstream_impact.fact_count ?? 0),
        claim_count: acc.claim_count + (detail?.downstream_impact.claim_count ?? 0),
        export_count: acc.export_count + (detail?.downstream_impact.export_count ?? 0),
      };
    },
    { fact_count: 0, claim_count: 0, export_count: 0 }
  );

  if (selectedEvents.length < 2) {
    return {
      valid: false,
      code: "TOO_FEW_EVENTS",
      reason: "같은 저장소의 활성 활동을 2건 이상 선택해야 통합할 수 있습니다.",
      affectedImpact,
    };
  }

  for (const item of selectedEvents) {
    if (isEventMutationBlockedByPolicyOrDeletion(item)) {
      return {
        valid: false,
        code: "POLICY_OR_DELETION_BLOCKED",
        reason:
          item.policy_state.status === "DELETION_PENDING"
            ? "삭제 작업이 진행 중이어서 지금은 활동을 통합할 수 없습니다."
            : "저장소 공개 상태 확인이 필요해 지금은 활동을 통합할 수 없습니다.",
        affectedImpact,
      };
    }

    if (item.anchor_mode === "USER_COMPOSITE") {
      return {
        valid: false,
        code: "NESTED_COMPOSITE_FORBIDDEN",
        reason: `이미 직접 묶은 활동은 중첩해서 통합할 수 없습니다 ("${item.title}"). 먼저 통합을 해제한 뒤 다시 묶어 주세요.`,
        affectedImpact,
      };
    }

    if (
      !item.is_active_top_level ||
      item.status === "SUPERSEDED" ||
      item.status === "REJECTED"
    ) {
      return {
        valid: false,
        code: "INACTIVE_OR_SUPERSEDED",
        reason: `활성 상태의 Pull Request·커밋 활동만 통합할 수 있습니다 ("${item.title}").`,
        affectedImpact,
      };
    }
  }

  const repoIds = new Set(selectedEvents.map((e) => e.source_resource_id));
  if (repoIds.size > 1) {
    return {
      valid: false,
      code: "CROSS_REPOSITORY_FORBIDDEN",
      reason: "서로 다른 저장소의 활동은 하나로 통합할 수 없습니다.",
      affectedImpact,
    };
  }

  const selectedIds = new Set(selectedEvents.map((e) => e.event_id));
  for (const item of selectedEvents) {
    const detail = detailsById[item.event_id];
    const peerIds = detail?.cannot_link_constraints.peer_event_ids ?? [];
    for (const peerId of peerIds) {
      if (selectedIds.has(peerId) && peerId !== item.event_id) {
        const peerTitle =
          selectedEvents.find((e) => e.event_id === peerId)?.title ?? peerId;
        return {
          valid: false,
          code: "CANNOT_LINK_CONFLICT",
          reason: `분리 유지 규칙으로 인해 "${item.title}"와 "${peerTitle}"은(는) 함께 통합할 수 없습니다.`,
          conflictingPair: [item.event_id, peerId],
          affectedImpact,
        };
      }
    }
  }

  return {
    valid: true,
    code: "OK",
    reason: null,
    affectedImpact,
  };
}

export interface SplitPartitionValidationResult {
  valid: boolean;
  reason: string | null;
}

export function validateSplitPartitions(
  partitions: SplitPartitionInput[],
  allowedEvidenceObjectIds: string[]
): SplitPartitionValidationResult {
  if (partitions.length < 2) {
    return {
      valid: false,
      reason: "범위를 나누려면 최소 2개 이상의 그룹이 필요합니다.",
    };
  }

  const allowedSet = new Set(allowedEvidenceObjectIds);
  const seenIds = new Set<string>();

  for (let idx = 0; idx < partitions.length; idx += 1) {
    const part = partitions[idx];
    if (!part.title.trim()) {
      return {
        valid: false,
        reason: `분할 #${idx + 1}의 제목을 입력해 주세요.`,
      };
    }
    if (!part.source_object_ids || part.source_object_ids.length === 0) {
      return {
        valid: false,
        reason: `분할 #${idx + 1}("${part.title}")에 핵심 근거를 1개 이상 선택해 주세요.`,
      };
    }

    for (const objId of part.source_object_ids) {
      if (!allowedSet.has(objId)) {
        return {
          valid: false,
          reason:
            "이 활동의 핵심 근거가 아닌 항목은 분할에 포함할 수 없습니다.",
        };
      }
      if (seenIds.has(objId)) {
        return {
          valid: false,
          reason:
            "분할 범위가 서로 겹칩니다. 각 핵심 근거는 하나의 그룹에만 속해야 합니다.",
        };
      }
      seenIds.add(objId);
    }
  }

  return { valid: true, reason: null };
}

// =============================================================================
// Round 3: Activity Summary (C1), Bulk Selection/Confirm (C2), Timeout Helpers
// =============================================================================

export interface ActivityListChip {
  kind: "path" | "label";
  text: string;
}

export interface ActivitySummaryView {
  hasSummary: boolean;
  kindLabel: string;
  kindTone: BadgeTone;
  prNumber: number | null;
  prStateLabel: string | null;
  summaryLine: string | null;
  commitCount: number | null;
  changedFiles: number | null;
  additions: number | null;
  deletions: number | null;
  metricChips: string[];
  compactDateRange: string | null;
  detailDateRange: string | null;
  topPaths: string[];
  fileExtensions: string[];
  labels: string[];
  listPreviewChips: ActivityListChip[];
  hiddenPreviewChipCount: number;
  linkedIssueCount: number | null;
  authorLogin: string | null;
  githubUrl: string | null;
}

export function sanitizeGithubActivityUrl(
  raw: string | null | undefined
): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function formatPrStateLabel(
  prState: string | null | undefined
): string | null {
  if (!prState) return null;
  switch (prState.toUpperCase()) {
    case "MERGED":
      return "병합됨";
    case "CLOSED":
      return "닫힘";
    case "OPEN":
      return "열림";
    default:
      return null;
  }
}

export function formatActivityKindBadge(
  event: Pick<WorkEventSummaryItem, "anchor_mode" | "activity_summary">
): { label: string; tone: BadgeTone } {
  if (event.anchor_mode === "USER_COMPOSITE") {
    return { label: "직접 묶은 활동", tone: "info" };
  }
  if (event.anchor_mode === "PR_SEGMENT") {
    return { label: "Pull Request 분할", tone: "info" };
  }
  const kind = event.activity_summary?.activity_kind;
  if (kind === "PULL_REQUEST" || event.anchor_mode === "PR") {
    return { label: "Pull Request", tone: "neutral" };
  }
  if (kind === "DIRECT_COMMIT" || event.anchor_mode === "DIRECT_COMMIT") {
    return { label: "커밋", tone: "warning" };
  }
  return { label: "Pull Request", tone: "neutral" };
}

function formatCompactRange(
  startIso: string | null | undefined,
  endIso: string | null | undefined
): string | null {
  const start = startIso ? formatShortDate(startIso) : null;
  const end = endIso ? formatShortDate(endIso) : null;
  if (!start && !end) return null;
  if (start && (!end || start === end)) return start;
  if (!start && end) return end;
  if (start && end && start.slice(0, 5) === end.slice(0, 5)) {
    return `${start}~${end.slice(5)}`;
  }
  return `${start}~${end}`;
}

export function hasActivitySummaryContent(
  summary: ActivitySummaryDto | null | undefined
): boolean {
  if (!summary) return false;
  return Boolean(
    (summary.summary_line && summary.summary_line.trim()) ||
      typeof summary.commit_count === "number" ||
      typeof summary.changed_files === "number" ||
      typeof summary.additions === "number" ||
      typeof summary.deletions === "number" ||
      (summary.top_paths && summary.top_paths.length > 0) ||
      (summary.labels && summary.labels.length > 0) ||
      (summary.author_login && summary.author_login.trim()) ||
      sanitizeGithubActivityUrl(summary.html_url) ||
      typeof summary.linked_issue_count === "number" ||
      summary.opened_at ||
      summary.merged_at ||
      summary.first_commit_at ||
      summary.last_commit_at
  );
}

export function buildActivitySummaryView(
  event: Pick<
    WorkEventSummaryItem,
    "anchor_mode" | "activity_summary" | "occurred_start_at" | "occurred_end_at"
  >
): ActivitySummaryView {
  const summary = event.activity_summary ?? null;
  const kindBadge = formatActivityKindBadge(event);
  const hasSummary = hasActivitySummaryContent(summary);

  const summaryLine =
    summary?.summary_line && summary.summary_line.trim()
      ? summary.summary_line.trim()
      : null;

  const commitCount =
    typeof summary?.commit_count === "number" ? summary.commit_count : null;
  const changedFiles =
    typeof summary?.changed_files === "number" ? summary.changed_files : null;
  const additions =
    typeof summary?.additions === "number" ? summary.additions : null;
  const deletions =
    typeof summary?.deletions === "number" ? summary.deletions : null;

  const startIso =
    summary?.opened_at ??
    summary?.first_commit_at ??
    (hasSummary ? event.occurred_start_at : null);
  const endIso =
    summary?.merged_at ??
    summary?.last_commit_at ??
    (hasSummary ? event.occurred_end_at : null);

  const compactDateRange = formatCompactRange(startIso, endIso);
  const detailStart = startIso
    ? formatShortDate(startIso)
    : formatShortDate(event.occurred_start_at);
  const detailEnd = endIso
    ? formatShortDate(endIso)
    : formatShortDate(event.occurred_end_at);
  const detailDateRange =
    detailStart === detailEnd ? detailStart : `${detailStart} ~ ${detailEnd}`;

  const metricChips: string[] = [];
  if (commitCount !== null) metricChips.push(`커밋 ${commitCount}`);
  if (changedFiles !== null) metricChips.push(`파일 ${changedFiles}`);
  if (additions !== null || deletions !== null) {
    const parts: string[] = [];
    if (additions !== null) parts.push(`+${additions}`);
    if (deletions !== null) parts.push(`−${deletions}`);
    metricChips.push(parts.join(" / "));
  }
  if (compactDateRange) metricChips.push(compactDateRange);

  const topPaths = (summary?.top_paths ?? []).filter((p) => p.trim().length > 0);
  const fileExtensions = (summary?.file_extensions ?? []).filter(
    (ext) => ext.trim().length > 0
  );
  const labels = (summary?.labels ?? []).filter((l) => l.trim().length > 0);

  const allPreviewChips: ActivityListChip[] = [
    ...topPaths.map((text): ActivityListChip => ({ kind: "path", text })),
    ...labels.map((text): ActivityListChip => ({ kind: "label", text })),
  ];
  const listPreviewChips = allPreviewChips.slice(0, 3);
  const hiddenPreviewChipCount = Math.max(0, allPreviewChips.length - 3);

  return {
    hasSummary,
    kindLabel: kindBadge.label,
    kindTone: kindBadge.tone,
    prNumber: typeof summary?.pr_number === "number" ? summary.pr_number : null,
    prStateLabel: formatPrStateLabel(summary?.pr_state),
    summaryLine,
    commitCount,
    changedFiles,
    additions,
    deletions,
    metricChips,
    compactDateRange,
    detailDateRange,
    topPaths,
    fileExtensions,
    labels,
    listPreviewChips,
    hiddenPreviewChipCount,
    linkedIssueCount:
      typeof summary?.linked_issue_count === "number"
        ? summary.linked_issue_count
        : null,
    authorLogin:
      summary?.author_login && summary.author_login.trim()
        ? summary.author_login.trim()
        : null,
    githubUrl: sanitizeGithubActivityUrl(summary?.html_url),
  };
}

export function isEventSelectableInList(
  event: Pick<WorkEventSummaryItem, "status" | "policy_state">
): boolean {
  if (isEventMutationBlockedByPolicyOrDeletion(event)) return false;
  return event.status !== "SUPERSEDED" && event.status !== "REJECTED";
}

export function isEventBulkConfirmable(
  event: Pick<
    WorkEventSummaryItem,
    "status" | "policy_state" | "allowed_actions"
  >
): boolean {
  if (!isEventSelectableInList(event)) return false;
  if (event.status === "CONFIRMED") return false;
  return event.allowed_actions.includes("CONFIRM");
}

export function getSelectableEvents(
  items: WorkEventSummaryItem[]
): WorkEventSummaryItem[] {
  return items.filter(isEventSelectableInList);
}

export function getBulkConfirmableEvents(
  items: WorkEventSummaryItem[]
): WorkEventSummaryItem[] {
  return items.filter(isEventBulkConfirmable);
}

export function chunkItems<T>(items: T[], chunkSize = 50): T[][] {
  if (chunkSize <= 0) return items.length > 0 ? [items] : [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export function formatBulkConfirmOutcomeLabel(outcome: BulkConfirmOutcome): {
  label: string;
  tone: BadgeTone;
} {
  switch (outcome) {
    case "CONFIRMED":
      return { label: "확정됨", tone: "success" };
    case "ALREADY_CONFIRMED":
      return { label: "이미 확정됨", tone: "neutral" };
    case "SKIPPED":
      return { label: "건너뜀", tone: "neutral" };
    case "CONFLICT":
      return { label: "버전 충돌", tone: "warning" };
    case "FAILED":
    default:
      return { label: "실패", tone: "danger" };
  }
}

export function isUnconfirmedTimeoutOrNetworkError(
  error: EventReviewError | null | undefined
): boolean {
  if (!error) return false;
  return (
    error.kind === "network_error" ||
    error.httpStatus === 504 ||
    error.code === "HTTP_504" ||
    error.code === "GATEWAY_TIMEOUT"
  );
}
