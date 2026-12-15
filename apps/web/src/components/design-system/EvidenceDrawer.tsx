"use client";

import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileCode2,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Skeleton,
} from "@/components/ui";
import { sanitizeGithubActivityUrl } from "@/domain/event-review-presenter";
import type {
  EphemeralEvidenceView,
  ProposalItem,
} from "@/features/pipeline/types";

export interface EvidenceDrawerProps {
  open: boolean;
  proposal: ProposalItem | null;
  evidence: EphemeralEvidenceView | null;
  loading: boolean;
  onClose: () => void;
  onRetryFetch?: () => void;
}

const RESOLUTION_LABELS: Record<
  EphemeralEvidenceView["resolutionStatus"],
  { label: string; tone: "success" | "warning" | "danger" | "neutral" }
> = {
  MATCHED: { label: "해시 일치 (MATCHED)", tone: "success" },
  REVISION_MISMATCH: {
    label: "원문 변경 감지 (REVISION_MISMATCH)",
    tone: "warning",
  },
  INVALID_LOCATOR: {
    label: "위치 불일치 (INVALID_LOCATOR)",
    tone: "danger",
  },
  DELETED: {
    label: "원문 삭제됨 (DELETED)",
    tone: "danger",
  },
  UNAVAILABLE: { label: "일시 조회 불가 (UNAVAILABLE)", tone: "warning" },
  POLICY_BLOCKED: { label: "정책 차단 (POLICY_BLOCKED)", tone: "danger" },
  LIMIT: { label: "조회 한도 초과 (LIMIT)", tone: "warning" },
};

export function EvidenceDrawer({
  open,
  proposal,
  evidence,
  loading,
  onClose,
  onRetryFetch,
}: EvidenceDrawerProps) {
  const statusInfo = evidence
    ? RESOLUTION_LABELS[evidence.resolutionStatus]
    : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <DialogContent
        className="cm-evidence-drawer"
        data-testid="evidence-drawer"
      >
        <DialogHeader>
          <div className="cm-evidence-drawer__badges">
            <Badge tone="info">
              <ShieldCheck className="ui-icon-xs" aria-hidden="true" />
              방안 C · Zero-Raw 일시 조회
            </Badge>
            {statusInfo ? (
              <Badge tone={statusInfo.tone} data-testid="evidence-resolution-badge">
                {statusInfo.label}
              </Badge>
            ) : null}
          </div>
          <DialogTitle>
            {proposal?.title ?? evidence?.proposalTitle ?? "원문 근거 상세 확인"}
          </DialogTitle>
          <DialogDescription>
            원문 스니펫은 검토 시점에만 실시간으로 조회되며 DB나 브라우저
            저장소에 영구 저장되지 않습니다.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="cm-evidence-drawer__loading">
            <Skeleton width="60%" height="16px" />
            <Skeleton width="100%" height="96px" />
            <Skeleton width="80%" height="14px" />
          </div>
        ) : evidence ? (
          <div className="cm-evidence-drawer__body">
            <div className="cm-evidence-meta-grid">
              <div>
                <span className="cm-evidence-meta__label">Anchor / 파일</span>
                <p className="cm-evidence-meta__val mono">
                  {evidence.filePath ?? proposal?.anchorRef ?? "PR 본문 / 커밋 요약"}
                </p>
              </div>
              <div>
                <span className="cm-evidence-meta__label">위치 (Locator)</span>
                <p className="cm-evidence-meta__val mono">
                  {evidence.lineRange ?? evidence.hunkHeader ?? "메타데이터 스팬"}
                </p>
              </div>
              <div>
                <span className="cm-evidence-meta__label">리비전 SHA</span>
                <p className="cm-evidence-meta__val mono">
                  {evidence.revisionHash
                    ? evidence.revisionHash.slice(0, 16)
                    : "관측 해시 없음"}
                </p>
              </div>
              <div>
                <span className="cm-evidence-meta__label">관측 / 확인 시각</span>
                <p className="cm-evidence-meta__val mono">
                  {evidence.observedAt
                    ? `${new Date(evidence.observedAt).toLocaleDateString("ko-KR")} → `
                    : ""}
                  {new Date(evidence.checkedAt).toLocaleTimeString("ko-KR")}
                </p>
              </div>
            </div>

            {evidence.resolutionStatus === "MATCHED" &&
            evidence.excerptLines.length > 0 ? (
              <div className="cm-evidence-code">
                <div className="cm-evidence-code__head">
                  <FileCode2 className="ui-icon-xs" aria-hidden="true" />
                  <span className="mono">
                    {evidence.filePath ?? "GitHub Diff / PR Evidence"}
                  </span>
                </div>
                <pre className="cm-evidence-code__pre mono">
                  {evidence.excerptLines.join("\n")}
                </pre>
              </div>
            ) : (
              <div className="cm-evidence-notice">
                {evidence.resolutionStatus === "POLICY_BLOCKED" ? (
                  <ShieldOff className="ui-icon-sm" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
                )}
                <div>
                  <p className="cm-evidence-notice__text">{evidence.notice}</p>
                  {evidence.retryable && onRetryFetch ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={onRetryFetch}
                    >
                      <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                      다시 조회
                    </Button>
                  ) : null}
                </div>
              </div>
            )}

            {evidence.linkedFacts && evidence.linkedFacts.length > 0 ? (
              <div
                className="cm-evidence-atoms"
                data-testid="evidence-linked-facts"
              >
                <h4 className="cm-evidence-atoms__title">
                  4계층 근거 체인: 연결된 핵심 사실(Canonical Fact)
                </h4>
                <ul className="cm-evidence-atoms__list">
                  {evidence.linkedFacts.map((fact) => (
                    <li key={fact.factId} className="cm-evidence-atom-row">
                      <span className="cm-evidence-atom-row__left">
                        <span className="mono cm-evidence-atom-type">
                          {fact.factType}
                        </span>
                        <span>
                          <strong>{fact.predicate}</strong> · {fact.objectText}
                        </span>
                      </span>
                      <Badge
                        tone={
                          fact.status === "SUPPORTED"
                            ? "success"
                            : fact.status === "USER_CONFIRMED"
                              ? "info"
                              : fact.status === "CONFLICTED"
                                ? "danger"
                                : "neutral"
                        }
                      >
                        {fact.status}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {proposal && proposal.atoms.length > 0 ? (
              <div className="cm-evidence-atoms">
                <h4 className="cm-evidence-atoms__title">
                  성과 문장 원자(Atom) 근거 검증 내역
                </h4>
                <ul className="cm-evidence-atoms__list">
                  {proposal.atoms.map((atom) => (
                    <li key={atom.atomId} className="cm-evidence-atom-row">
                      <span className="cm-evidence-atom-row__left">
                        {atom.status === "SUPPORTED" ? (
                          <CheckCircle2
                            className="ui-icon-xs cm-text-success"
                            aria-hidden="true"
                          />
                        ) : (
                          <AlertTriangle
                            className="ui-icon-xs cm-text-warning"
                            aria-hidden="true"
                          />
                        )}
                        <span className="mono cm-evidence-atom-type">
                          {atom.atomType}
                        </span>
                        <span>{atom.text}</span>
                      </span>
                      <Badge
                        tone={
                          atom.status === "SUPPORTED"
                            ? "success"
                            : atom.status === "USER_CONFIRMED"
                              ? "info"
                              : "danger"
                        }
                      >
                        {atom.status}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        <DialogFooter>
          {sanitizeGithubActivityUrl(evidence?.sourceUrl) ? (
            <a
              href={sanitizeGithubActivityUrl(evidence?.sourceUrl)!}
              target="_blank"
              rel="noreferrer"
              className="ui-btn ui-btn--outline ui-btn--sm"
            >
              <ExternalLink className="ui-icon-xs" aria-hidden="true" />
              GitHub에서 원문 보기
            </a>
          ) : null}
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={onClose}
            data-testid="evidence-close-btn"
          >
            닫기
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
