import { describe, expect, it } from "vitest";
import {
  computeProjectProgressPercent,
  createInitialWorkspaceState,
  createNewPipelineProject,
  deserializeLocalWorkspace,
  getActiveProject,
  pipelineReducer,
  renderCareerMemoryJson,
  renderCareerMemoryMarkdown,
  serializeLocalWorkspace,
} from "./engine";
import type {
  ProposalItem,
  RepositoryCandidate,
} from "./types";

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

function buildStateAtStep4() {
  let state = createInitialWorkspaceState({ mode: "demo", routePath: "/" });
  state = pipelineReducer(state, {
    type: "COMPLETE_STEP1_AUTH",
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
    advanceStep: true,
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

describe("Career Memory v2 Pipeline Engine", () => {
  it("blocks private repositories and strictly enforces immutable Repository Lock", () => {
    let state = createInitialWorkspaceState({ mode: "demo", routePath: "/" });
    const proj = createNewPipelineProject({ id: "p1", initialStep: 3 });
    state = pipelineReducer(state, {
      type: "HYDRATE_RUNTIME",
      payload: {
        authStatus: "authenticated",
        account: null,
        github: { ...state.github, status: "connected" },
        llm: { ...state.llm, configured: true, provider: "gemini", model: "gemini-3.5-flash-lite" },
        repositories: [PUBLIC_REPO_A, PUBLIC_REPO_B, PRIVATE_REPO],
        projects: [proj],
        activeProjectId: "p1",
      },
    });

    // Private repo blocked (N-03)
    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PRIVATE_REPO,
    });
    expect(getActiveProject(state)?.lockedRepository).toBeNull();
    expect(state.bannerNotice?.code).toBe("PRIVATE_REPO_BLOCKED");

    // Lock Public Repo A
    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PUBLIC_REPO_A,
    });
    expect(getActiveProject(state)?.lockedRepository?.fullName).toBe(
      "acme/career-memory-core"
    );

    // Attempt to swap to Public Repo B -> STRICTLY REJECTED
    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PUBLIC_REPO_B,
    });
    expect(getActiveProject(state)?.lockedRepository?.repoId).toBe("repo_a");
    expect(state.bannerNotice?.code).toBe("REPOSITORY_LOCKED");
  });

  it("wipes downstream state on destructive rollback while preserving lockedRepository", () => {
    let state = buildStateAtStep4();
    expect(getActiveProject(state)?.currentStep).toBe(4);
    expect(getActiveProject(state)?.proposals).toHaveLength(3);

    // Confirm prop_1 and advance to Step 5
    state = pipelineReducer(state, { type: "CONFIRM_PROPOSAL", proposalId: "prop_1" });
    state = pipelineReducer(state, { type: "ADVANCE_TO_STEP5" });
    expect(getActiveProject(state)?.currentStep).toBe(5);
    expect(computeProjectProgressPercent(getActiveProject(state)!)).toBe(100);

    // Request rollback to Step 2
    state = pipelineReducer(state, { type: "REQUEST_ROLLBACK", targetStep: 2 });
    expect(state.pendingRollback?.targetStep).toBe(2);
    expect(state.pendingRollback?.affectedSteps).toEqual([3, 4, 5]);
    expect(state.pendingRollback?.willPreserveRepoLock).toBe(true);

    // Cancel keeps everything intact
    state = pipelineReducer(state, { type: "CANCEL_ROLLBACK" });
    expect(getActiveProject(state)?.currentStep).toBe(5);
    expect(getActiveProject(state)?.proposals).toHaveLength(3);

    // Confirm rollback to Step 2 wipes Step 3/4/5 state but KEEPS lockedRepository
    state = pipelineReducer(state, { type: "REQUEST_ROLLBACK", targetStep: 2 });
    state = pipelineReducer(state, { type: "CONFIRM_ROLLBACK" });
    const afterRollback = getActiveProject(state)!;
    expect(afterRollback.currentStep).toBe(2);
    expect(afterRollback.proposals).toHaveLength(0);
    expect(afterRollback.analysis.phase).toBe("idle");
    expect(afterRollback.finalizedAt).toBeNull();
    expect(afterRollback.lockedRepository?.fullName).toBe(
      "acme/career-memory-core"
    );

    // Even after rollback, attempting to lock a different repo on this project is blocked!
    state = pipelineReducer(state, {
      type: "LOCK_REPOSITORY",
      repository: PUBLIC_REPO_B,
    });
    expect(getActiveProject(state)?.lockedRepository?.repoId).toBe("repo_a");
    expect(state.bannerNotice?.code).toBe("REPOSITORY_LOCKED");
  });

  it("supports multi-select bulk confirm, blocks UNSUPPORTED atoms, and supports inline edit + Undo", () => {
    let state = buildStateAtStep4();

    // Select all 3 proposals including the UNSUPPORTED one
    state = pipelineReducer(state, {
      type: "SELECT_ALL_PROPOSALS",
      proposalIds: ["prop_1", "prop_2", "prop_unsupported"],
    });
    expect(getActiveProject(state)?.selectedProposalIds).toHaveLength(3);

    // Bulk confirm approves 2 supported proposals and blocks the 1 unsupported proposal
    state = pipelineReducer(state, { type: "BULK_CONFIRM_SELECTED" });
    const afterBulk = getActiveProject(state)!;
    expect(afterBulk.proposals.find((p) => p.id === "prop_1")?.status).toBe("confirmed");
    expect(afterBulk.proposals.find((p) => p.id === "prop_2")?.status).toBe("confirmed");
    expect(
      afterBulk.proposals.find((p) => p.id === "prop_unsupported")?.status
    ).toBe("pending");
    expect(state.bannerNotice?.code).toBe("BULK_CONFIRM_PARTIAL_BLOCKED");

    // Edit prop_unsupported to fix exaggeration -> now confirmable + Undo restores original
    const originalText = afterBulk.proposals.find(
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

  it("serializes and resumes project progress without leaking raw secrets and renders zero-quote exports", () => {
    let state = buildStateAtStep4();
    state = pipelineReducer(state, { type: "CONFIRM_PROPOSAL", proposalId: "prop_1" });
    state = pipelineReducer(state, { type: "ADVANCE_TO_STEP5" });

    const serialized = serializeLocalWorkspace(state);
    expect(serialized).not.toContain("AIza");
    expect(serialized).not.toContain("sk-");

    const parsed = deserializeLocalWorkspace(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed?.projects[0].currentStep).toBe(5);
    expect(parsed?.projects[0].lockedRepository?.fullName).toBe(
      "acme/career-memory-core"
    );

    const md = renderCareerMemoryMarkdown(parsed!.projects[0]);
    expect(md).toContain("Raw Code Quotes Included");
    expect(md).toContain("PR #142");

    const jsonDoc = JSON.parse(renderCareerMemoryJson(parsed!.projects[0]));
    expect(jsonDoc.contains_raw_quotes).toBe(false);
    expect(jsonDoc.claims).toHaveLength(1);
  });
});
