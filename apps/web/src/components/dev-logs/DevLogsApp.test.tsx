import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { HttpDevLogsAdapter } from "@/adapters/http-dev-logs-adapter";
import { MockDevLogsAdapter } from "@/adapters/mock-dev-logs-adapter";
import { DevLogsApp } from "@/components/dev-logs/DevLogsApp";

const REF_NOW_ISO = "2026-11-29T04:45:00.000Z";

describe("DevLogsApp (/dev/logs isolated developer console)", () => {
  it("keeps developer console completely isolated from end-user navigation and renders developer email badge", async () => {
    const adapter = new MockDevLogsAdapter();
    render(
      <DevLogsApp
        adapter={adapter}
        authenticatedDeveloperEmail="dev-ops@careermemory.dev"
        referenceNowIso={REF_NOW_ISO}
      />
    );

    const consoleRoot = await screen.findByTestId("dev-logs-console");
    expect(consoleRoot).toHaveTextContent("Career Memory Developer Console");
    expect(screen.getByTestId("dev-logs-auth-email")).toHaveTextContent(
      "dev-ops@careermemory.dev"
    );

    // Ensure zero end-user navigation links leak into /dev/logs
    const links = Array.from(consoleRoot.querySelectorAll("a"));
    const hrefs = links.map((a) => a.getAttribute("href") ?? "");
    expect(hrefs).not.toContain("/");
    expect(hrefs).not.toContain("/event-review");
    expect(hrefs).not.toContain("/claim-review");
    expect(hrefs).not.toContain("/search");
  });

  it("supports partial Job ID search, status filter (SUCCESS/FAIL/RUNNING), and date range (from~to) filter", async () => {
    const user = userEvent.setup();
    const adapter = new MockDevLogsAdapter();

    render(
      <DevLogsApp adapter={adapter} referenceNowIso={REF_NOW_ISO} />
    );

    // Initial load shows all 4 mock jobs
    await screen.findByTestId("dev-logs-job-row-job-8f3c2a19-rate-limit");
    expect(
      screen.getByTestId("dev-logs-job-row-job-4d91b7e0-full-sync")
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("dev-logs-job-row-job-9a20e5c4-policy-stop")
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("dev-logs-job-row-job-1c77d0a2-deletion-sweep")
    ).toBeInTheDocument();

    // 1) Partial Job ID search
    const searchInput = screen.getByTestId("dev-logs-search-input");
    await user.type(searchInput, "4d91b7e0");

    await waitFor(() => {
      expect(
        screen.queryByTestId("dev-logs-job-row-job-8f3c2a19-rate-limit")
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByTestId("dev-logs-job-row-job-4d91b7e0-full-sync")
    ).toBeInTheDocument();

    // Clear search and test status filter: RUNNING
    await user.clear(searchInput);
    const statusSelect = screen.getByTestId("dev-logs-status-filter");
    await user.selectOptions(statusSelect, "RUNNING");

    await waitFor(() => {
      expect(
        screen.getByTestId("dev-logs-job-row-job-1c77d0a2-deletion-sweep")
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("dev-logs-job-row-job-4d91b7e0-full-sync")
      ).not.toBeInTheDocument();
    });

    // Status filter: FAIL
    await user.selectOptions(statusSelect, "FAIL");
    await waitFor(() => {
      expect(
        screen.getByTestId("dev-logs-job-row-job-8f3c2a19-rate-limit")
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("dev-logs-job-row-job-9a20e5c4-policy-stop")
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("dev-logs-job-row-job-1c77d0a2-deletion-sweep")
      ).not.toBeInTheDocument();
    });

    // Date range (from ~ to): narrow to 2026-11-27 only
    const dateFrom = screen.getByTestId("dev-logs-date-from");
    const dateTo = screen.getByTestId("dev-logs-date-to");
    await user.type(dateFrom, "2026-11-27");
    await user.type(dateTo, "2026-11-27");

    await waitFor(() => {
      expect(
        screen.getByTestId("dev-logs-job-row-job-9a20e5c4-policy-stop")
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("dev-logs-job-row-job-8f3c2a19-rate-limit")
      ).not.toBeInTheDocument();
    });
  });

  it("immediately displays halted_step_name, error_code, error_detail, and auto-focused failed step JSON when selecting a FAIL job", async () => {
    const user = userEvent.setup();
    const adapter = new MockDevLogsAdapter();

    render(
      <DevLogsApp adapter={adapter} referenceNowIso={REF_NOW_ISO} />
    );

    const policyFailRow = await screen.findByTestId(
      "dev-logs-job-row-job-9a20e5c4-policy-stop"
    );
    await user.click(policyFailRow);

    const haltedBanner = await screen.findByTestId("dev-logs-halted-banner");
    expect(haltedBanner).toHaveTextContent("PREFLIGHT_VISIBILITY_CHECK");
    expect(haltedBanner).toHaveTextContent("POLICY_REVIEW_REQUIRED");
    expect(haltedBanner).toHaveTextContent(
      "Repository visibility changed to PRIVATE during preflight check"
    );

    const haltedStepRow = screen.getByTestId(
      "dev-logs-step-row-PREFLIGHT_VISIBILITY_CHECK"
    );
    expect(haltedStepRow).toHaveAttribute("data-halted", "true");

    const stepJson = within(haltedStepRow).getByTestId("dev-logs-step-json");
    expect(stepJson).toHaveTextContent('"job_id": "job-9a20e5c4-policy-stop"');
    expect(stepJson).toHaveTextContent(
      '"step_name": "PREFLIGHT_VISIBILITY_CHECK"'
    );
    expect(stepJson).toHaveTextContent('"status": "FAIL"');
    expect(stepJson).toHaveTextContent(
      '"error_code": "POLICY_REVIEW_REQUIRED"'
    );
  });

  it("renders Waterfall timeline and latency table with started_at, ended_at, latency_ms, share %, bottleneck highlight, and sort toggle", async () => {
    const user = userEvent.setup();
    const adapter = new MockDevLogsAdapter();

    render(
      <DevLogsApp adapter={adapter} referenceNowIso={REF_NOW_ISO} />
    );

    // First job (job-8f3c2a19-rate-limit) is selected by default
    const waterfall = await screen.findByTestId("dev-logs-waterfall");
    const bottleneckRow = within(waterfall).getByTestId(
      "dev-logs-waterfall-row-span-8f3c-05"
    );
    expect(bottleneckRow).toHaveAttribute("data-bottleneck", "true");
    expect(bottleneckRow).toHaveTextContent("github.fetch_pulls_page");
    expect(bottleneckRow).toHaveTextContent("BOTTLENECK");
    expect(bottleneckRow).toHaveTextContent("8.42 s");
    expect(bottleneckRow).toHaveTextContent("68.2%");

    const table = screen.getByTestId("dev-logs-latency-table");
    expect(table).toHaveTextContent("github.fetch_pulls_page");
    expect(table).toHaveTextContent("2026-11-29 04:12:03.900 UTC");
    expect(table).toHaveTextContent("2026-11-29 04:12:12.320 UTC");
    expect(table).toHaveTextContent("8.42 s");
    expect(table).toHaveTextContent("68.2%");

    // Toggle sort to latency descending: slowest span moves to first row
    const sortLatencyBtn = screen.getByTestId(
      "dev-logs-waterfall-sort-latency"
    );
    await user.click(sortLatencyBtn);

    const tableRows = within(table).getAllByRole("row");
    // tableRows[0] is thead row, tableRows[1] is first tbody row
    expect(tableRows[1]).toHaveTextContent("github.fetch_pulls_page");

    // Switch to SUCCESS job and verify its bottleneck span
    const successRow = screen.getByTestId(
      "dev-logs-job-row-job-4d91b7e0-full-sync"
    );
    await user.click(successRow);

    await waitFor(() => {
      expect(screen.getByTestId("dev-logs-bottleneck-summary")).toHaveTextContent(
        "event_build.cluster_commits_and_prs"
      );
    });
    expect(screen.queryByTestId("dev-logs-halted-banner")).not.toBeInTheDocument();
  });

  it("displays Cloudflare Access restriction state without bypass on 403 DEV_EMAIL_NOT_ALLOWLISTED", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = String(input);
        if (url === "/auth/session") {
          return new Response(
            JSON.stringify({
              authenticated: true,
              session: { workspace_id: "ws-hosted-01" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.startsWith("/bff/v1/dev/jobs")) {
          return new Response(
            JSON.stringify({
              error: {
                code: "DEV_EMAIL_NOT_ALLOWLISTED",
                message:
                  "Cloudflare Access email is not in the developer allowlist.",
                developer_email: "outsider@example.com",
              },
            }),
            { status: 403, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("Not Found", { status: 404 });
      }
    );

    const httpAdapter = new HttpDevLogsAdapter({
      mode: "hosted",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    render(<DevLogsApp adapter={httpAdapter} referenceNowIso={REF_NOW_ISO} />);

    const deniedCard = await screen.findByTestId("dev-logs-access-denied");
    expect(deniedCard).toHaveTextContent("HTTP 403");
    expect(deniedCard).toHaveTextContent("DEV_EMAIL_NOT_ALLOWLISTED");
    expect(deniedCard).toHaveTextContent("Cloudflare Access");
    expect(deniedCard).toHaveTextContent("outsider@example.com");

    // No job rows or filter controls leaked on access denial
    expect(
      screen.queryByTestId("dev-logs-search-input")
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("dev-logs-waterfall")).not.toBeInTheDocument();

    // Verify hosted mode used /bff/v1/dev/jobs with X-Workspace-ID and no Authorization header
    const devCall = fetchMock.mock.calls.find(([u]) =>
      String(u).startsWith("/bff/v1/dev/jobs")
    );
    expect(devCall).toBeDefined();
    const reqInit = devCall?.[1];
    const headers = new Headers(reqInit?.headers);
    expect(headers.get("X-Workspace-ID")).toBe("ws-hosted-01");
    expect(headers.get("Authorization")).toBeNull();
  });

  it("shows workspace session connect CTA (/auth/login?next=%2Fdev%2Flogs) when Cloudflare Access passed but /auth/session is unauthenticated", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/auth/session") {
        return new Response(
          JSON.stringify({
            authenticated: false,
            csrf_token: null,
            session: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Unexpected call", { status: 500 });
    });

    const httpAdapter = new HttpDevLogsAdapter({
      mode: "hosted",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    render(
      <DevLogsApp
        adapter={httpAdapter}
        authenticatedDeveloperEmail="leaddev@example.com"
        referenceNowIso={REF_NOW_ISO}
      />
    );

    const authCard = await screen.findByTestId(
      "dev-logs-workspace-auth-required"
    );
    expect(authCard).toHaveTextContent("워크스페이스 세션 연결 필요");
    expect(authCard).toHaveTextContent("leaddev@example.com");

    const loginCta = screen.getByTestId("dev-logs-workspace-login-cta");
    expect(loginCta).toHaveAttribute("href", "/auth/login?next=%2Fdev%2Flogs");

    // Did not leak job filters or hit /bff/v1/dev/jobs before workspace session exists
    expect(
      screen.queryByTestId("dev-logs-search-input")
    ).not.toBeInTheDocument();
    const bffCalls = fetchMock.mock.calls.filter(([u]) =>
      String(u).startsWith("/bff/v1/dev")
    );
    expect(bffCalls).toHaveLength(0);
  });
});
