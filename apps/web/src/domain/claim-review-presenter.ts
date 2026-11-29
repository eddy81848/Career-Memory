import type {
  ClaimAtomDetailItem,
  ClaimAtomStatus,
  ClaimAtomType,
  ClaimDetailResponse,
  ClaimReviewError,
  ClaimReviewScenarioMeta,
  ClaimReviewWorkspaceGuard,
  ClaimStatus,
  ClaimSummaryItem,
  ComputedVerification,
  EphemeralContentResponse,
  EphemeralViewerUiState,
  ExportPolicy,
  ExportStatus,
  FactNormalizedValue,
  FactStatus,
  FactType,
  MetricDetailsDto,
  SourceResolutionMetadata,
  SupportType,
} from "./claim-review-models";

/**
 * Pure presentation, gating, and validation helpers for Claim Review & Export UI.
 */

export type SemanticBadgeTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "danger";

export const MANUAL_MODE_NOTICE =
  "현재 수동·규칙 기반 작성 모드로 운영 중입니다 (외부 AI 모델로 코드가 전송되지 않습니다)";

export const CLAIM_REVIEW_SCENARIOS: ClaimReviewScenarioMeta[] = [
  {
    id: "default_grounded",
    label: "기본 검토 상태 (확인됨 · 직접 확인 · 재확인 필요 · 내보내기)",
    shortDescription:
      "원문 근거가 확인된 문장, 직접 확인이 포함된 문장, 근거가 부족한 문장과 실시간 원문 대조 및 안전한 내보내기를 함께 확인할 수 있습니다.",
  },
  {
    id: "conflict_on_next_mutation",
    label: "동시 수정 충돌 시뮬레이션 (최신 문장 다시 불러오기)",
    shortDescription:
      "다음 편집·승인·재확인 시 동시 수정 충돌을 발생시키며, 자동 재전송 없이 최신 문장을 다시 불러와 복구하는 흐름을 확인합니다.",
  },
  {
    id: "manual_only_llm_blocked",
    label: "수동 작성 모드 안내 (외부 AI 미사용 · 대안 제시)",
    shortDescription:
      "외부 AI 모델이 비활성화된 상태에서 초안 생성을 요청하면 안내 문구와 4가지 무료 대안을 표시합니다.",
  },
  {
    id: "generation_synthetic_ready",
    label: "샘플 초안 생성 체험 (오프라인 샘플 데이터)",
    shortDescription:
      "오프라인 샘플 모드로 확정된 핵심 사실 기반 새 성과 문장 초안 생성과 검증 흐름을 체험합니다.",
  },
  {
    id: "policy_blocked",
    label: "저장소 정책 제한 (편집·승인·내보내기 잠금)",
    shortDescription:
      "저장소 공개 범위 변경 등으로 정책 제한이 적용된 상태에서 편집·승인·내보내기 및 원문 열람이 잠기는 동작을 확인합니다.",
  },
  {
    id: "deletion_pending",
    label: "삭제 진행 중 잠금 (편집·승인·내보내기 잠금)",
    shortDescription:
      "데이터 삭제가 진행 중인 동안 모든 편집·승인·내보내기 및 원문 열람이 안전하게 잠기는 동작을 확인합니다.",
  },
  {
    id: "import_not_ready",
    label: "가져오기 미완료 진입 제한",
    shortDescription:
      "프로젝트 가져오기가 정상 완료되기 전에 성과 문장 검토 화면 진입이 안전하게 제한되는 동작을 확인합니다.",
  },
];

export const FREE_ALTERNATIVES_DEFAULT: string[] = [
  "분석 범위 줄이기",
  "사용량 초기화 후 다시 시도",
  "직접 문장 작성 및 편집",
  "체험용 샘플 데이터로 미리보기",
];

const FREE_ALTERNATIVE_TRANSLATIONS: Record<string, string> = {
  "Reduce scope": "분석 범위 줄이기",
  "Manual retry after quota reset": "사용량 초기화 후 다시 시도",
  "Non-AI curation / manual draft": "직접 문장 작성 및 편집",
  "Synthetic fixture preview in prototype mode": "체험용 샘플 데이터로 미리보기",
};

export function formatFreeAlternativeLabel(alternative: string): string {
  return FREE_ALTERNATIVE_TRANSLATIONS[alternative] ?? alternative;
}

export interface BadgeInfo {
  label: string;
  tone: SemanticBadgeTone;
  badgeClass: string;
  description?: string;
}

function makeBadge(
  label: string,
  tone: SemanticBadgeTone,
  description?: string
): BadgeInfo {
  return {
    label,
    tone,
    badgeClass: `badge--${tone}`,
    description,
  };
}

/**
 * Strictly formats workflow `status` (separate from read-only `computed_verification`).
 */
export function formatClaimStatusBadge(status: ClaimStatus): BadgeInfo {
  switch (status) {
    case "DRAFT":
      return makeBadge(
        "초안",
        "info",
        "편집 또는 생성 직후 상태입니다. 승인 전에 원문 근거를 다시 확인해 주세요."
      );
    case "DRAFT_INVALID":
      return makeBadge(
        "형식 확인 필요",
        "danger",
        "문장 형식 또는 근거 구조 확인을 통과하지 못했습니다."
      );
    case "SUPPORT_VALIDATED":
      return makeBadge(
        "검토 대기",
        "info",
        "근거 대조가 완료되었습니다. 내용을 검토한 뒤 승인할 수 있습니다."
      );
    case "APPROVED":
      return makeBadge(
        "승인됨",
        "success",
        "검토를 마치고 승인한 성과 문장이며 내보내기 대상으로 선택할 수 있습니다."
      );
    case "REJECTED":
      return makeBadge(
        "제외됨",
        "neutral",
        "목록에서 제외한 성과 문장입니다."
      );
    case "STALE":
      return makeBadge(
        "근거 재확인 필요",
        "warning",
        "연결된 핵심 사실이나 원문이 변경되어 다시 확인해야 합니다."
      );
    case "SUPERSEDED":
      return makeBadge(
        "이전 버전",
        "neutral",
        "편집으로 새 버전이 생성되어 기록으로 보존된 이전 문장입니다."
      );
  }
}

/**
 * Strictly formats read-only server-computed `computed_verification`.
 * Never conflated with workflow `status`.
 */
export function formatComputedVerificationBadge(
  verification: ComputedVerification
): BadgeInfo {
  switch (verification) {
    case "SOURCE_VERIFIED":
      return makeBadge(
        "원문 근거 확인됨",
        "success",
        "모든 세부 내용이 저장소 원문과 대조되어 확인되었습니다."
      );
    case "USER_CONFIRMED":
      return makeBadge(
        "직접 작성 문장",
        "warning",
        "원문 자동 대조 대신 사용자가 직접 확인·작성한 사실에 기반합니다. 승인 및 내보내기 시 한계 확인이 필요합니다."
      );
    case "MIXED":
      return makeBadge(
        "원문 근거 + 직접 확인",
        "warning",
        "원문에서 확인된 내용과 사용자가 직접 확인한 내용이 함께 포함되어 있습니다. 승인 전 직접 확인 항목을 인지해 주세요."
      );
    case "UNVERIFIED":
      return makeBadge(
        "근거 재확인 필요",
        "danger",
        "근거가 부족하거나 원문이 변경된 항목이 있어 아직 승인할 수 없습니다."
      );
  }
}

export function formatFactStatusBadge(status: FactStatus): BadgeInfo {
  switch (status) {
    case "SUPPORTED":
      return makeBadge("원문 근거 확인됨", "success");
    case "USER_CONFIRMED":
      return makeBadge("직접 확인됨", "warning");
    case "CANDIDATE":
      return makeBadge("확인 대기", "info");
    case "CONFLICTED":
      return makeBadge("근거 충돌", "danger");
    case "STALE":
      return makeBadge("근거 재확인 필요", "warning");
    case "REJECTED":
      return makeBadge("제외됨", "neutral");
    case "SUPERSEDED":
      return makeBadge("이전 버전", "neutral");
  }
}

export function formatFactTypeLabel(factType: FactType | string): string {
  switch (factType) {
    case "PROBLEM":
      return "문제";
    case "ACTION":
      return "수행 작업";
    case "TECHNOLOGY":
      return "사용 기술";
    case "RESULT":
      return "결과";
    case "ROLE":
      return "기여 역할";
    case "METRIC":
      return "성과 지표";
    case "DECISION":
      return "의사결정";
    case "CONTRIBUTION":
      return "기여 내역";
    default:
      return factType;
  }
}

export function formatAtomStatusBadge(status: ClaimAtomStatus): BadgeInfo {
  switch (status) {
    case "SUPPORTED":
      return makeBadge("원문 확인됨", "success");
    case "USER_CONFIRMED":
      return makeBadge("직접 확인", "warning");
    case "UNSUPPORTED":
      return makeBadge("근거 부족", "danger");
    case "STALE":
      return makeBadge("근거 재확인 필요", "warning");
  }
}

export function formatAtomTypeLabel(atomType: ClaimAtomType): string {
  switch (atomType) {
    case "PROBLEM":
      return "문제";
    case "ACTION":
      return "수행 작업";
    case "TECHNOLOGY":
      return "사용 기술";
    case "RESULT":
      return "결과";
    case "ROLE":
      return "기여 역할";
    case "METRIC":
      return "성과 지표";
  }
}

export function formatSupportTypeBadge(supportType: SupportType): BadgeInfo {
  switch (supportType) {
    case "DIRECT":
      return makeBadge("직접 근거", "success");
    case "CONTEXT":
      return makeBadge("참고 문맥", "neutral");
    case "CONTRADICTS":
      return makeBadge("상충 근거", "danger");
  }
}

export function formatExportStatusBadge(status: ExportStatus): BadgeInfo {
  switch (status) {
    case "READY":
    case "ACTIVE":
      return makeBadge("사용 가능", "success");
    case "PENDING":
      return makeBadge("생성 중", "info");
    case "INVALIDATED":
      return makeBadge("재생성 필요", "warning");
    case "FAILED":
      return makeBadge("생성 실패", "danger");
    case "DELETED":
      return makeBadge("삭제됨", "neutral");
  }
}

export function formatExportPolicyLabel(policy: ExportPolicy): string {
  switch (policy) {
    case "SOURCE_VERIFIED_ONLY":
      return "원문 근거 확인 문장만 포함";
    case "ALLOW_USER_CONFIRMED":
      return "직접 확인 문장 포함";
  }
}

export function formatUnitTypeLabel(unitType: string): string {
  switch (unitType) {
    case "DIFF_HUNK":
      return "코드 변경 구간";
    case "PR_BODY_SECTION":
      return "PR 본문";
    case "PR_TITLE":
      return "PR 제목";
    case "COMMIT_MESSAGE":
      return "커밋 메시지";
    case "REVIEW_COMMENT":
      return "리뷰 코멘트";
    case "ISSUE_SECTION":
      return "이슈 내용";
    case "FILE_SNIPPET":
      return "파일 일부";
    default:
      return "원문 항목";
  }
}

export function formatQualifierLabel(
  kind: "completion" | "scope" | "environment",
  value: string
): string {
  if (kind === "completion") {
    switch (value) {
      case "COMPLETED":
        return "완료됨";
      case "PLANNED":
        return "예정";
      case "NEGATED":
        return "미수행";
      case "TARGET_UNMET":
        return "목표 미달";
      default:
        return value;
    }
  }
  if (kind === "scope") {
    switch (value) {
      case "INDIVIDUAL":
        return "개인 수행";
      case "TEAM":
        return "팀 협업";
      case "UNSPECIFIED":
        return "범위 미지정";
      default:
        return value;
    }
  }
  switch (value) {
    case "PRODUCTION":
      return "운영 환경";
    case "STAGING_TEST":
      return "테스트 환경";
    case "UNSPECIFIED":
      return "환경 미지정";
    default:
      return value;
  }
}

export function formatClaimAtomCountsSummary(item: {
  atom_count: number;
  supported_atom_count: number;
  user_confirmed_atom_count: number;
  unsupported_atom_count: number;
  stale_atom_count: number;
}): string {
  const parts: string[] = [`세부 항목 ${item.atom_count}개`];
  if (item.supported_atom_count > 0) {
    parts.push(`원문 확인 ${item.supported_atom_count}개`);
  }
  if (item.user_confirmed_atom_count > 0) {
    parts.push(`직접 확인 ${item.user_confirmed_atom_count}개`);
  }
  if (item.unsupported_atom_count > 0) {
    parts.push(`근거 부족 ${item.unsupported_atom_count}개`);
  }
  if (item.stale_atom_count > 0) {
    parts.push(`재확인 필요 ${item.stale_atom_count}개`);
  }
  return parts.join(" · ");
}

export function formatAtomBlockReason(atom: ClaimAtomDetailItem): string | null {
  if (atom.status !== "UNSUPPORTED" && atom.status !== "STALE") {
    return null;
  }
  const typeLabel = formatAtomTypeLabel(atom.atom_type);
  if (atom.status === "UNSUPPORTED") {
    if (atom.atom_type === "ROLE") {
      return `항목 ${atom.ordinal}(${typeLabel})의 역할 범위를 뒷받침하는 직접 원문 근거와 작성자 확인 정보가 부족합니다.`;
    }
    return `항목 ${atom.ordinal}(${typeLabel})을 뒷받침하는 확인된 근거가 없습니다.`;
  }
  if (atom.atom_type === "METRIC") {
    return `항목 ${atom.ordinal}(${typeLabel})의 필수 측정 요소가 부족하거나 연결된 원문이 변경되어 다시 확인해야 합니다.`;
  }
  return `항목 ${atom.ordinal}(${typeLabel})의 연결 원문이 변경되어 다시 확인해야 합니다.`;
}

// =============================================================================
// Entry Guard & Mutation Lock (SUCCESS + import_ready & Non-Deletion-Fenced)
// =============================================================================

export interface WorkspaceMutationGate {
  canEnter: boolean;
  mutationsLocked: boolean;
  lockReason: string | null;
  technicalNotice: string | null;
  lockCode: "OK" | "IMPORT_NOT_READY" | "POLICY_BLOCKED" | "DELETION_PENDING";
}

export function evaluateWorkspaceGuard(
  guard: ClaimReviewWorkspaceGuard
): WorkspaceMutationGate {
  if (!guard.import_ready || guard.import_status !== "SUCCESS") {
    return {
      canEnter: false,
      mutationsLocked: true,
      lockCode: "IMPORT_NOT_READY",
      lockReason:
        "프로젝트 가져오기가 정상 완료된 이후에 성과 문장 및 근거 검토를 이용할 수 있습니다.",
      technicalNotice: guard.notice ?? null,
    };
  }
  if (guard.policy_status === "DELETION_PENDING") {
    return {
      canEnter: true,
      mutationsLocked: true,
      lockCode: "DELETION_PENDING",
      lockReason:
        "데이터 삭제가 진행 중이어서 편집·승인·내보내기 및 원문 열람이 일시 잠겼습니다.",
      technicalNotice: guard.notice ?? null,
    };
  }
  if (
    guard.policy_status === "POLICY_BLOCKED" ||
    guard.policy_status === "SOURCE_ACCOUNT_REVOKED"
  ) {
    return {
      canEnter: true,
      mutationsLocked: true,
      lockCode: "POLICY_BLOCKED",
      lockReason:
        "저장소 공개 설정 변경 또는 접근 권한 회수로 편집·승인·내보내기 및 원문 열람이 제한되었습니다.",
      technicalNotice: guard.notice ?? null,
    };
  }
  return {
    canEnter: true,
    mutationsLocked: false,
    lockCode: "OK",
    lockReason: null,
    technicalNotice: null,
  };
}

// =============================================================================
// Approval Gate Evaluation
// =============================================================================

export interface ClaimApprovalGateResult {
  canApprove: boolean;
  requiresUserConfirmedAck: boolean;
  needsRevalidation: boolean;
  blockReasons: string[];
  technicalBlockReasons: string[];
  perAtomBlockReasons: Array<{
    atom_id: string;
    ordinal: number;
    atom_type: ClaimAtomType;
    status: ClaimAtomStatus;
    reason: string;
  }>;
}

export function evaluateClaimApprovalGate(
  claim: ClaimDetailResponse,
  options: {
    acknowledgeUserConfirmed: boolean;
    workspaceMutationsLocked: boolean;
  }
): ClaimApprovalGateResult {
  const needsRevalidation =
    claim.status === "DRAFT" ||
    claim.status === "DRAFT_INVALID" ||
    claim.status === "STALE" ||
    Boolean(claim.needs_revalidation);

  const perAtomBlockReasons: ClaimApprovalGateResult["perAtomBlockReasons"] = [];
  for (const atom of claim.atoms) {
    if (atom.status === "UNSUPPORTED" || atom.status === "STALE") {
      const reason =
        formatAtomBlockReason(atom) ??
        `항목 ${atom.ordinal}(${formatAtomTypeLabel(atom.atom_type)})의 근거를 다시 확인해야 합니다.`;
      perAtomBlockReasons.push({
        atom_id: atom.atom_id,
        ordinal: atom.ordinal,
        atom_type: atom.atom_type,
        status: atom.status,
        reason,
      });
    }
  }

  const requiresUserConfirmedAck =
    claim.computed_verification === "USER_CONFIRMED" ||
    claim.computed_verification === "MIXED" ||
    claim.user_confirmed_atom_count > 0;

  const blockReasons: string[] = [];
  const technicalBlockReasons: string[] = [...claim.approval_block_reasons];

  for (const atom of claim.atoms) {
    if (atom.block_reason && !technicalBlockReasons.includes(atom.block_reason)) {
      technicalBlockReasons.push(atom.block_reason);
    }
  }

  if (options.workspaceMutationsLocked) {
    blockReasons.push(
      "저장소 접근 제한 또는 삭제 진행 중에는 문장을 승인할 수 없습니다."
    );
  }
  if (claim.status === "APPROVED") {
    blockReasons.push("이미 승인된 성과 문장입니다.");
  }
  if (claim.status === "REJECTED" || claim.status === "SUPERSEDED") {
    blockReasons.push(
      `현재 상태(${formatClaimStatusBadge(claim.status).label})에서는 승인할 수 없습니다.`
    );
  }
  if (needsRevalidation) {
    blockReasons.push(
      "문장이 수정되었거나 원문이 변경되었습니다. 먼저 '원문 근거 다시 확인'을 실행해 주세요."
    );
  }
  for (const item of perAtomBlockReasons) {
    if (!blockReasons.includes(item.reason)) {
      blockReasons.push(item.reason);
    }
  }
  if (!claim.approvable && blockReasons.length === 0) {
    blockReasons.push(
      "승인에 필요한 원문 근거 조건을 아직 충족하지 못했습니다."
    );
  }

  const ackSatisfied =
    !requiresUserConfirmedAck || options.acknowledgeUserConfirmed;

  const canApprove =
    !options.workspaceMutationsLocked &&
    claim.approvable &&
    !needsRevalidation &&
    perAtomBlockReasons.length === 0 &&
    claim.status === "SUPPORT_VALIDATED" &&
    ackSatisfied;

  return {
    canApprove,
    requiresUserConfirmedAck,
    needsRevalidation,
    blockReasons,
    technicalBlockReasons,
    perAtomBlockReasons,
  };
}

// =============================================================================
// 6-Element Metric Pills & Role Grounding
// =============================================================================

export interface MetricPillItem {
  key: keyof MetricDetailsDto;
  label: string;
  value: string | null;
  displayValue: string | null;
  present: boolean;
}

export function extractMetricSixElementPills(
  source: Partial<MetricDetailsDto> | FactNormalizedValue | null | undefined
): {
  pills: MetricPillItem[];
  completeCount: number;
  isComplete: boolean;
} {
  const nested =
    source && "metric_details" in source && source.metric_details
      ? source.metric_details
      : (source as Partial<MetricDetailsDto> | null | undefined);

  const readField = (key: keyof MetricDetailsDto): string | null => {
    const raw =
      nested?.[key] ??
      (source && key in source
        ? (source as Record<string, unknown>)[key]
        : undefined);
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
    return null;
  };

  const fields: Array<{ key: keyof MetricDetailsDto; label: string }> = [
    { key: "value", label: "수치" },
    { key: "unit", label: "단위" },
    { key: "period", label: "기간" },
    { key: "source_basis", label: "측정 근거" },
    { key: "environment_scope", label: "환경" },
    { key: "measurement_scope", label: "측정 범위" },
  ];

  const pills: MetricPillItem[] = fields.map(({ key, label }) => {
    const value = readField(key);
    const present =
      value !== null &&
      !(key === "environment_scope" && value === "UNSPECIFIED");
    const displayValue =
      !present || value === null
        ? null
        : key === "environment_scope"
          ? formatQualifierLabel("environment", value)
          : value;
    return { key, label, value, displayValue, present };
  });

  const completeCount = pills.filter((p) => p.present).length;
  return {
    pills,
    completeCount,
    isComplete: completeCount === 6,
  };
}

function formatRoleLabel(role: string): string {
  switch (role) {
    case "IMPLEMENTED":
      return "직접 구현";
    case "ARCHITECTED":
      return "아키텍처 설계";
    case "REVIEWED":
      return "코드 리뷰";
    case "LED":
      return "주도";
    default:
      return role;
  }
}

function formatIdentityStatusLabel(identityStatus: string): string {
  switch (identityStatus) {
    case "VERIFIED_PERSON":
      return "작성자 본인 확인됨";
    case "CONFLICTED":
      return "작성자 정보 충돌";
    case "HEURISTIC":
      return "추정 작성자";
    default:
      return identityStatus;
  }
}

export function extractRoleGroundingSummary(atom: ClaimAtomDetailItem): {
  roleLabel: string;
  roleDisplay: string;
  identityStatus: string;
  identityDisplay: string;
  sourceVerifiedEligible: boolean;
  note: string;
  technicalNote: string | null;
} | null {
  if (atom.atom_type !== "ROLE" && !atom.role_grounding) {
    return null;
  }
  const rg = atom.role_grounding;
  const roleLabel = rg?.role ?? "IMPLEMENTED";
  const identityStatus = rg?.identity_status ?? "VERIFIED_PERSON";
  const sourceVerifiedEligible =
    rg?.can_support_source_verified ?? atom.status === "SUPPORTED";

  let note: string;
  if (sourceVerifiedEligible) {
    note =
      "작성자 본인 신원과 직접 원문 근거를 통해 기여 역할이 확인되었습니다.";
  } else if (atom.status === "USER_CONFIRMED") {
    note =
      "사용자가 직접 확인한 역할 근거이며 원문 자동 확인 등급으로 자동 승격되지 않습니다.";
  } else {
    note =
      "작성자 신원이 불확실하거나 역할 범위를 뒷받침하는 직접 원문 근거가 부족합니다.";
  }

  return {
    roleLabel,
    roleDisplay: formatRoleLabel(roleLabel),
    identityStatus,
    identityDisplay: formatIdentityStatusLabel(identityStatus),
    sourceVerifiedEligible,
    note,
    technicalNote: rg?.note ?? null,
  };
}

// =============================================================================
// Ephemeral Source Viewer 6-State Classifier (Memory-only Refetch)
// =============================================================================

export interface EphemeralViewerViewModel {
  uiState: EphemeralViewerUiState;
  badgeLabel: string;
  tone: SemanticBadgeTone;
  badgeClass: string;
  bannerTone: "info" | "success" | "warning" | "danger" | "neutral";
  headline: string;
  explanation: string;
  canRetry: boolean;
  resolution: SourceResolutionMetadata | null;
  content: string | null;
  context: EphemeralContentResponse["context"];
}

export function buildEphemeralViewerStateFromSuccess(
  response: EphemeralContentResponse
): EphemeralViewerViewModel {
  return {
    uiState: "MATCHED",
    badgeLabel: "원문 일치 확인",
    tone: "success",
    badgeClass: "badge--success",
    bannerTone: "success",
    headline: "저장소 원문과 대조하여 일치함을 확인했습니다",
    explanation:
      "이 원문은 지금 화면 메모리에만 잠시 표시되며 서버 데이터베이스, 브라우저 저장소, 주소창 또는 로그에 남지 않습니다.",
    canRetry: false,
    resolution: response.source_resolution,
    content: response.content,
    context: response.context,
  };
}

export function buildEphemeralViewerStateFromError(
  error: ClaimReviewError
): EphemeralViewerViewModel {
  const sr = error.sourceResolution ?? null;
  const status = sr?.status;

  if (
    status === "REVISION_MISMATCH" ||
    status === "INVALID_LOCATOR" ||
    error.code === "SOURCE_REVISION_MISMATCH" ||
    error.code === "SOURCE_LOCATOR_INVALID"
  ) {
    const isLocator =
      status === "INVALID_LOCATOR" || error.code === "SOURCE_LOCATOR_INVALID";
    return {
      uiState: "CHANGED",
      badgeLabel: isLocator ? "원문 위치 변경" : "원문 변경 감지",
      tone: "warning",
      badgeClass: "badge--warning",
      bannerTone: "warning",
      headline: isLocator
        ? "저장소 원문 구조가 바뀌어 기존 위치에서 내용을 찾을 수 없습니다"
        : "현재 저장소 원문이 처음 확인한 시점과 달라졌습니다",
      explanation:
        "과거 확인 시점 이후 원문이 수정되었음을 뜻하며, 과거 기록이 허위이거나 사용자가 삭제했다는 의미가 아닙니다. 기존 확인 기록은 덮어쓰지 않고 보존됩니다.",
      canRetry: false,
      resolution: sr,
      content: null,
      context: null,
    };
  }

  if (
    status === "POLICY_BLOCKED" ||
    error.kind === "policy_blocked" ||
    error.kind === "deletion_pending"
  ) {
    return {
      uiState: "POLICY_BLOCKED",
      badgeLabel: "원문 열람 제한",
      tone: "danger",
      badgeClass: "badge--danger",
      bannerTone: "danger",
      headline: "저장소 공개 설정 변경·권한 회수 또는 삭제 진행으로 원문을 열람할 수 없습니다",
      explanation:
        "접근 정책에 따라 원문 조회가 제한되었습니다. 원본 삭제와는 별개이며 요약 출처 정보만 안전하게 표시합니다.",
      canRetry: false,
      resolution: sr,
      content: null,
      context: null,
    };
  }

  if (
    status === "PARTIAL_WITH_LIMIT" ||
    error.kind === "source_limit" ||
    error.code === "SOURCE_FETCH_LIMIT"
  ) {
    return {
      uiState: "LIMIT",
      badgeLabel: "조회 한도 초과",
      tone: "warning",
      badgeClass: "badge--warning",
      bannerTone: "warning",
      headline: "원문 크기가 크거나 조회 한도에 도달해 내용을 표시하지 않았습니다",
      explanation:
        "내용이 임의로 잘리는 것을 방지하기 위해 원문 표시를 중단했습니다. 출처 위치 정보는 계속 확인할 수 있습니다.",
      canRetry: false,
      resolution: sr,
      content: null,
      context: null,
    };
  }

  // UNAVAILABLE (distinguish retryable 429/503/timeout vs provider 404/410 without claiming user deletion or historical falsity)
  const retryable = Boolean(sr?.retryable ?? error.retryable);
  const isProviderNotFound =
    sr?.reason_code === "PROVIDER_OBJECT_NOT_FOUND" || !retryable;

  return {
    uiState: "UNAVAILABLE",
    badgeLabel: retryable ? "일시적 조회 불가" : "원문을 찾을 수 없음",
    tone: "neutral",
    badgeClass: "badge--neutral",
    bannerTone: "neutral",
    headline: retryable
      ? "일시적인 응답 지연으로 지금 원문을 가져올 수 없습니다"
      : "현재 저장소에서 해당 원문을 찾을 수 없습니다",
    explanation: retryable
      ? "일시적인 네트워크 또는 공급자 제한입니다. 과거 기록의 사실 여부나 사용자 삭제를 의미하지 않으며 잠시 후 다시 시도할 수 있습니다."
      : isProviderNotFound
        ? "권한 변경, 저장소 이동, 커밋 이력 변경 등 여러 원인이 있을 수 있으므로 사용자 삭제나 과거 기록의 허위로 분류하지 않습니다."
        : "현재 원문을 불러올 수 없습니다. 잠시 후 다시 확인해 주세요.",
    canRetry: retryable,
    resolution: sr,
    content: null,
    context: null,
  };
}

// =============================================================================
// Export Policy Validation
// =============================================================================

export interface ExportSelectionEvaluation {
  valid: boolean;
  eligibleClaims: ClaimSummaryItem[];
  ineligibleReason: string | null;
  requiresLimitationNotice: boolean;
  limitationNotice: string | null;
}

export function evaluateExportSelection(
  selectedClaims: ClaimSummaryItem[],
  policy: ExportPolicy
): ExportSelectionEvaluation {
  if (selectedClaims.length === 0) {
    return {
      valid: false,
      eligibleClaims: [],
      ineligibleReason: "내보낼 승인 문장을 1개 이상 선택해 주세요.",
      requiresLimitationNotice: false,
      limitationNotice: null,
    };
  }

  const nonApproved = selectedClaims.filter((c) => c.status !== "APPROVED");
  if (nonApproved.length > 0) {
    return {
      valid: false,
      eligibleClaims: [],
      ineligibleReason: `승인되지 않은 문장 ${nonApproved.length}건은 내보낼 수 없습니다.`,
      requiresLimitationNotice: false,
      limitationNotice: null,
    };
  }

  const hasUserConfirmed = selectedClaims.some(
    (c) =>
      c.computed_verification === "USER_CONFIRMED" ||
      c.computed_verification === "MIXED"
  );
  const hasUnverified = selectedClaims.some(
    (c) => c.computed_verification === "UNVERIFIED"
  );

  if (hasUnverified) {
    return {
      valid: false,
      eligibleClaims: [],
      ineligibleReason: "근거 재확인이 필요한 문장은 내보내기에 포함할 수 없습니다.",
      requiresLimitationNotice: false,
      limitationNotice: null,
    };
  }

  if (policy === "SOURCE_VERIFIED_ONLY" && hasUserConfirmed) {
    return {
      valid: false,
      eligibleClaims: [],
      ineligibleReason:
        "기본 정책에서는 원문 근거가 확인된 문장만 포함할 수 있습니다. 직접 확인 문장을 포함하려면 내보내기 정책을 변경해 주세요.",
      requiresLimitationNotice: false,
      limitationNotice: null,
    };
  }

  const requiresLimitationNotice =
    policy === "ALLOW_USER_CONFIRMED" && hasUserConfirmed;

  return {
    valid: true,
    eligibleClaims: selectedClaims,
    ineligibleReason: null,
    requiresLimitationNotice,
    limitationNotice: requiresLimitationNotice
      ? "안내: 선택한 항목에 직접 확인 근거에 기반한 문장이 포함되어 있습니다. 내보내기 결과에 검증 등급과 출처 위치 정보가 함께 기록됩니다."
      : null,
  };
}
