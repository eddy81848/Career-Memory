"use client";

import React from "react";
import { CheckCircle2, GitBranch, LogOut, ShieldAlert, User } from "lucide-react";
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
import { sanitizeUserDisplayName } from "@/domain/import-status-presenter";
import type {
  GitHubConnectionViewModel,
  ServiceAuthViewModel,
} from "@/domain/view-models";

interface ConnectionStatusPanelProps {
  serviceAuth: ServiceAuthViewModel;
  githubConnection: GitHubConnectionViewModel;
  isBusy: boolean;
  onSignInService: () => void;
  onSignOutService: () => void;
  onConnectGitHub: () => void;
  onDisconnectGitHub: () => void;
}

function getAuthBadge(status: ServiceAuthViewModel["status"]): {
  label: string;
  tone: "success" | "info" | "danger" | "neutral";
} {
  switch (status) {
    case "authenticated":
      return { label: "로그인됨", tone: "success" };
    case "authenticating":
      return { label: "확인 중", tone: "info" };
    case "session_expired":
      return { label: "세션 만료", tone: "danger" };
    case "signed_out":
      return { label: "로그아웃", tone: "neutral" };
  }
}

function getGitHubBadge(status: GitHubConnectionViewModel["status"]): {
  label: string;
  tone: "success" | "info" | "danger" | "warning";
} {
  switch (status) {
    case "connected":
      return { label: "연결됨", tone: "success" };
    case "connecting":
      return { label: "연결 중", tone: "info" };
    case "permission_revoked":
      return { label: "권한 확인 필요", tone: "danger" };
    case "disconnected":
      return { label: "미연결", tone: "warning" };
  }
}

export function ConnectionStatusPanel({
  serviceAuth,
  githubConnection,
  isBusy,
  onSignInService,
  onSignOutService,
  onConnectGitHub,
  onDisconnectGitHub,
}: ConnectionStatusPanelProps) {
  const authBadge = getAuthBadge(serviceAuth.status);
  const ghBadge = getGitHubBadge(githubConnection.status);
  const isAuthenticated = serviceAuth.status === "authenticated";
  const isGitHubConnected = githubConnection.status === "connected";
  const displayName = serviceAuth.account
    ? sanitizeUserDisplayName(serviceAuth.account.displayName)
    : null;

  return (
    <section
      aria-labelledby="connection-section-heading"
      aria-busy={isBusy}
    >
      <Card className="onboarding-card">
        <CardHeader>
          <div className="section-header__row">
            <div className="section-header__title-wrap">
              <CardTitle id="connection-section-heading">
                계정 및 GitHub 연결
              </CardTitle>
              <InfoTooltip
                testId="connection-info-tooltip"
                label="계정 및 GitHub 연결 안내"
                content="서비스 로그인 후 GitHub 계정을 읽기 전용으로 연결합니다. 선택한 공개 저장소의 활동만 확인하며 코드 원문은 저장하지 않습니다."
              />
            </div>
            {isAuthenticated && isGitHubConnected && (
              <Badge tone="success">
                <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
                연결 준비 완료
              </Badge>
            )}
          </div>
        </CardHeader>

        <CardContent>
          {/* Step 1: Service Account */}
          <div
            className={`onboarding-row ${!isAuthenticated ? "onboarding-row--active" : ""}`}
            data-testid="service-auth-card"
            aria-labelledby="service-auth-heading"
          >
            <div className="onboarding-row__left">
              <div className="onboarding-row__title-line">
                <User className="ui-icon-xs" aria-hidden="true" />
                <span id="service-auth-heading" className="onboarding-row__title">
                  서비스 계정
                </span>
                <Badge tone={authBadge.tone} data-testid="service-auth-badge">
                  {authBadge.label}
                </Badge>
              </div>
              <p className="onboarding-row__meta">
                {isAuthenticated && serviceAuth.account
                  ? `${displayName} (${serviceAuth.account.email})`
                  : serviceAuth.status === "session_expired"
                    ? "로그인 세션이 만료되었습니다. 다시 로그인하면 이어서 진행할 수 있습니다."
                    : "서비스에 로그인하면 GitHub 저장소를 연결할 수 있습니다."}
              </p>
            </div>

            <div className="onboarding-row__actions">
              {!isAuthenticated ? (
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="service-login-button"
                  onClick={onSignInService}
                  disabled={isBusy}
                >
                  {serviceAuth.status === "session_expired"
                    ? "서비스 다시 로그인"
                    : "서비스 로그인"}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="service-logout-button"
                  onClick={onSignOutService}
                  disabled={isBusy}
                >
                  <LogOut className="ui-icon-xs" aria-hidden="true" />
                  로그아웃
                </Button>
              )}
            </div>
          </div>

          {/* Step 2: GitHub Connection */}
          <div
            className={`onboarding-row ${isAuthenticated && !isGitHubConnected ? "onboarding-row--active" : ""}`}
            data-testid="github-connection-card"
            aria-labelledby="github-connection-heading"
          >
            <div className="onboarding-row__left">
              <div className="onboarding-row__title-line">
                <GitBranch className="ui-icon-xs" aria-hidden="true" />
                <span id="github-connection-heading" className="onboarding-row__title">
                  GitHub 계정 연결
                </span>
                <Badge tone={ghBadge.tone} data-testid="github-connection-badge">
                  {ghBadge.label}
                </Badge>
              </div>
              <p className="onboarding-row__meta">
                {!isAuthenticated
                  ? "먼저 서비스 로그인을 완료해 주세요."
                  : isGitHubConnected
                    ? `${githubConnection.accountHandle ?? "GitHub 계정"} · 공개 저장소 읽기 전용`
                    : githubConnection.status === "permission_revoked"
                      ? "GitHub 읽기 권한이 해제되어 저장소 접근이 제한되었습니다. 다시 연결해 주세요."
                      : "공개 저장소 활동 내역을 불러오려면 GitHub 계정을 연결해 주세요."}
              </p>
            </div>

            <div className="onboarding-row__actions">
              {!isGitHubConnected ? (
                <Button
                  variant={isAuthenticated ? "primary" : "secondary"}
                  size="sm"
                  data-testid="github-connect-button"
                  onClick={onConnectGitHub}
                  disabled={isBusy || !isAuthenticated}
                >
                  {githubConnection.status === "permission_revoked"
                    ? "GitHub 다시 연결하기"
                    : "GitHub 연결하기"}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="github-disconnect-button"
                  onClick={onDisconnectGitHub}
                  disabled={isBusy}
                >
                  연결 해제
                </Button>
              )}
            </div>
          </div>

          {/* Concise recovery alert only when permission was explicitly revoked */}
          {githubConnection.status === "permission_revoked" && (
            <div className="inline-alert inline-alert--danger" role="alert">
              <ShieldAlert
                className="ui-icon-xs"
                style={{ display: "inline", verticalAlign: "-2px", marginRight: 6 }}
                aria-hidden="true"
              />
              GitHub 읽기 권한이 해제되어 불러오기가 중단되었습니다. 원본 저장소는
              삭제되지 않았으며, 다시 연결하면 이어서 확인할 수 있습니다.
            </div>
          )}

          {/* Progressive Disclosure: OAuth scope, storage policy, and connection ref */}
          <DisclosureAccordion
            title="권한 및 보안 원칙 자세히 보기"
            testId="connection-details-accordion"
            triggerTestId="connection-details-trigger"
          >
            <dl className="meta-list">
              <div>
                <dt>요청 권한 범위</dt>
                <dd className="mono" data-testid="github-oauth-scope">
                  scope=&quot;read:user&quot; 단독 요청 · 저장소/쓰기 스코프 0개
                </dd>
              </div>
              <div>
                <dt>수집 및 보관 정책</dt>
                <dd data-testid="github-od011-policy">
                  {githubConnection.scopeSummary} (선택한 공개 저장소 1곳 Allowlist
                  전용 · 원문 비보관)
                </dd>
              </div>
              {githubConnection.connectionRef && (
                <div>
                  <dt>연결 참조 ID</dt>
                  <dd className="mono">{githubConnection.connectionRef}</dd>
                </div>
              )}
              <div>
                <dt>비공개 전환 보호</dt>
                <dd>
                  저장소가 <code className="mono">Public → Private</code>로 전환되면
                  원본 삭제 오판 없이 <code className="mono">POLICY_REVIEW_REQUIRED</code>
                  상태로 즉시 접근을 차단합니다.
                </dd>
              </div>
            </dl>
          </DisclosureAccordion>
        </CardContent>
      </Card>
    </section>
  );
}
