import {
  DEMO_PRIMARY_REPO_ID,
  DEMO_SECONDARY_REPO_ID,
  MockMemoryOpsAdapter,
} from "@/adapters/mock-memory-ops-adapter";
import type { MemoryOpsAdapter } from "@/adapters/memory-ops-adapter";
import {
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type FetchAiModelsResult,
  type SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import type {
  FactSummaryItem,
  FactSupportsResponse,
} from "@/domain/claim-review-models";
import type {
  CannotLinkConflictItem,
  DissolveWorkEventResponse,
  MergeWorkEventsResponse,
  SplitPartitionInput,
  SplitWorkEventResponse,
  UnsplitWorkEventResponse,
  WorkEventDetailResponse,
  WorkEventSummaryItem,
} from "@/domain/event-review-models";
import {
  createDefaultAnalysisLogs,
  createDefaultGenerationLogs,
  createDefaultImportLogs,
  createInitialWorkspaceState,
  createNewPipelineProject,
  deserializeLocalWorkspace,
  LOCAL_PERSISTENCE_KEY,
  renderCareerMemoryJson,
  renderCareerMemoryMarkdown,
  serializeLocalWorkspace,
} from "../engine";
import type {
  AnalysisStageLog,
  AuthAccount,
  EphemeralEvidenceView,
  ExportFileFormat,
  ExportPolicyMode,
  ExportReceipt,
  GitHubConnectionState,
  LlmConnectionConfig,
  LockedRepository,
  PipelineProject,
  ProposalItem,
  RepositoryCandidate,
} from "../types";
import type {
  AddPublicRepoResult,
  AnalysisExecutionOptions,
  AnalysisExecutionResult,
  ClaimGenerationExecutionOptions,
  DeleteProjectRepositoryResult,
  DisconnectLlmResult,
  DiscoverableGitHubRepo,
  DiscoverPublicReposResult,
  ImportExecutionOptions,
  ImportExecutionResult,
  PipelineAdapter,
  PreviewDeleteProjectResult,
  RuntimeHydrationResult,
  Step1AuthResult,
  WithdrawAccountResult,
} from "./pipeline-adapter";

/**
 * Demo / Local Prototype Pipeline Adapter.
 *
 * - Realistic end-to-end 5-step experience with zero backend dependency.
 * - Persists ONLY non-secret UI project progress to `localStorage` on user
 *   mutation (NEVER on initial unauthenticated load, NEVER storing raw API keys
 *   or OAuth tokens).
 */

const DEMO_ACCOUNT: AuthAccount = {
  userId: "usr_demo_eddy",
  displayName: "김도현",
  email: "dohyun.dev@career-memory.local",
  avatarInitials: "김도",
  workspaceId: "ws_demo_personal",
  workspaceName: "Personal Workspace",
};

const DEMO_GITHUB_CONNECTED: GitHubConnectionState = {
  status: "connected",
  accountHandle: "@dohyun-dev",
  scopeSummary:
    "공개 저장소(Public) 메타데이터·PR·커밋 활동만 읽기 전용으로 조회하며 코드 원문은 저장하지 않습니다.",
  connectedAt: "2026-12-13T09:00:00Z",
};

export const DEMO_REPOSITORIES: RepositoryCandidate[] = [
  {
    repoId: "repo_cm_core",
    fullName: "dohyun-dev/career-memory-core",
    owner: "dohyun-dev",
    name: "career-memory-core",
    visibility: "public",
    defaultBranch: "main",
    primaryLanguage: "TypeScript",
    description:
      "GitHub 공개 활동 기반 근거 검증형 Career Memory 플랫폼 (Next.js BFF + FastAPI + PostgreSQL 18)",
    lastPushedAt: "2026-12-12T14:22:00Z",
    estimatedCommits: 184,
    estimatedPullRequests: 31,
    countSource: "GITHUB_ESTIMATE",
    canonicalUrl: "https://github.com/dohyun-dev/career-memory-core",
  },
  {
    repoId: "repo_pay_ledger",
    fullName: "dohyun-dev/realtime-payment-ledger",
    owner: "dohyun-dev",
    name: "realtime-payment-ledger",
    visibility: "public",
    defaultBranch: "main",
    primaryLanguage: "Python",
    description:
      "분산 결제 원장 및 Redis 멱등성 웹훅 게이트웨이 서비스",
    lastPushedAt: "2026-11-28T08:15:00Z",
    estimatedCommits: 112,
    estimatedPullRequests: 19,
    countSource: "GITHUB_ESTIMATE",
    canonicalUrl: "https://github.com/dohyun-dev/realtime-payment-ledger",
  },
  {
    repoId: "repo_edge_telemetry",
    fullName: "dohyun-dev/edge-trace-collector",
    owner: "dohyun-dev",
    name: "edge-trace-collector",
    visibility: "public",
    defaultBranch: "main",
    primaryLanguage: "Go",
    description:
      "Cloud Run & Cloudflare Worker 저지연 OpenTelemetry 트레이스 수집기",
    lastPushedAt: "2026-10-19T18:40:00Z",
    estimatedCommits: 76,
    estimatedPullRequests: 12,
    countSource: "GITHUB_ESTIMATE",
    canonicalUrl: "https://github.com/dohyun-dev/edge-trace-collector",
  },
  {
    repoId: "repo_internal_private",
    fullName: "dohyun-dev/company-internal-secrets",
    owner: "dohyun-dev",
    name: "company-internal-secrets",
    visibility: "private",
    defaultBranch: "main",
    primaryLanguage: "Python",
    description: "사내 비공개 인프라 설정 저장소 (MVP 공개 전용 정책상 선택 불가)",
    lastPushedAt: "2026-12-11T04:00:00Z",
    estimatedCommits: 42,
    estimatedPullRequests: 8,
    countSource: "GITHUB_ESTIMATE",
    canonicalUrl: "https://github.com/dohyun-dev/company-internal-secrets",
  },
];

function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function buildProposalsForRepo(repo: LockedRepository): ProposalItem[] {
  const baseUrl = repo.canonicalUrl || `https://github.com/${repo.fullName}`;
  const repoShort = repo.name;

  return [
    {
      id: `prop_${repo.repoId}_1`,
      eventId: `evt_${repo.repoId}_1`,
      claimId: `clm_${repo.repoId}_1`,
      eventVersion: 1,
      claimVersion: 1,
      title: `PR #142 — ${repoShort} BFF 암호화 세션 쿠키 및 PKCE 인증 계층 구축`,
      anchorType: "PR",
      anchorRef: "PR #142",
      periodLabel: "2026.10 — 2026.11",
      contextRefs: ["Issue #88", "commit 9f3c2a1"],
      summaryLine:
        "PR #142 · 커밋 6개 · 파일 14개 변경(+640/−118) · 주요 경로 apps/web/src/server/bff, apps/api",
      claimText: `${repoShort} 웹 애플리케이션에 AES-256-GCM 암호화 HttpOnly 세션 쿠키와 PKCE S256 OAuth BFF 프록시를 구현해 브라우저 Web Storage 토큰 노출을 0건으로 제거했습니다.`,
      originalClaimText: `${repoShort} 웹 애플리케이션에 AES-256-GCM 암호화 HttpOnly 세션 쿠키와 PKCE S256 OAuth BFF 프록시를 구현해 브라우저 Web Storage 토큰 노출을 0건으로 제거했습니다.`,
      editHistory: [],
      userEdited: false,
      status: "pending",
      verification: "SOURCE_VERIFIED",
      atoms: [
        {
          atomId: "atom_1_1",
          atomType: "ACTION",
          text: "AES-256-GCM 암호화 HttpOnly 세션 쿠키 및 PKCE S256 BFF 프록시 구현",
          status: "SUPPORTED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_1`,
          sourceRef: "PR #142 · crypto.ts:42-98",
        },
        {
          atomId: "atom_1_2",
          atomType: "IMPACT",
          text: "브라우저 localStorage/sessionStorage 토큰 저장 0건 달성",
          status: "SUPPORTED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_1`,
          sourceRef: "PR #142 · bff-security-and-proxy.test.ts",
        },
      ],
      supportGraphEpoch: "sha256:9f3c2a1d4b7e8123",
      primaryContentUnitId: `cu_${repo.repoId}_1`,
      sourceUrl: `${baseUrl}/pull/142`,
      tags: ["Security", "OAuth PKCE", "BFF"],
      category: "인증 · 보안 아키텍처",
    },
    {
      id: `prop_${repo.repoId}_2`,
      eventId: `evt_${repo.repoId}_2`,
      claimId: `clm_${repo.repoId}_2`,
      eventVersion: 1,
      claimVersion: 1,
      title: `PR #158 — Zero-Raw Retention(방안 C) 온디맨드 근거 리졸버 설계`,
      anchorType: "PR",
      anchorRef: "PR #158",
      periodLabel: "2026.11",
      contextRefs: ["ADR-019", "PR #151"],
      summaryLine:
        "PR #158 · 커밋 5개 · 파일 11개 변경(+488/−92) · 주요 경로 apps/api/src/resolver, contracts",
      claimText:
        "원문 코드를 DB에 저장하지 않고 SHA-256 리비전 해시와 스팬 로케이터(cm-locator-v1)만으로 검토 시점에 근거를 실시간 검증하는 Zero-Raw 리졸버를 설계·구현했습니다.",
      originalClaimText:
        "원문 코드를 DB에 저장하지 않고 SHA-256 리비전 해시와 스팬 로케이터(cm-locator-v1)만으로 검토 시점에 근거를 실시간 검증하는 Zero-Raw 리졸버를 설계·구현했습니다.",
      editHistory: [],
      userEdited: false,
      status: "pending",
      verification: "SOURCE_VERIFIED",
      atoms: [
        {
          atomId: "atom_2_1",
          atomType: "TECH",
          text: "SHA-256 리비전 해시 및 cm-locator-v1 스팬 검증 리졸버 구현",
          status: "SUPPORTED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_2`,
          sourceRef: "PR #158 · resolver/service.py:110-184",
        },
        {
          atomId: "atom_2_2",
          atomType: "SCOPE",
          text: "DB 원문 코드 저장 0건 정책 강제",
          status: "SUPPORTED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_2`,
          sourceRef: "PR #158 · test_zero_raw_db_audit.py",
        },
      ],
      supportGraphEpoch: "sha256:6b21d9e0f44192aa",
      primaryContentUnitId: `cu_${repo.repoId}_2`,
      sourceUrl: `${baseUrl}/pull/158`,
      tags: ["Zero-Raw", "SHA-256", "FastAPI"],
      category: "데이터 프라이버시 · 검증",
    },
    {
      id: `prop_${repo.repoId}_3`,
      eventId: `evt_${repo.repoId}_3`,
      claimId: `clm_${repo.repoId}_3`,
      eventVersion: 1,
      claimVersion: 1,
      title: `PR #167 — 멀티 공급자 BYOK LLM 파이프라인 및 404 라이브 모델 탐색`,
      anchorType: "PR",
      anchorRef: "PR #167",
      periodLabel: "2026.11 — 2026.12",
      contextRefs: ["Issue #121"],
      summaryLine:
        "PR #167 · 커밋 4개 · 파일 9개 변경(+520/−64) · 주요 경로 apps/api/src/llm_byok, apps/web",
      claimText:
        "Gemini·Groq·Cerebras·OpenAI 4개 공급자 호환 BYOK LLM 클라이언트를 구축하고, 모델 404 오류 시 공급자 /models 엔드포인트를 실시간 조회해 대체 모델을 즉시 제안하도록 개선했습니다.",
      originalClaimText:
        "Gemini·Groq·Cerebras·OpenAI 4개 공급자 호환 BYOK LLM 클라이언트를 구축하고, 모델 404 오류 시 공급자 /models 엔드포인트를 실시간 조회해 대체 모델을 즉시 제안하도록 개선했습니다.",
      editHistory: [],
      userEdited: false,
      status: "pending",
      verification: "USER_CONFIRMED",
      atoms: [
        {
          atomId: "atom_3_1",
          atomType: "TECH",
          text: "Gemini/Groq/Cerebras/OpenAI 4개 공급자 allowlist 기반 BYOK 클라이언트 구현",
          status: "SUPPORTED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_3`,
          sourceRef: "PR #167 · llm_byok/client.py",
        },
        {
          atomId: "atom_3_2",
          atomType: "ACTION",
          text: "404 응답 시 실시간 모델 목록 탐색 및 UI 원클릭 복구 흐름 연결",
          status: "USER_CONFIRMED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_3`,
          sourceRef: "PR #167 메타데이터 요약",
        },
      ],
      supportGraphEpoch: "sha256:41f0bc9321ac7701",
      primaryContentUnitId: `cu_${repo.repoId}_3`,
      sourceUrl: `${baseUrl}/pull/167`,
      tags: ["LLM Pipeline", "BYOK", "Resilience"],
      category: "AI 워크플로우 엔지니어링",
    },
    {
      id: `prop_${repo.repoId}_4`,
      eventId: `evt_${repo.repoId}_4`,
      claimId: `clm_${repo.repoId}_4`,
      eventVersion: 1,
      claimVersion: 1,
      title: `DIRECT_COMMIT 7e4a91b — PostgreSQL 18 Transaction Pooler 커넥션 안정화`,
      anchorType: "DIRECT_COMMIT",
      anchorRef: "commit 7e4a91b",
      periodLabel: "2026.12",
      contextRefs: ["main direct commit"],
      summaryLine:
        "커밋 3개 · 파일 4개 변경(+148/−39) · 주요 경로 apps/api/src/hosted_runtime, db/migrations",
      claimText:
        "Supabase PostgreSQL 18 Transaction Pooler(:6543) 환경에서 prepared statement 충돌과 장시간 LLM 호출 중 DB 커넥션 점유 문제를 run_in_threadpool 분리 구조로 해소했습니다.",
      originalClaimText:
        "Supabase PostgreSQL 18 Transaction Pooler(:6543) 환경에서 prepared statement 충돌과 장시간 LLM 호출 중 DB 커넥션 점유 문제를 run_in_threadpool 분리 구조로 해소했습니다.",
      editHistory: [],
      userEdited: false,
      status: "pending",
      verification: "SOURCE_VERIFIED",
      atoms: [
        {
          atomId: "atom_4_1",
          atomType: "TECH",
          text: "PostgreSQL 18 Transaction Pooler 커넥션 비점유 및 threadpool 분리 적용",
          status: "SUPPORTED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_4`,
          sourceRef: "commit 7e4a91b · postgres_service.py",
        },
      ],
      supportGraphEpoch: "sha256:7e4a91bf1129aa04",
      primaryContentUnitId: `cu_${repo.repoId}_4`,
      sourceUrl: `${baseUrl}/commit/7e4a91b`,
      tags: ["PostgreSQL 18", "Supabase Pooler", "Concurrency"],
      category: "백엔드 · 데이터베이스",
    },
    {
      id: `prop_${repo.repoId}_5`,
      eventId: `evt_${repo.repoId}_5`,
      claimId: `clm_${repo.repoId}_5`,
      eventVersion: 1,
      claimVersion: 1,
      title: `PR #174 — CI/CD 경로 감지 및 빌드 속도 최적화 (수치 근거 확인 필요)`,
      anchorType: "PR",
      anchorRef: "PR #174",
      periodLabel: "2026.12",
      contextRefs: ["Issue #140"],
      summaryLine:
        "PR #174 · 커밋 2개 · 파일 3개 변경(+210/−44) · 주요 경로 scripts/detect_ci_changes.py, .github/workflows",
      claimText:
        "변경 경로 기반 선택적 CI 실행 스크립트를 도입해 전체 배포 리드타임을 85% 단축하고 인프라 비용을 절반으로 줄였습니다.",
      originalClaimText:
        "변경 경로 기반 선택적 CI 실행 스크립트를 도입해 전체 배포 리드타임을 85% 단축하고 인프라 비용을 절반으로 줄였습니다.",
      editHistory: [],
      userEdited: false,
      status: "pending",
      verification: "UNVERIFIED",
      atoms: [
        {
          atomId: "atom_5_1",
          atomType: "ACTION",
          text: "변경 경로 기반 선택적 CI 실행 스크립트(detect_ci_changes.py) 도입",
          status: "SUPPORTED",
          blockReason: null,
          contentUnitId: `cu_${repo.repoId}_5`,
          sourceRef: "PR #174 · detect_ci_changes.py",
        },
        {
          atomId: "atom_5_2",
          atomType: "METRIC",
          text: "전체 배포 리드타임 85% 단축 및 인프라 비용 절반 절감",
          status: "UNSUPPORTED",
          blockReason:
            "원문 PR/커밋에서 '85% 단축' 및 '비용 절반' 수치 근거가 확인되지 않았습니다. 수치를 제거하거나 확인된 사실로 문구를 수정해야 컨펌할 수 있습니다.",
          contentUnitId: `cu_${repo.repoId}_5`,
          sourceRef: "PR #174",
        },
      ],
      supportGraphEpoch: "sha256:00ab94cd7721ee98",
      primaryContentUnitId: `cu_${repo.repoId}_5`,
      sourceUrl: `${baseUrl}/pull/174`,
      tags: ["CI/CD", "GitHub Actions", "과장 검증 필요"],
      category: "DevOps · 개발 생산성",
    },
  ];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = window.setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        window.clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true }
    );
  });
}

function getSafeStorage(): Storage | null {
  try {
    if (
      typeof window !== "undefined" &&
      window.localStorage &&
      typeof window.localStorage.getItem === "function" &&
      typeof window.localStorage.setItem === "function"
    ) {
      return window.localStorage;
    }
  } catch {
    // Storage unavailable (private mode or restricted sandbox)
  }
  return null;
}

export class DemoPipelineAdapter implements PipelineAdapter {
  public readonly mode = "demo" as const;
  private readonly stepDelayMs: number;
  private readonly storageOverride?: Storage;

  constructor(options?: { stepDelayMs?: number; storage?: Storage }) {
    this.stepDelayMs = options?.stepDelayMs ?? 180;
    this.storageOverride = options?.storage;
  }

  private resolveStorage(): Storage | null {
    return this.storageOverride ?? getSafeStorage();
  }

  private persistDemoCompositeMembers(): void {
    const storage = this.resolveStorage();
    if (!storage) return;
    try {
      const obj: Record<string, WorkEventSummaryItem[]> = {};
      for (const [k, v] of this.demoCompositeMembers.entries()) {
        obj[k] = v;
      }
      storage.setItem("cm_demo_composite_members_v1", JSON.stringify(obj));
    } catch {
      // Ignore storage quota errors
    }
  }

  private loadDemoCompositeMembers(): void {
    const storage = this.resolveStorage();
    if (!storage) return;
    try {
      const raw = storage.getItem("cm_demo_composite_members_v1");
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, WorkEventSummaryItem[]>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (Array.isArray(v)) {
            this.demoCompositeMembers.set(k, v);
          }
        }
      }
    } catch {
      // Ignore corrupt demo cache
    }
  }

  public async hydrate(): Promise<RuntimeHydrationResult> {
    const storage = this.resolveStorage();
    const raw = storage ? storage.getItem(LOCAL_PERSISTENCE_KEY) : null;
    const saved = deserializeLocalWorkspace(raw);

    if (saved && saved.demoSignedIn) {
      this.loadDemoCompositeMembers();
      // Hydrate in-memory Step 2 workEvents map from persisted projects so reload + Step 2 actions never wipe events!
      for (const proj of saved.projects) {
        if (proj.lockedRepository && proj.workEvents.length > 0) {
          this.demoEventsByRepo.set(proj.lockedRepository.repoId, [
            ...proj.workEvents,
          ]);
        }
      }
      const llm: LlmConnectionConfig = {
        configured: saved.demoLlmConfigured,
        provider: saved.demoLlmProvider,
        model: saved.demoLlmModel,
        keyHint: saved.demoLlmKeyHint,
        consentAcknowledged: saved.demoLlmConfigured,
        verifiedAt: saved.demoLlmConfigured ? saved.savedAt : null,
        latencyMs: saved.demoLlmConfigured ? 210 : null,
        presets: DEFAULT_AI_PROVIDER_PRESETS,
      };
      if (saved.demoLlmConfigured && saved.demoLlmProvider && saved.demoLlmKeyHint) {
        this.demoSavedLlmProvider = saved.demoLlmProvider;
        this.demoSavedLlmKeyHint = saved.demoLlmKeyHint;
      }
      return {
        authStatus: "authenticated",
        csrfToken: "demo-csrf-token",
        account: DEMO_ACCOUNT,
        github: DEMO_GITHUB_CONNECTED,
        llm,
        repositories: [...this.demoRepositories],
        projects:
          saved.projects.length > 0
            ? saved.projects
            : [
                createNewPipelineProject({
                  id: "proj_primary",
                  initialStep: 1,
                }),
              ],
        activeProjectId: saved.activeProjectId ?? saved.projects[0]?.id ?? "proj_primary",
      };
    }

    const freshProject = createNewPipelineProject({
      id: "proj_primary",
      initialStep: 1,
    });
    return {
      authStatus: "unauthenticated",
      csrfToken: null,
      account: null,
      github: {
        status: "disconnected",
        accountHandle: null,
        scopeSummary:
          "공개 저장소 메타데이터·PR·커밋 활동만 읽기 전용으로 확인하며 코드 원문은 저장하지 않습니다.",
        connectedAt: null,
      },
      llm: {
        configured: false,
        provider: null,
        model: null,
        keyHint: null,
        consentAcknowledged: false,
        verifiedAt: null,
        latencyMs: null,
        presets: DEFAULT_AI_PROVIDER_PRESETS,
      },
      repositories: [],
      projects: [freshProject],
      activeProjectId: freshProject.id,
    };
  }

  public async signInAndConnectGitHub(): Promise<Step1AuthResult> {
    await sleep(Math.min(this.stepDelayMs, 120));
    return {
      ok: true,
      account: DEMO_ACCOUNT,
      github: {
        ...DEMO_GITHUB_CONNECTED,
        connectedAt: new Date().toISOString(),
      },
      repositories: [...this.demoRepositories],
      csrfToken: "demo-csrf-token",
    };
  }

  public async signOut(): Promise<void> {
    const storage = this.resolveStorage();
    storage?.removeItem(LOCAL_PERSISTENCE_KEY);
    storage?.removeItem("cm_demo_composite_members_v1");
    this.demoEventsByRepo.clear();
    this.demoCompositeMembers.clear();
    this.demoSplitParents.clear();
    this.demoFactsByEvent.clear();
    this.demoCannotLinkConstraints.length = 0;
    this.demoRepositories = [...DEMO_REPOSITORIES];
  }

  public async withdrawAccount(): Promise<WithdrawAccountResult> {
    await this.signOut();
    this.demoSavedLlmProvider = null;
    this.demoSavedLlmKeyHint = null;
    return { ok: true };
  }

  private demoSavedLlmProvider: AiProviderId | null = null;
  private demoSavedLlmKeyHint: string | null = null;

  public async saveLlmConfig(input: {
    provider: AiProviderId;
    model: string;
    apiKey?: string;
    useSavedKey?: boolean;
  }): Promise<SaveAiConfigResult> {
    await sleep(Math.min(this.stepDelayMs, 140));
    const trimmedKey = (input.apiKey ?? "").trim();
    const trimmedModel = input.model.trim();
    const reusingSaved =
      Boolean(input.useSavedKey) &&
      trimmedKey.length === 0 &&
      this.demoSavedLlmProvider === input.provider &&
      Boolean(this.demoSavedLlmKeyHint);

    if (!reusingSaved) {
      if (trimmedKey.length < 8 || trimmedKey.toLowerCase().startsWith("invalid")) {
        return {
          ok: false,
          error_code: input.useSavedKey ? "SAVED_API_KEY_UNAVAILABLE" : "AI_AUTH_FAILED",
          message: input.useSavedKey
            ? "저장된 동일 공급자의 API 키를 찾을 수 없습니다. API 키를 새로 입력해 주세요."
            : "API 키 인증에 실패했습니다(401). 공급자 콘솔에서 발급한 유효한 키인지 확인해 주세요.",
        };
      }
    }

    if (
      input.provider === "gemini" &&
      trimmedModel.toLowerCase().includes("3.8")
    ) {
      return {
        ok: false,
        error_code: "AI_MODEL_NOT_FOUND",
        message: `선택한 모델(${trimmedModel})을 현재 API 키에서 찾을 수 없습니다(404). 아래 실시간 조회된 사용 가능 모델을 클릭해 바로 선택하세요.`,
        available_models: [
          "gemini-3.5-flash-lite",
          "gemini-3.1-flash-lite",
        ],
      };
    }

    const now = new Date().toISOString();
    const keyHint = reusingSaved
      ? this.demoSavedLlmKeyHint!
      : maskApiKey(trimmedKey);
    this.demoSavedLlmProvider = input.provider;
    this.demoSavedLlmKeyHint = keyHint;
    return {
      ok: true,
      configured: true,
      provider: input.provider,
      model: trimmedModel,
      key_hint: keyHint,
      consent_acknowledged: true,
      updated_at: now,
      latency_ms: 194,
      presets: DEFAULT_AI_PROVIDER_PRESETS,
    };
  }

  public async listAvailableAiModels(input: {
    provider: AiProviderId;
    apiKey?: string;
    model?: string;
  }): Promise<FetchAiModelsResult> {
    await sleep(Math.min(this.stepDelayMs, 80));
    const preset =
      DEFAULT_AI_PROVIDER_PRESETS.find((p) => p.provider === input.provider) ??
      DEFAULT_AI_PROVIDER_PRESETS[0];
    const trimmedKey = (input.apiKey ?? "").trim();
    const trimmedModel = (input.model ?? "").trim() || null;

    if (trimmedKey && trimmedKey.toLowerCase().startsWith("invalid")) {
      return {
        ok: false,
        provider: input.provider,
        models: [...preset.models],
        default_model: preset.default_model,
        deprecated_removed: [],
        current_model: trimmedModel,
        current_model_available: null,
        recommended_model: preset.default_model,
        source: "fallback",
        latency_ms: 42,
        error_code: "AI_AUTH_INVALID",
        message: "API 키 인증에 실패했습니다. 키를 확인해 주세요.",
      };
    }

    const demoDeprecatedByProvider: Record<AiProviderId, string[]> = {
      gemini: ["gemini-2.5-flash", "gemini-2.5-flash-lite"],
      groq: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
      cerebras: ["gemma-4-31b", "llama3.1-8b"],
      openai: ["gpt-5", "gpt-5-mini"],
    };

    const models = [...preset.models];
    const deprecatedRemoved = [...demoDeprecatedByProvider[input.provider]];
    const currentAvailable =
      trimmedModel === null ? null : models.includes(trimmedModel);
    if (
      trimmedModel &&
      currentAvailable === false &&
      !deprecatedRemoved.includes(trimmedModel)
    ) {
      deprecatedRemoved.unshift(trimmedModel);
    }

    return {
      ok: true,
      provider: input.provider,
      models,
      default_model: preset.default_model,
      deprecated_removed: deprecatedRemoved,
      current_model: trimmedModel,
      current_model_available: currentAvailable,
      recommended_model: preset.default_model,
      source: "live",
      latency_ms: 68,
      error_code: null,
      message: `실시간 사용 가능한 모델 ${models.length}개를 불러왔습니다. (중단·비추천 모델 ${deprecatedRemoved.length}건 자동 제외)`,
    };
  }

  public async disconnectLlmConfig(): Promise<DisconnectLlmResult> {
    this.demoSavedLlmProvider = null;
    this.demoSavedLlmKeyHint = null;
    return {
      ok: true,
      llm: {
        configured: false,
        provider: null,
        model: null,
        keyHint: null,
        consentAcknowledged: false,
        verifiedAt: null,
        latencyMs: null,
        presets: DEFAULT_AI_PROVIDER_PRESETS,
      },
    };
  }

  public async refreshRepositories(): Promise<RepositoryCandidate[]> {
    return [...this.demoRepositories];
  }

  public async discoverPublicGitHubRepos(options?: {
    owner?: string;
    query?: string;
  }): Promise<DiscoverPublicReposResult> {
    const targetOwner = (options?.owner?.trim() || "dohyun-dev").replace(/^@/, "");
    const q = (options?.query ?? "").trim().toLowerCase();
    const addedByName = new Map(
      this.demoRepositories.map((r) => [r.fullName.toLowerCase(), r.repoId])
    );
    const catalog: DiscoverableGitHubRepo[] = [
      ...DEMO_REPOSITORIES.filter((r) => r.visibility === "public").map((r) => ({
        providerResourceId: r.repoId,
        fullName: r.fullName,
        description: r.description,
        primaryLanguage: r.primaryLanguage,
        defaultBranch: r.defaultBranch,
        htmlUrl: r.canonicalUrl,
        pushedAt: r.lastPushedAt,
        alreadyAdded: addedByName.has(r.fullName.toLowerCase()),
        sourceResourceId: addedByName.get(r.fullName.toLowerCase()) ?? null,
      })),
      {
        providerResourceId: "gh_demo_extra_1",
        fullName: `${targetOwner}/distributed-kv-raft`,
        description: "Raft 합의 알고리즘 기반 분산 Key-Value 스토어 및 장애 복구 벤치마크",
        primaryLanguage: "Go",
        defaultBranch: "main",
        htmlUrl: `https://github.com/${targetOwner}/distributed-kv-raft`,
        pushedAt: "2026-12-08T10:00:00Z",
        alreadyAdded: addedByName.has(
          `${targetOwner}/distributed-kv-raft`.toLowerCase()
        ),
        sourceResourceId:
          addedByName.get(`${targetOwner}/distributed-kv-raft`.toLowerCase()) ??
          null,
      },
    ];
    const filtered = q
      ? catalog.filter(
          (item) =>
            item.fullName.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q) ||
            item.primaryLanguage.toLowerCase().includes(q)
        )
      : catalog;
    return {
      ok: true,
      githubLogin: "dohyun-dev",
      targetOwner,
      items: filtered,
    };
  }

  public async addPublicGitHubRepo(
    repositoryFullName: string
  ): Promise<AddPublicRepoResult> {
    const cleaned = repositoryFullName
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    const parts = cleaned.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return {
        ok: false,
        error: "owner/repo 형식으로 공개 저장소 이름을 입력해 주세요.",
      };
    }
    const [owner, name] = parts;
    const existing = this.demoRepositories.find(
      (r) => r.fullName.toLowerCase() === cleaned.toLowerCase()
    );
    if (existing) {
      return {
        ok: true,
        repository: existing,
        repositories: [...this.demoRepositories],
        readdedAfterPurge: false,
      };
    }
    const preset = DEMO_REPOSITORIES.find(
      (r) => r.fullName.toLowerCase() === cleaned.toLowerCase()
    );
    const created: RepositoryCandidate = preset
      ? {
          ...preset,
          repoId: `${preset.repoId}_readded_${Date.now().toString(36)}`,
        }
      : {
          repoId: `repo_custom_${Date.now().toString(36)}`,
          fullName: `${owner}/${name}`,
          owner,
          name,
          visibility: "public",
          defaultBranch: "main",
          primaryLanguage: "TypeScript",
          description: `${owner}/${name} 공개 GitHub 저장소`,
          lastPushedAt: new Date().toISOString(),
          estimatedCommits: 24,
          estimatedPullRequests: 6,
          countSource: "GITHUB_ESTIMATE",
          canonicalUrl: `https://github.com/${owner}/${name}`,
        };
    this.demoRepositories = [created, ...this.demoRepositories];
    return {
      ok: true,
      repository: created,
      repositories: [...this.demoRepositories],
      readdedAfterPurge: Boolean(preset),
    };
  }

  public async previewDeleteProjectRepository(
    repoId: string
  ): Promise<PreviewDeleteProjectResult> {
    const events = this.demoEventsByRepo.get(repoId) ?? [];
    return {
      ok: true,
      impact: {
        workEvents: events.length,
        facts: events.length * 2,
        claims: events.length,
        exports: 0,
        sourceObjects: events.length * 3,
      },
    };
  }

  public async deleteProjectRepository(
    repoId: string
  ): Promise<DeleteProjectRepositoryResult> {
    this.demoEventsByRepo.delete(repoId);
    this.demoRepositories = this.demoRepositories.filter(
      (r) => r.repoId !== repoId
    );
    return { ok: true, jobId: `demo-del-${repoId}` };
  }

  private demoRepositories: RepositoryCandidate[] = [...DEMO_REPOSITORIES];
  private readonly demoEventsByRepo = new Map<string, WorkEventSummaryItem[]>();
  private readonly demoCompositeMembers = new Map<string, WorkEventSummaryItem[]>();
  private readonly demoSplitParents = new Map<string, WorkEventSummaryItem>();
  private readonly demoFactsByEvent = new Map<string, FactSummaryItem[]>();
  private readonly demoCannotLinkConstraints: Array<{
    constraint_id: string;
    left_event_id: string;
    right_event_id: string;
    origin: "SPLIT" | "USER" | "POLICY";
    status: "ACTIVE" | "REVOKED";
  }> = [];
  private readonly demoMemoryOps = new MockMemoryOpsAdapter({ latencyMs: 5 });

  private mapDemoRepoToMockMemoryId(repoId: string | null | undefined): string | null {
    if (!repoId) return null;
    if (repoId === "repo_cm_core") return DEMO_PRIMARY_REPO_ID;
    if (repoId === "repo_pay_ledger" || repoId === "repo_edge_telemetry") {
      return DEMO_SECONDARY_REPO_ID;
    }
    return repoId;
  }

  public getMemoryOpsAdapter(): MemoryOpsAdapter {
    const inner = this.demoMemoryOps;
    const mapId = (id: string | null | undefined) =>
      this.mapDemoRepoToMockMemoryId(id);
    return {
      searchMemory: (query) =>
        inner.searchMemory({
          ...query,
          source_resource_id: mapId(query.source_resource_id),
        }),
      previewSourceDeletion: async (sourceResourceId) => {
        const res = await inner.previewSourceDeletion(
          mapId(sourceResourceId) ?? DEMO_PRIMARY_REPO_ID
        );
        if (!res.ok) return res;
        return {
          ok: true,
          data: {
            ...res.data,
            source_resource_id: sourceResourceId,
          },
        };
      },
      confirmSourceDeletion: (input) =>
        inner.confirmSourceDeletion({
          ...input,
          source_resource_id:
            mapId(input.source_resource_id) ?? DEMO_PRIMARY_REPO_ID,
        }),
      getDeletionJobStatus: (jobId) => inner.getDeletionJobStatus(jobId),
      getQuotaStatus: (query) =>
        inner.getQuotaStatus({
          source_resource_id: mapId(query?.source_resource_id),
        }),
    };
  }

  private ensureDemoWorkEvents(repo: LockedRepository): WorkEventSummaryItem[] {
    const existing = this.demoEventsByRepo.get(repo.repoId);
    if (existing) return existing;
    const baseProposals = buildProposalsForRepo(repo);
    const created: WorkEventSummaryItem[] = baseProposals.map((p, idx) => {
      const isDirect = p.anchorType === "DIRECT_COMMIT";
      const parsedPrMatch = p.anchorRef.match(/#(\d+)/);
      const prNum = isDirect
        ? null
        : parsedPrMatch
          ? Number(parsedPrMatch[1])
          : 142 + idx * 8;
      return {
        event_id: p.eventId,
        workspace_id: DEMO_ACCOUNT.workspaceId,
        source_resource_id: repo.repoId,
        anchor_mode: isDirect ? "DIRECT_COMMIT" : "PR",
        status: "CANDIDATE",
        version: 1,
        etag: '"v1"',
        is_active_top_level: true,
        title: p.title,
        problem: null,
        action: null,
        outcome: null,
        created_by: "RULE",
        occurred_start_at: `2026-${String(10 + Math.min(2, idx)).padStart(2, "0")}-05T09:00:00Z`,
        occurred_end_at: `2026-${String(10 + Math.min(2, idx)).padStart(2, "0")}-12T18:00:00Z`,
        reviewed_at: null,
        updated_at: "2026-12-13T09:00:00Z",
        review_flags: isDirect
          ? ["DIRECT_COMMIT_ASSOCIATION_CONFIRMATION_NEEDED"]
          : idx === 1
            ? ["MIXED_PURPOSE_SIGNALS", "MULTIPLE_LINKED_ISSUES"]
            : [],
        allowed_actions: ["CONFIRM", "EDIT", "REJECT", "SPLIT", "MERGE"],
        evidence_count: isDirect ? 2 : 4 + idx,
        context_count: p.contextRefs.length,
        direct_commit_badge: isDirect
          ? {
              badge_code: "DIRECT_DEFAULT_BRANCH_NO_PR",
              label: "PR 없음 · default branch 직접 반영",
              default_branch: repo.defaultBranch || "main",
              abbreviated_sha: "7a4b9e1",
              committed_at: "2026-12-02T11:30:00Z",
              pr_association_state: "NO_MATCH_OBSERVED",
              no_match_observed_means_definitely_no_pr: false,
              requires_user_confirmation: true,
            }
          : null,
        composite_summary: null,
        activity_summary: {
          activity_kind: isDirect ? "DIRECT_COMMIT" : "PULL_REQUEST",
          pr_number: prNum,
          pr_state: isDirect ? null : "MERGED",
          commit_count: isDirect ? 1 : 3 + idx,
          changed_files: isDirect ? 2 : 6 + idx * 2,
          additions: isDirect ? 84 : 240 + idx * 80,
          deletions: isDirect ? 12 : 45 + idx * 15,
          top_paths: ["apps/web/src", "apps/api/src"],
          labels: p.tags,
          html_url: p.sourceUrl,
          summary_line: p.summaryLine,
          commit_subjects: isDirect
            ? [p.title.replace(/^DIRECT_COMMIT\s+\S+\s+[—-]\s*/, "")]
            : [
                `${p.title.replace(/^PR #\d+\s+[—-]\s*/, "")} 핵심 구현`,
                "단위·통합 테스트 및 예외 처리 보강",
              ],
        },
        policy_state: { status: "ACTIVE" },
      };
    });
    this.demoEventsByRepo.set(repo.repoId, created);
    return created;
  }

  private findRepoEvents(eventId: string): {
    repoId: string;
    list: WorkEventSummaryItem[];
  } | null {
    for (const [repoId, list] of this.demoEventsByRepo.entries()) {
      if (list.some((e) => e.event_id === eventId)) {
        return { repoId, list };
      }
    }
    return null;
  }

  public async rewindPipeline(input: {
    repoId: string;
    targetStep: 1 | 2 | 3;
  }): Promise<{ ok: boolean; rewindTimestamp?: string }> {
    const repoEvents = this.demoEventsByRepo.get(input.repoId) ?? [];
    const repoEventIds = new Set(repoEvents.map((e) => e.event_id));
    if (input.targetStep === 1) {
      this.demoEventsByRepo.delete(input.repoId);
      for (const evId of repoEventIds) {
        this.demoCompositeMembers.delete(evId);
        this.demoFactsByEvent.delete(evId);
      }
      for (let i = this.demoCannotLinkConstraints.length - 1; i >= 0; i -= 1) {
        const c = this.demoCannotLinkConstraints[i];
        if (repoEventIds.has(c.left_event_id) || repoEventIds.has(c.right_event_id)) {
          this.demoCannotLinkConstraints.splice(i, 1);
        }
      }
      this.persistDemoCompositeMembers();
    } else if (input.targetStep === 2) {
      for (const evId of repoEventIds) {
        this.demoFactsByEvent.delete(evId);
      }
    }
    return { ok: true, rewindTimestamp: new Date().toISOString() };
  }

  public async refreshWorkEvents(repoId: string): Promise<WorkEventSummaryItem[]> {
    return [...(this.demoEventsByRepo.get(repoId) ?? [])];
  }

  public async getWorkEventDetail(
    eventId: string
  ): Promise<{ ok: boolean; detail?: WorkEventDetailResponse; error?: string }> {
    const found = this.findRepoEvents(eventId);
    const ev = found?.list.find((e) => e.event_id === eventId);
    if (!ev) return { ok: false, error: "작업 단위를 찾을 수 없습니다." };
    const members = this.demoCompositeMembers.get(eventId) ?? [];
    const detail: WorkEventDetailResponse = {
      ...ev,
      primary_anchor_source_object_id:
        ev.anchor_mode === "USER_COMPOSITE" ? null : `so_${ev.event_id}`,
      anchor_scope: { kind: ev.anchor_mode },
      evidence_memberships:
        ev.anchor_mode === "USER_COMPOSITE"
          ? []
          : [
              {
                membership_id: `em_${ev.event_id}_1`,
                source_object_id: `so_${ev.event_id}_1`,
                object_type:
                  ev.anchor_mode === "DIRECT_COMMIT" ? "COMMIT" : "PULL_REQUEST",
                provider_object_id: `prov_${ev.event_id}_1`,
                relation_class: "MUST_LINK",
                relation_type: "ANCHOR_PRIMARY",
                origin: "SOURCE",
                title: `${ev.title} (핵심 구현 변경)`,
                subtitle: "파일 4개 변경(+148/−39) · apps/api/src",
                html_url: ev.activity_summary?.html_url ?? null,
                file_paths: ["apps/api/src/core.py"],
                content_unit_id: `cu_${ev.event_id}_1`,
                content_unit_ids: [`cu_${ev.event_id}_1`, `cu_${ev.event_id}_1b`],
                occurred_at: ev.occurred_start_at,
              },
              {
                membership_id: `em_${ev.event_id}_2`,
                source_object_id: `so_${ev.event_id}_2`,
                object_type: "COMMIT",
                provider_object_id: `prov_${ev.event_id}_2`,
                relation_class: "MUST_LINK",
                relation_type: "PR_COMMIT",
                origin: "SOURCE",
                title: "테스트 케이스 및 BFF 연동 보강",
                subtitle: "파일 2개 변경(+64/−12) · apps/web/src",
                html_url: ev.activity_summary?.html_url ?? null,
                file_paths: ["apps/web/src/adapter.ts"],
                content_unit_id: `cu_${ev.event_id}_2`,
                occurred_at: ev.occurred_end_at,
              },
              ...(ev.anchor_mode === "DIRECT_COMMIT"
                ? []
                : [
                    {
                      membership_id: `em_${ev.event_id}_3`,
                      source_object_id: `so_${ev.event_id}_3`,
                      object_type: "COMMIT" as const,
                      provider_object_id: `prov_${ev.event_id}_3`,
                      relation_class: "MUST_LINK" as const,
                      relation_type: "PR_COMMIT",
                      origin: "SOURCE" as const,
                      title: "문서화 및 CI 회귀 검증 추가",
                      subtitle: "파일 2개 변경(+38/−4) · docs, tests",
                      html_url: ev.activity_summary?.html_url ?? null,
                      file_paths: ["tests/regression.test.ts"],
                      content_unit_id: `cu_${ev.event_id}_3`,
                      occurred_at: ev.occurred_end_at,
                    },
                  ]),
            ],
      context_relations:
        ev.context_count > 0
          ? [
              {
                membership_id: `ctx_${ev.event_id}_1`,
                source_object_id: `so_issue_${ev.event_id}`,
                object_type: "ISSUE",
                provider_object_id: "issue_88",
                relation_class: "CONTEXT_ONLY",
                relation_type: "REFERENCED_ISSUE",
                origin: "SOURCE",
                title: "관련 이슈 참조 (배경 문맥 전용 · 자동 병합 제외)",
                rationale: "Issue reference는 CONTEXT_ONLY로만 기록됩니다.",
              },
            ]
          : [],
      cannot_link_constraints: {
        source_object_ids: [],
        peer_event_ids: [],
        constraints: [],
      },
      composite_details:
        ev.anchor_mode === "USER_COMPOSITE"
          ? {
              member_count: members.length,
              merge_reason: ev.composite_summary?.merge_reason ?? "사용자 병합",
              regeneration_status: "COMPLETE",
              superseded_by_composite_id: null,
              members: members.map((m) => ({
                member_event_id: m.event_id,
                member_version: m.version,
                anchor_mode:
                  m.anchor_mode === "USER_COMPOSITE" ? "PR" : m.anchor_mode,
                title: m.title,
                status_at_merge: m.status,
                current_status: "SUPERSEDED",
                evidence_count: m.evidence_count,
                occurred_start_at: m.occurred_start_at,
                occurred_end_at: m.occurred_end_at,
                direct_commit_badge: m.direct_commit_badge,
              })),
            }
          : null,
      downstream_impact: {
        fact_count: 2,
        claim_count: 1,
        export_count: 0,
        stale_fact_count: 0,
        stale_claim_count: 0,
        processing_status: "COMPLETE",
      },
      version_history: [
        {
          version: ev.version,
          status: ev.status,
          action: "CREATED",
          actor: ev.created_by,
          reason: null,
          created_at: ev.updated_at,
        },
      ],
      review_actions: [],
    };
    return { ok: true, detail };
  }

  public async confirmWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: (completed: number, total: number) => void }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    const repoId = events[0]?.source_resource_id;
    if (!repoId) return { ok: true, workEvents: [] };
    options?.onProgress?.(0, events.length);
    const ids = new Set(events.map((e) => e.event_id));
    const list = (this.demoEventsByRepo.get(repoId) ?? []).map((e) =>
      ids.has(e.event_id) && (e.status === "CANDIDATE" || e.status === "STALE")
        ? { ...e, status: "CONFIRMED" as const, version: e.version + 1, etag: `"v${e.version + 1}"` }
        : e
    );
    this.demoEventsByRepo.set(repoId, list);
    options?.onProgress?.(events.length, events.length);
    return { ok: true, workEvents: [...list] };
  }

  public async editWorkEvent(input: {
    event: WorkEventSummaryItem;
    title: string;
    problem: string | null;
    action: string | null;
    outcome: string | null;
  }): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    const repoId = input.event.source_resource_id;
    const list = (this.demoEventsByRepo.get(repoId) ?? []).map((e) =>
      e.event_id === input.event.event_id
        ? {
            ...e,
            title: input.title,
            problem: input.problem,
            action: input.action,
            outcome: input.outcome,
            status: "CANDIDATE" as const,
            created_by: "USER" as const,
            version: e.version + 1,
            etag: `"v${e.version + 1}"`,
            updated_at: new Date().toISOString(),
          }
        : e
    );
    this.demoEventsByRepo.set(repoId, list);
    return { ok: true, workEvents: [...list] };
  }

  public async excludeWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: (completed: number, total: number) => void }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    const repoId = events[0]?.source_resource_id;
    if (!repoId) return { ok: true, workEvents: [] };
    const compositeAttempt = events.filter(
      (e) => e.anchor_mode === "USER_COMPOSITE" && e.status !== "REJECTED"
    );
    const targets = events.filter(
      (e) => e.status !== "REJECTED" && e.anchor_mode !== "USER_COMPOSITE"
    );
    if (targets.length === 0) {
      return {
        ok: false,
        error:
          compositeAttempt.length > 0
            ? "병합된 작업(USER_COMPOSITE)은 직접 제외할 수 없습니다. 먼저 '병합 해제'를 실행해 주세요."
            : "제외할 수 있는 작업 단위가 없습니다.",
      };
    }
    options?.onProgress?.(0, targets.length);
    const ids = new Set(targets.map((e) => e.event_id));
    const list = (this.demoEventsByRepo.get(repoId) ?? []).map((e) =>
      ids.has(e.event_id)
        ? { ...e, status: "REJECTED" as const, version: e.version + 1, etag: `"v${e.version + 1}"` }
        : e
    );
    this.demoEventsByRepo.set(repoId, list);
    options?.onProgress?.(targets.length, targets.length);
    if (compositeAttempt.length > 0) {
      return {
        ok: false,
        workEvents: [...list],
        error: `${targets.length}건 제외 완료 · 병합된 작업(USER_COMPOSITE) ${compositeAttempt.length}건은 '병합 해제' 후 제외할 수 있습니다.`,
      };
    }
    return { ok: true, workEvents: [...list] };
  }

  public async restoreWorkEvents(
    events: WorkEventSummaryItem[],
    options?: { onProgress?: (completed: number, total: number) => void }
  ): Promise<{ ok: boolean; workEvents?: WorkEventSummaryItem[]; error?: string }> {
    const repoId = events[0]?.source_resource_id;
    if (!repoId) return { ok: true, workEvents: [] };
    options?.onProgress?.(0, events.length);
    const ids = new Set(events.map((e) => e.event_id));
    const list = (this.demoEventsByRepo.get(repoId) ?? []).map((e) =>
      ids.has(e.event_id) && e.status === "REJECTED"
        ? {
            ...e,
            status: "CANDIDATE" as const,
            version: e.version + 1,
            etag: `"v${e.version + 1}"`,
          }
        : e
    );
    this.demoEventsByRepo.set(repoId, list);
    options?.onProgress?.(events.length, events.length);
    return { ok: true, workEvents: [...list] };
  }

  public async splitWorkEvent(input: {
    event: WorkEventSummaryItem;
    partitions: SplitPartitionInput[];
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: SplitWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }> {
    if (input.partitions.length < 2) {
      return { ok: false, error: "분할하려면 최소 2개 이상의 범위를 지정해야 합니다." };
    }
    const repoId = input.event.source_resource_id;
    const now = new Date().toISOString();
    const created: WorkEventSummaryItem[] = input.partitions.map((part, idx) => ({
      ...input.event,
      event_id: `${input.event.event_id}_seg_${idx + 1}_${Date.now().toString(36)}`,
      anchor_mode:
        input.event.anchor_mode === "DIRECT_COMMIT" ? "DIRECT_COMMIT" : "PR_SEGMENT",
      status: "CANDIDATE",
      version: 1,
      etag: '"v1"',
      title: part.title.trim() || `${input.event.title} (분할 #${idx + 1})`,
      created_by: "USER",
      evidence_count: Math.max(1, part.source_object_ids.length),
      review_flags: [],
      allowed_actions: ["CONFIRM", "EDIT", "REJECT", "MERGE"],
      split_parent_event_id: input.event.event_id,
      updated_at: now,
    }));
    this.demoSplitParents.set(input.event.event_id, { ...input.event });
    const current = this.demoEventsByRepo.get(repoId) ?? [];
    const next = current.flatMap((e) =>
      e.event_id === input.event.event_id ? created : [e]
    );
    this.demoEventsByRepo.set(repoId, next);
    // Mirror OD-007 backend semantics: record pairwise SPLIT CANNOT_LINK between siblings
    for (let i = 0; i < created.length; i += 1) {
      for (let j = i + 1; j < created.length; j += 1) {
        const [leftId, rightId] =
          created[i].event_id < created[j].event_id
            ? [created[i].event_id, created[j].event_id]
            : [created[j].event_id, created[i].event_id];
        this.demoCannotLinkConstraints.push({
          constraint_id: `cl_${Date.now().toString(36)}_${i}_${j}`,
          left_event_id: leftId,
          right_event_id: rightId,
          origin: "SPLIT",
          status: "ACTIVE",
        });
      }
    }
    return { ok: true, workEvents: [...next] };
  }

  public async unsplitWorkEvent(input: {
    event: WorkEventSummaryItem;
    reason?: string;
  }): Promise<{
    ok: boolean;
    result?: UnsplitWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }> {
    const parentId = input.event.split_parent_event_id;
    if (!parentId) {
      return {
        ok: false,
        error: "원본 작업 단위를 찾을 수 없어 분할을 취소할 수 없습니다.",
      };
    }
    const repoId = input.event.source_resource_id;
    const current = this.demoEventsByRepo.get(repoId) ?? [];
    const siblingIds = new Set(
      current
        .filter((e) => e.split_parent_event_id === parentId)
        .map((e) => e.event_id)
    );
    siblingIds.add(input.event.event_id);

    for (const [compId, members] of this.demoCompositeMembers.entries()) {
      const compIsActive = current.some(
        (e) => e.event_id === compId && e.anchor_mode === "USER_COMPOSITE"
      );
      if (
        compIsActive &&
        members.some((m) => m.split_parent_event_id === parentId)
      ) {
        return {
          ok: false,
          error:
            "분할된 파트 중 하나 이상이 현재 병합된 작업에 포함되어 있습니다. 먼저 '병합 해제'를 실행해 주세요.",
        };
      }
    }

    const now = new Date().toISOString();
    const savedParent = this.demoSplitParents.get(parentId);
    const restoredParent: WorkEventSummaryItem = savedParent
      ? {
          ...savedParent,
          status: "CANDIDATE",
          version: savedParent.version + 2,
          etag: `"v${savedParent.version + 2}"`,
          updated_at: now,
          split_parent_event_id: null,
        }
      : {
          ...input.event,
          event_id: parentId,
          anchor_mode:
            input.event.anchor_mode === "DIRECT_COMMIT" ? "DIRECT_COMMIT" : "PR",
          status: "CANDIDATE",
          version: input.event.version + 1,
          etag: `"v${input.event.version + 1}"`,
          title: input.event.title.replace(/\s*[—-]\s*파트\s*\d+$/, ""),
          allowed_actions: ["CONFIRM", "EDIT", "REJECT", "SPLIT", "MERGE"],
          split_parent_event_id: null,
          updated_at: now,
        };

    for (const c of this.demoCannotLinkConstraints) {
      if (
        c.status === "ACTIVE" &&
        c.origin === "SPLIT" &&
        siblingIds.has(c.left_event_id) &&
        siblingIds.has(c.right_event_id)
      ) {
        c.status = "REVOKED";
      }
    }

    const next: WorkEventSummaryItem[] = [];
    let inserted = false;
    for (const ev of current) {
      if (siblingIds.has(ev.event_id)) {
        if (!inserted) {
          next.push(restoredParent);
          inserted = true;
        }
      } else {
        next.push(ev);
      }
    }
    if (!inserted) {
      next.unshift(restoredParent);
    }
    this.demoEventsByRepo.set(repoId, next);
    return { ok: true, workEvents: [...next] };
  }

  public async mergeWorkEvents(input: {
    members: WorkEventSummaryItem[];
    title: string;
    reason?: string;
    revokeCannotLinkConstraintIds?: string[];
  }): Promise<{
    ok: boolean;
    result?: MergeWorkEventsResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
    cannotLinkConflicts?: CannotLinkConflictItem[];
  }> {
    if (input.members.length < 2) {
      return { ok: false, error: "병합하려면 최소 2개 이상의 활성 작업이 필요합니다." };
    }
    if (input.members.some((m) => m.anchor_mode === "USER_COMPOSITE")) {
      return {
        ok: false,
        error: "이미 병합된 USER_COMPOSITE 작업은 중첩 병합할 수 없습니다.",
      };
    }
    if (
      input.revokeCannotLinkConstraintIds &&
      input.revokeCannotLinkConstraintIds.length > 0
    ) {
      const revokeSet = new Set(input.revokeCannotLinkConstraintIds);
      for (const c of this.demoCannotLinkConstraints) {
        if (revokeSet.has(c.constraint_id) && c.origin !== "POLICY") {
          c.status = "REVOKED";
        }
      }
    }
    const selectedIds = new Set(input.members.map((m) => m.event_id));
    const activeConflicts: CannotLinkConflictItem[] = this.demoCannotLinkConstraints
      .filter(
        (c) =>
          c.status === "ACTIVE" &&
          selectedIds.has(c.left_event_id) &&
          selectedIds.has(c.right_event_id)
      )
      .map((c) => ({
        conflict_kind: "PAIRWISE_EVENT_CANNOT_LINK",
        left_event_id: c.left_event_id,
        right_event_id: c.right_event_id,
        source_object_id: null,
        constraint_id: c.constraint_id,
        origin: c.origin,
        rationale_code:
          c.origin === "SPLIT" ? "SPLIT_SIBLING_CANNOT_LINK" : "USER_CANNOT_LINK",
      }));
    if (activeConflicts.length > 0) {
      return {
        ok: false,
        error:
          "선택한 작업 사이에 이전에 분할(SPLIT)하여 생성된 분리 제약(CANNOT_LINK)이 활성화되어 있어 기본 병합이 차단되었습니다.",
        cannotLinkConflicts: activeConflicts,
      };
    }
    const repoId = input.members[0].source_resource_id;
    const now = new Date().toISOString();
    const compId = `evt_comp_${Date.now().toString(36)}`;
    const memberIds = new Set(input.members.map((m) => m.event_id));
    const composite: WorkEventSummaryItem = {
      event_id: compId,
      workspace_id: DEMO_ACCOUNT.workspaceId,
      source_resource_id: repoId,
      anchor_mode: "USER_COMPOSITE",
      status: "CANDIDATE",
      version: 1,
      etag: '"v1"',
      is_active_top_level: true,
      title: input.title.trim(),
      problem: null,
      action: null,
      outcome: null,
      created_by: "USER",
      occurred_start_at: input.members[0].occurred_start_at,
      occurred_end_at: input.members[input.members.length - 1].occurred_end_at,
      reviewed_at: now,
      updated_at: now,
      review_flags: [],
      allowed_actions: ["CONFIRM", "EDIT", "DISSOLVE"],
      evidence_count: 0,
      context_count: input.members.reduce((sum, m) => sum + m.context_count, 0),
      direct_commit_badge: null,
      composite_summary: {
        member_count: input.members.length,
        badge_label: `${input.members.length}개 Event를 사용자가 병합`,
        merge_reason: input.reason ?? "사용자 수동 병합",
        regeneration_status: "COMPLETE",
      },
      activity_summary: {
        summary_line: `${input.members.length}개 작업을 하나의 논리적 Work Event로 병합`,
      },
      policy_state: { status: "ACTIVE" },
    };
    this.demoCompositeMembers.set(compId, [...input.members]);
    this.persistDemoCompositeMembers();
    const current = this.demoEventsByRepo.get(repoId) ?? [];
    const next = [composite, ...current.filter((e) => !memberIds.has(e.event_id))];
    this.demoEventsByRepo.set(repoId, next);
    return { ok: true, workEvents: [...next] };
  }

  public async dissolveWorkEvent(input: {
    event: WorkEventSummaryItem;
  }): Promise<{
    ok: boolean;
    result?: DissolveWorkEventResponse;
    workEvents?: WorkEventSummaryItem[];
    error?: string;
  }> {
    const repoId = input.event.source_resource_id;
    const restored = (this.demoCompositeMembers.get(input.event.event_id) ?? []).map(
      (m) => ({
        ...m,
        status: m.status === "CONFIRMED" ? ("CONFIRMED" as const) : ("CANDIDATE" as const),
        version: m.version + 1,
        etag: `"v${m.version + 1}"`,
        updated_at: new Date().toISOString(),
      })
    );
    this.demoCompositeMembers.delete(input.event.event_id);
    this.persistDemoCompositeMembers();
    const current = this.demoEventsByRepo.get(repoId) ?? [];
    const next = [
      ...restored,
      ...current.filter((e) => e.event_id !== input.event.event_id),
    ];
    this.demoEventsByRepo.set(repoId, next);
    return { ok: true, workEvents: [...next] };
  }

  public async runRepositoryImport(
    options: ImportExecutionOptions
  ): Promise<ImportExecutionResult> {
    const logs: AnalysisStageLog[] = createDefaultImportLogs();
    const syncRunId = `sync_${Date.now().toString(36)}`;

    const stageMessages = [
      `${options.repository.fullName} 최근 12개월 머지 PR 및 기본 브랜치 커밋 수집 중...`,
      "PR 앵커와 DIRECT_COMMIT 작업 단위(Work Event) 경계 구성 중...",
    ];
    const stagePercents = [42, 90];

    try {
      for (let idx = 0; idx < logs.length; idx++) {
        const now = new Date().toISOString();
        const updatedLogs = logs.map((l, i) => {
          if (i < idx) return { ...l, status: "completed" as const, timestamp: l.timestamp ?? now };
          if (i === idx) return { ...l, status: "running" as const, timestamp: now };
          return l;
        });

        options.onProgress({
          stageMode: "import",
          syncRunId,
          percent: stagePercents[idx],
          currentMessage: stageMessages[idx],
          logs: updatedLogs,
        });

        await sleep(this.stepDelayMs, options.signal);

        if (options.simulateError === "rate_limit" && idx === 1) {
          const failedLogs = updatedLogs.map((l, i) =>
            i === idx
              ? {
                  ...l,
                  status: "failed" as const,
                  detail:
                    "GitHub API 보조 레이트 리밋(429)에 도달했습니다. 잠시 후 이어서 재시도할 수 있습니다.",
                }
              : l
          );
          return {
            ok: false,
            phase: "rate_limited",
            syncRunId,
            workEvents: [],
            logs: failedLogs,
            errorCode: "RATE_LIMITED",
            errorMessage:
              "GitHub API 요청 한도에 도달했습니다(HTTP 429). 기존 고정 레포지토리와 설정은 유지되며 바로 재시도할 수 있습니다.",
            retryable: true,
          };
        }

        logs[idx] = {
          ...logs[idx],
          status: "completed",
          timestamp: new Date().toISOString(),
        };
      }

      // Reset cached events for fresh re-import on this repo
      this.demoEventsByRepo.delete(options.repository.repoId);
      const workEvents = this.ensureDemoWorkEvents(options.repository);
      return {
        ok: true,
        phase: "succeeded",
        syncRunId,
        workEvents: [...workEvents],
        prAssociationUnknownCount: 0,
        logs: logs.map((l) => ({
          ...l,
          status: "completed",
          timestamp: l.timestamp ?? new Date().toISOString(),
        })),
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return {
          ok: false,
          phase: "failed",
          syncRunId,
          workEvents: [],
          errorCode: "ANALYSIS_CANCELLED",
          errorMessage: "사용자가 수집을 취소했습니다.",
          retryable: true,
        };
      }
      return {
        ok: false,
        phase: "failed",
        syncRunId,
        workEvents: [],
        errorCode: "ANALYSIS_UNEXPECTED_ERROR",
        errorMessage: "수집 처리 중 예상치 못한 오류가 발생했습니다.",
        retryable: true,
      };
    }
  }

  public async generateClaimsForEvents(
    options: ClaimGenerationExecutionOptions
  ): Promise<AnalysisExecutionResult> {
    const logs: AnalysisStageLog[] = createDefaultGenerationLogs();
    const stageMessages = [
      `확정된 작업 ${options.events.length}건에서 핵심 기여 사실(Fact) 추출 및 해시 고정 중...`,
      `${options.llm.model ?? "LLM"} 모델로 근거 기반 성과 문장 초안 생성 중...`,
      "원자(Atom) 단위 근거 대조 및 과장 표현 자동 검증 중...",
    ];
    const stagePercents = [32, 72, 95];

    try {
      for (let idx = 0; idx < logs.length; idx++) {
        const now = new Date().toISOString();
        const updatedLogs = logs.map((l, i) => {
          if (i < idx) return { ...l, status: "completed" as const, timestamp: l.timestamp ?? now };
          if (i === idx) return { ...l, status: "running" as const, timestamp: now };
          return l;
        });
        options.onProgress({
          stageMode: "generate",
          percent: stagePercents[idx],
          currentMessage: stageMessages[idx],
          logs: updatedLogs,
        });
        await sleep(this.stepDelayMs, options.signal);
        logs[idx] = { ...logs[idx], status: "completed", timestamp: new Date().toISOString() };
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return {
          ok: false,
          phase: "failed",
          syncRunId: null,
          proposals: [],
          logs,
          errorCode: "CANCELLED",
          errorMessage: "AI 성과 문장 생성이 취소되었습니다.",
          retryable: true,
        };
      }
      return {
        ok: false,
        phase: "failed",
        syncRunId: null,
        proposals: [],
        logs,
        errorCode: "GENERATION_FAILED",
        errorMessage:
          err instanceof Error ? err.message : "AI 성과 문장 생성 중 오류가 발생했습니다.",
        retryable: true,
      };
    }

    const templateByEvent = new Map(
      buildProposalsForRepo(options.repository).map((p) => [p.eventId, p])
    );

    const proposals: ProposalItem[] = options.events
      .filter((e) => e.status !== "REJECTED")
      .map((ev) => {
        const tmpl = templateByEvent.get(ev.event_id);
        if (tmpl) {
          return {
            ...tmpl,
            title: ev.title,
            claimGenerationState: "generated",
            generationError: null,
          };
        }
        const isComp = ev.anchor_mode === "USER_COMPOSITE";
        const claimText = isComp
          ? `${ev.title} 작업을 통해 ${ev.composite_summary?.member_count ?? 2}개 PR·커밋에 걸친 변경 사항을 하나의 안정적인 프로덕션 기능으로 통합 구현했습니다.`
          : `${ev.title} 범위의 변경 사항을 구현하고 원문 리비전 스팬 기준으로 동작 검증을 완료했습니다.`;
        return {
          id: `prop_${ev.event_id}`,
          eventId: ev.event_id,
          claimId: `clm_${ev.event_id}`,
          eventVersion: ev.version,
          claimVersion: 1,
          title: ev.title,
          anchorType:
            ev.anchor_mode === "USER_COMPOSITE"
              ? "USER_COMPOSITE"
              : ev.anchor_mode === "PR_SEGMENT"
                ? "PR_SEGMENT"
                : ev.anchor_mode === "DIRECT_COMMIT"
                  ? "DIRECT_COMMIT"
                  : "PR",
          anchorRef: isComp
            ? `병합된 작업 (${ev.composite_summary?.member_count ?? 2}건)`
            : ev.anchor_mode === "PR_SEGMENT"
              ? "분할된 PR"
              : "Direct Commit",
          periodLabel: "2026.11 — 2026.12",
          contextRefs: ev.context_count > 0 ? [`Context ${ev.context_count}건`] : [],
          summaryLine:
            ev.activity_summary?.summary_line ?? `근거 ${ev.evidence_count}건`,
          claimText,
          originalClaimText: claimText,
          editHistory: [],
          userEdited: ev.created_by === "USER",
          status: "pending",
          verification: "SOURCE_VERIFIED",
          atoms: [
            {
              atomId: `atom_${ev.event_id}_1`,
              atomType: "ACTION",
              text: ev.title,
              status: "SUPPORTED",
              blockReason: null,
              contentUnitId: `cu_${ev.event_id}`,
              sourceRef: isComp ? "USER_COMPOSITE" : ev.anchor_mode,
            },
          ],
          supportGraphEpoch: `sha256:${ev.event_id.slice(0, 16)}`,
          primaryContentUnitId: `cu_${ev.event_id}`,
          sourceUrl: ev.activity_summary?.html_url ?? options.repository.canonicalUrl,
          tags: ev.activity_summary?.labels ?? [],
          category: isComp ? "사용자 병합 작업" : "작업 기여",
          claimGenerationState: "generated",
          generationError: null,
          compositeMemberCount: ev.composite_summary?.member_count ?? null,
        };
      });

    return {
      ok: true,
      phase: "succeeded",
      syncRunId: null,
      proposals,
      logs: logs.map((l) => ({
        ...l,
        status: "completed",
        timestamp: l.timestamp ?? new Date().toISOString(),
      })),
    };
  }

  public async listEventFacts(
    eventId: string
  ): Promise<{ ok: boolean; facts: FactSummaryItem[]; error?: string }> {
    const existing = this.demoFactsByEvent.get(eventId);
    if (existing) return { ok: true, facts: [...existing] };
    const now = "2026-12-13T09:10:00Z";
    const facts: FactSummaryItem[] = [
      {
        fact_id: `fact_${eventId}_1`,
        workspace_id: DEMO_ACCOUNT.workspaceId,
        event_id: eventId,
        version: 1,
        supersedes_fact_id: null,
        fact_type: "ACTION",
        subject_identity_id: "id_demo_1",
        predicate: "구현 및 검증",
        object_text: "AES-256-GCM HttpOnly 세션 쿠키 및 PKCE S256 BFF 프록시 계층 구축",
        normalized_value: { completion_state: "COMPLETED", scope: "INDIVIDUAL" },
        fact_metadata: {},
        status: "SUPPORTED",
        extractor_version: "fact-extractor.v1",
        direct_support_count: 1,
        context_support_count: 0,
        contradicts_support_count: 0,
        etag: '"v1"',
        created_at: now,
        updated_at: now,
      },
      {
        fact_id: `fact_${eventId}_2`,
        workspace_id: DEMO_ACCOUNT.workspaceId,
        event_id: eventId,
        version: 1,
        supersedes_fact_id: null,
        fact_type: "RESULT",
        subject_identity_id: "id_demo_1",
        predicate: "보안 격리 달성",
        object_text: "브라우저 localStorage 및 sessionStorage 토큰 노출 0건 달성",
        normalized_value: { completion_state: "COMPLETED", environment_scope: "PRODUCTION" },
        fact_metadata: {},
        status: "SUPPORTED",
        extractor_version: "fact-extractor.v1",
        direct_support_count: 1,
        context_support_count: 1,
        contradicts_support_count: 0,
        etag: '"v1"',
        created_at: now,
        updated_at: now,
      },
    ];
    this.demoFactsByEvent.set(eventId, facts);
    return { ok: true, facts: [...facts] };
  }

  public async extractEventFacts(
    eventId: string
  ): Promise<{ ok: boolean; facts: FactSummaryItem[]; error?: string }> {
    await sleep(Math.min(this.stepDelayMs, 120));
    return this.listEventFacts(eventId);
  }

  public async getFactSupports(
    factId: string
  ): Promise<{ ok: boolean; supports?: FactSupportsResponse; error?: string }> {
    const now = new Date().toISOString();
    let matchedFact: FactSummaryItem | undefined;
    for (const facts of this.demoFactsByEvent.values()) {
      const found = facts.find((f) => f.fact_id === factId);
      if (found) {
        matchedFact = found;
        break;
      }
    }
    const fact: FactSummaryItem = matchedFact ?? {
      fact_id: factId,
      workspace_id: "ws_demo",
      event_id: "ev_demo",
      version: 1,
      supersedes_fact_id: null,
      fact_type: "ACTION",
      subject_identity_id: null,
      predicate: "implemented",
      object_text: "데모 핵심 사실",
      normalized_value: null,
      fact_metadata: {},
      status: "SUPPORTED",
      extractor_version: "demo-fact-v1",
      direct_support_count: 1,
      context_support_count: 0,
      contradicts_support_count: 0,
      etag: `"demo-${factId}-v1"`,
      created_at: now,
      updated_at: now,
    };
    return {
      ok: true,
      supports: {
        fact,
        items: [
          {
            support_id: `fs_${factId}`,
            content_unit_id: `cu_${factId}`,
            source_object_revision_id: `rev_${factId}`,
            unit_type: "PR_BODY_SECTION",
            support_type: "DIRECT",
            status: "ACTIVE",
            validator: "RULE",
            validator_version: "fact-validator.v1",
            locator: {
              schema: "cm-locator-v1",
              file_path: "apps/web/src/server/bff/crypto.ts",
              start_line: 42,
              end_line: 68,
            },
            revision_content_hash: "sha256:9f3c2a1d4b7e8123",
            revision_observed_at: "2026-12-12T10:15:00Z",
            revision_is_tombstone: false,
            last_checked_at: now,
            last_resolution_status: "MATCHED",
            support_metadata: {},
            created_at: now,
          },
        ],
      },
    };
  }

  public async approveFact(input: {
    fact: FactSummaryItem;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    const updated: FactSummaryItem = {
      ...input.fact,
      status: "USER_CONFIRMED",
      version: input.fact.version + 1,
      etag: `"v${input.fact.version + 1}"`,
    };
    const list = (this.demoFactsByEvent.get(input.fact.event_id) ?? []).map((f) =>
      f.fact_id === input.fact.fact_id ? updated : f
    );
    this.demoFactsByEvent.set(input.fact.event_id, list);
    return { ok: true, fact: updated };
  }

  public async editFact(input: {
    fact: FactSummaryItem;
    predicate: string;
    objectText: string;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    const updated: FactSummaryItem = {
      ...input.fact,
      predicate: input.predicate,
      object_text: input.objectText,
      status: "USER_CONFIRMED",
      version: input.fact.version + 1,
      etag: `"v${input.fact.version + 1}"`,
    };
    const list = (this.demoFactsByEvent.get(input.fact.event_id) ?? []).map((f) =>
      f.fact_id === input.fact.fact_id ? updated : f
    );
    this.demoFactsByEvent.set(input.fact.event_id, list);
    return { ok: true, fact: updated };
  }

  public async rejectFact(input: {
    fact: FactSummaryItem;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    const updated: FactSummaryItem = {
      ...input.fact,
      status: "REJECTED",
      version: input.fact.version + 1,
      etag: `"v${input.fact.version + 1}"`,
    };
    const list = (this.demoFactsByEvent.get(input.fact.event_id) ?? []).map((f) =>
      f.fact_id === input.fact.fact_id ? updated : f
    );
    this.demoFactsByEvent.set(input.fact.event_id, list);
    return { ok: true, fact: updated };
  }

  public async reopenFact(input: {
    fact: FactSummaryItem;
  }): Promise<{ ok: boolean; fact?: FactSummaryItem; error?: string }> {
    if (input.fact.status !== "REJECTED") {
      return { ok: false, error: "거절됨(REJECTED) 상태의 사실만 복원할 수 있습니다." };
    }
    const restoredStatus: FactSummaryItem["status"] =
      input.fact.contradicts_support_count > 0
        ? "CONFLICTED"
        : input.fact.direct_support_count > 0
          ? "SUPPORTED"
          : "CANDIDATE";
    const updated: FactSummaryItem = {
      ...input.fact,
      status: restoredStatus,
      updated_at: new Date().toISOString(),
    };
    const list = (this.demoFactsByEvent.get(input.fact.event_id) ?? []).map((f) =>
      f.fact_id === input.fact.fact_id ? updated : f
    );
    this.demoFactsByEvent.set(input.fact.event_id, list);
    return { ok: true, fact: updated };
  }

  public async runRepositoryAnalysis(
    options: AnalysisExecutionOptions
  ): Promise<AnalysisExecutionResult> {
    const logs: AnalysisStageLog[] = createDefaultAnalysisLogs();
    const syncRunId = `sync_${Date.now().toString(36)}`;

    const stageMessages = [
      `${options.repository.fullName} 최근 12개월 머지 PR 및 기본 브랜치 커밋 수집 중...`,
      "PR 앵커와 연속 커밋을 작업 단위(Work Event)로 그룹화 중...",
      "원문을 저장하지 않고 리비전 해시·스팬 위치(cm-locator-v1) 고정 중...",
      `${options.llm.model ?? "LLM"} 모델로 근거 기반 성과 문장 초안 생성 중...`,
      "원자(Atom) 단위 근거 대조 및 과장 표현 자동 검증 중...",
    ];
    const stagePercents = [22, 44, 66, 86, 98];

    try {
      for (let idx = 0; idx < logs.length; idx++) {
        const now = new Date().toISOString();
        const updatedLogs = logs.map((l, i) => {
          if (i < idx) return { ...l, status: "completed" as const, timestamp: l.timestamp ?? now };
          if (i === idx) return { ...l, status: "running" as const, timestamp: now };
          return l;
        });

        options.onProgress({
          syncRunId,
          percent: stagePercents[idx],
          currentMessage: stageMessages[idx],
          logs: updatedLogs,
        });

        await sleep(this.stepDelayMs, options.signal);

        if (options.simulateError === "rate_limit" && idx === 1) {
          const failedLogs = updatedLogs.map((l, i) =>
            i === idx
              ? {
                  ...l,
                  status: "failed" as const,
                  detail:
                    "GitHub API 보조 레이트 리밋(429)에 도달했습니다. 잠시 후 이어서 재시도할 수 있습니다.",
                }
              : l
          );
          return {
            ok: false,
            phase: "rate_limited",
            syncRunId,
            proposals: [],
            logs: failedLogs,
            errorCode: "RATE_LIMITED",
            errorMessage:
              "GitHub API 요청 한도에 도달했습니다(HTTP 429). 기존 고정 레포지토리와 설정은 유지되며 바로 재시도할 수 있습니다.",
            retryable: true,
          };
        }

        logs[idx] = {
          ...logs[idx],
          status: "completed",
          timestamp: new Date().toISOString(),
        };
      }

      const proposals = buildProposalsForRepo(options.repository);
      return {
        ok: true,
        phase: "succeeded",
        syncRunId,
        proposals,
        prAssociationUnknownCount: 0,
        logs: logs.map((l) => ({
          ...l,
          status: "completed",
          timestamp: l.timestamp ?? new Date().toISOString(),
        })),
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return {
          ok: false,
          phase: "failed",
          syncRunId,
          proposals: [],
          errorCode: "ANALYSIS_CANCELLED",
          errorMessage: "사용자가 분석을 취소했습니다.",
          retryable: true,
        };
      }
      return {
        ok: false,
        phase: "failed",
        syncRunId,
        proposals: [],
        errorCode: "ANALYSIS_UNEXPECTED_ERROR",
        errorMessage: "분석 처리 중 예상치 못한 오류가 발생했습니다.",
        retryable: true,
      };
    }
  }

  public async confirmProposals(): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  public async editProposal(
    proposal: ProposalItem
  ): Promise<{
    ok: boolean;
    claimVersion: number;
    verification: ProposalItem["verification"];
  }> {
    return {
      ok: true,
      claimVersion: proposal.claimVersion + 1,
      verification:
        proposal.verification === "UNVERIFIED"
          ? "USER_CONFIRMED"
          : proposal.verification === "SOURCE_VERIFIED"
            ? "MIXED"
            : proposal.verification,
    };
  }

  public async regenerateProposal(
    proposal: ProposalItem,
    repository: LockedRepository
  ): Promise<{
    ok: boolean;
    updated: Partial<ProposalItem> & { claimText: string };
  }> {
    await sleep(Math.min(this.stepDelayMs, 160));
    const resolvedClaimId = proposal.claimId ?? `clm_${proposal.eventId}`;
    const hasUnsup = proposal.atoms.some((a) => a.status === "UNSUPPORTED");
    if (hasUnsup) {
      return {
        ok: true,
        updated: {
          claimId: resolvedClaimId,
          claimVersion: proposal.claimVersion + 1,
          claimText: `${repository.name} 저장소에서 ${proposal.title} 변경을 원문 근거 범위 내에서 구현하고 정적 게이트·테스트 검증을 완료했습니다.`,
          verification: "SOURCE_VERIFIED",
          status: "pending",
          approvable: true,
          atoms: proposal.atoms.map((a) =>
            a.status === "UNSUPPORTED"
              ? {
                  ...a,
                  atomType: "IMPACT",
                  text: "불필요한 테스트·빌드 단계 생략 및 정적 게이트 유지",
                  status: "SUPPORTED",
                  blockReason: null,
                }
              : a
          ),
        },
      };
    }

    const baseText = proposal.claimText.trim()
      ? proposal.claimText.replace(/^\[재생성\]\s*/, "")
      : `${repository.name} 저장소의 ${proposal.title} 기여를 원문 근거 기반으로 정리했습니다.`;

    return {
      ok: true,
      updated: {
        claimId: resolvedClaimId,
        claimText: `[재생성] ${baseText}`,
        claimVersion: proposal.claimVersion + 1,
        verification:
          proposal.verification === "UNVERIFIED"
            ? "SOURCE_VERIFIED"
            : proposal.verification,
        status: "pending",
        approvable: true,
      },
    };
  }

  public async excludeProposals(): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  public async restoreProposal(): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  public async fetchEphemeralEvidence(
    proposal: ProposalItem
  ): Promise<EphemeralEvidenceView> {
    await sleep(Math.min(this.stepDelayMs, 120));
    const now = new Date().toISOString();
    const isUnsupported = proposal.atoms.some((a) => a.status === "UNSUPPORTED");

    return {
      proposalId: proposal.id,
      proposalTitle: proposal.title,
      contentUnitId: proposal.primaryContentUnitId ?? `cu_${proposal.id}`,
      resolutionStatus: isUnsupported ? "REVISION_MISMATCH" : "MATCHED",
      filePath:
        proposal.anchorType === "DIRECT_COMMIT"
          ? "apps/api/src/hosted_runtime/postgres_service.py"
          : "apps/web/src/server/bff/crypto.ts",
      hunkHeader: "@@ -42,14 +42,26 @@ export async function encryptSessionCookie",
      lineRange: "L42–L68 (cm-locator-v1)",
      sourceUrl: proposal.sourceUrl,
      revisionHash: String(proposal.supportGraphEpoch),
      observedAt: "2026-12-12T10:15:00Z",
      checkedAt: now,
      excerptLines: isUnsupported
        ? []
        : [
            "+ // Enforce AES-256-GCM authenticated encryption with HttpOnly + SameSite=Lax",
            "+ const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);",
            "+ cipher.setAAD(Buffer.from('cm_session_v1', 'utf8'));",
            "+ // Zero Web Storage invariant: no raw tokens returned to browser JS",
          ],
      notice: isUnsupported
        ? "현재 PR 본문에서 수치 근거('85% 단축')가 관측된 리비전 스팬과 일치하지 않습니다. 원문 확인 후 문구에서 미확인 수치를 제거해 주세요."
        : "SHA-256 리비전 해시와 스팬 로케이터가 실시간 검증되었습니다. 이 내용은 검토 창을 닫으면 즉시 메모리에서 폐기됩니다.",
      retryable: isUnsupported,
      linkedFacts: [
        {
          factId: `fact_${proposal.eventId}_1`,
          factType: "ACTION",
          predicate: "구현 및 검증",
          objectText: proposal.title,
          status: isUnsupported ? "CONFLICTED" : "SUPPORTED",
        },
      ],
    };
  }

  public async fetchContentUnitEvidence(input: {
    contentUnitId: string;
    contentUnitIds?: string[];
    title: string;
    anchorRef?: string | null;
    sourceUrl?: string | null;
  }): Promise<EphemeralEvidenceView> {
    await sleep(Math.min(this.stepDelayMs, 100));
    const now = new Date().toISOString();
    return {
      proposalId: `event_cu_${input.contentUnitId}`,
      proposalTitle: input.title,
      contentUnitId: input.contentUnitId,
      resolutionStatus: "MATCHED",
      filePath: input.anchorRef ?? "PR 본문 / 커밋 원문",
      hunkHeader: null,
      lineRange: "cm-locator-v1",
      sourceUrl: input.sourceUrl ?? null,
      revisionHash: "sha256:demo9f3c2a1d4b7e",
      observedAt: "2026-12-12T10:15:00Z",
      checkedAt: now,
      excerptLines: [
        `# ${input.title}`,
        "- 작업 단위에 연결된 PR 본문 및 커밋 메시지 원문을 방안 C로 실시간 조회했습니다.",
        "- 원문은 DB와 브라우저 저장소에 남지 않으며 창을 닫으면 즉시 메모리에서 폐기됩니다.",
      ],
      notice:
        "SHA-256 리비전 해시와 스팬 로케이터가 실시간 검증되었습니다. 창을 닫으면 즉시 폐기됩니다.",
      retryable: false,
    };
  }

  public async createExport(input: {
    project: PipelineProject;
    format: ExportFileFormat;
    policy: ExportPolicyMode;
  }): Promise<{ ok: boolean; receipt: ExportReceipt }> {
    await sleep(Math.min(this.stepDelayMs, 100));
    const confirmedCount = input.project.proposals.filter(
      (p) =>
        p.status === "confirmed" &&
        (input.policy === "SOURCE_VERIFIED_ONLY"
          ? p.verification === "SOURCE_VERIFIED"
          : true)
    ).length;
    const filteredProject: PipelineProject =
      input.policy === "SOURCE_VERIFIED_ONLY"
        ? {
            ...input.project,
            proposals: input.project.proposals.map((p) =>
              p.status === "confirmed" && p.verification !== "SOURCE_VERIFIED"
                ? { ...p, status: "pending" as const }
                : p
            ),
          }
        : input.project;
    const renderedContent =
      input.format === "JSON"
        ? renderCareerMemoryJson(filteredProject)
        : renderCareerMemoryMarkdown(filteredProject);

    return {
      ok: true,
      receipt: {
        exportId: `exp_${Date.now().toString(36)}`,
        format: input.format,
        policy: input.policy,
        claimCount: confirmedCount,
        containsRawQuotes: false,
        createdAt: new Date().toISOString(),
        renderedContent,
        status: "READY",
        invalidationReason: null,
      },
    };
  }

  public persistWorkspace(state: {
    activeProjectId: string | null;
    signedIn: boolean;
    llm: LlmConnectionConfig;
    projects: PipelineProject[];
  }): void {
    const storage = this.resolveStorage();
    if (!storage) return;
    if (!state.signedIn) return;
    const synthetic = createInitialWorkspaceState({
      mode: "demo",
      routePath: "/",
    });
    const serialized = serializeLocalWorkspace({
      ...synthetic,
      authStatus: "authenticated",
      llm: state.llm,
      projects: state.projects,
      activeProjectId: state.activeProjectId,
    });
    try {
      storage.setItem(LOCAL_PERSISTENCE_KEY, serialized);
    } catch {
      // Gracefully ignore QuotaExceededError / private-browsing storage restrictions
    }
  }
}
