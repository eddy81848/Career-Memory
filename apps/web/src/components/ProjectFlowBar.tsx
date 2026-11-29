"use client";

import Link from "next/link";
import React from "react";
import { Check, ChevronRight, FolderGit2 } from "lucide-react";

export type GuidedProjectStep = "import" | "events" | "claims" | "result";

export interface ProjectFlowBarProps {
  currentStep: GuidedProjectStep;
  repositoryLabel?: string | null;
  resourceId?: string | null;
  onSelectStep?: (step: GuidedProjectStep) => void;
}

const STEPS: Array<{
  id: GuidedProjectStep;
  num: number;
  label: string;
  baseHref: string;
}> = [
  { id: "import", num: 1, label: "프로젝트 불러오기", baseHref: "/" },
  { id: "events", num: 2, label: "경력 이벤트 선택", baseHref: "/event-review" },
  {
    id: "claims",
    num: 3,
    label: "성과 문장 일괄 생성·선택",
    baseHref: "/claim-review",
  },
  {
    id: "result",
    num: 4,
    label: "최종 결과물 한눈에 보기",
    baseHref: "/claim-review?step=result",
  },
];

function appendResourceParam(href: string, resourceId: string | null | undefined): string {
  if (!resourceId) return href;
  const sep = href.includes("?") ? "&" : "?";
  return `${href}${sep}resource=${encodeURIComponent(resourceId)}`;
}

export function ProjectFlowBar({
  currentStep,
  repositoryLabel,
  resourceId,
  onSelectStep,
}: ProjectFlowBarProps) {
  const currentIdx = STEPS.findIndex((s) => s.id === currentStep);

  return (
    <div
      data-testid="project-flow-bar"
      style={{
        background: "var(--bg-surface)",
        borderBottom: "1px solid var(--border-default)",
        padding: "10px 20px",
      }}
    >
      <div
        style={{
          maxWidth: 1240,
          margin: "0 auto",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <nav
          aria-label="경력 정리 진행 단계"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
          }}
        >
          {STEPS.map((step, idx) => {
            const isCurrent = step.id === currentStep;
            const isDone = idx < currentIdx;
            const href = appendResourceParam(step.baseHref, resourceId);

            const pillStyle: React.CSSProperties = {
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "5px 10px",
              borderRadius: 9999,
              fontSize: "0.8125rem",
              fontWeight: isCurrent ? 700 : 500,
              textDecoration: "none",
              border: isCurrent
                ? "1px solid var(--accent-primary)"
                : "1px solid transparent",
              background: isCurrent
                ? "var(--tone-info-bg)"
                : isDone
                  ? "var(--tone-success-bg)"
                  : "transparent",
              color: isCurrent
                ? "var(--text-primary)"
                : isDone
                  ? "var(--text-primary)"
                  : "var(--text-secondary)",
              cursor: "pointer",
            };

            const badgeStyle: React.CSSProperties = {
              width: 20,
              height: 20,
              borderRadius: "9999px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: "0.72rem",
              fontWeight: 700,
              background: isCurrent
                ? "var(--accent-primary)"
                : isDone
                  ? "var(--tone-success-fill)"
                  : "var(--border-default)",
              color: isCurrent || isDone ? "#ffffff" : "var(--text-secondary)",
              flexShrink: 0,
            };

            const content = (
              <>
                <span style={badgeStyle} aria-hidden="true">
                  {isDone ? <Check size={12} /> : step.num}
                </span>
                <span>{step.label}</span>
              </>
            );

            // Allow in-place switching between Step 3 (claims) and Step 4 (result)
            const handleInPlace =
              onSelectStep &&
              (currentStep === "claims" || currentStep === "result") &&
              (step.id === "claims" || step.id === "result");

            return (
              <React.Fragment key={step.id}>
                {handleInPlace ? (
                  <button
                    type="button"
                    data-testid={`flow-step-${step.id}`}
                    aria-current={isCurrent ? "step" : undefined}
                    style={pillStyle}
                    onClick={() => onSelectStep(step.id)}
                  >
                    {content}
                  </button>
                ) : (
                  <Link
                    href={href}
                    data-testid={`flow-step-${step.id}`}
                    aria-current={isCurrent ? "step" : undefined}
                    style={pillStyle}
                  >
                    {content}
                  </Link>
                )}
                {idx < STEPS.length - 1 && (
                  <ChevronRight
                    size={14}
                    aria-hidden="true"
                    style={{ color: "var(--text-muted)", flexShrink: 0 }}
                  />
                )}
              </React.Fragment>
            );
          })}
        </nav>

        {repositoryLabel && (
          <div
            data-testid="flow-bar-repository"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: "0.78rem",
              color: "var(--text-secondary)",
              padding: "4px 10px",
              borderRadius: 9999,
              background: "var(--bg-subtle)",
              border: "1px solid var(--border-default)",
            }}
          >
            <FolderGit2 size={13} aria-hidden="true" />
            <span className="mono">{repositoryLabel}</span>
          </div>
        )}
      </div>
    </div>
  );
}
