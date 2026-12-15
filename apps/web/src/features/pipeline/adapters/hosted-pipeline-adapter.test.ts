import { describe, expect, it, vi } from "vitest";
import type { ClaimSummaryItem } from "@/domain/claim-review-models";
import {
  HostedPipelineAdapter,
  compareIsoTimestamps,
  selectPreferredClaimsByEvent,
} from "./hosted-pipeline-adapter";

function makeClaim(overrides: Partial<ClaimSummaryItem>): ClaimSummaryItem {
  return {
    claim_id: "claim-1",
    workspace_id: "ws-1",
    event_id: "ev-1",
    version: 1,
    supersedes_claim_id: null,
    claim_text: "검색 게이트웨이를 구현했습니다.",
    status: "SUPPORT_VALIDATED",
    computed_verification: "SOURCE_VERIFIED",
    atom_count: 1,
    supported_atom_count: 1,
    user_confirmed_atom_count: 0,
    unsupported_atom_count: 0,
    stale_atom_count: 0,
    approvable: true,
    approval_block_reasons: [],
    support_graph_epoch: "sha256:" + "a".repeat(64),
    approved_at: null,
    last_verified_at: "2026-12-14T10:00:00Z",
    generator_run_id: null,
    last_verification_run_id: null,
    created_at: "2026-12-14T10:00:00Z",
    updated_at: "2026-12-14T10:00:00Z",
    ...overrides,
  };
}

describe("selectPreferredClaimsByEvent (ER-012 claim lineage resolution)", () => {
  it("preserves a live APPROVED claim when a subsequent edit fails validation (DRAFT_INVALID)", () => {
    const approvedV5 = makeClaim({
      claim_id: "claim-v5",
      version: 5,
      status: "APPROVED",
      claim_text: "검색 게이트웨이 구현을 완료했습니다.",
      approved_at: "2026-12-14T10:05:00Z",
      updated_at: "2026-12-14T10:05:00Z",
    });
    const failedV6 = makeClaim({
      claim_id: "claim-v6",
      version: 6,
      supersedes_claim_id: "claim-v5",
      status: "DRAFT_INVALID",
      computed_verification: "UNVERIFIED",
      approvable: false,
      unsupported_atom_count: 1,
      claim_text: "트래픽 500% 증가 달성",
      updated_at: "2026-12-14T10:06:00Z",
    });

    // Server returns newest-first (v6 before v5)
    const picked = selectPreferredClaimsByEvent([failedV6, approvedV5]);
    expect(picked.get("ev-1")?.claim_id).toBe("claim-v5");
    expect(picked.get("ev-1")?.status).toBe("APPROVED");

    // Also invariant under oldest-first ordering
    const pickedReverse = selectPreferredClaimsByEvent([approvedV5, failedV6]);
    expect(pickedReverse.get("ev-1")?.claim_id).toBe("claim-v5");
  });

  it("preserves APPROVED v2 over both older APPROVED v1 and failed DRAFT v3", () => {
    const approvedV1 = makeClaim({
      claim_id: "claim-v1",
      version: 1,
      status: "APPROVED",
      updated_at: "2026-12-14T10:01:00Z",
    });
    const approvedV2 = makeClaim({
      claim_id: "claim-v2",
      version: 2,
      supersedes_claim_id: "claim-v1",
      status: "APPROVED",
      claim_text: "개선된 승인 문장",
      updated_at: "2026-12-14T10:02:00Z",
    });
    const abandonedDraftV3 = makeClaim({
      claim_id: "claim-v3",
      version: 3,
      supersedes_claim_id: "claim-v2",
      status: "DRAFT",
      computed_verification: "UNVERIFIED",
      approvable: false,
      updated_at: "2026-12-14T10:03:00Z",
    });

    const picked = selectPreferredClaimsByEvent([
      abandonedDraftV3,
      approvedV2,
      approvedV1,
    ]);
    expect(picked.get("ev-1")?.claim_id).toBe("claim-v2");
  });

  it("prefers a newer REJECTED descendant over its superseded APPROVED parent", () => {
    const approvedV1 = makeClaim({
      claim_id: "claim-v1",
      version: 1,
      status: "APPROVED",
      updated_at: "2026-12-14T10:01:00Z",
    });
    const rejectedV2 = makeClaim({
      claim_id: "claim-v2",
      version: 2,
      supersedes_claim_id: "claim-v1",
      status: "REJECTED",
      approvable: false,
      updated_at: "2026-12-14T10:02:00Z",
    });

    const picked = selectPreferredClaimsByEvent([rejectedV2, approvedV1]);
    expect(picked.get("ev-1")?.claim_id).toBe("claim-v2");
    expect(picked.get("ev-1")?.status).toBe("REJECTED");
  });

  it("prefers a newer STALE descendant (after Fact invalidation) over older APPROVED parent", () => {
    const approvedV1 = makeClaim({
      claim_id: "claim-v1",
      version: 1,
      status: "APPROVED",
      updated_at: "2026-12-14T10:01:00Z",
    });
    const staleV2 = makeClaim({
      claim_id: "claim-v2",
      version: 2,
      supersedes_claim_id: "claim-v1",
      status: "STALE",
      approvable: false,
      stale_atom_count: 1,
      updated_at: "2026-12-14T10:02:00Z",
    });

    const picked = selectPreferredClaimsByEvent([staleV2, approvedV1]);
    expect(picked.get("ev-1")?.claim_id).toBe("claim-v2");
    expect(picked.get("ev-1")?.status).toBe("STALE");
  });

  it("prefers a newly regenerated SUPPORT_VALIDATED claim over an older APPROVED or REJECTED claim", () => {
    const oldApproved = makeClaim({
      claim_id: "claim-old",
      version: 4,
      status: "APPROVED",
      updated_at: "2026-12-14T10:01:00Z",
    });
    const regenerated = makeClaim({
      claim_id: "claim-regen",
      version: 1,
      supersedes_claim_id: null,
      status: "SUPPORT_VALIDATED",
      claim_text: "AI 재생성 문장",
      updated_at: "2026-12-14T10:05:00Z",
    });

    const picked = selectPreferredClaimsByEvent([oldApproved, regenerated]);
    expect(picked.get("ev-1")?.claim_id).toBe("claim-regen");
  });

  it("keeps DRAFT_INVALID when no live APPROVED claim exists for the event", () => {
    const failedOnly = makeClaim({
      claim_id: "claim-invalid",
      version: 2,
      status: "DRAFT_INVALID",
      computed_verification: "UNVERIFIED",
      approvable: false,
      unsupported_atom_count: 1,
      updated_at: "2026-12-14T10:02:00Z",
    });
    const supersededParent = makeClaim({
      claim_id: "claim-old",
      version: 1,
      status: "SUPERSEDED",
      updated_at: "2026-12-14T10:01:00Z",
    });

    const picked = selectPreferredClaimsByEvent([failedOnly, supersededParent]);
    expect(picked.get("ev-1")?.claim_id).toBe("claim-invalid");
  });

  it("preserves a live APPROVED claim when an unapproved SUPPORT_VALIDATED edit child supersedes it", () => {
    const approvedV1 = makeClaim({
      claim_id: "claim-v1",
      version: 1,
      status: "APPROVED",
      claim_text: "원래 승인된 문장",
      approved_at: "2026-12-14T10:01:00Z",
      updated_at: "2026-12-14T10:01:00Z",
    });
    const unapprovedEditChildV2 = makeClaim({
      claim_id: "claim-v2",
      version: 2,
      supersedes_claim_id: "claim-v1",
      status: "SUPPORT_VALIDATED",
      claim_text: "미승인 편집 초안",
      updated_at: "2026-12-14T10:02:00Z",
    });

    const picked = selectPreferredClaimsByEvent([
      unapprovedEditChildV2,
      approvedV1,
    ]);
    expect(picked.get("ev-1")?.claim_id).toBe("claim-v1");
    expect(picked.get("ev-1")?.status).toBe("APPROVED");

    const pickedReverse = selectPreferredClaimsByEvent([
      approvedV1,
      unapprovedEditChildV2,
    ]);
    expect(pickedReverse.get("ev-1")?.claim_id).toBe("claim-v1");
  });
});

describe("HostedPipelineAdapter rollback + hard-reload persistence via /auth/pipeline-state", () => {
  const REPO_ID = "22222222-2222-4222-8222-222222222222";
  const EVENT_1 = "33333333-3333-4333-8333-333333333331";
  const EVENT_2 = "33333333-3333-4333-8333-333333333332";

  function makeMockFetch(stateStore: {
    pipelineState: {
      active_repo_id: string | null;
      repos: Record<
        string,
        {
          step: number;
          force_regenerate: boolean;
          claims_after: string | null;
          exports_after: string | null;
          updated_at: string;
        }
      >;
    };
    claims: ClaimSummaryItem[];
    exports: Array<{
      export_id: string;
      format: string;
      export_policy: string;
      status: string;
      source_resource_id: string | null;
      claim_ids: string[];
      created_at: string;
      updated_at: string;
    }>;
  }): typeof fetch {
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/auth/session")) {
        return jsonRes({
          authenticated: true,
          csrf_token: "csrf-test-token",
          session: {
            mode: "hosted",
            workspace_id: "ws-1",
            workspace_name: "Test Workspace",
            user_id: "user-1",
            user_display_name: "Test Dev",
            user_email: "dev@example.com",
            github_login: "devuser",
            connected_account_id: "acc-1",
            default_source_resource_id: REPO_ID,
            default_confirmed_event_id: EVENT_1,
            sample_repositories: [],
            resources: [
              {
                source_resource_id: REPO_ID,
                source_account_id: "acc-1",
                provider_resource_id: "1001",
                repository_full_name: "devuser/career-memory",
                canonical_url: "https://github.com/devuser/career-memory",
                visibility: "PUBLIC",
                status: "ACTIVE",
                default_branch: "main",
                primary_language: "TypeScript",
                description: "Test repo",
                last_pushed_at: "2026-12-14T09:00:00Z",
                latest_sync_run_id: "run-1",
                latest_sync_run_status: "SUCCEEDED",
                latest_import_ready: true,
              },
            ],
          },
        });
      }

      if (url.includes("/auth/ai-config")) {
        return jsonRes({
          configured: true,
          provider: "gemini",
          model: "gemini-3.5-flash-lite",
          key_hint: "AQ.A...1xg",
          consent_acknowledged: true,
          verified_at: "2026-12-14T09:00:00Z",
          presets: [],
        });
      }

      if (url.includes("/auth/pipeline-state")) {
        if (method === "GET") {
          return jsonRes(stateStore.pipelineState);
        }
        if (method === "PUT") {
          const payload = JSON.parse(String(init?.body ?? "{}")) as {
            repo_id?: string;
            step?: number;
            force_regenerate?: boolean;
            claims_after?: string | null;
            exports_after?: string | null;
            active_repo_id?: string | null;
          };
          if (payload.repo_id) {
            const existing = stateStore.pipelineState.repos[payload.repo_id];
            stateStore.pipelineState.repos[payload.repo_id] = {
              step: payload.step ?? existing?.step ?? 2,
              force_regenerate:
                payload.force_regenerate ?? existing?.force_regenerate ?? false,
              claims_after:
                payload.claims_after !== undefined
                  ? payload.claims_after
                  : existing?.claims_after ?? null,
              exports_after:
                payload.exports_after !== undefined
                  ? payload.exports_after
                  : existing?.exports_after ?? null,
              updated_at: "2026-12-14T10:10:00Z",
            };
          }
          if (payload.active_repo_id !== undefined) {
            stateStore.pipelineState.active_repo_id = payload.active_repo_id;
          }
          return jsonRes(stateStore.pipelineState);
        }
      }

      if (url.includes("/bff/v1/work-events")) {
        const isRejectedQuery = url.includes("status=REJECTED");
        return jsonRes({
          items: isRejectedQuery
            ? []
            : [
                {
                  event_id: EVENT_1,
                  workspace_id: "ws-1",
                  source_resource_id: REPO_ID,
                  version: 1,
                  etag: '"v1"',
                  title: "PR #101: Add search",
                  problem: null,
                  action: null,
                  outcome: null,
                  status: "CONFIRMED",
                  anchor_mode: "PR",
                  created_by: "SYSTEM",
                  evidence_count: 2,
                  context_count: 0,
                  review_flags: [],
                  allowed_actions: ["EDIT", "SPLIT", "REJECT"],
                  policy_state: { status: "ACTIVE" },
                  activity_summary: { pr_number: 101, summary_line: "PR #101" },
                  occurred_start_at: "2026-12-10T00:00:00Z",
                  occurred_end_at: "2026-12-11T00:00:00Z",
                  updated_at: "2026-12-14T09:00:00Z",
                },
                {
                  event_id: EVENT_2,
                  workspace_id: "ws-1",
                  source_resource_id: REPO_ID,
                  version: 1,
                  etag: '"v1"',
                  title: "PR #102: Add cache",
                  problem: null,
                  action: null,
                  outcome: null,
                  status: "CONFIRMED",
                  anchor_mode: "PR",
                  created_by: "SYSTEM",
                  evidence_count: 2,
                  context_count: 0,
                  review_flags: [],
                  allowed_actions: ["EDIT", "SPLIT", "REJECT"],
                  policy_state: { status: "ACTIVE" },
                  activity_summary: { pr_number: 102, summary_line: "PR #102" },
                  occurred_start_at: "2026-12-11T00:00:00Z",
                  occurred_end_at: "2026-12-12T00:00:00Z",
                  updated_at: "2026-12-14T09:00:00Z",
                },
              ],
          page: { next_cursor: null, has_more: false },
          counts: { active_top_level_total: 2, by_status: { CONFIRMED: 2 } },
        });
      }

      if (url.includes("/bff/v1/claims")) {
        return jsonRes({
          items: stateStore.claims,
          page: { next_cursor: null, has_more: false },
        });
      }

      if (url.includes("/bff/v1/exports")) {
        return jsonRes({ items: stateStore.exports });
      }

      return jsonRes({ ok: true });
    }) as typeof fetch;
  }

  it("stays on Step 2 after rollback + hard reload and never resurrects pre-rollback APPROVED claims or Step 4 exports on partial re-generation", async () => {
    const oldClaim1 = makeClaim({
      claim_id: "claim-old-1",
      event_id: EVENT_1,
      status: "APPROVED",
      claim_text: "이전 승인 문장 1",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:05:00Z",
    });
    const oldClaim2 = makeClaim({
      claim_id: "claim-old-2",
      event_id: EVENT_2,
      status: "APPROVED",
      claim_text: "이전 승인 문장 2",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:06:00Z",
    });

    const store = {
      pipelineState: {
        active_repo_id: null as string | null,
        repos: {} as Record<
          string,
          {
            step: number;
            force_regenerate: boolean;
            claims_after: string | null;
            exports_after: string | null;
            updated_at: string;
          }
        >,
      },
      claims: [oldClaim1, oldClaim2],
      exports: [
        {
          export_id: "exp-old-1",
          format: "MARKDOWN",
          export_policy: "SOURCE_VERIFIED_ONLY",
          status: "READY",
          source_resource_id: REPO_ID,
          claim_ids: ["claim-old-1", "claim-old-2"],
          created_at: "2026-12-14T10:07:00Z",
          updated_at: "2026-12-14T10:07:00Z",
        },
      ],
    };

    const fetchImpl = makeMockFetch(store);

    // 1. Initial load without rollback -> naturally resumes at Step 4
    const adapter1 = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
    const h1 = await adapter1.hydrate();
    expect(h1.projects[0]?.currentStep).toBe(4);
    expect(h1.projects[0]?.exportReceipts).toHaveLength(1);

    // 2. User triggers Step 2 Rollback ("이 단계부터 다시 정리") -> persists PostgreSQL-clock watermarks
    await adapter1.syncPipelineState({
      repoId: REPO_ID,
      step: 2,
      forceRegenerate: true,
      activeRepoId: REPO_ID,
      watermarkAction: "snapshot_all",
    });

    // 3. Immediate Hard Reload (new HostedPipelineAdapter instance, zero Web Storage)
    const adapter2 = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
    const h2 = await adapter2.hydrate();
    expect(h2.projects[0]?.currentStep).toBe(2);
    expect(h2.projects[0]?.viewingStep).toBe(2);
    expect(h2.projects[0]?.proposals).toHaveLength(0);
    expect(h2.projects[0]?.exportReceipts).toHaveLength(0);
    expect(h2.projects[0]?.lockedRepository?.repoId).toBe(REPO_ID);
    expect(store.pipelineState.repos[REPO_ID]?.force_regenerate).toBe(true);

    // 4. Partial re-generation succeeds for EVENT_1 only (EVENT_2 hit 429) -> advance to Step 3 -> Hard Reload!
    // Old APPROVED claim on EVENT_2 and old READY export MUST stay filtered out by watermarks!
    const freshClaim1 = makeClaim({
      claim_id: "claim-fresh-1",
      event_id: EVENT_1,
      status: "SUPPORT_VALIDATED",
      claim_text: "새로 생성된 문장 1",
      created_at: "2026-12-14T10:15:00Z",
      updated_at: "2026-12-14T10:15:00Z",
    });
    store.claims = [freshClaim1, oldClaim2, oldClaim1];
    await adapter2.syncPipelineState({
      repoId: REPO_ID,
      step: 3,
      forceRegenerate: false,
      activeRepoId: REPO_ID,
      watermarkAction: "preserve",
    });

    const adapter3 = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
    const h3 = await adapter3.hydrate();
    expect(h3.projects[0]?.currentStep).toBe(3);
    expect(h3.projects[0]?.viewingStep).toBe(3);
    expect(h3.projects[0]?.exportReceipts).toHaveLength(0);
    const p1 = h3.projects[0]?.proposals.find((p) => p.eventId === EVENT_1);
    const p2 = h3.projects[0]?.proposals.find((p) => p.eventId === EVENT_2);
    expect(p1?.claimId).toBe("claim-fresh-1");
    expect(p1?.status).toBe("pending");
    // EVENT_2 must NOT resurrect pre-rollback APPROVED claim!
    expect(p2?.claimId).toBeNull();
    expect(p2?.claimGenerationState).toBe("not_generated");

    // 5. Step 1 Rollback + Hard Reload -> stays on Step 1 preserving lockedRepository!
    await adapter3.syncPipelineState({
      repoId: REPO_ID,
      step: 1,
      forceRegenerate: true,
      activeRepoId: REPO_ID,
      watermarkAction: "snapshot_all",
    });
    const adapter4 = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
    const h4 = await adapter4.hydrate();
    expect(h4.projects[0]?.currentStep).toBe(1);
    expect(h4.projects[0]?.viewingStep).toBe(1);
    expect(h4.projects[0]?.lockedRepository?.repoId).toBe(REPO_ID);
  });

  it("revalidates a blocked/unconfirmable claim in place without PATCH rotation when saved with the same text", async () => {
    const blockedClaimId = "11111111-2222-4333-8444-555555555570";
    const claimText =
      "Artifact Registry 롤백 여유 공간 확보를 위해 MAX_ARTIFACT_REGISTRY_MB 값을 400 MB로 정렬하고, cd.yml에 동기식 배포 후 정리(prune) 기능을 추가했습니다.";
    const calledUrls: string[] = [];
    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      calledUrls.push(`${method} ${url}`);

      if (url.includes("/auth/session")) {
        return makeJson({
          authenticated: true,
          csrf_token: "csrf-edit-1",
          session: {
            mode: "hosted",
            workspace_id: "ws-1",
            workspace_name: "Test Workspace",
            user_id: "user-1",
            user_display_name: "Eddy",
            user_email: "eddy@example.com",
            github_login: "eddy81848",
            connected_account_id: "acc-1",
            default_source_resource_id: REPO_ID,
            default_confirmed_event_id: EVENT_1,
            sample_repositories: [],
            resources: [
              {
                source_resource_id: REPO_ID,
                source_account_id: "acc-1",
                provider_resource_id: "1001",
                repository_full_name: "eddy81848/career-memory",
                canonical_url: "https://github.com/eddy81848/career-memory",
                visibility: "PUBLIC",
                status: "ACTIVE",
                default_branch: "main",
                primary_language: "TypeScript",
                description: "Test repo",
                last_pushed_at: "2026-12-15T00:00:00Z",
                latest_sync_run_id: "run-1",
                latest_sync_run_status: "SUCCEEDED",
                latest_import_ready: true,
              },
            ],
          },
        });
      }
      if (url.includes("/auth/ai-config")) {
        return makeJson({
          configured: true,
          provider: "gemini",
          model: "gemini-3.5-flash-lite",
          key_hint: "AIza...1234",
          consent_acknowledged: true,
          updated_at: "2026-12-15T00:00:00Z",
          presets: [],
        });
      }
      if (url.includes("/auth/pipeline-state")) {
        return makeJson({ active_repo_id: null, repos: {}, updated_at: null });
      }
      if (url.includes("/bff/v1/work-events")) {
        return makeJson({
          items: [],
          page: { next_cursor: null, has_more: false },
        });
      }
      if (url.includes("/bff/v1/exports")) {
        return makeJson({ items: [] });
      }
      if (url.includes(`/bff/v1/claims/${blockedClaimId}/actions/revalidate`)) {
        return makeJson({
          claim_id: blockedClaimId,
          workspace_id: "ws-1",
          event_id: EVENT_1,
          version: 1,
          claim_text: claimText,
          status: "SUPPORT_VALIDATED",
          computed_verification: "SOURCE_VERIFIED",
          approvable: true,
          approval_block_reasons: [],
          support_graph_epoch: `sha256:${"a".repeat(64)}`,
          atoms: [
            {
              atom_id: "atom-1",
              ordinal: 0,
              atom_type: "ACTION",
              atom_text: claimText,
              status: "SUPPORTED",
              block_reason: null,
              supports: [],
            },
          ],
          created_at: "2026-12-15T00:00:00Z",
          updated_at: "2026-12-15T00:01:00Z",
        });
      }
      if (url.includes("/bff/v1/claims")) {
        return makeJson({
          items: [],
          page: { next_cursor: null, has_more: false },
        });
      }
      return makeJson({ ok: true });
    }) as typeof fetch;

    const adapter = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
    await adapter.hydrate();

    const blockedProposal = {
      id: `prop_${EVENT_1}`,
      eventId: EVENT_1,
      claimId: blockedClaimId,
      eventVersion: 1,
      claimVersion: 1,
      title: "ci(od015): align Artifact Registry rollback headroom",
      anchorType: "PR" as const,
      anchorRef: "PR #70",
      periodLabel: "2026.11",
      contextRefs: [],
      summaryLine: "PR #70",
      claimText,
      originalClaimText: claimText,
      editHistory: [],
      userEdited: false,
      status: "pending" as const,
      verification: "UNVERIFIED" as const,
      approvable: false,
      atoms: [
        {
          atomId: "summary_block_1",
          atomType: "ACTION" as const,
          text: "근거 재확인 필요",
          status: "UNSUPPORTED" as const,
          blockReason: "CLAIM_DRAFT_INVALID, UNSUPPORTED_ATOMS_PRESENT",
          contentUnitId: null,
          sourceRef: "PR #70",
        },
      ],
      supportGraphEpoch: `sha256:${"0".repeat(64)}`,
      primaryContentUnitId: null,
      sourceUrl: "https://github.com/eddy81848/career-memory/pull/70",
      tags: [],
      category: "CI/CD",
      claimGenerationState: "generated" as const,
      generationError: null,
    };

    const res = await adapter.editProposal(blockedProposal, claimText);
    expect(res.ok).toBe(true);
    expect(res.claimId).toBe(blockedClaimId);
    expect(res.verification).toBe("SOURCE_VERIFIED");
    expect(res.approvable).toBe(true);
    expect(
      calledUrls.some((u) => u.startsWith(`PATCH `) && u.includes(blockedClaimId))
    ).toBe(false);
    expect(
      calledUrls.some(
        (u) =>
          u.startsWith("POST ") &&
          u.includes(`/bff/v1/claims/${blockedClaimId}/actions/revalidate`)
      )
    ).toBe(true);
  });

  it("compares ISO timestamps accurately across timezone offsets and microsecond precision", () => {
    expect(
      compareIsoTimestamps(
        "2026-12-15T10:22:45+09:00",
        "2026-12-15T01:22:46+00:00"
      )
    ).toBeLessThan(0);
    expect(
      compareIsoTimestamps(
        "2026-12-15T01:22:45.999999+00:00",
        "2026-12-15T01:22:45Z"
      )
    ).toBeGreaterThan(0);
    expect(
      compareIsoTimestamps(
        "2026-12-15T01:22:45.123456+00:00",
        "2026-12-15T01:22:45.123789+00:00"
      )
    ).toBeLessThan(0);
  });

  it("rewindPipeline + syncPipelineState sets authoritative watermark even when booted on Step 2 and emits batch exclude onProgress", async () => {
    const rewindTs = "2026-12-15T05:00:00.123456+00:00";
    const savedPatches: Array<Record<string, unknown>> = [];
    let rewindCalled = false;
    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/auth/session")) {
        return makeJson({
          authenticated: true,
          csrf_token: "csrf-rewind",
          session: {
            mode: "hosted",
            workspace_id: "ws-1",
            workspace_name: "WS",
            user_id: "usr-1",
            user_display_name: "Dev",
            user_email: "dev@example.com",
            github_login: "dev",
            connected_account_id: "acc-1",
            default_source_resource_id: REPO_ID,
            default_confirmed_event_id: EVENT_1,
            sample_repositories: [],
            resources: [
              {
                source_resource_id: REPO_ID,
                source_account_id: "acc-1",
                provider_resource_id: "1001",
                repository_full_name: "dev/repo",
                canonical_url: "https://github.com/dev/repo",
                visibility: "PUBLIC",
                status: "ACTIVE",
                default_branch: "main",
                primary_language: "TypeScript",
                description: "Test repo",
                last_pushed_at: "2026-12-14T09:00:00Z",
                latest_sync_run_id: "sync-1",
                latest_sync_run_status: "SUCCEEDED",
                latest_import_ready: true,
              },
            ],
          },
        });
      }
      if (url.includes("/auth/ai-config")) {
        return makeJson({ configured: false, presets: [] });
      }
      if (url.includes("/auth/pipeline-state") && method === "GET") {
        return makeJson({
          active_repo_id: REPO_ID,
          repos: {
            [REPO_ID]: {
              step: 2,
              force_regenerate: false,
              claims_after: null,
              exports_after: null,
              updated_at: "2026-12-15T01:00:00Z",
            },
          },
          updated_at: "2026-12-15T01:00:00Z",
        });
      }
      if (url.includes("/auth/pipeline-state") && method === "PUT") {
        const parsedPatch = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        savedPatches.push(parsedPatch);
        return makeJson({
          ok: true,
          active_repo_id: REPO_ID,
          repos: {
            [REPO_ID]: {
              step: parsedPatch.step,
              force_regenerate: parsedPatch.force_regenerate,
              claims_after: parsedPatch.claims_after,
              exports_after: parsedPatch.exports_after,
              updated_at: rewindTs,
            },
          },
          updated_at: rewindTs,
        });
      }
      if (url.includes("/bff/v1/work-events/actions/rewind-pipeline") && method === "POST") {
        rewindCalled = true;
        return makeJson({
          source_resource_id: REPO_ID,
          target_step: 2,
          rewind_timestamp: rewindTs,
          reset_work_events_count: 0,
          superseded_composite_count: 0,
          superseded_segment_count: 0,
          revoked_constraints_count: 0,
          superseded_facts_count: 3,
          superseded_claims_count: 2,
          invalidated_exports_count: 1,
        });
      }
      if (url.includes(`/bff/v1/work-events/${EVENT_1}/actions/reject`)) {
        return makeJson({
          event_id: EVENT_1,
          workspace_id: "ws-1",
          source_resource_id: REPO_ID,
          anchor_mode: "PR",
          status: "REJECTED",
          version: 2,
          etag: '"v2"',
          is_active_top_level: false,
          title: "Event 1",
          created_by: "RULE",
          review_flags: [],
          allowed_actions: ["REOPEN"],
          evidence_count: 1,
          context_count: 0,
          policy_state: { status: "ACTIVE" },
          updated_at: rewindTs,
        });
      }
      if (url.includes(`/bff/v1/work-events/${EVENT_2}/actions/reject`)) {
        return makeJson({
          event_id: EVENT_2,
          workspace_id: "ws-1",
          source_resource_id: REPO_ID,
          anchor_mode: "PR",
          status: "REJECTED",
          version: 2,
          etag: '"v2"',
          is_active_top_level: false,
          title: "Event 2",
          created_by: "RULE",
          review_flags: [],
          allowed_actions: ["REOPEN"],
          evidence_count: 1,
          context_count: 0,
          policy_state: { status: "ACTIVE" },
          updated_at: rewindTs,
        });
      }
      if (url.includes("/bff/v1/work-events")) {
        if (url.includes("status=REJECTED")) {
          return makeJson({ items: [], page: { next_cursor: null, has_more: false } });
        }
        return makeJson({
          items: [
            {
              event_id: EVENT_1,
              workspace_id: "ws-1",
              source_resource_id: REPO_ID,
              anchor_mode: "PR",
              status: "CONFIRMED",
              version: 1,
              etag: '"v1"',
              is_active_top_level: true,
              title: "Event 1",
              created_by: "RULE",
              review_flags: [],
              allowed_actions: ["EDIT", "REJECT"],
              evidence_count: 1,
              context_count: 0,
              policy_state: { status: "ACTIVE" },
              updated_at: "2026-12-15T00:10:00Z",
            },
            {
              event_id: EVENT_2,
              workspace_id: "ws-1",
              source_resource_id: REPO_ID,
              anchor_mode: "PR",
              status: "CONFIRMED",
              version: 1,
              etag: '"v1"',
              is_active_top_level: true,
              title: "Event 2",
              created_by: "RULE",
              review_flags: [],
              allowed_actions: ["EDIT", "REJECT"],
              evidence_count: 1,
              context_count: 0,
              policy_state: { status: "ACTIVE" },
              updated_at: "2026-12-15T00:11:00Z",
            },
          ],
          page: { next_cursor: null, has_more: false },
        });
      }
      return makeJson({ ok: true });
    }) as typeof fetch;

    const adapter = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
    const hydrated = await adapter.hydrate();
    expect(hydrated.projects[0].currentStep).toBe(2);

    const rewindRes = await adapter.rewindPipeline({ repoId: REPO_ID, targetStep: 2 });
    expect(rewindCalled).toBe(true);
    expect(rewindRes.ok).toBe(true);
    expect(rewindRes.rewindTimestamp).toBe(rewindTs);

    const syncRes = await adapter.syncPipelineState({
      repoId: REPO_ID,
      step: 2,
      forceRegenerate: true,
      watermarkAction: "snapshot_all",
      explicitWatermarkIso: rewindRes.rewindTimestamp,
      activeRepoId: REPO_ID,
    });
    expect(syncRes.ok).toBe(true);
    const lastSavedPatch = savedPatches[savedPatches.length - 1];
    expect(lastSavedPatch?.claims_after).toBe(rewindTs);
    expect(lastSavedPatch?.exports_after).toBe(rewindTs);

    const progressLog: Array<[number, number]> = [];
    const exRes = await adapter.excludeWorkEvents(hydrated.projects[0].workEvents, {
      onProgress: (done, total) => progressLog.push([done, total]),
    });
    expect(exRes.ok).toBe(true);
    expect(progressLog[0]).toEqual([0, 2]);
    expect(progressLog[progressLog.length - 1]).toEqual([2, 2]);
    expect(progressLog.length).toBeGreaterThanOrEqual(3);
  });

  it("fetchContentUnitEvidence stitches multi-section PR body via stride-3 context in 1 request", async () => {
    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const contentCalls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/auth/session")) {
        return makeJson({
          authenticated: true,
          csrf_token: "csrf-cu-1",
          session: {
            workspace_id: "ws-1",
            user_id: "usr-1",
            user_display_name: "Eddy",
            user_email: "eddy@example.com",
            github_login: "eddy81848",
            connected_account_id: "acc-1",
            default_source_resource_id: null,
            default_confirmed_event_id: null,
            sample_repositories: [],
            resources: [],
          },
        });
      }
      if (url.includes("/auth/ai-config")) {
        return makeJson({ configured: false });
      }
      if (url.includes("/auth/pipeline-state")) {
        return makeJson({ active_repo_id: null, repos: {}, updated_at: null });
      }
      if (url.includes("/bff/v1/content-units/cu-sec-0/content")) {
        contentCalls.push(url);
        return makeJson({
          content_unit_id: "cu-sec-0",
          unit_type: "PR_BODY_SECTION",
          content: "Closes #85",
          context: {
            section: "preamble",
            file_path: null,
            previous_file_path: null,
            hunk_header: null,
            preceding_text: null,
            following_text:
              "### Summary\n- Sets MAX_ARTIFACT_REGISTRY_MB = 450.0\n- Updates prune script",
          },
          source_resolution: {
            status: "MATCHED",
            checked_at: "2026-12-15T03:50:00Z",
            expected_revision_hash: "sha256:dfd33be61",
            observed_revision_hash: "sha256:dfd33be61",
            retryable: false,
            reason_code: null,
          },
        });
      }
      return makeJson({ items: [], page: { next_cursor: null, has_more: false } });
    }) as typeof fetch;

    const adapter = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
    await adapter.hydrate();
    const res = await adapter.fetchContentUnitEvidence({
      contentUnitId: "cu-sec-0",
      contentUnitIds: ["cu-sec-0", "cu-sec-1"],
      title: "PR #86 · fix(od015): align Artifact Registry cap",
      anchorRef: "PR #86",
      sourceUrl: "https://github.com/eddy81848/Career-Memory/pull/86",
    });

    expect(contentCalls).toHaveLength(1);
    expect(res.resolutionStatus).toBe("MATCHED");
    expect(res.proposalTitle).toBe(
      "PR #86 · fix(od015): align Artifact Registry cap"
    );
    expect(res.excerptLines.join("\n")).toContain("Closes #85");
    expect(res.excerptLines.join("\n")).toContain("### Summary");
    expect(res.excerptLines.join("\n")).toContain(
      "Sets MAX_ARTIFACT_REGISTRY_MB = 450.0"
    );
    expect(res.lineRange).toBe("전체 2개 섹션 (방안 C 검증)");
  });

  it("deleteProjectRepository sends a valid UUID v4 Idempotency-Key and waits for deletion job completion", async () => {
    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const repoId = "44444444-4444-4444-8444-444444444444";
    const delJobId = "55555555-5555-4555-8555-555555555555";
    let confirmIdempotencyHeader: string | null = null;
    let deletionStatusPolls = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/auth/session")) {
        return makeJson({
          authenticated: true,
          csrf_token: "csrf-del-1",
          session: {
            workspace_id: "ws-1",
            user_id: "usr-1",
            user_display_name: "Eddy",
            user_email: "eddy@example.com",
            github_login: "eddy81848",
            connected_account_id: "acc-1",
            default_source_resource_id: repoId,
            default_confirmed_event_id: null,
            sample_repositories: [],
            resources: [
              {
                source_resource_id: repoId,
                source_account_id: "acc-1",
                provider_resource_id: "1206608785",
                repository_full_name: "eddy81848/Career-Memory",
                canonical_url: "https://github.com/eddy81848/Career-Memory",
                visibility: "PUBLIC",
                status: "ACTIVE",
                default_branch: "main",
                primary_language: "Python",
                description: null,
                last_pushed_at: "2026-12-15T00:00:00Z",
                latest_sync_run_id: null,
                latest_sync_run_status: null,
                latest_import_ready: false,
              },
            ],
          },
        });
      }
      if (url.includes("/auth/ai-config")) {
        return makeJson({ configured: false });
      }
      if (url.includes("/auth/pipeline-state")) {
        return makeJson({ active_repo_id: repoId, repos: {}, updated_at: null });
      }
      if (url.includes(`/bff/v1/source-resources/${repoId}/deletion-preview`)) {
        return makeJson({
          source_resource_id: repoId,
          repository_full_name: "eddy81848/Career-Memory",
          resource_version: 3,
          impact_scope_version: "scope-v3",
          resource_status: "ACTIVE",
          confirmation_required: true,
          impact: {
            source_objects_count: 100,
            content_units_count: 150,
            work_events_count: 50,
            facts_count: 145,
            claims_count: 2,
            exports_count: 2,
            search_documents_count: 50,
            active_sync_runs_count: 0,
            active_jobs_count: 0,
          },
          generated_at: "2026-12-15T06:00:00Z",
        });
      }
      if (url.includes(`/bff/v1/source-resources/${repoId}/deletion-confirm`)) {
        const headers = new Headers(init?.headers);
        confirmIdempotencyHeader = headers.get("Idempotency-Key");
        return makeJson(
          {
            deletion_job_id: delJobId,
            source_resource_id: repoId,
            status: "QUEUED",
            resource_status: "DELETING",
            impact_scope_version: "scope-v3",
            fence_active: true,
            requested_at: "2026-12-15T06:00:01Z",
            completed_at: null,
          },
          202
        );
      }
      if (url.includes(`/bff/v1/deletion-jobs/${delJobId}`)) {
        deletionStatusPolls += 1;
        return makeJson({
          deletion_job_id: delJobId,
          source_resource_id: repoId,
          status: deletionStatusPolls >= 2 ? "SUCCEEDED" : "RUNNING",
          resource_status: deletionStatusPolls >= 2 ? "DELETED" : "DELETING",
          impact_scope_version: "scope-v3",
          fence_active: true,
          requested_at: "2026-12-15T06:00:01Z",
          completed_at: deletionStatusPolls >= 2 ? "2026-12-15T06:00:02Z" : null,
          components: {},
        });
      }
      return makeJson({ items: [], page: { next_cursor: null, has_more: false } });
    }) as typeof fetch;

    vi.useFakeTimers();
    try {
      const adapter = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
      await adapter.hydrate();

      const delPromise = adapter.deleteProjectRepository(repoId);
      await vi.advanceTimersByTimeAsync(1500);
      const delRes = await delPromise;

      expect(delRes.ok).toBe(true);
      expect(confirmIdempotencyHeader).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
      expect(deletionStatusPolls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runRepositoryImport emits strictly monotonic progress percentages and Korean stage detail across even/odd polls", async () => {
    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const repoId = "66666666-6666-4666-8666-666666666666";
    const runId = "77777777-7777-4777-8777-777777777777";
    let statusPolls = 0;
    let progressFetches = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/auth/session")) {
        return makeJson({
          authenticated: true,
          csrf_token: "csrf-prog-1",
          session: {
            workspace_id: "ws-1",
            user_id: "usr-1",
            user_display_name: "Eddy",
            user_email: "eddy@example.com",
            github_login: "eddy81848",
            connected_account_id: "acc-1",
            default_source_resource_id: repoId,
            default_confirmed_event_id: null,
            sample_repositories: [],
            resources: [
              {
                source_resource_id: repoId,
                source_account_id: "acc-1",
                provider_resource_id: "1206608785",
                repository_full_name: "eddy81848/Career-Memory",
                canonical_url: "https://github.com/eddy81848/Career-Memory",
                visibility: "PUBLIC",
                status: "ACTIVE",
                default_branch: "main",
                primary_language: "Python",
                description: null,
                last_pushed_at: "2026-12-15T00:00:00Z",
                latest_sync_run_id: null,
                latest_sync_run_status: null,
                latest_import_ready: false,
              },
            ],
          },
        });
      }
      if (url.includes("/auth/ai-config")) {
        return makeJson({ configured: false });
      }
      if (url.includes("/auth/pipeline-state")) {
        return makeJson({ active_repo_id: repoId, repos: {}, updated_at: null });
      }
      if (url.includes("/bff/v1/sync-runs") && method === "POST") {
        return makeJson(
          {
            job_id: "88888888-8888-4888-8888-888888888888",
            status: "PENDING",
            target_type: "SYNC_RUN",
            target_id: runId,
            status_url: `/v1/sync-runs/${runId}`,
          },
          202
        );
      }
      if (url.includes(`/bff/v1/sync-runs/${runId}/progress`)) {
        progressFetches += 1;
        // 1st fetch: 10% (PRS), 2nd fetch: 65% (PR_REVIEWS)
        const pct = progressFetches === 1 ? 10 : 65;
        const detail =
          progressFetches === 1
            ? "PR 목록 수집 중 (page 1)"
            : "PR 리뷰·코멘트 수집 중 (34/68건)";
        return makeJson({
          sync_run_id: runId,
          status: "RUNNING",
          overall_percent: pct,
          current_stage: progressFetches === 1 ? "prs_fetch" : "pr_reviews_fetch",
          stages: [
            {
              key: progressFetches === 1 ? "prs_fetch" : "pr_reviews_fetch",
              label:
                progressFetches === 1 ? "PR 스냅샷 수집" : "PR 리뷰·코멘트 수집",
              status: "in_progress",
              percent: pct,
              detail,
            },
          ],
          steps: [],
        });
      }
      if (url.includes(`/bff/v1/sync-runs/${runId}`) && method === "GET") {
        statusPolls += 1;
        const done = statusPolls >= 4;
        return makeJson({
          status: done ? "SUCCESS" : "RUNNING",
          run_version: 1,
          plan_id: "plan-1",
          import_ready: done,
          processing_status: done ? "COMPLETE" : "NOT_STARTED",
          source_drift: false,
          retry: { allowed: false },
          has_safe_checkpoint: true,
        });
      }
      if (url.includes("/bff/v1/work-events")) {
        const isRejected = url.includes("status=REJECTED");
        return makeJson({
          items: isRejected
            ? []
            : [
                {
                  event_id: "99999999-9999-4999-8999-999999999991",
                  workspace_id: "ws-1",
                  source_resource_id: repoId,
                  anchor_mode: "PR",
                  status: "CANDIDATE",
                  version: 1,
                  etag: '"v1"',
                  is_active_top_level: true,
                  title: "PR #1: Initial feature",
                  created_by: "RULE",
                  review_flags: [],
                  allowed_actions: ["CONFIRM", "EDIT", "REJECT"],
                  evidence_count: 2,
                  context_count: 0,
                  policy_state: { status: "ACTIVE" },
                  updated_at: "2026-12-15T06:00:05Z",
                },
              ],
          page: { next_cursor: null, has_more: false },
        });
      }
      return makeJson({ ok: true });
    }) as typeof fetch;

    vi.useFakeTimers();
    try {
      const adapter = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
      await adapter.hydrate();

      const emittedPercents: number[] = [];
      const emittedMessages: string[] = [];
      const importPromise = adapter.runRepositoryImport({
        repository: {
          repoId,
          fullName: "eddy81848/Career-Memory",
          owner: "eddy81848",
          name: "Career-Memory",
          defaultBranch: "main",
          primaryLanguage: "Python",
          canonicalUrl: "https://github.com/eddy81848/Career-Memory",
          lockedAt: "2026-12-15T00:00:00Z",
        },
        onProgress: (ev) => {
          if (typeof ev.percent === "number") {
            emittedPercents.push(ev.percent);
          }
          if (typeof ev.currentMessage === "string") {
            emittedMessages.push(ev.currentMessage);
          }
        },
      });

      await vi.advanceTimersByTimeAsync(15000);
      const res = await importPromise;

      expect(res.ok).toBe(true);
      expect(emittedPercents.length).toBeGreaterThanOrEqual(5);
      // Strictly monotonically non-decreasing across every even & odd poll tick!
      for (let i = 1; i < emittedPercents.length; i += 1) {
        expect(emittedPercents[i]).toBeGreaterThanOrEqual(emittedPercents[i - 1]);
      }
      expect(
        emittedMessages.some((m) => m.includes("PR 리뷰·코멘트 수집 중 (34/68건)"))
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runRepositoryImport blocks Step 2 on PARTIAL or 0 work events and resumes PARTIAL checkpoint on retry", async () => {
    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const repoId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const runId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let mode: "partial" | "resume_to_success" | "success_empty" = "partial";
    let retryCalled = false;
    let pollAfterRetry = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/auth/session")) {
        return makeJson({
          authenticated: true,
          csrf_token: "csrf-part-1",
          session: {
            workspace_id: "ws-1",
            user_id: "usr-1",
            user_display_name: "Eddy",
            user_email: "eddy@example.com",
            github_login: "eddy81848",
            connected_account_id: "acc-1",
            default_source_resource_id: repoId,
            default_confirmed_event_id: null,
            sample_repositories: [],
            resources: [
              {
                source_resource_id: repoId,
                source_account_id: "acc-1",
                provider_resource_id: "1463618273",
                repository_full_name: "eddy81848/Career-Memory",
                canonical_url: "https://github.com/eddy81848/Career-Memory",
                visibility: "PUBLIC",
                status: "ACTIVE",
                default_branch: "main",
                primary_language: "Python",
                description: null,
                last_pushed_at: "2026-12-15T00:00:00Z",
                latest_sync_run_id: null,
                latest_sync_run_status: null,
                latest_import_ready: false,
              },
            ],
          },
        });
      }
      if (url.includes("/auth/ai-config")) {
        return makeJson({ configured: false });
      }
      if (url.includes("/auth/pipeline-state")) {
        return makeJson({ active_repo_id: repoId, repos: {}, updated_at: null });
      }
      if (url.includes(`/bff/v1/sync-runs/${runId}/retry`) && method === "POST") {
        retryCalled = true;
        return makeJson(
          {
            job_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            status: "PENDING",
            target_type: "SYNC_RUN",
            target_id: runId,
            status_url: `/v1/sync-runs/${runId}`,
          },
          202
        );
      }
      if (url.includes("/bff/v1/sync-runs") && method === "POST") {
        if (mode === "resume_to_success") {
          return makeJson(
            {
              error: {
                code: "SYNC_ALREADY_RUNNING",
                message: "Existing retryable partial run.",
                details: {
                  existing_run_id: runId,
                },
              },
            },
            409
          );
        }
        return makeJson(
          {
            job_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            status: "PENDING",
            target_type: "SYNC_RUN",
            target_id: runId,
            status_url: `/v1/sync-runs/${runId}`,
          },
          202
        );
      }
      if (url.includes(`/bff/v1/sync-runs/${runId}/progress`)) {
        return makeJson({
          sync_run_id: runId,
          status: "RUNNING",
          overall_percent: 90,
          current_stage: "import_ready_seal",
          stages: [],
          steps: [],
        });
      }
      if (url.includes(`/bff/v1/sync-runs/${runId}`) && method === "GET") {
        if (mode === "partial") {
          return makeJson({
            status: "PARTIAL",
            run_version: 2,
            plan_id: "plan-1",
            import_ready: false,
            processing_status: "NOT_STARTED",
            source_drift: false,
            failure_reason: "TRANSIENT_PROVIDER_ERROR",
            remaining_range: "stream=COMMIT_PR_ASSOCIATIONS,from_page=1,cursor=START,reason=RATE_LIMITED",
            retry: { allowed: true, from_safe_checkpoint: true },
          });
        }
        if (mode === "resume_to_success") {
          if (!retryCalled) {
            return makeJson({
              status: "PARTIAL",
              run_version: 2,
              plan_id: "plan-1",
              import_ready: false,
              processing_status: "NOT_STARTED",
              source_drift: false,
              failure_reason: "TRANSIENT_PROVIDER_ERROR",
              retry: { allowed: true, from_safe_checkpoint: true },
            });
          }
          pollAfterRetry += 1;
          return makeJson({
            status: "SUCCESS",
            run_version: 3,
            plan_id: "plan-1",
            import_ready: true,
            processing_status: "COMPLETE",
            source_drift: false,
            retry: { allowed: false },
          });
        }
        return makeJson({
          status: "SUCCESS",
          run_version: 1,
          plan_id: "plan-1",
          import_ready: true,
          processing_status: "COMPLETE",
          source_drift: false,
          retry: { allowed: false },
        });
      }
      if (url.includes("/bff/v1/work-events")) {
        const isRejected = url.includes("status=REJECTED");
        if (mode === "success_empty" || isRejected) {
          return makeJson({ items: [], page: { next_cursor: null, has_more: false } });
        }
        return makeJson({
          items: [
            {
              event_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
              workspace_id: "ws-1",
              source_resource_id: repoId,
              anchor_mode: "PR",
              status: "CANDIDATE",
              version: 1,
              etag: '"v1"',
              is_active_top_level: true,
              title: "PR #86: Recovered from checkpoint",
              created_by: "RULE",
              review_flags: [],
              allowed_actions: ["CONFIRM", "EDIT", "REJECT"],
              evidence_count: 2,
              context_count: 0,
              policy_state: { status: "ACTIVE" },
              updated_at: "2026-12-15T06:00:05Z",
            },
          ],
          page: { next_cursor: null, has_more: false },
        });
      }
      return makeJson({ ok: true });
    }) as typeof fetch;

    const repoArg = {
      repoId,
      fullName: "eddy81848/Career-Memory",
      owner: "eddy81848",
      name: "Career-Memory",
      defaultBranch: "main",
      primaryLanguage: "Python",
      canonicalUrl: "https://github.com/eddy81848/Career-Memory",
      lockedAt: "2026-12-15T00:00:00Z",
    };

    vi.useFakeTimers();
    try {
      const adapter = new HostedPipelineAdapter({ mode: "hosted", fetchImpl });
      await adapter.hydrate();

      // 1. PARTIAL (import_ready=false) MUST fail closed and NOT advance to Step 2
      mode = "partial";
      const p1 = adapter.runRepositoryImport({ repository: repoArg, onProgress: () => undefined });
      await vi.advanceTimersByTimeAsync(5000);
      const r1 = await p1;
      expect(r1.ok).toBe(false);
      expect(r1.phase).toBe("rate_limited");
      expect(r1.retryable).toBe(true);
      expect(r1.workEvents).toHaveLength(0);

      // 2. Retrying a retryable PARTIAL run invokes /retry (checkpoint resume) and succeeds with events
      mode = "resume_to_success";
      const p2 = adapter.runRepositoryImport({ repository: repoArg, onProgress: () => undefined });
      await vi.advanceTimersByTimeAsync(5000);
      const r2 = await p2;
      expect(retryCalled).toBe(true);
      expect(pollAfterRetry).toBeGreaterThanOrEqual(1);
      expect(r2.ok).toBe(true);
      expect(r2.workEvents).toHaveLength(1);

      // 3. Even if SUCCESS, 0 work events MUST fail closed and NEVER advance to Step 2
      mode = "success_empty";
      const p3 = adapter.runRepositoryImport({ repository: repoArg, onProgress: () => undefined });
      await vi.advanceTimersByTimeAsync(5000);
      const r3 = await p3;
      expect(r3.ok).toBe(false);
      expect(r3.errorCode).toBe("NO_WORK_EVENTS_FOUND");
      expect(r3.workEvents).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
