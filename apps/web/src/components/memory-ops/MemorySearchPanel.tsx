"use client";

import React from "react";
import { ArrowUpRight, RotateCcw, Search } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import type {
  MemoryOpsError,
  SearchEntityType,
  SearchHit,
  SearchResponse,
  WorkspaceSourceResourceSummary,
} from "@/domain/memory-ops-models";
import {
  buildSearchHitDrilldownHref,
  formatSearchEntityBadge,
  formatSearchEntityLabel,
  formatSearchScore,
  resolveDefaultSearchScope,
  SEARCH_ENTITY_TYPE_ORDER,
} from "@/domain/memory-ops-presenter";

interface MemorySearchPanelProps {
  repositories: WorkspaceSourceResourceSummary[];
  selectedSourceResourceId: string | null;
  queryText: string;
  selectedEntityTypes: SearchEntityType[];
  results: SearchHit[];
  lastResponseMeta: Pick<
    SearchResponse,
    "scope" | "query_hash" | "index_version" | "ranking_version" | "next_cursor"
  > | null;
  isSearching: boolean;
  isLoadingNextPage: boolean;
  searchError: MemoryOpsError | null;
  scenarioNotice: string | null;
  selectedRepoFencedOrDeleted: boolean;
  onSelectSourceResourceId: (sourceResourceId: string | null) => void;
  onChangeQueryText: (value: string) => void;
  onToggleEntityType: (entityType: SearchEntityType) => void;
  onSubmitSearch: () => void;
  onLoadNextPage: () => void;
  onRestartSearchAfterCursorError: () => void;
}

export function MemorySearchPanel({
  repositories,
  selectedSourceResourceId,
  queryText,
  selectedEntityTypes,
  results,
  lastResponseMeta,
  isSearching,
  isLoadingNextPage,
  searchError,
  scenarioNotice,
  selectedRepoFencedOrDeleted,
  onSelectSourceResourceId,
  onChangeQueryText,
  onToggleEntityType,
  onSubmitSearch,
  onLoadNextPage,
  onRestartSearchAfterCursorError,
}: MemorySearchPanelProps) {
  const scopeResolution = resolveDefaultSearchScope(repositories);
  const selectedRepoObj = repositories.find(
    (r) => r.source_resource_id === selectedSourceResourceId
  );

  const repoNameById = new Map(
    repositories.map((repo) => [repo.source_resource_id, repo.repository_full_name])
  );

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmitSearch();
  };

  return (
    <section
      aria-labelledby="memory-search-heading"
      data-testid="memory-search-panel"
      data-scope-source-resource-id={
        lastResponseMeta?.scope.source_resource_id ?? "ALL_ACTIVE"
      }
      data-index-version={lastResponseMeta?.index_version ?? ""}
    >
      <Card>
        <CardHeader>
          <div className="onboarding-row__title-line">
            <CardTitle id="memory-search-heading">
              저장소별 경력 기록 검색
            </CardTitle>
            <InfoTooltip
              label="경력 기록 검색 안내"
              testId="search-info-tooltip"
              content="연결된 저장소에서 추출된 경력 이벤트, 핵심 사실, 성과 문장을 키워드로 검색합니다. 소스 코드 원문이나 인용문은 색인에 저장하지 않으며, 삭제 중인 저장소 항목은 자동으로 제외됩니다."
            />
          </div>
          <CardDescription>
            연결된 저장소 범위에서 경력 이벤트, 핵심 사실, 성과 문장을 빠르게
            찾아 검토 화면으로 이동합니다.
          </CardDescription>
        </CardHeader>

        <CardContent>
          {scenarioNotice && (
            <div
              className="inline-alert inline-alert--info"
              role="status"
              data-testid="search-scenario-notice"
            >
              {scenarioNotice}
            </div>
          )}

          <form
            onSubmit={handleFormSubmit}
            className="memory-search-form"
            data-testid="memory-search-form"
          >
            <div className="memory-search-controls">
              {/* Repository Scope Selector */}
              <div className="form-field memory-search-scope">
                <label
                  htmlFor="search-source-resource-select"
                  className="field-label"
                >
                  검색할 저장소
                </label>
                {scopeResolution.autoSelectedSingleRepo &&
                scopeResolution.activeRepositories.length === 1 ? (
                  <div
                    className="single-repo-scope-box"
                    data-testid="single-repo-auto-selected-scope"
                  >
                    <Badge tone="info">단일 저장소 자동 선택</Badge>
                    <span>
                      {scopeResolution.activeRepositories[0].repository_full_name}
                    </span>
                  </div>
                ) : (
                  <select
                    id="search-source-resource-select"
                    name="source_resource_id"
                    className="select-input"
                    data-testid="search-source-resource-select"
                    value={selectedSourceResourceId ?? ""}
                    onChange={(e) =>
                      onSelectSourceResourceId(e.target.value || null)
                    }
                  >
                    <option value="">전체 활성 저장소</option>
                    {repositories.map((repo) => (
                      <option
                        key={repo.source_resource_id}
                        value={repo.source_resource_id}
                      >
                        {repo.repository_full_name}
                        {repo.deleted
                          ? " (삭제 완료)"
                          : repo.fence_active
                            ? " (삭제 진행 중)"
                            : ""}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Search Query Input */}
              <div className="form-field memory-search-query">
                <label htmlFor="memory-search-input" className="field-label">
                  검색어
                </label>
                <div className="memory-search-input-row">
                  <input
                    id="memory-search-input"
                    name="q"
                    type="search"
                    className="text-input"
                    data-testid="memory-search-input"
                    placeholder="예: webhook, HMAC, latency, OpenTelemetry"
                    value={queryText}
                    onChange={(e) => onChangeQueryText(e.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    data-testid="memory-search-submit-button"
                    disabled={
                      isSearching ||
                      !queryText.trim() ||
                      selectedRepoFencedOrDeleted
                    }
                  >
                    <Search className="ui-icon-xs" aria-hidden="true" />
                    {isSearching ? "검색 중..." : "검색"}
                  </Button>
                </div>
              </div>
            </div>

            {/* Entity Type Filter Toggles */}
            <div
              className="filter-tab-row"
              role="group"
              aria-label="기록 유형 필터"
              data-testid="search-entity-type-filters"
            >
              <span className="field-label">기록 유형:</span>
              {SEARCH_ENTITY_TYPE_ORDER.map((entityType) => {
                const active = selectedEntityTypes.includes(entityType);
                return (
                  <Button
                    key={entityType}
                    variant={active ? "primary" : "outline"}
                    size="sm"
                    aria-pressed={active}
                    data-testid={`entity-filter-${entityType}`}
                    onClick={() => onToggleEntityType(entityType)}
                  >
                    {formatSearchEntityLabel(entityType)}
                  </Button>
                );
              })}
              <span className="field-help">
                {selectedEntityTypes.length === 0
                  ? "전체 유형(경력 이벤트 · 핵심 사실 · 성과 문장) 검색"
                  : `선택됨: ${selectedEntityTypes.map(formatSearchEntityLabel).join(", ")}`}
              </span>
            </div>
          </form>

          {/* Selected Repo Deletion Fence Disabled Banner */}
          {selectedRepoFencedOrDeleted && selectedRepoObj && (
            <div
              className="status-banner status-banner--warning"
              role="alert"
              data-testid="search-repo-fenced-banner"
            >
              <div className="status-banner__top">
                <Badge tone="warning">
                  {selectedRepoObj.deleted
                    ? "삭제 완료 · 접근 차단"
                    : "삭제 진행 중 · 접근 차단"}
                </Badge>
              </div>
              <p className="status-banner__headline">
                선택한 저장소({selectedRepoObj.repository_full_name})는 삭제 처리
                중이어서 검색과 내보내기 접근이 차단되었습니다.
              </p>
              <p className="status-banner__detail">
                삭제가 진행 중이거나 완료된 저장소 항목은 검색 결과에서 즉시
                제외됩니다. 다른 활성 저장소를 선택하거나 전체 활성 저장소 범위로
                전환해 검색할 수 있습니다.
              </p>
            </div>
          )}

          {/* Cursor Version Drift Non-Destructive Recovery Banner */}
          {searchError && searchError.kind === "invalid_search_cursor" && (
            <div
              className="status-banner status-banner--warning"
              role="alert"
              data-testid="search-cursor-recovery-banner"
              data-error-code={searchError.code}
            >
              <div className="status-banner__top">
                <Badge tone="warning">검색 목록 갱신 필요</Badge>
              </div>
              <p className="status-banner__headline">
                검색 기록이 최신 상태로 업데이트되었습니다 — 처음부터 다시 검색
              </p>
              <p className="status-banner__detail">
                이전 검색 페이지 정보가 최신 검색 인덱스와 달라졌습니다. 현재
                화면에 보이는 결과는 유지되며, 아래 버튼을 눌러 첫 페이지부터
                안전하게 다시 검색할 수 있습니다.
              </p>
              <div className="action-row">
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="restart-search-button"
                  disabled={isSearching}
                  onClick={onRestartSearchAfterCursorError}
                >
                  <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                  처음부터 다시 검색
                </Button>
              </div>
            </div>
          )}

          {/* Other Search Errors */}
          {searchError && searchError.kind !== "invalid_search_cursor" && (
            <div
              className="status-banner status-banner--danger"
              role="alert"
              data-testid="search-error-banner"
              data-error-code={searchError.code}
            >
              <div className="status-banner__top">
                <Badge tone="danger">검색 요청 오류</Badge>
              </div>
              <p className="status-banner__headline">{searchError.message}</p>
            </div>
          )}

          {/* Result Cards */}
          {isSearching && results.length === 0 ? (
            <p className="field-help">검색 결과를 불러오는 중입니다...</p>
          ) : results.length === 0 ? (
            <div className="empty-state" data-testid="search-empty-state">
              <p className="empty-state__title">
                조건에 일치하는 경력 기록이 없습니다
              </p>
              <p className="empty-state__body">
                다른 검색어를 입력하거나 기록 유형·저장소 범위를 넓혀 다시
                검색해 보세요. 삭제가 진행 중인 저장소 항목은 자동으로
                제외됩니다.
              </p>
            </div>
          ) : (
            <div className="search-results-container">
              <ul
                className="search-results-list"
                data-testid="search-results-list"
              >
                {results.map((hit) => {
                  const badge = formatSearchEntityBadge(hit.entity_type);
                  const drilldown = buildSearchHitDrilldownHref(hit);
                  const repoLabel = hit.source_resource_id
                    ? repoNameById.get(hit.source_resource_id) ??
                      "연결된 저장소"
                    : null;

                  return (
                    <li
                      key={`${hit.entity_type}:${hit.entity_id}`}
                      className="subcard search-hit-card"
                      data-testid={`search-hit-${hit.entity_id}`}
                      data-entity-type={hit.entity_type}
                      data-entity-id={hit.entity_id}
                    >
                      <div className="subcard__header">
                        <div className="status-banner__badges">
                          <Badge tone={badge.tone}>{badge.label}</Badge>
                          <Badge tone="neutral">
                            일치도 {formatSearchScore(hit.score)}
                          </Badge>
                          {repoLabel && (
                            <Badge tone="neutral">{repoLabel}</Badge>
                          )}
                        </div>
                      </div>

                      <p className="search-hit-card__summary">
                        {hit.title_or_summary}
                      </p>

                      <div className="action-row">
                        <Button variant="outline" size="sm" asChild>
                          <a
                            href={drilldown.href}
                            data-testid={`search-hit-link-${hit.entity_id}`}
                          >
                            {drilldown.label}
                            <ArrowUpRight
                              className="ui-icon-xs"
                              aria-hidden="true"
                            />
                          </a>
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>

              {lastResponseMeta?.next_cursor && (
                <div className="submit-bar">
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="load-next-search-page-button"
                    disabled={isLoadingNextPage || selectedRepoFencedOrDeleted}
                    onClick={onLoadNextPage}
                  >
                    {isLoadingNextPage
                      ? "다음 결과 불러오는 중..."
                      : "다음 결과 더 보기"}
                  </Button>
                </div>
              )}
            </div>
          )}

          {/* Progressive Disclosure for Search Technical Diagnostics */}
          {lastResponseMeta && (
            <DisclosureAccordion
              title="상세 진단 정보 보기"
              testId="search-diagnostics-accordion"
              triggerTestId="search-diagnostics-trigger"
            >
              <div
                className="search-meta-strip mono"
                data-testid="search-response-meta"
              >
                <span>
                  scope.workspace_id={lastResponseMeta.scope.workspace_id}
                </span>
                <span>
                  scope.source_resource_id=
                  {lastResponseMeta.scope.source_resource_id ?? "ALL_ACTIVE"}
                </span>
                <span data-testid="search-index-version">
                  index_version={lastResponseMeta.index_version}
                </span>
                <span data-testid="search-ranking-version">
                  ranking_version={lastResponseMeta.ranking_version}
                </span>
                <span>
                  query_hash={lastResponseMeta.query_hash.slice(0, 19)}…
                </span>
              </div>
              {searchError && (
                <div className="search-meta-strip mono">
                  <span>
                    error_code={searchError.httpStatus ?? ""}{" "}
                    {searchError.code}
                  </span>
                  <span>detail={searchError.message}</span>
                </div>
              )}
            </DisclosureAccordion>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
