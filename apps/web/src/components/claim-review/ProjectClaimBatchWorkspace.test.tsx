import React, { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import {
  ProjectClaimBatchWorkspace,
  type BatchConfirmedEventItem,
} from "@/components/claim-review/ProjectClaimBatchWorkspace";
import { createDefaultAiConnectionStatus } from "@/domain/ai-connection-models";
import type { ClaimDetailResponse } from "@/domain/claim-review-models";

const SAMPLE_EVENTS: BatchConfirmedEventItem[] = [
  {
    eventId: "evt-1",
    title: "PR #101: PostgreSQL 18 풀러 유휴 검증 최적화",
    status: "CONFIRMED",
    summaryLine: "PR #101 · 3개 파일 변경 (+48/-12)",
  },
  {
    eventId: "evt-2",
    title: "PR #102: BYOK AI 연결 및 라이브 모델 탐색 추가",
    status: "CONFIRMED",
    summaryLine: "PR #102 · 11개 파일 변경 (+437/-48)",
  },
];

function makeClaimDetail(
  eventId: string,
  overrides?: Partial<ClaimDetailResponse>
): ClaimDetailResponse {
  return {
    claim_id: `clm-${eventId}`,
    workspace_id: "ws-1",
    event_id: eventId,
    version: 1,
    supersedes_claim_id: null,
    claim_text:
      eventId === "evt-1"
        ? "PostgreSQL 18 연결 풀러의 유휴 연결 검증을 최적화했습니다."
        : "다중 공급자 BYOK AI 연결 및 404 라이브 모델 탐색을 구현했습니다.",
    status: "SUPPORT_VALIDATED",
    computed_verification: "USER_CONFIRMED",
    atom_count: 1,
    supported_atom_count: 0,
    user_confirmed_atom_count: 1,
    unsupported_atom_count: 0,
    stale_atom_count: 0,
    approvable: true,
    approval_block_reasons: [],
    support_graph_epoch: "epoch-1",
    approved_at: null,
    last_verified_at: "2026-11-29T12:00:00Z",
    generator_run_id: "run-1",
    last_verification_run_id: "val-1",
    created_at: "2026-11-29T12:00:00Z",
    updated_at: "2026-11-29T12:00:00Z",
    atoms: [],
    ...overrides,
  };
}

function createBatchMockAdapter(): ClaimReviewAdapter & {
  generatedIds: string[];
  approvedIds: string[];
  exportFormats: string[];
} {
  const generatedIds: string[] = [];
  const approvedIds: string[] = [];
  const exportFormats: string[] = [];

  return {
    generatedIds,
    approvedIds,
    exportFormats,
    listFacts: async () => ({
      ok: true,
      data: { items: [], page: { next_cursor: null, has_more: false } },
    }),
    getFactSupports: async () => {
      throw new Error("not used");
    },
    approveFact: async () => {
      throw new Error("not used");
    },
    rejectFact: async () => {
      throw new Error("not used");
    },
    editFact: async () => {
      throw new Error("not used");
    },
    listClaims: async () => ({
      ok: true,
      data: { items: [], page: { next_cursor: null, has_more: false } },
    }),
    generateClaims: async ({ confirmed_event_id }) => {
      generatedIds.push(confirmed_event_id);
      return {
        ok: true,
        data: {
          event_id: confirmed_event_id,
          generation_status: "SUCCEEDED",
          reason_code: null,
          free_alternatives: [],
          claims: [makeClaimDetail(confirmed_event_id)],
        },
      };
    },
    getClaimDetail: async (claimId) => ({
      ok: true,
      data: makeClaimDetail(claimId.replace("clm-", "")),
    }),
    getClaimSupports: async (claimId) => ({
      ok: true,
      data: {
        claim_id: claimId,
        version: 1,
        event_id: claimId.replace("clm-", ""),
        status: "SUPPORT_VALIDATED",
        computed_verification: "USER_CONFIRMED",
        support_graph_epoch: "epoch-1",
        atoms: [],
      },
    }),
    editClaim: async () => {
      throw new Error("not used");
    },
    revalidateClaim: async () => {
      throw new Error("not used");
    },
    approveClaim: async ({ claim_id, expected_version }) => {
      approvedIds.push(claim_id);
      return {
        ok: true,
        data: makeClaimDetail(claim_id.replace("clm-", ""), {
          version: expected_version + 1,
          status: "APPROVED",
          approved_at: "2026-11-29T12:01:00Z",
        }),
      };
    },
    rejectClaim: async () => {
      throw new Error("not used");
    },
    getContentUnitContent: async () => {
      throw new Error("not used");
    },
    listExports: async () => ({
      ok: true,
      data: { items: [] },
    }),
    createExport: async ({ format, claim_ids, export_policy }) => {
      exportFormats.push(format);
      return {
        ok: true,
        data: {
          export_id: "exp-101",
          workspace_id: "ws-1",
          format,
          export_policy,
          status: "ACTIVE",
          claim_ids,
          invalidation_reason: null,
          created_at: "2026-11-29T12:02:00Z",
          rendered_markdown: "# Exported Portfolio",
          rendered_json: null,
          manifest: {
            export_policy,
            claim_count: claim_ids.length,
            includes_user_confirmed: true,
            contains_raw_quotes: false,
            citations: [],
          },
        },
      };
    },
    getExportDetail: async () => {
      throw new Error("not used");
    },
    deleteExport: async () => {
      throw new Error("not used");
    },
  };
}

function Harness({ adapter }: { adapter: ClaimReviewAdapter }) {
  const [step, setStep] = useState<"claims" | "result">("claims");
  return (
    <ProjectClaimBatchWorkspace
      adapter={adapter}
      repositoryLabel="eddy81848/Career-Memory"
      sourceResourceId="res-1"
      confirmedEvents={SAMPLE_EVENTS}
      step={step}
      onStepChange={setStep}
      aiStatus={{
        ...createDefaultAiConnectionStatus(),
        configured: true,
        provider: "gemini",
        model: "gemini-3.5-flash-lite",
        consent_acknowledged: true,
      }}
      onOpenAiModal={() => {}}
      onBackToEvents={() => {}}
    />
  );
}

describe("ProjectClaimBatchWorkspace — Step 3 Batch Generation -> Selective Handoff -> Step 4 Final Result", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("batch generates claims for all events, allows unchecking one, approves only selected, and exports final result", async () => {
    const adapter = createBatchMockAdapter();
    render(<Harness adapter={adapter} />);

    await waitFor(() => {
      expect(screen.getByTestId("batch-generate-claims-button")).toBeEnabled();
    });

    // 1. Batch generate both pending events
    fireEvent.click(screen.getByTestId("batch-generate-claims-button"));

    await waitFor(() => {
      expect(screen.getByTestId("batch-claim-text-evt-1")).toBeInTheDocument();
      expect(screen.getByTestId("batch-claim-text-evt-2")).toBeInTheDocument();
    });
    expect(adapter.generatedIds).toEqual(["evt-1", "evt-2"]);

    // 2. User unchecks evt-2 so only evt-1 moves to final result
    fireEvent.click(screen.getByTestId("batch-claim-checkbox-evt-2"));
    expect(screen.getByTestId("proceed-to-final-result-button")).toHaveTextContent(
      "선택한 1건으로 최종 결과물 보기"
    );

    // 3. Click Next -> auto-approves ONLY evt-1 and transitions to Step 4 Final Result
    fireEvent.click(screen.getByTestId("proceed-to-final-result-button"));

    await waitFor(() => {
      expect(screen.getByTestId("final-project-result-view")).toBeInTheDocument();
    });
    expect(adapter.approvedIds).toEqual(["clm-evt-1"]);
    expect(screen.getByTestId("final-claim-item-evt-1")).toBeInTheDocument();
    expect(screen.queryByTestId("final-claim-item-evt-2")).not.toBeInTheDocument();

    // 4. Export Markdown calls POST /v1/exports with real policy
    fireEvent.click(screen.getByTestId("final-result-export-md-button"));
    await waitFor(() => {
      expect(adapter.exportFormats).toEqual(["MARKDOWN"]);
    });
  });
});
