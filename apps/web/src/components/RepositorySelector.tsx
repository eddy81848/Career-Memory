"use client";

import React from "react";
import { ArrowRight, Check, FolderGit2, Loader2 } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DisclosureAccordion,
  InfoTooltip,
} from "@/components/ui";
import {
  DEFAULT_PLAN_BACKFILL_FROM,
  DEFAULT_PLAN_CUTOFF_AT,
  DEFAULT_PLAN_MAX_OBJECTS,
  formatRelativeUpdatedAt,
  formatRepositoryActivityCounts,
  sanitizePrimaryLanguage,
  sanitizeRepoDescription,
} from "@/domain/import-status-presenter";
import type {
  GitHubConnectionViewModel,
  ImportRunViewModel,
  PublicRepositoryOption,
  ServiceAuthViewModel,
} from "@/domain/view-models";

interface RepositorySelectorProps {
  serviceAuth: ServiceAuthViewModel;
  githubConnection: GitHubConnectionViewModel;
  workspaceAccessRevoked?: boolean;
  repositories: PublicRepositoryOption[];
  selectedRepoId: string | null;
  succeededRepoIds?: string[];
  activeRun?: ImportRunViewModel | null;
  isSubmitting: boolean;
  isRunActive: boolean;
  isSelectedRepoSucceeded?: boolean;
  canOpenEventInbox?: boolean;
  canSubmit: boolean;
  duplicateGuardNotice: string | null;
  onSelectRepo: (repoId: string) => void;
  onSubmitImport: () => void;
  onEnterEventInbox?: () => void;
}

export function RepositorySelector({
  serviceAuth,
  githubConnection,
  workspaceAccessRevoked = false,
  repositories,
  selectedRepoId,
  succeededRepoIds = [],
  activeRun = null,
  isSubmitting,
  isRunActive,
  isSelectedRepoSucceeded = false,
  canOpenEventInbox = false,
  canSubmit,
  duplicateGuardNotice,
  onSelectRepo,
  onSubmitImport,
  onEnterEventInbox,
}: RepositorySelectorProps) {
  const isConnectionReady =
    !workspaceAccessRevoked &&
    serviceAuth.status === "authenticated" &&
    githubConnection.status === "connected";

  const isLockedByActiveRequest = isSubmitting || isRunActive;

  let blockingHint: string | null = null;
  if (serviceAuth.status === "session_expired") {
    blockingHint = "세션이 만료되었습니다. 위에서 서비스에 다시 로그인해 주세요.";
  } else if (serviceAuth.status !== "authenticated") {
    blockingHint = "서비스 로그인을 완료하면 공개 저장소 목록이 표시됩니다.";
  } else if (workspaceAccessRevoked) {
    blockingHint =
      "현재 Workspace 접근 권한이 없어 저장소 목록을 불러올 수 없습니다. 로그인 상태는 유지됩니다.";
  } else if (githubConnection.status === "permission_revoked") {
    blockingHint = "GitHub 권한을 다시 연결하면 저장소를 선택할 수 있습니다.";
  } else if (githubConnection.status !== "connected") {
    blockingHint = "GitHub 계정을 연결하면 공개 저장소 목록이 표시됩니다.";
  }

  return (
    <section
      aria-labelledby="repo-selector-heading"
      aria-busy={isSubmitting}
    >
      <Card>
        <CardHeader>
          <div className="section-header__row">
            <div className="section-header__title-wrap">
              <FolderGit2 className="ui-icon-sm" aria-hidden="true" />
              <CardTitle id="repo-selector-heading">저장소 선택</CardTitle>
              <InfoTooltip
                testId="repo-scope-tooltip"
                label="저장소 분석 범위 안내"
                content="선택한 공개 저장소 1곳의 최근 12개월 커밋과 Pull Request 활동을 분석합니다. 코드 원문은 저장하지 않습니다."
              />
            </div>
            <Badge tone="neutral">최근 12개월 활동 내역 분석</Badge>
          </div>
          <p className="card-description section-subtitle">
            경력 정리 대상 공개 저장소 1곳을 선택해 주세요.
          </p>
        </CardHeader>

        <CardContent>
          {!isConnectionReady ? (
            <div
              className="empty-state"
              role="status"
              data-testid="repo-selector-blocked"
            >
              <p className="empty-state__body">{blockingHint}</p>
            </div>
          ) : (
            <fieldset
              className="repo-fieldset"
              disabled={isLockedByActiveRequest}
              aria-describedby="repo-selection-hint"
            >
              <legend className="sr-only">
                프로젝트를 불러올 공개 저장소 1곳 선택
              </legend>
              <p id="repo-selection-hint" className="field-help">
                방향키(↑/↓) 또는 클릭으로 저장소를 선택한 뒤 불러오기를 시작하세요.
              </p>

              <div className="repo-list">
                {repositories.map((repo) => {
                  const checked = selectedRepoId === repo.repoId;
                  const inputId = `repo-option-${repo.repoId}`;
                  const language = sanitizePrimaryLanguage(repo.primaryLanguage);
                  const branch = repo.defaultBranch.trim();
                  const description = sanitizeRepoDescription(repo.description);
                  const countsLabel = formatRepositoryActivityCounts(repo);
                  const updatedLabel = formatRelativeUpdatedAt(repo.lastPushedAt);
                  const metaLine = [countsLabel, updatedLabel]
                    .filter(Boolean)
                    .join(" · ");
                  const isRepoImported =
                    repo.latestImportReady === true ||
                    repo.latestSyncRunStatus === "SUCCESS" ||
                    succeededRepoIds.includes(repo.repoId) ||
                    (activeRun?.repositoryId === repo.repoId &&
                      activeRun.status === "succeeded" &&
                      activeRun.readiness.importReady);
                  const isRepoRunning =
                    !isRepoImported &&
                    ((activeRun?.repositoryId === repo.repoId &&
                      activeRun.status === "running") ||
                      repo.latestSyncRunStatus === "RUNNING" ||
                      repo.latestSyncRunStatus === "PENDING");

                  return (
                    <label
                      key={repo.repoId}
                      htmlFor={inputId}
                      className={`repo-option ${checked ? "repo-option--selected" : ""}`}
                    >
                      <input
                        id={inputId}
                        type="radio"
                        name="selected-public-repository"
                        value={repo.repoId}
                        checked={checked}
                        onChange={() => onSelectRepo(repo.repoId)}
                        className="repo-option__radio"
                      />
                      <div className="repo-option__body">
                        <div className="repo-option__top">
                          <span className="repo-option__name mono">
                            {repo.fullName}
                          </span>
                          <div className="repo-option__badges">
                            <Badge tone="neutral">공개</Badge>
                            {language && (
                              <Badge tone="neutral">{language}</Badge>
                            )}
                            {branch && (
                              <Badge tone="neutral" className="mono">
                                {branch}
                              </Badge>
                            )}
                            {isRepoImported && (
                              <Badge
                                tone="success"
                                data-testid={`repo-imported-badge-${repo.repoId}`}
                              >
                                불러오기 완료
                              </Badge>
                            )}
                            {isRepoRunning && (
                              <Badge
                                tone="info"
                                data-testid={`repo-running-badge-${repo.repoId}`}
                              >
                                불러오는 중
                              </Badge>
                            )}
                          </div>
                        </div>
                        {description && (
                          <p className="repo-option__desc">{description}</p>
                        )}
                        {metaLine && (
                          <p className="repo-option__meta">{metaLine}</p>
                        )}
                      </div>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}

          {duplicateGuardNotice && (
            <div
              className="inline-alert inline-alert--warning"
              role="alert"
              aria-live="assertive"
              data-testid="duplicate-guard-alert"
            >
              <strong>중복 요청 방지:</strong> {duplicateGuardNotice}
            </div>
          )}

          <div className="submit-bar">
            {isConnectionReady &&
            isSelectedRepoSucceeded &&
            canOpenEventInbox &&
            onEnterEventInbox ? (
              <>
                <p className="field-help" id="submit-confirm-policy">
                  이미 불러온 프로젝트입니다. 기존 결과를 바로 확인할 수 있습니다.
                </p>

                <Button
                  key="view-import-results-cta"
                  variant="primary"
                  data-testid="view-import-results-cta"
                  onClick={onEnterEventInbox}
                >
                  결과 보기 · 경력 이벤트 검토로 이동
                  <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                </Button>
              </>
            ) : (
              <>
                <p className="field-help" id="submit-confirm-policy">
                  {!isConnectionReady
                    ? "계정과 GitHub 연결이 완료되면 버튼이 활성화됩니다."
                    : isSelectedRepoSucceeded
                      ? "이미 불러오기가 완료된 저장소입니다. 다른 저장소를 선택하거나 아래에서 상태를 다시 확인하세요."
                      : "요청이 서버에 정상 접수되면 실시간 진행률이 표시됩니다."}
                </p>

                <Button
                  key="start-import-button"
                  variant={isConnectionReady ? "primary" : "secondary"}
                  data-testid="start-import-button"
                  aria-disabled={!canSubmit}
                  aria-busy={isSubmitting}
                  disabled={
                    isSelectedRepoSucceeded ||
                    (!isConnectionReady && !isLockedByActiveRequest)
                  }
                  onClick={onSubmitImport}
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                      불러오기 요청 전송 중...
                    </>
                  ) : isRunActive ? (
                    <>
                      <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                      프로젝트 불러오는 중...
                    </>
                  ) : isSelectedRepoSucceeded ? (
                    <>
                      <Check className="ui-icon-xs" aria-hidden="true" />
                      프로젝트 불러오기 완료
                    </>
                  ) : (
                    <>
                      GitHub 프로젝트 불러오기
                      <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                    </>
                  )}
                </Button>
              </>
            )}
          </div>

          {/* Progressive Disclosure: Fixed Plan Scope & Non-Storage Technical Spec */}
          <DisclosureAccordion
            title="분석 범위 자세히 보기"
            testId="repo-policy-accordion"
            triggerTestId="repo-policy-trigger"
          >
            <div data-testid="repo-plan-policy-summary">
              공개 저장소 1곳 Allowlist (<code className="mono">PUBLIC</code> 확인 ·{" "}
              <code className="mono">PUBLIC_CLOUD</code> ·{" "}
              <code className="mono">raw_storage_mode: NONE</code> 원문 비보관) ·
              최근 12개월 기준 기간 (
              <code className="mono">
                [{DEFAULT_PLAN_BACKFILL_FROM}, {DEFAULT_PLAN_CUTOFF_AT}]
              </code>
              ) · 최대 분석 항목{" "}
              <code className="mono">
                max_objects: {DEFAULT_PLAN_MAX_OBJECTS.toLocaleString("en-US")}건
              </code>
            </div>
          </DisclosureAccordion>
        </CardContent>
      </Card>
    </section>
  );
}
