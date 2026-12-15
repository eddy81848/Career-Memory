"use client";

import React, { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Eye,
  GitBranch,
  Globe,
  Info,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
} from "lucide-react";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import type {
  AddPublicRepoResult,
  DiscoverableGitHubRepo,
  DiscoverPublicReposResult,
} from "../adapters/pipeline-adapter";
import type {
  AnalysisRunState,
  LlmConnectionConfig,
  LockedRepository,
  PipelineRuntimeMode,
  PipelineStepId,
  RepositoryCandidate,
} from "../types";

export interface Step1RepoSelectProps {
  mode: PipelineRuntimeMode;
  repositories: RepositoryCandidate[];
  lockedRepository: LockedRepository | null;
  currentStep: PipelineStepId;
  analysis: AnalysisRunState;
  workEventCount?: number;
  proposalCount: number;
  llm: LlmConnectionConfig;
  githubAccountHandle?: string | null;
  onOpenLlmSettings: () => void;
  onConfirmAndAnalyze: (
    repository: RepositoryCandidate,
    options?: { simulateRateLimit?: boolean }
  ) => void;
  onReanalyzeLockedRepo: (options?: { simulateRateLimit?: boolean }) => void;
  onRequestRerunFromStep1: () => void;
  onReturnToCurrentStep: () => void;
  onCreateNewProject: () => void;
  onRefreshRepos: () => Promise<void>;
  onDiscoverPublicRepos?: (options?: {
    owner?: string;
    query?: string;
  }) => Promise<DiscoverPublicReposResult>;
  onAddPublicRepo?: (
    repositoryFullName: string
  ) => Promise<AddPublicRepoResult>;
}

export function Step1RepoSelect({
  mode,
  repositories,
  lockedRepository,
  currentStep,
  analysis,
  workEventCount = 0,
  proposalCount,
  llm,
  githubAccountHandle = null,
  onOpenLlmSettings,
  onConfirmAndAnalyze,
  onReanalyzeLockedRepo,
  onRequestRerunFromStep1,
  onReturnToCurrentStep,
  onCreateNewProject,
  onRefreshRepos,
  onDiscoverPublicRepos,
  onAddPublicRepo,
}: Step1RepoSelectProps) {
  const [query, setQuery] = useState("");
  const [selectedLang, setSelectedLang] = useState<string>("ALL");
  const [publicOnly, setPublicOnly] = useState(false);
  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(() => {
    if (lockedRepository) return lockedRepository.repoId;
    return repositories.find((r) => r.visibility === "public")?.repoId ?? null;
  });
  const [refreshing, setRefreshing] = useState(false);

  // Public GitHub repository discovery & direct add/re-add state
  const [addRepoInput, setAddRepoInput] = useState("");
  const [addingRepoName, setAddingRepoName] = useState<string | null>(null);
  const [addRepoError, setAddRepoError] = useState<string | null>(null);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discoverFilter, setDiscoverFilter] = useState("");
  const [discoverOwnerLabel, setDiscoverOwnerLabel] = useState<string>("");
  const [discoveredRepos, setDiscoveredRepos] = useState<
    DiscoverableGitHubRepo[]
  >([]);

  const existingFullNameSet = useMemo(
    () => new Set(repositories.map((r) => r.fullName.toLowerCase())),
    [repositories]
  );

  const filteredDiscoveredRepos = useMemo(() => {
    const q = discoverFilter.trim().toLowerCase();
    if (!q) return discoveredRepos;
    return discoveredRepos.filter(
      (item) =>
        item.fullName.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.primaryLanguage.toLowerCase().includes(q)
    );
  }, [discoveredRepos, discoverFilter]);

  const handleLoadDiscoverableRepos = async (overrideQuery?: string) => {
    if (!onDiscoverPublicRepos || discoverLoading) return;
    setDiscoverOpen(true);
    setDiscoverLoading(true);
    setDiscoverError(null);
    try {
      const res = await onDiscoverPublicRepos({
        query: overrideQuery?.trim() || undefined,
      });
      if (!res.ok) {
        setDiscoverError(
          res.error ?? "GitHub 공개 저장소 목록을 불러오지 못했습니다."
        );
        return;
      }
      setDiscoverOwnerLabel(res.targetOwner || res.githubLogin || "");
      setDiscoveredRepos(res.items ?? []);
    } catch (err) {
      setDiscoverError(
        err instanceof Error
          ? err.message
          : "GitHub 공개 저장소 목록을 불러오지 못했습니다."
      );
    } finally {
      setDiscoverLoading(false);
    }
  };

  const handleAddPublicRepoSubmit = async (rawFullName: string) => {
    const trimmed = rawFullName.trim();
    if (!trimmed || !onAddPublicRepo || addingRepoName) return;
    setAddingRepoName(trimmed);
    setAddRepoError(null);
    try {
      const res = await onAddPublicRepo(trimmed);
      if (!res.ok || !res.repository) {
        setAddRepoError(res.error ?? "공개 저장소 추가에 실패했습니다.");
        return;
      }
      setSelectedRepoId(res.repository.repoId);
      setQuery("");
      setSelectedLang("ALL");
      setPublicOnly(false);
      if (trimmed === addRepoInput.trim()) {
        setAddRepoInput("");
      }
      setDiscoveredRepos((prev) =>
        prev.map((item) =>
          item.fullName.toLowerCase() === res.repository!.fullName.toLowerCase()
            ? {
                ...item,
                alreadyAdded: true,
                sourceResourceId: res.repository!.repoId,
              }
            : item
        )
      );
    } catch (err) {
      setAddRepoError(
        err instanceof Error
          ? err.message
          : "공개 저장소 추가 중 오류가 발생했습니다."
      );
    } finally {
      setAddingRepoName(null);
    }
  };

  const languages = useMemo(() => {
    const set = new Set<string>();
    for (const r of repositories) {
      if (r.primaryLanguage) set.add(r.primaryLanguage);
    }
    return Array.from(set);
  }, [repositories]);

  const effectiveLang =
    selectedLang !== "ALL" && languages.includes(selectedLang)
      ? selectedLang
      : "ALL";

  const filteredRepos = useMemo(() => {
    const q = query.trim().toLowerCase();
    return repositories.filter((repo) => {
      if (publicOnly && repo.visibility !== "public") return false;
      if (effectiveLang !== "ALL" && repo.primaryLanguage !== effectiveLang) {
        return false;
      }
      if (!q) return true;
      return (
        repo.fullName.toLowerCase().includes(q) ||
        repo.description.toLowerCase().includes(q) ||
        repo.primaryLanguage.toLowerCase().includes(q)
      );
    });
  }, [repositories, query, effectiveLang, publicOnly]);

  // Only allow locking a visible public repository from the currently filtered list
  const selectedRepo = useMemo(
    () =>
      filteredRepos.find(
        (r) => r.repoId === selectedRepoId && r.visibility === "public"
      ) ??
      filteredRepos.find((r) => r.visibility === "public") ??
      null,
    [filteredRepos, selectedRepoId]
  );

  // =========================================================================
  // LOCKED REPOSITORY MODE (Inspecting Completed Step 1 OR Ready to Re-Run)
  // =========================================================================
  if (lockedRepository) {
    const isInspectingCompleted = currentStep > 1;
    return (
      <section
        className="cm-step-canvas"
        data-testid="repo-locked-readonly-panel"
      >
        {isInspectingCompleted ? (
          <div
            className="cm-inspect-banner"
            role="status"
            data-testid="step-1-inspect-banner"
          >
            <div className="cm-inspect-banner__left">
              <Eye className="ui-icon-sm" aria-hidden="true" />
              <span>
                <strong>이전 단계 결과 보기 (Step 1 완료):</strong> 현재 프로젝트는{" "}
                <strong>Step {currentStep}</strong>까지 진행되어 있습니다.
                아래에서 분석된 저장소 정보를 확인하거나, 필요할 때만 다시
                분석할 수 있습니다.
              </span>
            </div>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={onReturnToCurrentStep}
              data-testid="inspect-return-current-btn"
            >
              Step {currentStep}로 돌아가기
              <ArrowRight className="ui-icon-xs" aria-hidden="true" />
            </Button>
          </div>
        ) : null}

        <div className="cm-step-header">
          <div>
            <p className="cm-eyebrow">STEP 1 OF 4 · LOCKED REPOSITORY</p>
            <h1 className="cm-step-title">
              {isInspectingCompleted
                ? "수집 완료된 레포지토리 요약"
                : "고정된 레포지토리 스냅샷 수집 시작"}
            </h1>
            <p className="cm-step-desc">
              이 프로젝트는 하나의 공개 레포지토리에 고정되어 있어 컨텍스트가
              섞이지 않습니다.
            </p>
          </div>
        </div>

        {!llm.configured ? (
          <div className="cm-llm-prompt-banner" data-testid="inline-llm-prompt">
            <div className="cm-llm-prompt-banner__left">
              <KeyRound className="ui-icon-sm" aria-hidden="true" />
              <div>
                <strong>LLM API 키가 아직 연결되지 않았습니다</strong>
                <p>
                  다시 분석할 때 AI 성과 문장 초안을 자동 생성하려면 프로필
                  설정에서 API 키를 연결해 주세요.
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={onOpenLlmSettings}
              data-testid="inline-open-llm-settings-btn"
            >
              LLM API 연결하기
            </Button>
          </div>
        ) : null}

        <Card className="cm-locked-repo-card">
          <CardContent>
            <div className="cm-locked-repo-card__head">
              <span className="cm-locked-repo-card__icon" aria-hidden="true">
                <Lock className="ui-icon-sm" />
              </span>
              <div>
                <div className="cm-locked-repo-card__badges">
                  <Badge tone="info">레포지토리 잠금 활성 (변경 불가)</Badge>
                  <Badge tone="neutral" className="mono">
                    {lockedRepository.primaryLanguage}
                  </Badge>
                  <Badge tone="neutral" className="mono">
                    <GitBranch className="ui-icon-xs" aria-hidden="true" />
                    {lockedRepository.defaultBranch}
                  </Badge>
                  {isInspectingCompleted ? (
                    <Badge tone="success">
                      <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
                      스냅샷 완료
                    </Badge>
                  ) : null}
                </div>
                <h2
                  className="cm-locked-repo-card__name mono"
                  data-testid="locked-repo-readonly-name"
                >
                  {lockedRepository.fullName}
                </h2>
                <p className="cm-locked-repo-card__meta">
                  잠금 시각:{" "}
                  {new Date(lockedRepository.lockedAt).toLocaleString("ko-KR")}
                  {analysis.finishedAt
                    ? ` · 최근 분석 완료: ${new Date(analysis.finishedAt).toLocaleString("ko-KR")}`
                    : ""}
                </p>
              </div>
            </div>

            {isInspectingCompleted ? (
              <div className="cm-snapshot-summary-grid">
                <div className="cm-snapshot-stat">
                  <span className="cm-snapshot-stat__label">수집 범위</span>
                  <strong className="cm-snapshot-stat__value">
                    최근 12개월 Public 스냅샷
                  </strong>
                </div>
                <div className="cm-snapshot-stat">
                  <span className="cm-snapshot-stat__label">수집된 작업 단위</span>
                  <strong className="cm-snapshot-stat__value mono">
                    {workEventCount > 0 ? `${workEventCount}건` : `${proposalCount}건`}
                  </strong>
                </div>
                <div className="cm-snapshot-stat">
                  <span className="cm-snapshot-stat__label">생성된 AI 제안</span>
                  <strong className="cm-snapshot-stat__value mono">
                    {proposalCount}건
                  </strong>
                </div>
                <div className="cm-snapshot-stat">
                  <span className="cm-snapshot-stat__label">연결된 AI 모델</span>
                  <strong className="cm-snapshot-stat__value mono">
                    {llm.configured && llm.model ? llm.model : "미연결"}
                  </strong>
                </div>
              </div>
            ) : null}

            <div className="cm-lock-policy-note">
              <Info className="ui-icon-xs" aria-hidden="true" />
              <span>
                프로젝트 컨텍스트 혼선을 방지하기 위해 다른 레포지토리는 이
                프로젝트에서 선택할 수 없습니다. 다른 저장소를 분석하려면 새
                프로젝트를 생성해 주세요.
              </span>
            </div>

            <div className="cm-locked-repo-card__actions">
              <Button
                type="button"
                variant="outline"
                onClick={onCreateNewProject}
                data-testid="locked-create-new-project-btn"
              >
                <Plus className="ui-icon-xs" aria-hidden="true" />
                새 프로젝트로 다른 레포 분석
              </Button>

              {isInspectingCompleted ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={onRequestRerunFromStep1}
                  data-testid="step-1-rerun-trigger-btn"
                >
                  <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                  이 레포지토리로 다시 분석하기...
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => onReanalyzeLockedRepo()}
                  data-testid="locked-reanalyze-btn"
                >
                  고정된 레포지토리로 분석 시작
                  <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </section>
    );
  }

  // =========================================================================
  // UNLOCKED FIRST-TIME REPOSITORY EXPLORER
  // =========================================================================
  return (
    <section className="cm-step-canvas" data-testid="step-1-repo-select">
      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">STEP 1 OF 4 · SELECT REPOSITORY</p>
          <h1 className="cm-step-title">수집할 GitHub 레포지토리 선택</h1>
          <p className="cm-step-desc">
            최근 12개월 공개 개발 활동을 수집할 Public 저장소 1개를 선택하세요.
            수집 후 Step 2에서 작업 단위를 병합·분할·정리한 뒤 확정된 항목만 AI로
            생성합니다.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={refreshing}
          onClick={async () => {
            setRefreshing(true);
            try {
              await onRefreshRepos();
            } finally {
              setRefreshing(false);
            }
          }}
        >
          <RefreshCw
            className={`ui-icon-xs ${refreshing ? "ui-spin" : ""}`}
            aria-hidden="true"
          />
          {refreshing ? "새로고침 중..." : "목록 새로고침"}
        </Button>
      </div>

      {/* Non-blocking Inline LLM Setup Prompt (decoupled from pipeline!) */}
      {!llm.configured ? (
        <div className="cm-llm-prompt-banner" data-testid="inline-llm-prompt">
          <div className="cm-llm-prompt-banner__left">
            <KeyRound className="ui-icon-sm" aria-hidden="true" />
            <div>
              <strong>AI 성과 문장 생성을 위해 LLM API 키를 연결해 주세요</strong>
              <p>
                우측 상단 프로필 메뉴나 아래 버튼에서 Gemini · Groq · Cerebras ·
                OpenAI API 키를 10초 만에 검증할 수 있습니다.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={onOpenLlmSettings}
            data-testid="inline-open-llm-settings-btn"
          >
            LLM API 키 연결하기
          </Button>
        </div>
      ) : null}

      {/* Public GitHub Repository Discovery & Direct Add / Re-Add */}
      {onAddPublicRepo ? (
        <Card className="cm-repo-add-card" data-testid="step1-public-repo-discovery">
          <CardContent>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <div>
                  <strong style={{ fontSize: "0.95rem" }}>
                    GitHub 공개 저장소 찾아서 추가
                  </strong>
                  <p
                    style={{
                      margin: "2px 0 0",
                      fontSize: "0.84rem",
                      color: "var(--cm-text-muted, #64748b)",
                    }}
                  >
                    {githubAccountHandle
                      ? `${githubAccountHandle} 계정의 공개 저장소를 불러오거나 `
                      : "내 GitHub 공개 저장소를 불러오거나 "}
                    <span className="mono">owner/repo</span> 주소로 삭제했던
                    공개 저장소도 다시 추가할 수 있습니다.
                  </p>
                </div>
                {onDiscoverPublicRepos ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={discoverLoading}
                    onClick={() => void handleLoadDiscoverableRepos()}
                    data-testid="step1-discover-repos-btn"
                  >
                    {discoverLoading ? (
                      <>
                        <Loader2
                          className="ui-icon-xs ui-spin"
                          aria-hidden="true"
                        />
                        공개 저장소 불러오는 중...
                      </>
                    ) : (
                      <>
                        <Globe className="ui-icon-xs" aria-hidden="true" />
                        내 GitHub 공개 저장소 불러오기
                      </>
                    )}
                  </Button>
                ) : null}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAddPublicRepoSubmit(addRepoInput);
                }}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: "8px",
                  alignItems: "center",
                }}
              >
                <input
                  type="text"
                  className="cm-input mono"
                  style={{ flex: "1 1 260px" }}
                  placeholder="예: eddy81848/Career-Memory 또는 https://github.com/owner/repo"
                  value={addRepoInput}
                  onChange={(e) => {
                    setAddRepoInput(e.target.value);
                    if (addRepoError) setAddRepoError(null);
                  }}
                  aria-label="추가할 GitHub 공개 저장소"
                  data-testid="step1-add-repo-input"
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={
                    !addRepoInput.trim() || addingRepoName !== null
                  }
                  data-testid="step1-add-repo-btn"
                >
                  {addingRepoName === addRepoInput.trim() && addingRepoName ? (
                    <>
                      <Loader2
                        className="ui-icon-xs ui-spin"
                        aria-hidden="true"
                      />
                      추가 중...
                    </>
                  ) : (
                    <>
                      <Plus className="ui-icon-xs" aria-hidden="true" />
                      공개 저장소 추가
                    </>
                  )}
                </Button>
              </form>

              {addRepoError ? (
                <div
                  className="cm-banner cm-banner--danger"
                  role="alert"
                  data-testid="step1-add-repo-error"
                >
                  <div className="cm-banner__left">
                    <AlertCircle className="ui-icon-xs" aria-hidden="true" />
                    <span>{addRepoError}</span>
                  </div>
                </div>
              ) : null}

              {discoverOpen ? (
                <div
                  style={{
                    borderTop: "1px solid var(--cm-border, #e2e8f0)",
                    paddingTop: "12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px",
                  }}
                  data-testid="step1-discover-results"
                >
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                    }}
                  >
                    <span
                      style={{
                        fontSize: "0.85rem",
                        fontWeight: 600,
                      }}
                    >
                      {discoverOwnerLabel
                        ? `@${discoverOwnerLabel} 공개 저장소 (${discoveredRepos.length}개)`
                        : `조회된 GitHub 공개 저장소 (${discoveredRepos.length}개)`}
                    </span>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        flex: "1 1 200px",
                        maxWidth: "320px",
                      }}
                    >
                      <input
                        type="search"
                        className="cm-input"
                        placeholder="불러온 공개 저장소 필터..."
                        value={discoverFilter}
                        onChange={(e) => setDiscoverFilter(e.target.value)}
                        aria-label="불러온 GitHub 공개 저장소 필터"
                        data-testid="step1-discover-filter-input"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setDiscoverOpen(false)}
                      >
                        접기
                      </Button>
                    </div>
                  </div>

                  {discoverError ? (
                    <div className="cm-banner cm-banner--warning" role="alert">
                      <div className="cm-banner__left">
                        <AlertCircle className="ui-icon-xs" aria-hidden="true" />
                        <span>{discoverError}</span>
                      </div>
                    </div>
                  ) : discoverLoading ? (
                    <p
                      style={{
                        margin: 0,
                        fontSize: "0.85rem",
                        color: "var(--cm-text-muted, #64748b)",
                      }}
                    >
                      GitHub에서 공개 저장소 목록을 가져오는 중입니다...
                    </p>
                  ) : filteredDiscoveredRepos.length === 0 ? (
                    <p
                      style={{
                        margin: 0,
                        fontSize: "0.85rem",
                        color: "var(--cm-text-muted, #64748b)",
                      }}
                    >
                      표시할 공개 저장소가 없습니다. 위 입력란에{" "}
                      <span className="mono">owner/repo</span>를 직접 입력해
                      추가할 수 있습니다.
                    </p>
                  ) : (
                    <div
                      style={{
                        display: "grid",
                        gap: "8px",
                        maxHeight: "260px",
                        overflowY: "auto",
                        paddingRight: "2px",
                      }}
                    >
                      {filteredDiscoveredRepos.map((item) => {
                        const isAdded =
                          item.alreadyAdded ||
                          existingFullNameSet.has(item.fullName.toLowerCase());
                        const isAddingThis = addingRepoName === item.fullName;
                        return (
                          <div
                            key={item.fullName}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "12px",
                              padding: "10px 12px",
                              borderRadius: "8px",
                              border: "1px solid var(--cm-border, #e2e8f0)",
                              background: "var(--cm-surface-subtle, #f8fafc)",
                            }}
                            data-testid={`step1-discover-item-${item.fullName}`}
                          >
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: "6px",
                                  flexWrap: "wrap",
                                }}
                              >
                                <span
                                  className="mono"
                                  style={{
                                    fontWeight: 600,
                                    fontSize: "0.88rem",
                                  }}
                                >
                                  {item.fullName}
                                </span>
                                {item.primaryLanguage ? (
                                  <Badge tone="neutral">
                                    {item.primaryLanguage}
                                  </Badge>
                                ) : null}
                              </div>
                              {item.description ? (
                                <p
                                  style={{
                                    margin: "3px 0 0",
                                    fontSize: "0.8rem",
                                    color: "var(--cm-text-muted, #64748b)",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {item.description}
                                </p>
                              ) : null}
                            </div>

                            {isAdded ? (
                              <Badge tone="success">
                                <Check
                                  className="ui-icon-xs"
                                  aria-hidden="true"
                                />
                                등록됨
                              </Badge>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={addingRepoName !== null}
                                onClick={() =>
                                  void handleAddPublicRepoSubmit(item.fullName)
                                }
                                data-testid={`step1-discover-add-${item.fullName}`}
                              >
                                {isAddingThis ? (
                                  <>
                                    <Loader2
                                      className="ui-icon-xs ui-spin"
                                      aria-hidden="true"
                                    />
                                    추가 중...
                                  </>
                                ) : (
                                  <>
                                    <Plus
                                      className="ui-icon-xs"
                                      aria-hidden="true"
                                    />
                                    추가
                                  </>
                                )}
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Search & Filter Toolbar */}
      <div className="cm-filter-bar">
        <div className="cm-search-box">
          <Search className="ui-icon-xs cm-search-box__icon" aria-hidden="true" />
          <input
            type="search"
            className="cm-input cm-input--with-icon"
            placeholder="저장소 이름, 설명, 언어로 검색..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="레포지토리 검색"
            data-testid="repo-search-input"
          />
        </div>

        <div className="cm-chip-row">
          <button
            type="button"
            className={`cm-chip ${effectiveLang === "ALL" ? "cm-chip--active" : ""}`}
            onClick={() => setSelectedLang("ALL")}
          >
            전체 언어
          </button>
          {languages.map((lang) => (
            <button
              key={lang}
              type="button"
              className={`cm-chip ${effectiveLang === lang ? "cm-chip--active" : ""}`}
              onClick={() => setSelectedLang(lang)}
            >
              {lang}
            </button>
          ))}
          <button
            type="button"
            className={`cm-chip ${publicOnly ? "cm-chip--active" : ""}`}
            onClick={() => setPublicOnly((prev) => !prev)}
          >
            Public만 보기
          </button>
        </div>
      </div>

      {/* Repository List */}
      {repositories.length === 0 ? (
        <Card>
          <CardContent>
            <div className="cm-empty-state">
              <p>
                등록된 GitHub 저장소가 없습니다. 위에서 내 공개 저장소를
                불러오거나 <span className="mono">owner/repo</span>를 입력해
                바로 추가하세요.
              </p>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                {onDiscoverPublicRepos ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={discoverLoading}
                    onClick={() => void handleLoadDiscoverableRepos()}
                  >
                    <Globe className="ui-icon-xs" aria-hidden="true" />
                    내 GitHub 공개 저장소 불러오기
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={refreshing}
                  onClick={async () => {
                    setRefreshing(true);
                    try {
                      await onRefreshRepos();
                    } finally {
                      setRefreshing(false);
                    }
                  }}
                >
                  <RefreshCw
                    className={`ui-icon-xs ${refreshing ? "ui-spin" : ""}`}
                    aria-hidden="true"
                  />
                  {refreshing ? "새로고침 중..." : "목록 새로고침"}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : filteredRepos.length === 0 ? (
        <Card>
          <CardContent>
            <div className="cm-empty-state">
              <p>검색 조건과 일치하는 저장소가 없습니다.</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setSelectedLang("ALL");
                  setPublicOnly(false);
                }}
              >
                필터 초기화
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div
          className="cm-repo-list"
          role="radiogroup"
          aria-label="공개 레포지토리 목록"
        >
          {filteredRepos.map((repo) => {
            const isPrivate = repo.visibility === "private";
            const isSelected = !isPrivate && selectedRepo?.repoId === repo.repoId;
            return (
              <button
                key={repo.repoId}
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={isPrivate}
                className={`cm-repo-card ${
                  isSelected ? "cm-repo-card--selected" : ""
                } ${isPrivate ? "cm-repo-card--disabled" : ""}`}
                onClick={() => {
                  if (!isPrivate) setSelectedRepoId(repo.repoId);
                }}
                data-testid={`repo-option-${repo.repoId}`}
              >
                <div className="cm-repo-card__top">
                  <div className="cm-repo-card__title-group">
                    <span className="cm-repo-card__name mono">
                      {repo.fullName}
                    </span>
                    {isPrivate ? (
                      <Badge tone="warning">
                        <Lock className="ui-icon-xs" aria-hidden="true" />
                        Private · MVP 미지원
                      </Badge>
                    ) : (
                      <Badge tone="success">
                        <Globe className="ui-icon-xs" aria-hidden="true" />
                        Public
                      </Badge>
                    )}
                    <Badge tone="neutral">{repo.primaryLanguage}</Badge>
                  </div>
                  <span className="cm-repo-card__branch mono">
                    <GitBranch className="ui-icon-xs" aria-hidden="true" />
                    {repo.defaultBranch}
                  </span>
                </div>

                <p className="cm-repo-card__desc">{repo.description}</p>

                <div className="cm-repo-card__meta">
                  <span>
                    {repo.countSource === "UNKNOWN"
                      ? "12개월 활동량: 가져온 뒤 확인"
                      : `최근 12개월 예상 PR ${repo.estimatedPullRequests ?? 0}건 · 커밋 ${repo.estimatedCommits ?? 0}건`}
                  </span>
                  {repo.lastPushedAt ? (
                    <span className="mono">
                      최근 푸시{" "}
                      {new Date(repo.lastPushedAt).toLocaleDateString("ko-KR")}
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Confirmation Scope Bar */}
      <Card className="cm-confirm-bar-card">
        <CardContent>
          <div className="cm-confirm-bar">
            <div className="cm-confirm-bar__info">
              <div className="cm-confirm-bar__head">
                <Lock className="ui-icon-xs" aria-hidden="true" />
                <strong>
                  {selectedRepo
                    ? `${selectedRepo.fullName} 확정 안내`
                    : "공개 레포지토리를 1개 선택해 주세요"}
                </strong>
              </div>
              <p className="cm-confirm-bar__desc">
                선택을 확정하면 이 프로젝트는{" "}
                <strong className="mono">
                  {selectedRepo?.fullName ?? "선택한 레포지토리"}
                </strong>
                에 영구 고정되며, 최근 12개월 공개 활동의 최초 1회 스냅샷을
                분석합니다.
              </p>
            </div>

            <div className="cm-confirm-bar__actions">
              {mode === "demo" && selectedRepo ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    onConfirmAndAnalyze(selectedRepo, {
                      simulateRateLimit: true,
                    })
                  }
                  data-testid="simulate-rate-limit-btn"
                >
                  <ShieldAlert className="ui-icon-xs" aria-hidden="true" />
                  429 오류 시뮬레이션
                </Button>
              ) : null}
              <Button
                type="button"
                variant="primary"
                disabled={!selectedRepo}
                onClick={() => {
                  if (selectedRepo) onConfirmAndAnalyze(selectedRepo);
                }}
                data-testid="confirm-lock-repo-btn"
              >
                <Lock className="ui-icon-xs" aria-hidden="true" />
                레포지토리 고정 및 활동 수집 시작
                <ArrowRight className="ui-icon-xs" aria-hidden="true" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
