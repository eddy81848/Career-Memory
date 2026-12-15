"use client";

import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { Button, Card, CardContent } from "@/components/ui";
import { BrandMark } from "@/components/ui/brand-mark";
import type {
  AuthStatus,
  PipelineRuntimeMode,
  WorkspaceBannerNotice,
} from "../types";

export interface AuthGateViewProps {
  mode: PipelineRuntimeMode;
  routePath: string;
  authStatus: AuthStatus;
  authError: string | null;
  notice?: WorkspaceBannerNotice | null;
  busy: boolean;
  onDemoSignIn: () => void;
  onRetrySessionCheck: () => void;
}

/**
 * Centered unauthenticated entry view (no empty pipeline rail before login).
 * Preserves `hosted-auth-gate` and `hosted-login-link` contracts for Hosted E2E.
 */
function sanitizeReturnPath(path: string | undefined): string {
  if (!path || !path.startsWith("/") || path.startsWith("//")) return "/";
  if (path.startsWith("/auth") || path.startsWith("/bff")) return "/";
  return path;
}

export function AuthGateView({
  mode,
  routePath,
  authStatus,
  authError,
  notice = null,
  busy,
  onDemoSignIn,
  onRetrySessionCheck,
}: AuthGateViewProps) {
  const safePath = sanitizeReturnPath(routePath);
  const loginHref = `/auth/login?next=${encodeURIComponent(safePath)}`;

  if (authStatus === "auth_unavailable_503") {
    return (
      <main className="cm-auth-center" data-testid="step-1-auth-503">
        <Card className="cm-auth-card">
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
                <RefreshCw
                  className={`ui-icon-xs ${busy ? "ui-spin" : ""}`}
                  aria-hidden="true"
                />
                {busy ? "확인 중..." : "세션 다시 확인"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <main
      className="cm-auth-center"
      data-testid={mode === "hosted" ? "hosted-auth-gate" : "auth-gate-view"}
    >
      <div className="cm-auth-hero">
        <div className="cm-auth-hero__brand">
          <BrandMark size={28} />
          <span>Career Memory</span>
        </div>
        <h1 className="cm-auth-hero__title">
          GitHub 공개 활동에서 근거 있는 경력 서술을 완성하세요
        </h1>
        <p className="cm-auth-hero__sub">
          레포지토리 수집 → 작업 단위 정리(병합·분할) → 사실·AI 제안 검토 →
          이력서·포트폴리오 내보내기까지 4단계로 정리합니다.
        </p>

        {notice ? (
          <div
            className={`cm-banner cm-banner--${notice.tone}`}
            role="status"
            data-testid="auth-gate-notice"
            style={{ width: "100%", marginBottom: "14px" }}
          >
            <div className="cm-banner__left">
              <CheckCircle2 className="ui-icon-sm" aria-hidden="true" />
              <span>{notice.message}</span>
            </div>
          </div>
        ) : null}

        <Card className="cm-auth-card">
          <CardContent>
            <div className="cm-auth-steps-preview">
              <div className="cm-auth-step-chip">
                <span className="mono">01</span>
                <span>레포지토리 수집</span>
              </div>
              <div className="cm-auth-step-chip">
                <span className="mono">02</span>
                <span>작업 단위 정리 · 병합 · 분할</span>
              </div>
              <div className="cm-auth-step-chip">
                <span className="mono">03</span>
                <span>사실 · AI 제안 검토</span>
              </div>
              <div className="cm-auth-step-chip">
                <span className="mono">04</span>
                <span>최종 결과물 편집 · 내보내기</span>
              </div>
            </div>

            {authError ? (
              <div
                className="cm-error-callout"
                role="alert"
                style={{ marginBottom: 14 }}
                data-testid="auth-gate-error-callout"
              >
                <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                <div className="cm-error-callout__body">
                  <p className="cm-error-callout__title">세션 확인 오류</p>
                  <p className="cm-error-callout__msg">{authError}</p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onRetrySessionCheck}
                  disabled={busy}
                >
                  <RefreshCw
                    className={`ui-icon-xs ${busy ? "ui-spin" : ""}`}
                    aria-hidden="true"
                  />
                  {busy ? "확인 중..." : "다시 확인"}
                </Button>
              </div>
            ) : null}

            <div className="cm-auth-action-row">
              {mode === "hosted" ? (
                <a
                  href={loginHref}
                  className="ui-btn ui-btn--primary ui-btn--md cm-auth-submit"
                  data-testid="hosted-login-link"
                >
                  <GitBranch className="ui-icon-sm" aria-hidden="true" />
                  GitHub 계정으로 로그인 및 시작
                </a>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  className="cm-auth-submit"
                  disabled={busy}
                  onClick={onDemoSignIn}
                  data-testid="demo-github-signin-btn"
                >
                  {busy ? (
                    <>
                      <Loader2 className="ui-icon-sm ui-spin" aria-hidden="true" />
                      GitHub 계정 인증 중...
                    </>
                  ) : (
                    <>
                      <GitBranch className="ui-icon-sm" aria-hidden="true" />
                      GitHub 계정으로 로그인 및 시작
                    </>
                  )}
                </Button>
              )}
            </div>

            <ul className="cm-auth-trust-list">
              <li>
                <Lock className="ui-icon-xs" aria-hidden="true" />
                <span>공개(Public) 저장소 메타데이터만 조회하며 코드 원문은 저장하지 않습니다.</span>
              </li>
              <li>
                <KeyRound className="ui-icon-xs" aria-hidden="true" />
                <span>LLM API 키는 로그인 후 상단 프로필 메뉴에서 언제든 안전하게 연결·변경할 수 있습니다.</span>
              </li>
              <li>
                <ShieldCheck className="ui-icon-xs" aria-hidden="true" />
                <span>토큰과 API 키는 브라우저 LocalStorage에 저장되지 않고 암호화 HttpOnly 쿠키로 보호됩니다.</span>
              </li>
            </ul>
          </CardContent>
        </Card>

        <div className="cm-auth-footnotes">
          <span>
            <CheckCircle2 className="ui-icon-xs" aria-hidden="true" />
            원문 근거 검증 (Zero-Raw 방안 C)
          </span>
          <span>
            <Sparkles className="ui-icon-xs" aria-hidden="true" />
            과장 방지 Atom 검증 가드
          </span>
        </div>
      </div>
    </main>
  );
}
