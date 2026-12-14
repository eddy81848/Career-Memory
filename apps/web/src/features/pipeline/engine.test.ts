import { describe, expect, it } from "vitest";
import {
  computeProjectProgressPercent,
  createInitialWorkspaceState,
  createNewPipelineProject,
  deserializeLocalWorkspace,
  getActiveProject,
  isProposalConfirmable,
  isProposalGenerated,
  pipelineReducer,
  renderCareerMemoryJson,
  renderCareerMemoryMarkdown,
  serializeLocalWorkspace,
} from "./engine";
import type { ProposalItem, RepositoryCandidate } from "./types";

const PUBLIC_REPO_A: RepositoryCandidate = {
  repoId: "repo_a",
  fullName: "acme/career-memory-core",
  owner: "acme",
  name: "career-memory-core",
  visibility: "public",
  defaultBranch: "main",
  primaryLanguage: "TypeScript",
  description: "Grounded career memory service",
  lastPushedAt: "2026-12-10T10:00:00Z",
  estimatedCommits: 128,
  estimatedPullRequests: 24,
  countSource: "GITHUB_ESTIMATE",
  canonicalUrl: "https://github.com/acme/career-memory-core",
};

const PUBLIC_REPO_B: RepositoryCandidate = {
  ...PUBLIC_REPO_A,
  repoId: "repo_b",
  fullName: "acme/payment-gateway",
  name: "payment-gateway",
  canonicalUrl: "https://github.com/acme/payment-gateway",
};

const PRIVATE_REPO: RepositoryCandidate = {
  ...PUBLIC_REPO_A,
  repoId: "repo_private",
  fullName: "acme/secret-internal",
  name: "secret-internal",
  visibility: "private",
};

function makeProposal(overrides: Partial<ProposalItem> = {}): ProposalItem {
  return {
    id: overrides.id ?? "prop_1",
    eventId: overrides.eventId ?? "evt_1",
    claimId: overrides.claimId ?? "clm_1",
    eventVersion: 1,
    claimVersion: 1,
    title: "PR #142 — Redis 멱등성 키 도입",
    anchorType: "PR",
    anchorRef: "PR #142",
    periodLabel: "2026.08",
    contextRefs: ["Issue #99"],
    summaryLine: "PR #142 · 커밋 4개 · 파일 9개 변경",
    claimText: "결제 웹훅 재처리 경로에 Redis 멱등성 키를 도입해 중복 결제를 차단했습니다.",
    originalClaimText:
      "결제 웹훅 재처리 경로에 Redis 멱등성 키를 도입해 중복 결제를 차단했습니다.",
    editHistory: [],
    userEdited: false,
    status: "pending",
    verification: "SOURCE_VERIFIED",
    atoms: [
      {
        atomId: "a1",
        atomType: "ACTION",
        text: "Redis 멱등성 키 도입",
        status: "SUPPORTED",
        blockReason: null,
        contentUnitId: "cu_1",
        sourceRef: "PR #142",
      },
    ],
    supportGraphEpoch: "sha256:abc",
    primaryContentUnitId: "cu_1",
    sourceUrl: "https://github.com/acme/career-memory-core/pull/142",
    tags: ["Redis", "Idempotency"],
    category: "Backend Architecture",
    ...overrides,
  };
}

function buildStateAtStep2() {
  let state = createInitialWorkspaceState({ mode: "demo", routePath: "/" });
  state = pipelineReducer(state, {
    type: "COMPLETE_AUTH",
    payload: {
      account: {
        userId: "u1",
        displayName: "김민수",
        email: "minsu@example.com",
        avatarInitials: "김민",
        workspaceId: "ws1",
        workspaceName: "Personal",
      },
      github: {
        status: "connected",
        accountHandle: "@minsu-dev",
        scopeSummary: "Public read",
        connectedAt: "2026-12-13T00:00:00Z",
      },
      repositories: [PUBLIC_REPO_A, PUBLIC_REPO_B, PRIVATE_REPO],
    },
  });
  state = pipelineReducer(state, {
    type: "SET_LLM_CONFIG",
    llm: {
      ...state.llm,
      configured: true,
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      keyHint: "AQ.A...I1xg",
      consentAcknowledged: true,
      verifiedAt: "2026-12-13T00:01:00Z",
    },
  });
  state = pipelineReducer(state, {
    type: "LOCK_REPOSITORY",
    repository: PUBLIC_REPO_A,
    nowIso: "2026-12-13T00:02:00Z",
  });
  state = pipelineReducer(state, {
    type: "START_ANALYSIS",
    syncRunId: "run_1",
    nowIso: "2026-12-13T00:02:05Z",
  });
  state = pipelineReducer(state, {
    type: "COMPLETE_ANALYSIS",
    payload: {
      phase: "succeeded",
      syncRunId: "run_1",
      proposals: [
        makeProposal({ id: "prop_1" }),
        makeProposal({ id: "prop_2", title: "PR #158 — OpenTelemetry 추적" }),
        makeProposal({
          id: "prop_unsupported",
          title: "PR #161 — 응답 속도 개선",
          verification: "UNVERIFIED",
          atoms: [
            {
              atomId: "a_unsup",
              atomType: "METRIC",
              text: "처리량 10배 향상",
              status: "UNSUPPORTED",
              blockReason: "PR/커밋에서 10배 수치 근거를 찾지 못했습니다.",
              contentUnitId: "cu_3",
              sourceRef: "PR #161",
            },
          ],
        }),
      ],
      nowIso: "2026-12-13T00:02:30Z",
    },
  });
  return state;
}

describe("Career Memory v2.2 4-Step Notion Pipeline Engine", () => {
  it("blocks private repositories and enforces write-once Repository Lock immutability", () => {
    let state = createInitialWorkspaceState({ mode: "demo", routePath: "/" });
    const proj = createNewPipelineProject({ id: "p1", initialStep: 1 });
    state = pipelineReducer(state, {
      type: "HYDRATE_RUNTIME",
      payload: {
        authStatus: "authenticated",
        account: null,
        github: { ...state.github, status: "connected" },
        llm: state.llm,
        repositories: [PUBLIC_REPO_A, PUBLIC_REPO_B, PRIVATE_REPO],
        projects: [proj],
        activeProjectId: "p1",
      },
    });

    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PRIVATE_REPO,
    });
    expect(getActiveProject(state)?.lockedRepository).toBeNull();
    expect(state.bannerNotice?.code).toBe("PRIVATE_REPO_BLOCKED");

    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PUBLIC_REPO_A,
    });
    expect(getActiveProject(state)?.lockedRepository?.fullName).toBe(
      "acme/career-memory-core"
    );

    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PUBLIC_REPO_B,
    });
    expect(getActiveProject(state)?.lockedRepository?.repoId).toBe("repo_a");
    expect(state.bannerNotice?.code).toBe("REPOSITORY_LOCKED");
  });

  it("allows non-destructive step inspection before explicit destructive re-run and preserves lockedRepository", () => {
    let state = buildStateAtStep2();
    state = pipelineReducer(state, { type: "CONFIRM_PROPOSAL", proposalId: "prop_1" });
    state = pipelineReducer(state, { type: "ADVANCE_TO_FINAL" });
    expect(getActiveProject(state)?.currentStep).toBe(4);
    expect(getActiveProject(state)?.viewingStep).toBe(4);
    expect(computeProjectProgressPercent(getActiveProject(state)!)).toBe(100);

    // Non-destructive inspection of Step 1 -> viewingStep changes, proposals & currentStep stay 100% intact!
    state = pipelineReducer(state, { type: "VIEW_STEP", stepId: 1 });
    expect(getActiveProject(state)?.viewingStep).toBe(1);
    expect(getActiveProject(state)?.currentStep).toBe(4);
    expect(getActiveProject(state)?.proposals).toHaveLength(3);
    expect(state.pendingRollback).toBeNull();

    // Changing LLM settings globally NEVER resets project work!
    state = pipelineReducer(state, {
      type: "SET_LLM_CONFIG",
      llm: { ...state.llm, model: "gemini-2.5-flash" },
    });
    expect(getActiveProject(state)?.currentStep).toBe(4);
    expect(getActiveProject(state)?.proposals).toHaveLength(3);

    // Explicit re-run request from Step 1 -> confirmation modal -> wipes Step 2/3/4 while keeping Repo Lock
    state = pipelineReducer(state, {
      type: "REQUEST_ROLLBACK",
      targetStep: 1,
      autoStartReanalysis: true,
    });
    expect(state.pendingRollback?.targetStep).toBe(1);
    expect(state.pendingRollback?.affectedSteps).toEqual([2, 3, 4]);
    expect(state.pendingRollback?.willPreserveRepoLock).toBe(true);

    state = pipelineReducer(state, { type: "CONFIRM_ROLLBACK" });
    const after = getActiveProject(state)!;
    expect(after.currentStep).toBe(1);
    expect(after.viewingStep).toBe(1);
    expect(after.proposals).toHaveLength(0);
    expect(after.finalizedAt).toBeNull();
    expect(after.lockedRepository?.fullName).toBe("acme/career-memory-core");

    // Repository Lock remains immutable even after rollback
    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PUBLIC_REPO_B,
    });
    expect(getActiveProject(state)?.lockedRepository?.repoId).toBe("repo_a");
  });

  it("supports multi-select bulk confirm, 1-click confirm all verified, unsupported block, and inline edit + Undo", () => {
    let state = buildStateAtStep2();

    state = pipelineReducer(state, { type: "CONFIRM_ALL_VERIFIED_PROPOSALS" });
    const afterAll = getActiveProject(state)!;
    expect(afterAll.proposals.find((p) => p.id === "prop_1")?.status).toBe("confirmed");
    expect(afterAll.proposals.find((p) => p.id === "prop_2")?.status).toBe("confirmed");
    expect(
      afterAll.proposals.find((p) => p.id === "prop_unsupported")?.status
    ).toBe("pending");

    const originalText = afterAll.proposals.find(
      (p) => p.id === "prop_unsupported"
    )!.claimText;
    state = pipelineReducer(state, {
      type: "EDIT_PROPOSAL_TEXT",
      proposalId: "prop_unsupported",
      claimText: "캐시 조회 경로를 최적화해 불필요한 DB 왕복 쿼리를 제거했습니다.",
    });
    expect(
      getActiveProject(state)?.proposals.find((p) => p.id === "prop_unsupported")
        ?.verification
    ).toBe("USER_CONFIRMED");

    state = pipelineReducer(state, {
      type: "UNDO_PROPOSAL_EDIT",
      proposalId: "prop_unsupported",
    });
    expect(
      getActiveProject(state)?.proposals.find((p) => p.id === "prop_unsupported")
        ?.claimText
    ).toBe(originalText);
  });

  it("serializes and resumes project progress at currentStep without leaking secrets", () => {
    let state = buildStateAtStep2();
    state = pipelineReducer(state, { type: "CONFIRM_PROPOSAL", proposalId: "prop_1" });
    state = pipelineReducer(state, { type: "ADVANCE_TO_FINAL" });
    state = pipelineReducer(state, { type: "VIEW_STEP", stepId: 2 });

    const serialized = serializeLocalWorkspace(state);
    expect(serialized).not.toContain("AIza");

    const parsed = deserializeLocalWorkspace(serialized);
    expect(parsed?.projects[0].currentStep).toBe(4);
    expect(parsed?.projects[0].viewingStep).toBe(4);

    const md = renderCareerMemoryMarkdown(parsed!.projects[0]);
    expect(md).toContain("Raw Code Quotes Included");

    const jsonDoc = JSON.parse(renderCareerMemoryJson(parsed!.projects[0]));
    expect(jsonDoc.contains_raw_quotes).toBe(false);
    expect(jsonDoc.claims).toHaveLength(1);
  });

  it("applies authoritative server claim version patches on edit/confirm and omits receipt payloads on serialize", () => {
    let state = buildStateAtStep2();

    // ER-012 versioned edit updates claimId, claimVersion, and supportGraphEpoch
    state = pipelineReducer(state, {
      type: "EDIT_PROPOSAL_TEXT",
      proposalId: "prop_1",
      claimText: "결제 웹훅 재처리 경로에 Redis 멱등성 키를 도입했습니다.",
      claimId: "clm_1_v2",
      claimVersion: 2,
      supportGraphEpoch: "sha256:def456",
      verification: "SOURCE_VERIFIED",
    });
    const edited = getActiveProject(state)?.proposals.find((p) => p.id === "prop_1");
    expect(edited?.claimId).toBe("clm_1_v2");
    expect(edited?.claimVersion).toBe(2);
    expect(edited?.supportGraphEpoch).toBe("sha256:def456");

    // Server patch reconciles authoritative approved state without drifting IDs
    state = pipelineReducer(state, {
      type: "APPLY_SERVER_PROPOSAL_UPDATES",
      updates: [
        {
          proposalId: "prop_1",
          claimId: "clm_1_v2",
          claimVersion: 2,
          supportGraphEpoch: "sha256:def456",
          verification: "SOURCE_VERIFIED",
          status: "confirmed",
        },
      ],
    });
    expect(
      getActiveProject(state)?.proposals.find((p) => p.id === "prop_1")?.status
    ).toBe("confirmed");

    // ADD_EXPORT_RECEIPT persists metadata only (renderedContent stripped in localStorage)
    state = pipelineReducer(state, {
      type: "ADD_EXPORT_RECEIPT",
      receipt: {
        exportId: "exp_1",
        format: "MARKDOWN",
        policy: "SOURCE_VERIFIED_ONLY",
        claimCount: 1,
        containsRawQuotes: false,
        createdAt: "2026-12-14T00:00:00Z",
        renderedContent: "# Large Markdown Body That Should Not Bloat Storage",
      },
    });
    const serialized = serializeLocalWorkspace(state);
    expect(serialized).not.toContain("Large Markdown Body");
    const restored = deserializeLocalWorkspace(serialized);
    expect(restored?.projects[0].exportReceipts[0].exportId).toBe("exp_1");
    expect(restored?.projects[0].exportReceipts[0].renderedContent).toBe("");
  });

  it("blocks confirmation on ungenerated/429 proposals and merges batch-generated drafts cleanly", () => {
    let state = buildStateAtStep2();
    const ungenerated = makeProposal({
      id: "prop_429",
      eventId: "evt_429",
      claimId: null,
      claimText: "",
      originalClaimText: "",
      verification: "UNVERIFIED",
      atoms: [],
      claimGenerationState: "rate_limited",
      generationError: "HTTP 429 rate limit",
    });

    state = pipelineReducer(state, {
      type: "COMPLETE_ANALYSIS",
      payload: {
        phase: "partial_with_limit",
        syncRunId: "run_1",
        proposals: [makeProposal({ id: "prop_1" }), ungenerated],
      },
    });

    const p429 = getActiveProject(state)!.proposals.find((p) => p.id === "prop_429")!;
    expect(isProposalGenerated(p429)).toBe(false);
    expect(isProposalConfirmable(p429)).toBe(false);

    // Single confirm & confirm-all MUST refuse to confirm ungenerated items
    state = pipelineReducer(state, { type: "CONFIRM_PROPOSAL", proposalId: "prop_429" });
    expect(
      getActiveProject(state)!.proposals.find((p) => p.id === "prop_429")?.status
    ).toBe("pending");

    state = pipelineReducer(state, { type: "CONFIRM_ALL_VERIFIED_PROPOSALS" });
    expect(
      getActiveProject(state)!.proposals.find((p) => p.id === "prop_1")?.status
    ).toBe("confirmed");
    expect(
      getActiveProject(state)!.proposals.find((p) => p.id === "prop_429")?.status
    ).toBe("pending");

    // Batch generation merges freshly generated claim in place
    state = pipelineReducer(state, {
      type: "MERGE_GENERATED_PROPOSALS",
      proposals: [
        makeProposal({
          id: "prop_429",
          eventId: "evt_429",
          claimId: "clm_429",
          claimText: "CI 워크플로우 회귀 검증 파이프라인을 자동화했습니다.",
          claimGenerationState: "generated",
          generationError: null,
        }),
      ],
    });
    const merged = getActiveProject(state)!.proposals.find((p) => p.id === "prop_429")!;
    expect(isProposalGenerated(merged)).toBe(true);
    expect(isProposalConfirmable(merged)).toBe(true);
  });
});
