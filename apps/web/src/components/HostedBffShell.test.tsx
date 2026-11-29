import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LiveFullstackShell,
  resetRememberedWorkspaceResourcesForTests,
} from "@/components/LiveFullstackShell";
import type { HostedAuthSessionResponse } from "@/adapters/hosted-bff-client";

const SAMPLE_CSRF_TOKEN = "csrf-session-bound-token-abc123";

const SAMPLE_HOSTED_AUTH: HostedAuthSessionResponse = {
  authenticated: true,
  csrf_token: SAMPLE_CSRF_TOKEN,
  session: {
    mode: "hosted_supabase",
    workspace_id: "11111111-1111-4111-8111-111111111111",
    workspace_name: "Career Memory Hosted Workspace",
    user_id: "22222222-2222-4222-8222-222222222222",
    user_display_name: "Seoyeon Park",
    user_email: "seoyeon@career-memory.example",
    github_login: "seoyeon-dev",
    connected_account_id: "33333333-3333-4333-8333-333333333333",
    resources: [
      {
        source_resource_id: "44444444-4444-4444-8444-444444444444",
        source_account_id: "33333333-3333-4333-8333-333333333333",
        provider_resource_id: "810001",
        repository_full_name: "seoyeon-dev/ledger-engine",
        canonical_url: "https://github.com/seoyeon-dev/ledger-engine",
        visibility: "PUBLIC",
        status: "ACTIVE",
        default_branch: "main",
        description: "Idempotent settlement ledger & webhook replay defense engine",
        primary_language: "Python",
        estimated_commits: 4,
        estimated_pull_requests: 3,
        latest_sync_run_id: "55555555-5555-4555-8555-555555555555",
        latest_sync_run_status: "SUCCESS",
        latest_processing_status: "COMPLETE",
        latest_import_ready: true,
      },
    ],
    default_source_resource_id: "44444444-4444-4444-8444-444444444444",
    default_confirmed_event_id: "66666666-6666-4666-8666-666666666666",
    sample_repositories: [],
  },
};

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

function createMockHostedFetch(
  seenRequests: Array<{ url: string; method: string; headers: Headers }>
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method || "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    seenRequests.push({ url, method, headers });

    // Strict OD-010 invariant: browser JS NEVER sends Authorization header
    expect(headers.get("authorization")).toBeNull();

    if (url.startsWith("/bff/v1/")) {
      expect(headers.get("x-workspace-id")).toBe(
        SAMPLE_HOSTED_AUTH.session!.workspace_id
      );
      if (["POST", "PATCH", "PUT", "DELETE"].includes(method)) {
        expect(headers.get("x-csrf-token")).toBe(SAMPLE_CSRF_TOKEN);
      }
    }

    if (url === "/auth/session") {
      return jsonResp(SAMPLE_HOSTED_AUTH);
    }
    if (url === "/auth/logout" && method === "POST") {
      expect(headers.get("x-csrf-token")).toBe(SAMPLE_CSRF_TOKEN);
      return jsonResp({ authenticated: false });
    }
    if (url.startsWith("/bff/v1/source-resources")) {
      return jsonResp({
        items: [
          {
            id: SAMPLE_HOSTED_AUTH.session!.resources[0].source_resource_id,
            name: SAMPLE_HOSTED_AUTH.session!.resources[0].repository_full_name,
            visibility: "PUBLIC",
            status: "ACTIVE",
          },
        ],
      });
    }
    if (url.startsWith("/bff/v1/sync-runs?")) {
      return jsonResp({
        items: [
          {
            target_id: "55555555-5555-4555-8555-555555555555",
            status_url: "/v1/sync-runs/55555555-5555-4555-8555-555555555555",
            import_status: {
              status: "SUCCESS",
              run_version: 2,
              plan_id: "plan-hosted-1",
              import_ready: true,
              processing_status: "COMPLETE",
              source_drift: false,
              retry: { allowed: false },
            },
          },
        ],
      });
    }
    if (url.startsWith("/bff/v1/work-events?")) {
      return jsonResp({
        items: [
          {
            event_id: SAMPLE_HOSTED_AUTH.session!.default_confirmed_event_id,
            workspace_id: SAMPLE_HOSTED_AUTH.session!.workspace_id,
            source_resource_id:
              SAMPLE_HOSTED_AUTH.session!.default_source_resource_id,
            anchor_mode: "PR",
            version: 2,
            title: "PR #101: Hosted BFF PKCE & Origin Guard",
            status: "CONFIRMED",
            created_by: "RULE",
            review_flags: [],
            policy_state: "ACTIVE",
            allowed_actions: ["EDIT", "REJECT", "SPLIT"],
            evidence_count: 1,
            context_relation_count: 0,
            cannot_link_count: 0,
          },
        ],
        counts: {
          active_top_level_total: 1,
          by_status: { CONFIRMED: 1 },
        },
        page: { next_cursor: null, has_more: false },
      });
    }
    if (
      url.startsWith(
        `/bff/v1/work-events/${SAMPLE_HOSTED_AUTH.session!.default_confirmed_event_id}`
      )
    ) {
      return jsonResp({
        event_id: SAMPLE_HOSTED_AUTH.session!.default_confirmed_event_id,
        workspace_id: SAMPLE_HOSTED_AUTH.session!.workspace_id,
        source_resource_id:
          SAMPLE_HOSTED_AUTH.session!.default_source_resource_id,
        anchor_mode: "PR",
        version: 2,
        title: "PR #101: Hosted BFF PKCE & Origin Guard",
        status: "CONFIRMED",
        created_by: "RULE",
        review_flags: [],
        policy_state: "ACTIVE",
        allowed_actions: ["EDIT", "REJECT", "SPLIT"],
        evidence_memberships: [],
        context_relations: [],
        cannot_link_constraints: { total: 0, items: [] },
        version_history: [],
        review_actions: [],
      });
    }
    if (url.startsWith("/bff/v1/claims?")) {
      return jsonResp({ items: [], page: { next_cursor: null, has_more: false } });
    }
    if (url.startsWith("/bff/v1/facts?")) {
      return jsonResp({ items: [], page: { next_cursor: null, has_more: false } });
    }
    if (url.startsWith("/bff/v1/exports")) {
      return jsonResp({ items: [] });
    }
    if (url.startsWith("/bff/v1/quota-status")) {
      return jsonResp({
        workspace_id: SAMPLE_HOSTED_AUTH.session!.workspace_id,
        admission_state: "ALLOWED",
        pause_state: "ACTIVE",
        paid_fallback_allowed: false,
        free_alternatives: [],
        circuit_breaker_state: "CLOSED",
        meters: [],
      });
    }
    if (url.startsWith("/bff/v1/search?")) {
      return jsonResp({
        scope: {
          workspace_id: SAMPLE_HOSTED_AUTH.session!.workspace_id,
          source_resource_id: null,
        },
        query_hash: "sha256:hosted",
        index_version: "fts-index-v1",
        ranking_version: "rank-bm25-v1",
        items: [],
        next_cursor: null,
      });
    }

    return jsonResp(
      { error: { code: "NOT_FOUND", message: `Unhandled URL: ${url}` } },
      404
    );
  }) as typeof fetch;
}

describe("HostedBffShell (NEXT_PUBLIC_API_MODE=hosted)", () => {
  afterEach(() => {
    cleanup();
    resetRememberedWorkspaceResourcesForTests();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("renders hosted PKCE sign-in gate when /auth/session is unauthenticated with zero browser storage access", async () => {
    const localGetSpy = vi.spyOn(Storage.prototype, "getItem");
    const localSetSpy = vi.spyOn(Storage.prototype, "setItem");

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe("/auth/session");
      return jsonResp({
        authenticated: false,
        csrf_token: null,
        session: null,
      });
    }) as typeof fetch;

    render(
      <LiveFullstackShell route="event-review" forceHosted fetchImpl={mockFetch} />
    );

    await waitFor(() => {
      expect(screen.getByTestId("hosted-auth-gate")).toBeInTheDocument();
    });

    const loginLink = screen.getByTestId("hosted-login-link");
    expect(loginLink).toHaveTextContent("GitHub 계정으로 시작하기");
    expect(loginLink).toHaveAttribute(
      "href",
      "/auth/login?next=%2Fevent-review"
    );

    // Default unauthenticated gate must hide internal jargon until accordion is opened
    const gateText = screen.getByTestId("hosted-auth-gate").textContent ?? "";
    expect(gateText).not.toContain("OD-010");
    expect(gateText).not.toContain("HOSTED BFF MODE");
    expect(gateText).not.toContain("PKCE");

    // Progressive disclosure: opening accordion reveals PKCE/HttpOnly details
    fireEvent.click(screen.getByTestId("auth-gate-details-trigger"));
    expect(screen.getByTestId("auth-gate-details-accordion")).toHaveTextContent(
      "HttpOnly; Secure; SameSite=Lax"
    );

    expect(localGetSpy).not.toHaveBeenCalled();
    expect(localSetSpy).not.toHaveBeenCalled();
  });

  it("drives /bff/v1/* across all 4 routes with zero Authorization header, zero storage access, clean SaaS header, and CSRF-protected logout", async () => {
    const localGetSpy = vi.spyOn(Storage.prototype, "getItem");
    const localSetSpy = vi.spyOn(Storage.prototype, "setItem");

    for (const route of [
      "import",
      "event-review",
      "claim-review",
      "search",
    ] as const) {
      const seenRequests: Array<{
        url: string;
        method: string;
        headers: Headers;
      }> = [];
      const mockFetch = createMockHostedFetch(seenRequests);

      render(
        <LiveFullstackShell route={route} forceHosted fetchImpl={mockFetch} />
      );

      await waitFor(() => {
        expect(screen.getByTestId("hosted-bff-status-bar")).toBeInTheDocument();
      });

      // Clean SaaS header must NOT expose internal mode badges or /dev/logs link
      const header = screen.getByTestId("hosted-bff-status-bar");
      expect(header).toHaveTextContent("Career Memory");
      expect(header).toHaveTextContent("프로젝트 불러오기");
      expect(header).not.toHaveTextContent("HOSTED BFF MODE");
      expect(header).not.toHaveTextContent("hosted_supabase");
      expect(header.querySelector('a[href="/dev/logs"]')).toBeNull();

      expect(seenRequests.some((r) => r.url === "/auth/session")).toBe(true);
      expect(seenRequests.some((r) => r.url === "/local-dev/bootstrap")).toBe(
        false
      );

      if (route === "import") {
        await waitFor(() => {
          expect(
            seenRequests.some((r) => r.url.startsWith("/bff/v1/sync-runs?"))
          ).toBe(true);
        });
      } else if (route === "event-review") {
        await waitFor(() => {
          expect(
            seenRequests.some((r) => r.url.startsWith("/bff/v1/work-events?"))
          ).toBe(true);
        });
      } else if (route === "claim-review") {
        await waitFor(() => {
          expect(
            seenRequests.some((r) => r.url.startsWith("/bff/v1/claims?"))
          ).toBe(true);
        });
      } else if (route === "search") {
        await waitFor(() => {
          expect(
            seenRequests.some((r) => r.url.startsWith("/bff/v1/quota-status"))
          ).toBe(true);
        });
      }

      // Trigger logout button on the last route and verify POST /auth/logout + CSRF + sign-in gate transition
      if (route === "search") {
        fireEvent.click(screen.getByTestId("hosted-logout-button"));
        await waitFor(() => {
          expect(screen.getByTestId("hosted-auth-gate")).toBeInTheDocument();
        });
        const logoutCall = seenRequests.find(
          (r) => r.url === "/auth/logout" && r.method === "POST"
        );
        expect(logoutCall).toBeDefined();
        expect(logoutCall?.headers.get("x-csrf-token")).toBe(SAMPLE_CSRF_TOKEN);
        expect(logoutCall?.headers.get("authorization")).toBeNull();
      }

      cleanup();
    }

    expect(localGetSpy).not.toHaveBeenCalled();
    expect(localSetSpy).not.toHaveBeenCalled();
  });

  it("preserves session state UI guidance on 503 AUTH_VERIFICATION_UNAVAILABLE", async () => {
    const mockFetch = (async () =>
      jsonResp(
        {
          error: {
            code: "AUTH_VERIFICATION_UNAVAILABLE",
            message: "Temporarily unavailable",
            retryable: true,
          },
        },
        503
      )) as typeof fetch;

    render(
      <LiveFullstackShell route="import" forceHosted fetchImpl={mockFetch} />
    );

    await waitFor(() => {
      expect(screen.getByTestId("hosted-bff-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("hosted-bff-error")).toHaveTextContent(
      "로그인 세션은 유지"
    );
  });

  it("shows one unified skeleton without any unauthenticated copy during both /auth/session and ImportJourneyApp bootstrap", async () => {
    let resolveSession!: (res: Response) => void;
    let resolveSyncRuns!: (res: Response) => void;

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/auth/session") {
        return new Promise<Response>((resolve) => {
          resolveSession = resolve;
        });
      }
      if (url.startsWith("/bff/v1/source-resources")) {
        return jsonResp({
          items: [
            {
              id: SAMPLE_HOSTED_AUTH.session!.resources[0].source_resource_id,
              name: SAMPLE_HOSTED_AUTH.session!.resources[0].repository_full_name,
              visibility: "PUBLIC",
              status: "ACTIVE",
            },
          ],
        });
      }
      if (url.startsWith("/bff/v1/sync-runs?")) {
        return new Promise<Response>((resolve) => {
          resolveSyncRuns = resolve;
        });
      }
      return jsonResp({ items: [] });
    }) as typeof fetch;

    const { container } = render(
      <LiveFullstackShell route="import" forceHosted fetchImpl={mockFetch} />
    );

    // Phase 1: while /auth/session is pending -> unified skeleton only, zero unauthenticated copy
    const loading1 = screen.getByTestId("hosted-bff-loading");
    expect(loading1).toHaveAttribute("role", "status");
    expect(loading1).toHaveAttribute("aria-busy", "true");
    expect(loading1).toHaveTextContent("작업 공간을 불러오는 중입니다");
    for (const forbidden of [
      "로그인 필요",
      "미연결",
      "서비스 로그인을 완료하면",
      "상태 확인 중",
    ]) {
      expect(container.textContent).not.toContain(forbidden);
    }

    // Phase 2: /auth/session resolves, but ImportJourneyApp bootstrap (/bff/v1/sync-runs?) is still pending
    await act(async () => {
      resolveSession(jsonResp(SAMPLE_HOSTED_AUTH));
    });
    await waitFor(() => {
      expect(resolveSyncRuns).toBeDefined();
    });

    // Must STILL show unified skeleton (NO premature topbar + unauthenticated body!)
    expect(screen.getByTestId("hosted-bff-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("hosted-bff-status-bar")).not.toBeInTheDocument();
    for (const forbidden of [
      "로그인 필요",
      "미연결",
      "서비스 로그인을 완료하면",
      "상태 확인 중",
    ]) {
      expect(container.textContent).not.toContain(forbidden);
    }

    // Phase 3: ImportJourneyApp bootstrap completes -> header & completed repo UI appear together
    await act(async () => {
      resolveSyncRuns(
        jsonResp({
          items: [
            {
              target_id: "55555555-5555-4555-8555-555555555555",
              status_url: "/v1/sync-runs/55555555-5555-4555-8555-555555555555",
              import_status: {
                status: "SUCCESS",
                run_version: 2,
                plan_id: "plan-hosted-1",
                import_ready: true,
                processing_status: "COMPLETE",
                source_drift: false,
                retry: { allowed: false },
              },
            },
          ],
        })
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId("hosted-bff-status-bar")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("hosted-bff-loading")).not.toBeInTheDocument();
    expect(screen.queryByTestId("unconfirmed-fault-banner")).not.toBeInTheDocument();
    expect(screen.getByTestId("view-import-results-cta")).toHaveTextContent(
      "결과 보기 · 경력 이벤트 검토로 이동"
    );
  });

  it("shows 8-second slow loading notice with retry button and re-fetches on click", async () => {
    vi.useFakeTimers();
    try {
      let sessionCalls = 0;
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/auth/session") {
          sessionCalls += 1;
          if (sessionCalls === 1) {
            return new Promise<Response>(() => {});
          }
          return jsonResp({
            authenticated: false,
            csrf_token: null,
            session: null,
          });
        }
        return jsonResp({});
      }) as typeof fetch;

      render(
        <LiveFullstackShell route="import" forceHosted fetchImpl={mockFetch} />
      );

      expect(screen.getByTestId("hosted-bff-loading")).toBeInTheDocument();
      expect(screen.queryByTestId("loading-slow-notice")).not.toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(7_900);
      });
      expect(screen.queryByTestId("loading-slow-notice")).not.toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByTestId("loading-slow-notice")).toHaveTextContent(
        "평소보다 오래 걸리고 있어요"
      );

      const retryButton = screen.getByTestId("loading-slow-retry-button");
      expect(retryButton).toHaveTextContent("다시 시도");

      await act(async () => {
        fireEvent.click(retryButton);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(sessionCalls).toBe(2);
      expect(screen.getByTestId("hosted-auth-gate")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Contract C3 repo metadata (IMPORTED/GITHUB_ESTIMATE/UNKNOWN/legacy placeholders) and auto-loads completed repo results on selection", async () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();

    const c3Session: HostedAuthSessionResponse = {
      ...SAMPLE_HOSTED_AUTH,
      session: {
        ...SAMPLE_HOSTED_AUTH.session!,
        default_source_resource_id: "repo-est-2",
        resources: [
          {
            source_resource_id: "repo-imported-1",
            source_account_id: "33333333-3333-4333-8333-333333333333",
            provider_resource_id: "810001",
            repository_full_name: "seoyeon-dev/ledger-engine",
            canonical_url: "https://github.com/seoyeon-dev/ledger-engine",
            visibility: "PUBLIC",
            status: "ACTIVE",
            default_branch: "main",
            description: "정산 원장 엔진",
            primary_language: "Python",
            estimated_commits: 18,
            estimated_pull_requests: 5,
            count_source: "IMPORTED",
            last_pushed_at: threeDaysAgo,
            latest_sync_run_id: "run-imported-1",
            latest_sync_run_status: "SUCCESS",
            latest_processing_status: "COMPLETE",
            latest_import_ready: true,
          },
          {
            source_resource_id: "repo-est-2",
            source_account_id: "33333333-3333-4333-8333-333333333333",
            provider_resource_id: "810002",
            repository_full_name: "seoyeon-dev/ui-kit",
            canonical_url: "https://github.com/seoyeon-dev/ui-kit",
            visibility: "PUBLIC",
            status: "ACTIVE",
            default_branch: "main",
            description: "",
            primary_language: "",
            estimated_commits: 42,
            estimated_pull_requests: 9,
            count_source: "GITHUB_ESTIMATE",
            last_pushed_at: twoHoursAgo,
            latest_sync_run_id: null,
            latest_sync_run_status: null,
            latest_processing_status: null,
            latest_import_ready: false,
          },
          {
            source_resource_id: "repo-unknown-3",
            source_account_id: "33333333-3333-4333-8333-333333333333",
            provider_resource_id: "810003",
            repository_full_name: "seoyeon-dev/legacy-repo",
            canonical_url: "https://github.com/seoyeon-dev/legacy-repo",
            visibility: "PUBLIC",
            status: "ACTIVE",
            default_branch: "",
            description: "Allowlisted public GitHub repository (seoyeon-dev/legacy-repo)",
            primary_language: "Code",
            estimated_commits: null,
            estimated_pull_requests: null,
            count_source: "UNKNOWN",
            last_pushed_at: null,
            latest_sync_run_id: null,
            latest_sync_run_status: null,
            latest_processing_status: null,
            latest_import_ready: false,
          },
        ],
      },
    };

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/auth/session") {
        return jsonResp(c3Session);
      }
      if (url.startsWith("/bff/v1/source-resources")) {
        return jsonResp({
          items: c3Session.session!.resources.map((r) => ({
            id: r.source_resource_id,
            name: r.repository_full_name,
            visibility: r.visibility,
            status: r.status,
          })),
        });
      }
      if (url.includes("source_resource_id=repo-imported-1")) {
        return jsonResp({
          items: [
            {
              target_id: "run-imported-1",
              status_url: "/v1/sync-runs/run-imported-1",
              import_status: {
                status: "SUCCESS",
                run_version: 2,
                plan_id: "plan-imported-1",
                import_ready: true,
                processing_status: "COMPLETE",
                source_drift: false,
                retry: { allowed: false },
              },
            },
          ],
        });
      }
      if (url.startsWith("/bff/v1/sync-runs?")) {
        return jsonResp({ items: [] });
      }
      return jsonResp({ items: [] });
    }) as typeof fetch;

    const { container } = render(
      <LiveFullstackShell route="import" forceHosted fetchImpl={mockFetch} />
    );

    await waitFor(() => {
      expect(screen.getByTestId("hosted-bff-status-bar")).toBeInTheDocument();
    });

    // Verify C3 metadata rendering and zero placeholders / raw ISO
    expect(container.textContent).toContain("불러온 커밋 18개 · PR 5개");
    expect(container.textContent).toContain("3일 전 업데이트");
    expect(container.textContent).toContain("최근 12개월 커밋 약 42개 · PR 약 9개");
    expect(container.textContent).toContain("2시간 전 업데이트");
    expect(container.textContent).not.toContain("Allowlisted public GitHub repository");
    expect(container.textContent).not.toContain(threeDaysAgo);
    expect(container.textContent).not.toContain(twoHoursAgo);
    expect(screen.getByTestId("repo-imported-badge-repo-imported-1")).toHaveTextContent(
      "불러오기 완료"
    );

    // Selecting completed repo automatically loads its existing run and switches CTA to "결과 보기"
    fireEvent.click(
      screen.getByRole("radio", { name: /seoyeon-dev\/ledger-engine/i })
    );

    await waitFor(() => {
      expect(screen.getByTestId("view-import-results-cta")).toHaveTextContent(
        "결과 보기 · 경력 이벤트 검토로 이동"
      );
    });
    expect(screen.getByTestId("run-status-banner")).toHaveAttribute(
      "data-run-status",
      "succeeded"
    );
    expect(screen.queryByTestId("unconfirmed-fault-banner")).not.toBeInTheDocument();
  });

  it("persists selected topbar repository across route transitions and scopes /claim-review without touching browser storage", async () => {
    const localGetSpy = vi.spyOn(Storage.prototype, "getItem");
    const localSetSpy = vi.spyOn(Storage.prototype, "setItem");

    const multiRepoSession: HostedAuthSessionResponse = {
      ...SAMPLE_HOSTED_AUTH,
      session: {
        ...SAMPLE_HOSTED_AUTH.session!,
        default_source_resource_id: "repo-a",
        default_confirmed_event_id: "evt-repo-a",
        resources: [
          {
            ...SAMPLE_HOSTED_AUTH.session!.resources[0],
            source_resource_id: "repo-a",
            repository_full_name: "eddy/repo-a",
          },
          {
            ...SAMPLE_HOSTED_AUTH.session!.resources[0],
            source_resource_id: "repo-b",
            repository_full_name: "eddy/repo-b",
          },
        ],
      },
    };

    const seenWorkEventUrls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/auth/session") return jsonResp(multiRepoSession);
      if (url === "/auth/ai-config") {
        return jsonResp({
          configured: false,
          provider: null,
          model: null,
          key_hint: null,
          consent_acknowledged: false,
          updated_at: null,
          presets: [],
        });
      }
      if (url.startsWith("/bff/v1/work-events?")) {
        seenWorkEventUrls.push(url);
        const isRepoB = url.includes("source_resource_id=repo-b");
        return jsonResp({
          items: [
            {
              event_id: isRepoB ? "evt-repo-b" : "evt-repo-a",
              workspace_id: multiRepoSession.session!.workspace_id,
              source_resource_id: isRepoB ? "repo-b" : "repo-a",
              anchor_mode: "PR",
              version: 1,
              title: isRepoB ? "Repo B Confirmed Event" : "Repo A Confirmed Event",
              status: "CONFIRMED",
              created_by: "RULE",
              review_flags: [],
              policy_state: "ACTIVE",
              allowed_actions: ["EDIT"],
              evidence_count: 1,
              context_relation_count: 0,
              cannot_link_count: 0,
            },
          ],
          counts: { active_top_level_total: 1, by_status: { CONFIRMED: 1 } },
          page: { next_cursor: null, has_more: false },
        });
      }
      if (url.startsWith("/bff/v1/work-events/evt-repo-")) {
        return jsonResp({
          event_id: url.includes("evt-repo-b") ? "evt-repo-b" : "evt-repo-a",
          workspace_id: multiRepoSession.session!.workspace_id,
          source_resource_id: url.includes("evt-repo-b") ? "repo-b" : "repo-a",
          anchor_mode: "PR",
          version: 1,
          title: url.includes("evt-repo-b")
            ? "Repo B Confirmed Event"
            : "Repo A Confirmed Event",
          status: "CONFIRMED",
          created_by: "RULE",
          review_flags: [],
          policy_state: "ACTIVE",
          allowed_actions: ["EDIT"],
          evidence_memberships: [],
          context_relations: [],
          cannot_link_constraints: { total: 0, items: [] },
          version_history: [],
          review_actions: [],
        });
      }
      if (url.startsWith("/bff/v1/claims?")) {
        return jsonResp({ items: [], page: { next_cursor: null, has_more: false } });
      }
      if (url.startsWith("/bff/v1/facts?")) {
        return jsonResp({ items: [], page: { next_cursor: null, has_more: false } });
      }
      if (url.startsWith("/bff/v1/exports")) return jsonResp({ items: [] });
      return jsonResp({ items: [] });
    }) as typeof fetch;

    // 1. Mount /event-review, select repo-b in topbar
    const { unmount } = render(
      <LiveFullstackShell route="event-review" forceHosted fetchImpl={mockFetch} />
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Active workspace repository")).toBeInTheDocument();
    });
    const repoSelect = screen.getByLabelText(
      "Active workspace repository"
    ) as HTMLSelectElement;
    expect(repoSelect.value).toBe("repo-a");

    fireEvent.change(repoSelect, { target: { value: "repo-b" } });
    expect(repoSelect.value).toBe("repo-b");
    expect(window.location.search).toContain("resource=repo-b");

    // Topbar nav links preserve ?resource=repo-b
    const claimLink = screen.getByRole("link", { name: "성과 문장 검토" });
    expect(claimLink).toHaveAttribute("href", "/claim-review?resource=repo-b");

    // 2. Simulate navigating to /claim-review (unmount old shell, mount new shell)
    unmount();
    render(
      <LiveFullstackShell route="claim-review" forceHosted fetchImpl={mockFetch} />
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Active workspace repository")).toBeInTheDocument();
    });
    const claimRepoSelect = screen.getByLabelText(
      "Active workspace repository"
    ) as HTMLSelectElement;
    expect(claimRepoSelect.value).toBe("repo-b");

    await waitFor(() => {
      expect(
        seenWorkEventUrls.some((u) => u.includes("source_resource_id=repo-b"))
      ).toBe(true);
    });

    // Zero browser storage touched
    expect(localGetSpy).not.toHaveBeenCalled();
    expect(localSetSpy).not.toHaveBeenCalled();
  });
});
