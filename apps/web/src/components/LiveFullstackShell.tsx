"use client";

import Link from "next/link";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, GitBranch, KeyRound, LogOut, RefreshCw } from "lucide-react";
import {
  fetchAiConnectionStatus,
  subscribeAiConnectionUpdated,
} from "@/adapters/ai-connection-client";
import {
  createHostedBffFetch,
  createHostedClaimReviewTransport,
  createHostedEventReviewTransport,
  createHostedMemoryOpsTransport,
  fetchHostedAuthSession,
  HostedImportServiceAdapter,
  isHostedApiMode,
  logoutHostedSession,
  type HostedBackendSession,
} from "@/adapters/hosted-bff-client";
import {
  buildLiveAuthHeaders,
  createLiveClaimReviewTransport,
  createLiveEventReviewTransport,
  createLiveMemoryOpsTransport,
  fetchLocalDevBootstrap,
  isLiveApiMode,
  LiveImportServiceAdapter,
  mapBootstrapResourcesToMemoryOpsRepos,
  type LocalDevBootstrapResponse,
} from "@/adapters/live-runtime-client";
import { AiConnectionModal } from "@/components/ai-connection/AiConnectionModal";
import { ClaimReviewApp } from "@/components/claim-review/ClaimReviewApp";
import {
  ProjectClaimBatchWorkspace,
  type BatchConfirmedEventItem,
} from "@/components/claim-review/ProjectClaimBatchWorkspace";
import { EventInboxApp } from "@/components/event-review/EventInboxApp";
import { ImportJourneyApp } from "@/components/ImportJourneyApp";
import { MemoryOpsApp } from "@/components/memory-ops/MemoryOpsApp";
import { ProjectFlowBar } from "@/components/ProjectFlowBar";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DisclosureAccordion,
  InfoTooltip,
  WizardStepper,
  WorkspaceLoadingSkeleton,
  type WizardStepItem,
} from "@/components/ui";
import {
  createDefaultAiConnectionStatus,
  getAiProviderShortLabel,
  type AiConnectionStatus,
} from "@/domain/ai-connection-models";
import type {
  ClaimReviewScenarioId,
  ClaimReviewWorkspaceGuard,
} from "@/domain/claim-review-models";
import type { MemoryOpsScenarioId } from "@/domain/memory-ops-models";
import { BrandMark } from "@/components/ui/brand-mark";

export type FullstackRouteView =
  | "import"
  | "event-review"
  | "claim-review"
  | "search";

export interface LiveFullstackShellProps {
  route: FullstackRouteView;
  /** Optional explicit override for testing live mode without mutating process.env */
  forceLive?: boolean;
  /** Optional explicit override for testing hosted BFF mode without mutating process.env */
  forceHosted?: boolean;
  /** Optional injectable fetch implementation for unit tests */
  fetchImpl?: typeof fetch;
  /** Claim Review query props */
  eventId?: string;
  initialClaimScenario?: ClaimReviewScenarioId;
  initialClaimStep?: "claims" | "result";
  /** Optional navigation override for unit tests */
  onNavigate?: (href: string) => void;
  /** Search / Memory Ops query props */
  initialMemoryOpsScenario?: MemoryOpsScenarioId;
  initialQuery?: string;
}

const NAV_LINKS: Array<{ route: FullstackRouteView; href: string; label: string }> = [
  { route: "import", href: "/", label: "프로젝트 불러오기" },
  { route: "event-review", href: "/event-review", label: "이벤트 검토" },
  { route: "claim-review", href: "/claim-review", label: "성과 문장 검토" },
  { route: "search", href: "/search", label: "검색 및 관리" },
];

const ROUTE_TO_PATH: Record<FullstackRouteView, string> = {
  import: "/",
  "event-review": "/event-review",
  "claim-review": "/claim-review",
  search: "/search",
};

const AUTH_GATE_STEPS: WizardStepItem[] = [
  {
    id: "login",
    label: "1. 서비스 로그인",
    status: "current",
    hint: "GitHub 계정 인증",
  },
  {
    id: "connect",
    label: "2. GitHub 연결",
    status: "upcoming",
    hint: "공개 저장소 읽기",
  },
  {
    id: "select",
    label: "3. 저장소 선택",
    status: "upcoming",
    hint: "최근 12개월 분석",
  },
];

// Strictly in-memory active repository & step handoff state per workspace (ZERO localStorage/sessionStorage/cookie)
const rememberedResourceByWorkspace = new Map<string, string>();
const rememberedSelectedEventIdsByResource = new Map<string, string[]>();

export function resetRememberedWorkspaceResourcesForTests(): void {
  rememberedResourceByWorkspace.clear();
  rememberedSelectedEventIdsByResource.clear();
}

function readSelectedEventsQueryParam(): string[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = new URLSearchParams(window.location.search).get("events");
    if (!raw || !raw.trim()) return null;
    const ids = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

function syncClaimStepQueryParam(step: "claims" | "result"): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (step === "result") {
      url.searchParams.set("step", "result");
    } else {
      url.searchParams.delete("step");
    }
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`
    );
  } catch {
    // Ignore history API errors
  }
}

function navigateToHref(href: string, onNavigate?: (href: string) => void): void {
  if (onNavigate) {
    onNavigate(href);
    return;
  }
  if (typeof window !== "undefined") {
    window.location.assign(href);
  }
}

function readResourceQueryParam(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = new URLSearchParams(window.location.search).get("resource");
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

function syncResourceQueryParam(resourceId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    const current = url.searchParams.get("resource");
    if (resourceId) {
      if (current === resourceId) return;
      url.searchParams.set("resource", resourceId);
    } else {
      if (current === null) return;
      url.searchParams.delete("resource");
    }
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`
    );
  } catch {
    // Ignore history API errors in restricted environments
  }
}

function resolveInitialSelectedResourceId(
  workspaceId: string,
  resources: ReadonlyArray<{ source_resource_id: string }>,
  defaultResourceId: string | null | undefined
): string | null {
  if (resources.length === 0) return null;
  const validIds = new Set(resources.map((r) => r.source_resource_id));

  const fromQuery = readResourceQueryParam();
  if (fromQuery && validIds.has(fromQuery)) {
    rememberedResourceByWorkspace.set(workspaceId, fromQuery);
    return fromQuery;
  }

  const fromMemory = rememberedResourceByWorkspace.get(workspaceId);
  if (fromMemory && validIds.has(fromMemory)) {
    return fromMemory;
  }

  if (defaultResourceId && validIds.has(defaultResourceId)) {
    rememberedResourceByWorkspace.set(workspaceId, defaultResourceId);
    return defaultResourceId;
  }

  const fallback = resources[0]?.source_resource_id ?? null;
  if (fallback) {
    rememberedResourceByWorkspace.set(workspaceId, fallback);
  }
  return fallback;
}

function buildNavHref(baseHref: string, resourceId: string | null): string {
  if (!resourceId) return baseHref;
  const sep = baseHref.includes("?") ? "&" : "?";
  return `${baseHref}${sep}resource=${encodeURIComponent(resourceId)}`;
}

export function LiveFullstackShell({
  route,
  forceLive,
  forceHosted,
  fetchImpl,
  eventId,
  initialClaimScenario = "default_grounded",
  initialClaimStep = "claims",
  onNavigate,
  initialMemoryOpsScenario = "default_active",
  initialQuery = "webhook",
}: LiveFullstackShellProps) {
  const hostedEnabled = forceHosted ?? (!forceLive && isHostedApiMode());
  const liveEnabled = !hostedEnabled && (forceLive ?? isLiveApiMode());

  if (hostedEnabled) {
    return (
      <HostedBffContainer
        route={route}
        fetchImpl={fetchImpl}
        requestedEventId={eventId}
        initialClaimStep={initialClaimStep}
        onNavigate={onNavigate}
        initialQuery={initialQuery}
      />
    );
  }

  // When NEXT_PUBLIC_API_MODE !== "live" and !== "hosted", preserve Mock behavior.
  if (!liveEnabled) {
    if (route === "import") {
      return <ImportJourneyApp />;
    }
    if (route === "event-review") {
      return <EventInboxApp />;
    }
    if (route === "claim-review") {
      return (
        <ClaimReviewApp
          eventId={eventId || "evt_comp_301"}
          initialScenario={initialClaimScenario}
        />
      );
    }
    return (
      <MemoryOpsApp
        initialScenario={initialMemoryOpsScenario}
        initialQuery={initialQuery}
      />
    );
  }

  return (
    <LivePg18Container
      route={route}
      fetchImpl={fetchImpl}
      requestedEventId={eventId}
      initialClaimStep={initialClaimStep}
      onNavigate={onNavigate}
      initialQuery={initialQuery}
    />
  );
}

interface ResolvedClaimEventMeta {
  eventId: string;
  title: string;
  status: string;
}

function AiConnectionTopbarButton({
  status,
  onClick,
}: {
  status: AiConnectionStatus;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="ai-connection-button"
      onClick={onClick}
    >
      {status.configured ? (
        <>
          <span
            aria-hidden="true"
            data-testid="ai-connection-status-dot"
            style={{
              width: 8,
              height: 8,
              borderRadius: "9999px",
              background: "var(--tone-success-fill)",
              display: "inline-block",
              flexShrink: 0,
            }}
          />
          {`AI 연결됨 · ${getAiProviderShortLabel(status.provider)}`}
        </>
      ) : (
        <>
          <KeyRound className="ui-icon-xs" aria-hidden="true" />
          AI 연결
        </>
      )}
    </Button>
  );
}

function LivePg18Container({
  route,
  fetchImpl,
  requestedEventId,
  initialClaimStep,
  onNavigate,
  initialQuery,
}: {
  route: FullstackRouteView;
  fetchImpl?: typeof fetch;
  requestedEventId?: string;
  initialClaimStep: "claims" | "result";
  onNavigate?: (href: string) => void;
  initialQuery: string;
}) {
  const effectiveFetch = useMemo(
    () => fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)),
    [fetchImpl]
  );

  // Strictly in-memory state (ZERO localStorage / sessionStorage / cookie persistence)
  const [bootstrap, setBootstrap] = useState<LocalDevBootstrapResponse | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [selectedResourceId, setSelectedResourceId] = useState<string | null>(null);
  const [resolvedClaimEvent, setResolvedClaimEvent] =
    useState<ResolvedClaimEventMeta | null>(null);
  const [confirmedEventsForClaims, setConfirmedEventsForClaims] = useState<
    BatchConfirmedEventItem[]
  >([]);
  const [claimFlowStep, setClaimFlowStep] = useState<"claims" | "result">(
    initialClaimStep
  );
  const [claimEventLoading, setClaimEventLoading] = useState(
    route === "claim-review"
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadStartedAtMs, setLoadStartedAtMs] = useState(() => Date.now());
  const [importBootstrapSettled, setImportBootstrapSettled] = useState(false);
  const [aiStatus, setAiStatus] = useState<AiConnectionStatus>(() =>
    createDefaultAiConnectionStatus()
  );
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const isMountedRef = useRef(true);

  const handleSelectResource = useCallback(
    (nextResourceId: string | null) => {
      setSelectedResourceId(nextResourceId);
      if (bootstrap?.workspace_id) {
        if (nextResourceId) {
          rememberedResourceByWorkspace.set(
            bootstrap.workspace_id,
            nextResourceId
          );
        } else {
          rememberedResourceByWorkspace.delete(bootstrap.workspace_id);
        }
      }
      syncResourceQueryParam(nextResourceId);
    },
    [bootstrap?.workspace_id]
  );

  useEffect(() => {
    return subscribeAiConnectionUpdated((nextStatus) => {
      if (isMountedRef.current) {
        setAiStatus(nextStatus);
      }
    });
  }, []);

  useEffect(() => {
    if (!bootstrap) return;
    let active = true;
    void fetchAiConnectionStatus({ fetchImpl: effectiveFetch }).then((next) => {
      if (active && isMountedRef.current) {
        setAiStatus(next);
      }
    });
    return () => {
      active = false;
    };
  }, [bootstrap, effectiveFetch]);

  const handleRetryBootstrap = useCallback(() => {
    setBootstrap(null);
    setBootstrapError(null);
    setImportBootstrapSettled(false);
    setLoadStartedAtMs(Date.now());
    setReloadNonce((n) => n + 1);
  }, []);

  const handleImportBootstrapSettled = useCallback(() => {
    setImportBootstrapSettled(true);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    let active = true;
    setImportBootstrapSettled(false);

    async function load() {
      setBootstrapError(null);
      try {
        const data = await fetchLocalDevBootstrap(effectiveFetch);
        if (!active || !isMountedRef.current) return;
        setBootstrap(data);
        const resolvedResource = resolveInitialSelectedResourceId(
          data.workspace_id,
          data.resources,
          data.default_source_resource_id
        );
        setSelectedResourceId(resolvedResource);
        syncResourceQueryParam(resolvedResource);
      } catch (err) {
        if (!active || !isMountedRef.current) return;
        setBootstrapError(
          err instanceof Error
            ? err.message
            : "워크스페이스 정보를 불러오지 못했습니다."
        );
      }
    }

    void load();
    return () => {
      active = false;
      isMountedRef.current = false;
    };
  }, [effectiveFetch, reloadNonce, route]);

  useEffect(() => {
    if (route !== "claim-review" || !bootstrap) {
      setClaimEventLoading(false);
      return;
    }
    let active = true;
    setClaimEventLoading(true);

    async function resolveClaimForResource() {
      const explicitId =
        requestedEventId &&
        requestedEventId.trim() &&
        requestedEventId !== "evt_comp_301"
          ? requestedEventId.trim()
          : null;

      let resolvedId: string | null =
        explicitId ??
        (!selectedResourceId ||
        selectedResourceId === bootstrap!.default_source_resource_id
          ? bootstrap!.default_confirmed_event_id ?? null
          : null);
      let resolvedTitle = "확정된 경력 이벤트";
      let resolvedStatus = "CONFIRMED";

      try {
        const params = new URLSearchParams({ limit: "50" });
        if (!explicitId && selectedResourceId) {
          params.set("source_resource_id", selectedResourceId);
        }
        const evRes = await effectiveFetch(`/v1/work-events?${params.toString()}`, {
          method: "GET",
          cache: "no-store",
          headers: {
            Accept: "application/json",
            ...buildLiveAuthHeaders(bootstrap!),
          },
        });
        if (evRes.ok) {
          const evJson = (await evRes.json()) as {
            items?: Array<{
              event_id?: string;
              id?: string;
              title?: string;
              status?: string;
              anchor_mode?: string;
              activity_summary?: { summary_line?: string | null } | null;
            }>;
          };
          const items = Array.isArray(evJson.items) ? evJson.items : [];
          const confirmedList: BatchConfirmedEventItem[] = items
            .filter((i) => i.status === "CONFIRMED" && Boolean(i.event_id || i.id))
            .map((i) => ({
              eventId: String(i.event_id || i.id),
              title: i.title || "확정된 경력 이벤트",
              status: i.status || "CONFIRMED",
              summaryLine: i.activity_summary?.summary_line ?? null,
              anchorMode: i.anchor_mode,
            }));
          if (active && isMountedRef.current) {
            setConfirmedEventsForClaims(confirmedList);
          }
          const matched =
            (resolvedId
              ? items.find((i) => (i.event_id || i.id) === resolvedId)
              : undefined) ??
            items.find((i) => i.status === "CONFIRMED") ??
            items[0];
          if (matched) {
            resolvedId = (matched.event_id || matched.id) ?? resolvedId;
            resolvedTitle = matched.title || resolvedTitle;
            resolvedStatus = matched.status || resolvedStatus;
          } else if (!explicitId && selectedResourceId) {
            resolvedId = null;
          }
        }
      } catch {
        // Fall back to bootstrap default_confirmed_event_id when available
      }

      if (!active || !isMountedRef.current) return;
      if (resolvedId) {
        setResolvedClaimEvent({
          eventId: resolvedId,
          title: resolvedTitle,
          status: resolvedStatus,
        });
      } else {
        setResolvedClaimEvent(null);
      }
      setClaimEventLoading(false);
    }

    void resolveClaimForResource();
    return () => {
      active = false;
    };
  }, [bootstrap, effectiveFetch, requestedEventId, route, selectedResourceId]);

  const adapters = useMemo(() => {
    if (!bootstrap) return null;
    return {
      importAdapter: new LiveImportServiceAdapter(bootstrap, {
        fetchImpl: effectiveFetch,
      }),
      eventReviewAdapter: createLiveEventReviewTransport(
        bootstrap,
        effectiveFetch
      ),
      claimReviewAdapter: createLiveClaimReviewTransport(
        bootstrap,
        effectiveFetch
      ),
      memoryOpsAdapter: createLiveMemoryOpsTransport(bootstrap, effectiveFetch),
    };
  }, [bootstrap, effectiveFetch]);

  const activeResource = useMemo(() => {
    if (!bootstrap) return null;
    return (
      bootstrap.resources.find(
        (r) => r.source_resource_id === selectedResourceId
      ) ??
      bootstrap.resources[0] ??
      null
    );
  }, [bootstrap, selectedResourceId]);

  const claimWorkspaceGuard = useMemo<ClaimReviewWorkspaceGuard | undefined>(() => {
    if (!bootstrap || !resolvedClaimEvent) return undefined;
    return {
      import_ready: true,
      import_status: "SUCCESS",
      policy_status: "ACTIVE",
      event_id: resolvedClaimEvent.eventId,
      event_title: resolvedClaimEvent.title,
      event_status:
        resolvedClaimEvent.status === "CONFIRMED"
          ? "CONFIRMED"
          : resolvedClaimEvent.status === "REJECTED"
            ? "REJECTED"
            : resolvedClaimEvent.status === "STALE"
              ? "STALE"
              : resolvedClaimEvent.status === "SUPERSEDED"
                ? "SUPERSEDED"
                : "CANDIDATE",
      repository_label:
        activeResource?.repository_full_name ?? "seoyeon-dev/ledger-engine",
      notice: null,
    };
  }, [activeResource, bootstrap, resolvedClaimEvent]);

  const memoryOpsRepos = useMemo(
    () =>
      bootstrap ? mapBootstrapResourcesToMemoryOpsRepos(bootstrap.resources) : [],
    [bootstrap]
  );

  if (bootstrapError) {
    return (
      <div className="saas-state-card">
        <Card role="alert" data-testid="live-fullstack-error">
          <CardHeader>
            <CardTitle>작업 공간을 불러오지 못했습니다</CardTitle>
            <CardDescription>{bootstrapError}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="action-row">
              <Button
                variant="outline"
                size="sm"
                data-testid="live-fullstack-retry-button"
                onClick={handleRetryBootstrap}
              >
                <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                다시 시도
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!bootstrap || !adapters) {
    return (
      <WorkspaceLoadingSkeleton
        testId="live-fullstack-loading"
        showHeader
        startedAtMs={loadStartedAtMs}
        onRetry={handleRetryBootstrap}
      />
    );
  }

  const showLiveTopbar = route !== "import" || importBootstrapSettled;

  return (
    <div>
      {showLiveTopbar && (
        <header className="saas-topbar" data-testid="live-fullstack-status-bar">
          <div className="saas-topbar__inner">
            <div className="saas-topbar__left">
              <Link
                href={buildNavHref("/", selectedResourceId)}
                className="saas-topbar__brand"
              >
                <BrandMark />
                <span>Career Memory</span>
              </Link>
              <span className="saas-topbar__divider" aria-hidden="true" />
              <span className="saas-topbar__workspace">
                {bootstrap.workspace_name}
              </span>
              {bootstrap.resources.length > 0 && (
                <select
                  aria-label="Active workspace repository"
                  className="saas-topbar__repo-select"
                  value={selectedResourceId ?? ""}
                  onChange={(e) => handleSelectResource(e.target.value || null)}
                >
                  {bootstrap.resources.map((res) => (
                    <option
                      key={res.source_resource_id}
                      value={res.source_resource_id}
                    >
                      {res.repository_full_name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <nav
              aria-label="Career Memory Navigation"
              className="saas-topbar__nav"
            >
              {NAV_LINKS.map((item) => {
                const active = item.route === route;
                return (
                  <Link
                    key={item.route}
                    href={buildNavHref(item.href, selectedResourceId)}
                    className={`saas-topbar__link ${
                      active ? "saas-topbar__link--active" : ""
                    }`}
                  >
                    {item.label}
                  </Link>
                );
              })}
              <AiConnectionTopbarButton
                status={aiStatus}
                onClick={() => setAiModalOpen(true)}
              />
            </nav>
          </div>
        </header>
      )}

      {showLiveTopbar && route !== "search" && (
        <ProjectFlowBar
          currentStep={
            route === "import"
              ? "import"
              : route === "event-review"
                ? "events"
                : claimFlowStep === "result"
                  ? "result"
                  : "claims"
          }
          repositoryLabel={activeResource?.repository_full_name}
          resourceId={selectedResourceId}
          onSelectStep={(nextStep) => {
            if (nextStep === "claims" || nextStep === "result") {
              setClaimFlowStep(nextStep);
              syncClaimStepQueryParam(nextStep);
            }
          }}
        />
      )}

      {route === "import" && (
        <ImportJourneyApp
          embeddedInShell={showLiveTopbar}
          adapter={adapters.importAdapter}
          eventReviewAdapter={adapters.eventReviewAdapter}
          pollIntervalMs={500}
          loadingTestId="live-fullstack-loading"
          loadingStartedAtMs={loadStartedAtMs}
          onShellRetry={handleRetryBootstrap}
          onBootstrapSettled={handleImportBootstrapSettled}
          controlledSelectedRepoId={selectedResourceId}
          onSelectedRepoChange={handleSelectResource}
        />
      )}

      {route === "event-review" && (
        <EventInboxApp
          key={selectedResourceId ?? "all"}
          adapter={adapters.eventReviewAdapter}
          sourceResourceId={selectedResourceId ?? undefined}
          repositoryLabel={
            activeResource?.repository_full_name ?? "seoyeon-dev/ledger-engine"
          }
          onProceedToClaims={(eventIds) => {
            if (selectedResourceId) {
              rememberedSelectedEventIdsByResource.set(
                selectedResourceId,
                eventIds
              );
            }
            const base = buildNavHref("/claim-review", selectedResourceId);
            const sep = base.includes("?") ? "&" : "?";
            const targetHref =
              eventIds.length > 0 && eventIds.length <= 30
                ? `${base}${sep}events=${encodeURIComponent(eventIds.join(","))}`
                : base;
            navigateToHref(targetHref, onNavigate);
          }}
        />
      )}

      {route === "claim-review" &&
        (claimEventLoading ? (
          <WorkspaceLoadingSkeleton
            testId="live-claim-review-loading"
            startedAtMs={loadStartedAtMs}
            onRetry={handleRetryBootstrap}
          />
        ) : requestedEventId &&
          requestedEventId.trim() &&
          requestedEventId !== "evt_comp_301" &&
          resolvedClaimEvent ? (
          <ClaimReviewApp
            key={resolvedClaimEvent.eventId}
            adapter={adapters.claimReviewAdapter}
            eventId={resolvedClaimEvent.eventId}
            workspaceGuard={claimWorkspaceGuard}
            aiStatus={aiStatus}
            onOpenAiModal={() => setAiModalOpen(true)}
          />
        ) : confirmedEventsForClaims.length > 0 ? (
          <ProjectClaimBatchWorkspace
            key={selectedResourceId ?? "all"}
            adapter={adapters.claimReviewAdapter}
            repositoryLabel={
              activeResource?.repository_full_name ?? "seoyeon-dev/ledger-engine"
            }
            sourceResourceId={selectedResourceId}
            confirmedEvents={confirmedEventsForClaims}
            initialSelectedEventIds={
              readSelectedEventsQueryParam() ??
              (selectedResourceId
                ? rememberedSelectedEventIdsByResource.get(selectedResourceId) ??
                  null
                : null)
            }
            step={claimFlowStep}
            onStepChange={(nextStep) => {
              setClaimFlowStep(nextStep);
              syncClaimStepQueryParam(nextStep);
            }}
            aiStatus={aiStatus}
            onOpenAiModal={() => setAiModalOpen(true)}
            onBackToEvents={() =>
              navigateToHref(
                buildNavHref("/event-review", selectedResourceId),
                onNavigate
              )
            }
          />
        ) : resolvedClaimEvent ? (
          <ClaimReviewApp
            key={resolvedClaimEvent.eventId}
            adapter={adapters.claimReviewAdapter}
            eventId={resolvedClaimEvent.eventId}
            workspaceGuard={claimWorkspaceGuard}
            aiStatus={aiStatus}
            onOpenAiModal={() => setAiModalOpen(true)}
          />
        ) : (
          <div className="saas-state-card">
            <Card data-testid="live-claim-review-empty">
              <CardContent>
                <p className="empty-state__title">
                  {activeResource
                    ? `${activeResource.repository_full_name} 저장소에 확정된 경력 이벤트가 아직 없습니다`
                    : "확정된 경력 이벤트가 아직 없습니다"}
                </p>
                <p className="empty-state__body">
                  먼저{" "}
                  <Link href={buildNavHref("/event-review", selectedResourceId)}>
                    이벤트 검토
                  </Link>
                  에서 경력 이벤트를 확정한 뒤 성과 문장을 검토해 주세요.
                </p>
              </CardContent>
            </Card>
          </div>
        ))}

      {route === "search" && (
        <MemoryOpsApp
          key={bootstrap.workspace_id}
          adapter={adapters.memoryOpsAdapter}
          initialRepositories={memoryOpsRepos}
          initialQuery={initialQuery}
          preferredSourceResourceId={selectedResourceId}
        />
      )}

      <AiConnectionModal
        open={aiModalOpen}
        onOpenChange={setAiModalOpen}
        status={aiStatus}
        onStatusChange={setAiStatus}
        fetchImpl={effectiveFetch}
      />
    </div>
  );
}

function HostedBffContainer({
  route,
  fetchImpl,
  requestedEventId,
  initialClaimStep,
  onNavigate,
  initialQuery,
}: {
  route: FullstackRouteView;
  fetchImpl?: typeof fetch;
  requestedEventId?: string;
  initialClaimStep: "claims" | "result";
  onNavigate?: (href: string) => void;
  initialQuery: string;
}) {
  const effectiveFetch = useMemo(
    () => fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)),
    [fetchImpl]
  );

  // Strictly in-memory state (ZERO localStorage / sessionStorage / document.cookie access)
  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [session, setSession] = useState<HostedBackendSession | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [logoutPending, setLogoutPending] = useState(false);
  const [selectedResourceId, setSelectedResourceId] = useState<string | null>(null);
  const [resolvedClaimEvent, setResolvedClaimEvent] =
    useState<ResolvedClaimEventMeta | null>(null);
  const [confirmedEventsForClaims, setConfirmedEventsForClaims] = useState<
    BatchConfirmedEventItem[]
  >([]);
  const [claimFlowStep, setClaimFlowStep] = useState<"claims" | "result">(
    initialClaimStep
  );
  const [claimEventLoading, setClaimEventLoading] = useState(
    route === "claim-review"
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadStartedAtMs, setLoadStartedAtMs] = useState(() => Date.now());
  const [importBootstrapSettled, setImportBootstrapSettled] = useState(false);
  const [aiStatus, setAiStatus] = useState<AiConnectionStatus>(() =>
    createDefaultAiConnectionStatus()
  );
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const isMountedRef = useRef(true);

  const handleSelectResource = useCallback(
    (nextResourceId: string | null) => {
      setSelectedResourceId(nextResourceId);
      if (session?.workspace_id) {
        if (nextResourceId) {
          rememberedResourceByWorkspace.set(
            session.workspace_id,
            nextResourceId
          );
        } else {
          rememberedResourceByWorkspace.delete(session.workspace_id);
        }
      }
      syncResourceQueryParam(nextResourceId);
    },
    [session?.workspace_id]
  );

  useEffect(() => {
    return subscribeAiConnectionUpdated((nextStatus) => {
      if (isMountedRef.current) {
        setAiStatus(nextStatus);
      }
    });
  }, []);

  useEffect(() => {
    if (!authenticated || !session) return;
    let active = true;
    void fetchAiConnectionStatus({ fetchImpl: effectiveFetch }).then((next) => {
      if (active && isMountedRef.current) {
        setAiStatus(next);
      }
    });
    return () => {
      active = false;
    };
  }, [authenticated, effectiveFetch, session]);

  const handleRetrySession = useCallback(() => {
    setImportBootstrapSettled(false);
    setLoadStartedAtMs(Date.now());
    setReloadNonce((n) => n + 1);
  }, []);

  const handleImportBootstrapSettled = useCallback(() => {
    setImportBootstrapSettled(true);
  }, []);

  const handleSignedOutState = useCallback(() => {
    rememberedResourceByWorkspace.clear();
    rememberedSelectedEventIdsByResource.clear();
    setAuthenticated(false);
    setCsrfToken(null);
    setSession(null);
    setSelectedResourceId(null);
    setResolvedClaimEvent(null);
    setConfirmedEventsForClaims([]);
    setClaimEventLoading(false);
    setImportBootstrapSettled(false);
    setAiStatus(createDefaultAiConnectionStatus());
    setAiModalOpen(false);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    let active = true;
    setImportBootstrapSettled(false);

    async function loadSession() {
      setLoading(true);
      setSessionError(null);
      try {
        const authRes = await fetchHostedAuthSession(effectiveFetch);
        if (!active || !isMountedRef.current) return;

        if (!authRes.authenticated || !authRes.session || !authRes.csrf_token) {
          handleSignedOutState();
          setLoading(false);
          return;
        }

        const activeSession = authRes.session;
        const activeCsrf = authRes.csrf_token;
        setAuthenticated(true);
        setCsrfToken(activeCsrf);
        setSession(activeSession);
        const resolvedResource = resolveInitialSelectedResourceId(
          activeSession.workspace_id,
          activeSession.resources,
          activeSession.default_source_resource_id
        );
        setSelectedResourceId(resolvedResource);
        syncResourceQueryParam(resolvedResource);
        setLoading(false);
      } catch (err) {
        if (!active || !isMountedRef.current) return;
        setSessionError(
          err instanceof Error
            ? err.message
            : "로그인 상태를 확인하지 못했습니다."
        );
        setLoading(false);
      }
    }

    void loadSession();
    return () => {
      active = false;
      isMountedRef.current = false;
    };
  }, [effectiveFetch, handleSignedOutState, reloadNonce, route]);

  useEffect(() => {
    if (route !== "claim-review" || !authenticated || !session || !csrfToken) {
      setClaimEventLoading(false);
      return;
    }
    let active = true;
    setClaimEventLoading(true);

    async function resolveHostedClaimForResource() {
      const explicitId =
        requestedEventId &&
        requestedEventId.trim() &&
        requestedEventId !== "evt_comp_301"
          ? requestedEventId.trim()
          : null;

      let resolvedId: string | null =
        explicitId ??
        (!selectedResourceId ||
        selectedResourceId === session!.default_source_resource_id
          ? session!.default_confirmed_event_id ?? null
          : null);
      let resolvedTitle = "확정된 경력 이벤트";
      let resolvedStatus = "CONFIRMED";

      try {
        const bffFetch = createHostedBffFetch({
          workspaceId: session!.workspace_id,
          csrfToken: csrfToken!,
          fetchImpl: effectiveFetch,
        });
        const params = new URLSearchParams({ limit: "50" });
        if (!explicitId && selectedResourceId) {
          params.set("source_resource_id", selectedResourceId);
        }
        const evRes = await bffFetch(`/bff/v1/work-events?${params.toString()}`, {
          method: "GET",
          headers: {
            Accept: "application/json",
          },
        });
        if (evRes.ok) {
          const evJson = (await evRes.json()) as {
            items?: Array<{
              event_id?: string;
              id?: string;
              title?: string;
              status?: string;
              anchor_mode?: string;
              activity_summary?: { summary_line?: string | null } | null;
            }>;
          };
          const items = Array.isArray(evJson.items) ? evJson.items : [];
          const confirmedList: BatchConfirmedEventItem[] = items
            .filter((i) => i.status === "CONFIRMED" && Boolean(i.event_id || i.id))
            .map((i) => ({
              eventId: String(i.event_id || i.id),
              title: i.title || "확정된 경력 이벤트",
              status: i.status || "CONFIRMED",
              summaryLine: i.activity_summary?.summary_line ?? null,
              anchorMode: i.anchor_mode,
            }));
          if (active && isMountedRef.current) {
            setConfirmedEventsForClaims(confirmedList);
          }
          const matched =
            (resolvedId
              ? items.find((i) => (i.event_id || i.id) === resolvedId)
              : undefined) ??
            items.find((i) => i.status === "CONFIRMED") ??
            items[0];
          if (matched) {
            resolvedId = (matched.event_id || matched.id) ?? resolvedId;
            resolvedTitle = matched.title || resolvedTitle;
            resolvedStatus = matched.status || resolvedStatus;
          } else if (!explicitId && selectedResourceId) {
            resolvedId = null;
          }
        } else if (active && isMountedRef.current) {
          setConfirmedEventsForClaims([]);
        }
      } catch {
        if (active && isMountedRef.current) {
          setConfirmedEventsForClaims([]);
        }
      }

      if (!active || !isMountedRef.current) return;
      if (resolvedId) {
        setResolvedClaimEvent({
          eventId: resolvedId,
          title: resolvedTitle,
          status: resolvedStatus,
        });
      } else {
        setResolvedClaimEvent(null);
      }
      setClaimEventLoading(false);
    }

    void resolveHostedClaimForResource();
    return () => {
      active = false;
    };
  }, [
    authenticated,
    csrfToken,
    effectiveFetch,
    requestedEventId,
    route,
    selectedResourceId,
    session,
  ]);

  const adapters = useMemo(() => {
    if (!authenticated || !session || !csrfToken) return null;
    return {
      importAdapter: new HostedImportServiceAdapter(session, csrfToken, {
        fetchImpl: effectiveFetch,
        onSignedOut: handleSignedOutState,
      }),
      eventReviewAdapter: createHostedEventReviewTransport(
        session,
        csrfToken,
        effectiveFetch
      ),
      claimReviewAdapter: createHostedClaimReviewTransport(
        session,
        csrfToken,
        effectiveFetch
      ),
      memoryOpsAdapter: createHostedMemoryOpsTransport(
        session,
        csrfToken,
        effectiveFetch
      ),
    };
  }, [authenticated, csrfToken, effectiveFetch, handleSignedOutState, session]);

  const activeResource = useMemo(() => {
    if (!session) return null;
    return (
      session.resources.find(
        (r) => r.source_resource_id === selectedResourceId
      ) ??
      session.resources[0] ??
      null
    );
  }, [selectedResourceId, session]);

  const claimWorkspaceGuard = useMemo<ClaimReviewWorkspaceGuard | undefined>(() => {
    if (!session || !resolvedClaimEvent) return undefined;
    return {
      import_ready: true,
      import_status: "SUCCESS",
      policy_status: "ACTIVE",
      event_id: resolvedClaimEvent.eventId,
      event_title: resolvedClaimEvent.title,
      event_status:
        resolvedClaimEvent.status === "CONFIRMED"
          ? "CONFIRMED"
          : resolvedClaimEvent.status === "REJECTED"
            ? "REJECTED"
            : resolvedClaimEvent.status === "STALE"
              ? "STALE"
              : resolvedClaimEvent.status === "SUPERSEDED"
                ? "SUPERSEDED"
                : "CANDIDATE",
      repository_label:
        activeResource?.repository_full_name ?? "seoyeon-dev/ledger-engine",
      notice: null,
    };
  }, [activeResource, resolvedClaimEvent, session]);

  const memoryOpsRepos = useMemo(
    () => (session ? mapBootstrapResourcesToMemoryOpsRepos(session.resources) : []),
    [session]
  );

  const handleLogoutClick = async () => {
    if (!csrfToken || logoutPending) return;
    setLogoutPending(true);
    try {
      await logoutHostedSession(csrfToken, effectiveFetch, "local");
    } catch {
      // Transition UI to signed-out gate regardless
    } finally {
      if (isMountedRef.current) {
        setLogoutPending(false);
        handleSignedOutState();
      }
    }
  };

  if (loading) {
    return (
      <WorkspaceLoadingSkeleton
        testId="hosted-bff-loading"
        showHeader
        startedAtMs={loadStartedAtMs}
        onRetry={handleRetrySession}
      />
    );
  }

  if (sessionError) {
    return (
      <div className="saas-state-card">
        <Card role="alert" data-testid="hosted-bff-error">
          <CardHeader>
            <CardTitle>작업 공간을 불러오지 못했습니다</CardTitle>
            <CardDescription>{sessionError}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="action-row">
              <Button
                variant="outline"
                size="sm"
                data-testid="hosted-bff-retry-button"
                onClick={handleRetrySession}
              >
                <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                다시 시도
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!authenticated || !session || !adapters) {
    const currentPath = ROUTE_TO_PATH[route] ?? "/";
    const loginHref = `/auth/login?next=${encodeURIComponent(currentPath)}`;
    return (
      <div className="saas-auth-shell">
        <main className="saas-auth-card" data-testid="hosted-auth-gate">
          <Card>
            <CardHeader>
              <div className="brand-row" style={{ marginBottom: 8 }}>
                <BrandMark />
                <div className="section-header__title-wrap">
                  <CardTitle>Career Memory 시작하기</CardTitle>
                  <InfoTooltip
                    testId="auth-gate-security-tooltip"
                    label="로그인 보안 안내"
                    content="로그인 세션은 안전한 서버 쿠키로만 처리되며, 브라우저 저장소에 토큰을 남기지 않습니다."
                  />
                </div>
              </div>
              <CardDescription>
                GitHub 공개 저장소 활동을 분석해 경력 이벤트와 근거 기반 성과
                문장을 정리합니다.
              </CardDescription>
            </CardHeader>

            <CardContent>
              <WizardStepper steps={AUTH_GATE_STEPS} />

              <Button asChild variant="primary">
                <a href={loginHref} data-testid="hosted-login-link">
                  <GitBranch className="ui-icon-sm" aria-hidden="true" />
                  GitHub 계정으로 시작하기
                  <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                </a>
              </Button>

              <DisclosureAccordion
                title="보안 및 로그인 방식 자세히 보기"
                testId="auth-gate-details-accordion"
                triggerTestId="auth-gate-details-trigger"
              >
                <p style={{ margin: 0 }}>
                  서비스 로그인은 서버 경유 PKCE 인증과 암호화된{" "}
                  <code className="mono">HttpOnly; Secure; SameSite=Lax</code>{" "}
                  쿠키로 안전하게 처리됩니다. 브라우저 스토리지에는 어떠한 액세스
                  토큰도 저장하지 않습니다.
                </p>
              </DisclosureAccordion>
            </CardContent>
          </Card>
        </main>
      </div>
    );
  }

  const showHostedTopbar = route !== "import" || importBootstrapSettled;

  return (
    <div>
      {showHostedTopbar && (
        <header className="saas-topbar" data-testid="hosted-bff-status-bar">
          <div className="saas-topbar__inner">
            <div className="saas-topbar__left">
              <Link
                href={buildNavHref("/", selectedResourceId)}
                className="saas-topbar__brand"
              >
                <BrandMark />
                <span>Career Memory</span>
              </Link>
              <span className="saas-topbar__divider" aria-hidden="true" />
              <span className="saas-topbar__workspace">
                {session.workspace_name}
              </span>
              {session.resources.length > 0 && (
                <select
                  aria-label="Active workspace repository"
                  className="saas-topbar__repo-select"
                  value={selectedResourceId ?? ""}
                  onChange={(e) => handleSelectResource(e.target.value || null)}
                >
                  {session.resources.map((res) => (
                    <option
                      key={res.source_resource_id}
                      value={res.source_resource_id}
                    >
                      {res.repository_full_name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <nav
              aria-label="Career Memory Navigation"
              className="saas-topbar__nav"
            >
              {NAV_LINKS.map((item) => {
                const active = item.route === route;
                return (
                  <Link
                    key={item.route}
                    href={buildNavHref(item.href, selectedResourceId)}
                    className={`saas-topbar__link ${
                      active ? "saas-topbar__link--active" : ""
                    }`}
                  >
                    {item.label}
                  </Link>
                );
              })}
              <AiConnectionTopbarButton
                status={aiStatus}
                onClick={() => setAiModalOpen(true)}
              />
              <Button
                variant="outline"
                size="sm"
                data-testid="hosted-logout-button"
                disabled={logoutPending}
                onClick={() => {
                  void handleLogoutClick();
                }}
              >
                <LogOut className="ui-icon-xs" aria-hidden="true" />
                {logoutPending ? "로그아웃 중..." : "로그아웃"}
              </Button>
            </nav>
          </div>
        </header>
      )}

      {showHostedTopbar && route !== "search" && (
        <ProjectFlowBar
          currentStep={
            route === "import"
              ? "import"
              : route === "event-review"
                ? "events"
                : claimFlowStep === "result"
                  ? "result"
                  : "claims"
          }
          repositoryLabel={activeResource?.repository_full_name}
          resourceId={selectedResourceId}
          onSelectStep={(nextStep) => {
            if (nextStep === "claims" || nextStep === "result") {
              setClaimFlowStep(nextStep);
              syncClaimStepQueryParam(nextStep);
            }
          }}
        />
      )}

      {route === "import" && (
        <ImportJourneyApp
          embeddedInShell={showHostedTopbar}
          adapter={adapters.importAdapter}
          eventReviewAdapter={adapters.eventReviewAdapter}
          pollIntervalMs={500}
          loadingTestId="hosted-bff-loading"
          loadingStartedAtMs={loadStartedAtMs}
          onShellRetry={handleRetrySession}
          onBootstrapSettled={handleImportBootstrapSettled}
          controlledSelectedRepoId={selectedResourceId}
          onSelectedRepoChange={handleSelectResource}
        />
      )}

      {route === "event-review" && (
        <EventInboxApp
          key={selectedResourceId ?? "all"}
          adapter={adapters.eventReviewAdapter}
          sourceResourceId={selectedResourceId ?? undefined}
          repositoryLabel={
            activeResource?.repository_full_name ?? "seoyeon-dev/ledger-engine"
          }
          onProceedToClaims={(eventIds) => {
            if (selectedResourceId) {
              rememberedSelectedEventIdsByResource.set(
                selectedResourceId,
                eventIds
              );
            }
            const base = buildNavHref("/claim-review", selectedResourceId);
            const sep = base.includes("?") ? "&" : "?";
            const targetHref =
              eventIds.length > 0 && eventIds.length <= 30
                ? `${base}${sep}events=${encodeURIComponent(eventIds.join(","))}`
                : base;
            navigateToHref(targetHref, onNavigate);
          }}
        />
      )}

      {route === "claim-review" &&
        (claimEventLoading ? (
          <WorkspaceLoadingSkeleton
            testId="hosted-claim-review-loading"
            startedAtMs={loadStartedAtMs}
            onRetry={handleRetrySession}
          />
        ) : requestedEventId &&
          requestedEventId.trim() &&
          requestedEventId !== "evt_comp_301" &&
          resolvedClaimEvent ? (
          <ClaimReviewApp
            key={resolvedClaimEvent.eventId}
            adapter={adapters.claimReviewAdapter}
            eventId={resolvedClaimEvent.eventId}
            workspaceGuard={claimWorkspaceGuard}
            aiStatus={aiStatus}
            onOpenAiModal={() => setAiModalOpen(true)}
            aiCsrfToken={csrfToken}
            aiFetchImpl={effectiveFetch}
          />
        ) : confirmedEventsForClaims.length > 0 ? (
          <ProjectClaimBatchWorkspace
            key={selectedResourceId ?? "all"}
            adapter={adapters.claimReviewAdapter}
            repositoryLabel={
              activeResource?.repository_full_name ?? "seoyeon-dev/ledger-engine"
            }
            sourceResourceId={selectedResourceId}
            confirmedEvents={confirmedEventsForClaims}
            initialSelectedEventIds={
              readSelectedEventsQueryParam() ??
              (selectedResourceId
                ? rememberedSelectedEventIdsByResource.get(selectedResourceId) ??
                  null
                : null)
            }
            step={claimFlowStep}
            onStepChange={(nextStep) => {
              setClaimFlowStep(nextStep);
              syncClaimStepQueryParam(nextStep);
            }}
            aiStatus={aiStatus}
            onOpenAiModal={() => setAiModalOpen(true)}
            onBackToEvents={() =>
              navigateToHref(
                buildNavHref("/event-review", selectedResourceId),
                onNavigate
              )
            }
            aiCsrfToken={csrfToken}
            aiFetchImpl={effectiveFetch}
          />
        ) : resolvedClaimEvent ? (
          <ClaimReviewApp
            key={resolvedClaimEvent.eventId}
            adapter={adapters.claimReviewAdapter}
            eventId={resolvedClaimEvent.eventId}
            workspaceGuard={claimWorkspaceGuard}
            aiStatus={aiStatus}
            onOpenAiModal={() => setAiModalOpen(true)}
            aiCsrfToken={csrfToken}
            aiFetchImpl={effectiveFetch}
          />
        ) : (
          <div className="saas-state-card">
            <Card data-testid="hosted-claim-review-empty">
              <CardContent>
                <p className="empty-state__title">
                  {activeResource
                    ? `${activeResource.repository_full_name} 저장소에 확정된 경력 이벤트가 아직 없습니다`
                    : "확정된 경력 이벤트가 아직 없습니다"}
                </p>
                <p className="empty-state__body">
                  먼저{" "}
                  <Link href={buildNavHref("/event-review", selectedResourceId)}>
                    이벤트 검토
                  </Link>
                  에서 경력 이벤트를 확정한 뒤 성과 문장을 검토해 주세요.
                </p>
              </CardContent>
            </Card>
          </div>
        ))}

      {route === "search" && (
        <MemoryOpsApp
          key={session.workspace_id}
          adapter={adapters.memoryOpsAdapter}
          initialRepositories={memoryOpsRepos}
          initialQuery={initialQuery}
          preferredSourceResourceId={selectedResourceId}
        />
      )}

      <AiConnectionModal
        open={aiModalOpen}
        onOpenChange={setAiModalOpen}
        status={aiStatus}
        onStatusChange={setAiStatus}
        csrfToken={csrfToken}
        fetchImpl={effectiveFetch}
      />
    </div>
  );
}
