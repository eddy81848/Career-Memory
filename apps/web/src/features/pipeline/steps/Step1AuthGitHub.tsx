"use client";

import React from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import type {
  AuthAccount,
  AuthStatus,
  GitHubConnectionState,
  PipelineRuntimeMode,
} from "../types";

export interface Step1AuthGitHubProps {
  mode: PipelineRuntimeMode;
  routePath: string;
  authStatus: AuthStatus;
  authError: string | null;
  account: AuthAccount | null;
  github: GitHubConnectionState;
  busy: boolean;
  onDemoSignIn: () => void;
  onRetrySessionCheck: () => void;
  onContinueNext: () => void;
}

export function Step1AuthGitHub({
  mode,
  routePath,
  authStatus,
  authError,
  account,
  github,
  busy,
  onDemoSignIn,
  onRetrySessionCheck,
  onContinueNext,
}: Step1AuthGitHubProps) {
  const loginHref = `/auth/login?next=${encodeURIComponent(routePath || "/")}`;
  const isAuthenticated =
    authStatus === "authenticated" && Boolean(account);

  // N-09: 503 AUTH_VERIFICATION_UNAVAILABLE preserves session & forbids auto-POST
  if (authStatus === "auth_unavailable_503") {
    return (
      <section className="cm-step-canvas" data-testid="step-1-auth-503">
        <Card>
          <CardContent>
            <div className="cm-error-callout">
              <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
              <div className="cm-error-callout__body">
                <p className="cm-error-callout__title">
                  AUTH_VERIFICATION_UNAVAILABLE (HTTP 503)
                </p>
                <p className="cm-error-callout__msg">
                  {authError ??
                    "인증 확인 서버가 일시적으로 응답하지 않습니다. 기존 로그인 세션은 그대로 유지되며 자동 재전송을 수행하지 않습니다."}
                </p>
              </div>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={onRetrySessionCheck}
                disabled={busy}
              >
                <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                세션 다시 확인
              </Button>
            </div>
          </CardContent>
        </Card>
      </section>
    );
  }

  return (
    <section
      className="cm-step-canvas"
      data-testid={mode === "hosted" && !isAuthenticated ? "hosted-auth-gate" : "step-1-auth"}
    >
      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">STEP 1 OF 5 · AUTH &amp; GITHUB</p>
          <h1 className="cm-step-title">로그인 및 GitHub 공개 저장소 연동</h1>
          <p className="cm-step-desc">
            서비스 로그인, GitHub 공개 활동 읽기 권한, LLM API 키는 서로
            독립적으로 관리됩니다. 코드 원문은 데이터베이스에 영구 저장하지
            않습니다.
          </p>
        </div>
      </div>

      {/* 3-Axis Separation Security Strip (N-01) */}
      <div className="cm-axis-grid">
        <div className="cm-axis-card">
          <div className="cm-axis-card__head">
            <ShieldCheck className="ui-icon-sm" aria-hidden="true" />
            <span>1. 서비스 인증</span>
            <Badge tone={isAuthenticated ? "success" : "neutral"}>
              {isAuthenticated ? "인증됨" : "로그인 필요"}
            </Badge>
          </div>
          <p className="cm-axis-card__desc">
            {isAuthenticated && account
              ? `${account.displayName} (${account.email})`
              : "PKCE OAuth + 암호화 HttpOnly 쿠키 기반 세션"}
          </p>
        </div>

        <div className="cm-axis-card">
          <div className="cm-axis-card__head">
            <GitBranch className="ui-icon-sm" aria-hidden="true" />
            <span>2. GitHub 공개 읽기</span>
            <Badge tone={github.status === "connected" ? "success" : "neutral"}>
              {github.status === "connected" ? "연결됨" : "대기"}
            </Badge>
          </div>
          <p className="cm-axis-card__desc">
            {github.status === "connected" && github.accountHandle
              ? `${github.accountHandle} · Public 저장소 메타데이터 전용`
              : "공개(Public) 저장소의 PR·커밋 메타데이터만 읽기 전용 조회"}
          </p>
        </div>

        <div className="cm-axis-card">
          <div className="cm-axis-card__head">
            <KeyRound className="ui-icon-sm" aria-hidden="true" />
            <span>3. LLM API 키</span>
            <Badge tone="neutral">Step 2 설정</Badge>
          </div>
          <p className="cm-axis-card__desc">
            다음 단계에서 원하는 공급자의 API 키를 암호화 쿠키로 안전하게 연결
          </p>
        </div>
      </div>

      <Card>
        <CardContent>
          {isAuthenticated && account ? (
            <div className="cm-connected-box" data-testid="step-1-connected-box">
              <div className="cm-connected-box__left">
                <CheckCircle2
                  className="ui-icon-sm cm-text-success"
                  aria-hidden="true"
                />
                <div>
                  <h2 className="cm-connected-box__title">
                    {account.displayName} 계정 및 GitHub({github.accountHandle})
                    연동 완료
                  </h2>
                  <p className="cm-connected-box__sub">
                    워크스페이스: <strong className="mono">{account.workspaceName}</strong>{" "}
                    · {github.scopeSummary}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="primary"
                onClick={onContinueNext}
                data-testid="step-1-continue-btn"
              >
                Step 2 · LLM API 연동으로 계속
                <ArrowRight className="ui-icon-xs" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <div className="cm-auth-cta-panel">
              <div className="cm-auth-cta-panel__info">
                <h2 className="cm-auth-cta-panel__title">
                  GitHub 계정으로 시작하기
                </h2>
                <p className="cm-auth-cta-panel__desc">
                  한 번의 GitHub OAuth 로그인으로 Career Memory 워크스페이스
                  인증과 공개 저장소 읽기 권한을 함께 연결합니다.
                </p>
                <ul className="cm-checklist-compact">
                  <li>
                    <Lock className="ui-icon-xs" aria-hidden="true" />
                    비공개(Private) 저장소와 소스코드 원문은 절대 저장하지
                    않습니다.
                  </li>
                  <li>
                    <ShieldCheck className="ui-icon-xs" aria-hidden="true" />
                    액세스 토큰은 브라우저 LocalStorage에 저장되지 않습니다.
                  </li>
                </ul>
              </div>

              <div className="cm-auth-cta-panel__actions">
                {mode === "hosted" ? (
                  <a
                    href={loginHref}
                    className="ui-btn ui-btn--primary ui-btn--md"
                    data-testid="hosted-login-link"
                  >
                    <GitBranch className="ui-icon-sm" aria-hidden="true" />
                    GitHub 계정으로 로그인 및 연동
                  </a>
                ) : (
                  <Button
                    type="button"
                    variant="primary"
                    disabled={busy}
                    onClick={onDemoSignIn}
                    data-testid="demo-github-signin-btn"
                  >
                    <GitBranch className="ui-icon-sm" aria-hidden="true" />
                    {busy
                      ? "GitHub 계정 인증 중..."
                      : "GitHub 계정으로 로그인 및 연동"}
                  </Button>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
