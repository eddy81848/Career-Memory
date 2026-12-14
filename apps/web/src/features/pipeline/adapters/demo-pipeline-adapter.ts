import {
  DEFAULT_AI_PROVIDER_PRESETS,
  type AiProviderId,
  type SaveAiConfigResult,
} from "@/domain/ai-connection-models";
import {
  createDefaultAnalysisLogs,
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
  AnalysisExecutionOptions,
  AnalysisExecutionResult,
  PipelineAdapter,
  RuntimeHydrationResult,
  Step1AuthResult,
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

  public async hydrate(): Promise<RuntimeHydrationResult> {
    const storage = this.resolveStorage();
    const raw = storage ? storage.getItem(LOCAL_PERSISTENCE_KEY) : null;
    const saved = deserializeLocalWorkspace(raw);

    if (saved && saved.demoSignedIn) {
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
      return {
        authStatus: "authenticated",
        csrfToken: "demo-csrf-token",
        account: DEMO_ACCOUNT,
        github: DEMO_GITHUB_CONNECTED,
        llm,
        repositories: DEMO_REPOSITORIES,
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
      repositories: DEMO_REPOSITORIES,
      csrfToken: "demo-csrf-token",
    };
  }

  public async signOut(): Promise<void> {
    this.resolveStorage()?.removeItem(LOCAL_PERSISTENCE_KEY);
  }

  public async saveLlmConfig(input: {
    provider: AiProviderId;
    model: string;
    apiKey: string;
  }): Promise<SaveAiConfigResult> {
    await sleep(Math.min(this.stepDelayMs, 140));
    const trimmedKey = input.apiKey.trim();
    const trimmedModel = input.model.trim();

    if (trimmedKey.length < 8 || trimmedKey.toLowerCase().startsWith("invalid")) {
      return {
        ok: false,
        error_code: "AI_AUTH_FAILED",
        message:
          "API 키 인증에 실패했습니다(401). 공급자 콘솔에서 발급한 유효한 키인지 확인해 주세요.",
      };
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
          "gemini-2.5-flash",
          "gemini-2.5-pro",
        ],
      };
    }

    const now = new Date().toISOString();
    return {
      ok: true,
      configured: true,
      provider: input.provider,
      model: trimmedModel,
      key_hint: maskApiKey(trimmedKey),
      consent_acknowledged: true,
      updated_at: now,
      latency_ms: 194,
      presets: DEFAULT_AI_PROVIDER_PRESETS,
    };
  }

  public async disconnectLlmConfig(): Promise<LlmConnectionConfig> {
    return {
      configured: false,
      provider: null,
      model: null,
      keyHint: null,
      consentAcknowledged: false,
      verifiedAt: null,
      latencyMs: null,
      presets: DEFAULT_AI_PROVIDER_PRESETS,
    };
  }

  public async refreshRepositories(): Promise<RepositoryCandidate[]> {
    return DEMO_REPOSITORIES;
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
    const hasUnsup = proposal.atoms.some((a) => a.status === "UNSUPPORTED");
    if (hasUnsup) {
      return {
        ok: true,
        updated: {
          claimText: `${repository.name} 저장소에 변경 경로 기반 선택적 CI 감지 스크립트(detect_ci_changes.py)를 도입해 불필요한 테스트·빌드 실행을 방지했습니다.`,
          verification: "SOURCE_VERIFIED",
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

    return {
      ok: true,
      updated: {
        claimText: `[재생성] ${proposal.claimText.replace(/^\[재생성\]\s*/, "")}`,
        claimVersion: proposal.claimVersion + 1,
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
    };
  }

  public async createExport(input: {
    project: PipelineProject;
    format: ExportFileFormat;
    policy: ExportPolicyMode;
  }): Promise<{ ok: boolean; receipt: ExportReceipt }> {
    await sleep(Math.min(this.stepDelayMs, 100));
    const confirmedCount = input.project.proposals.filter(
      (p) => p.status === "confirmed"
    ).length;
    const renderedContent =
      input.format === "JSON"
        ? renderCareerMemoryJson(input.project)
        : renderCareerMemoryMarkdown(input.project);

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
