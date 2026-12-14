"use client";

import React, { useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FileSearch,
  Loader2,
  Pencil,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import {
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui";
import type {
  FactStatus,
  FactSummaryItem,
  FactSupportsResponse,
} from "@/domain/claim-review-models";
import type { ProposalItem } from "../types";

export interface FactReviewDrawerProps {
  open: boolean;
  proposal: ProposalItem | null;
  facts: FactSummaryItem[];
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onExtractFacts: (eventId: string) => Promise<void>;
  onApproveFact: (fact: FactSummaryItem) => Promise<void>;
  onEditFact: (input: {
    fact: FactSummaryItem;
    predicate: string;
    objectText: string;
  }) => Promise<void>;
  onRejectFact: (fact: FactSummaryItem, reason: string) => Promise<void>;
  onLoadSupports: (
    factId: string
  ) => Promise<{ ok: boolean; supports?: FactSupportsResponse; error?: string }>;
}

const FACT_STATUS_META: Record<
  FactStatus,
  { label: string; tone: "success" | "info" | "warning" | "danger" | "neutral" }
> = {
  SUPPORTED: { label: "원문 지지 (SUPPORTED)", tone: "success" },
  USER_CONFIRMED: { label: "사용자 확인 (USER_CONFIRMED)", tone: "info" },
  CANDIDATE: { label: "후보 (CANDIDATE)", tone: "neutral" },
  CONFLICTED: { label: "충돌 확인 필요 (CONFLICTED)", tone: "danger" },
  STALE: { label: "재검증 필요 (STALE)", tone: "warning" },
  REJECTED: { label: "거절됨 (REJECTED)", tone: "neutral" },
  SUPERSEDED: { label: "이전 버전", tone: "neutral" },
};

export function FactReviewDrawer({
  open,
  proposal,
  facts,
  loading,
  error,
  onClose,
  onExtractFacts,
  onApproveFact,
  onEditFact,
  onRejectFact,
  onLoadSupports,
}: FactReviewDrawerProps) {
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editPredicate, setEditPredicate] = useState("");
  const [editObjectText, setEditObjectText] = useState("");
  const [busyFactId, setBusyFactId] = useState<string | null>(null);
  const [supportsByFact, setSupportsByFact] = useState<
    Record<string, FactSupportsResponse>
  >({});
  const [loadingSupportId, setLoadingSupportId] = useState<string | null>(null);

  const startEdit = (f: FactSummaryItem) => {
    setEditingFactId(f.fact_id);
    setEditPredicate(f.predicate);
    setEditObjectText(f.object_text);
  };

  const handleSaveEdit = async (f: FactSummaryItem) => {
    if (!editPredicate.trim() || !editObjectText.trim()) return;
    setBusyFactId(f.fact_id);
    await onEditFact({
      fact: f,
      predicate: editPredicate.trim(),
      objectText: editObjectText.trim(),
    });
    setBusyFactId(null);
    setEditingFactId(null);
  };

  const handleInspectSupports = async (factId: string) => {
    if (supportsByFact[factId]) return;
    setLoadingSupportId(factId);
    const res = await onLoadSupports(factId);
    setLoadingSupportId(null);
    if (res.ok && res.supports) {
      setSupportsByFact((prev) => ({ ...prev, [factId]: res.supports! }));
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="cm-evidence-dialog"
        data-testid="fact-review-drawer"
      >
        <DialogHeader>
          <DialogTitle>
            <FileSearch className="ui-icon-sm" aria-hidden="true" />
            추출된 핵심 사실(Canonical Fact) 검토
          </DialogTitle>
          <DialogDescription>
            {proposal ? (
              <>
                <strong>{proposal.title}</strong>에서 추출·검증된 사실 단위입니다.
                성과 문장(Claim)은 여기서 확인된 <code>SUPPORTED</code> /{" "}
                <code>USER_CONFIRMED</code> 사실만 근거로 사용합니다.
              </>
            ) : (
              "작업 단위에서 추출된 사실을 확인·편집·승인합니다."
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="cm-modal-stack">
          <div className="cm-callout cm-callout--info">
            <CheckCircle2 className="ui-icon-sm" aria-hidden="true" />
            <div className="cm-callout__body">
              사용자가 수정한 사실은 AI 재생성으로 임의로 덮어쓰지 않습니다. 원문
              직접 지지(DIRECT)가 없는 수정 사실은 <code>USER_CONFIRMED</code>로
              구분됩니다.
            </div>
            {proposal ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => void onExtractFacts(proposal.eventId)}
                data-testid="fact-drawer-reextract-btn"
              >
                <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                사실 추출
              </Button>
            ) : null}
          </div>

          {loading ? (
            <div className="cm-inline-actions" style={{ padding: "1rem 0" }}>
              <Loader2 className="ui-icon-sm cm-spin" aria-hidden="true" />
              <span>추출된 사실 목록을 불러오고 있습니다...</span>
            </div>
          ) : error ? (
            <div className="cm-callout cm-callout--warning">
              <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : facts.length === 0 ? (
            <div className="cm-callout cm-callout--neutral">
              <ShieldAlert className="ui-icon-sm" aria-hidden="true" />
              <div className="cm-callout__body">
                아직 이 작업 단위에서 추출된 Canonical Fact가 없습니다. 상단의
                &apos;사실 추출&apos; 또는 &apos;AI 문장 생성&apos;을 실행해 주세요.
              </div>
            </div>
          ) : (
            <div className="cm-fact-list" data-testid="fact-review-list">
              {facts.map((fact) => {
                const meta =
                  FACT_STATUS_META[fact.status] ?? FACT_STATUS_META.CANDIDATE;
                const isEditing = editingFactId === fact.fact_id;
                const isBusy = busyFactId === fact.fact_id;
                const supports = supportsByFact[fact.fact_id];

                return (
                  <div
                    key={fact.fact_id}
                    className="cm-fact-card"
                    data-testid={`fact-card-${fact.fact_id}`}
                    data-fact-status={fact.status}
                  >
                    <div className="cm-fact-card__top">
                      <div className="cm-proposal-card__badges">
                        <Badge tone="neutral" className="mono">
                          {fact.fact_type}
                        </Badge>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        <span className="cm-muted mono">v{fact.version}</span>
                      </div>
                      <span className="cm-muted mono">
                        DIRECT {fact.direct_support_count} · CONTEXT{" "}
                        {fact.context_support_count}
                        {fact.contradicts_support_count > 0
                          ? ` · CONTRADICTS ${fact.contradicts_support_count}`
                          : ""}
                      </span>
                    </div>

                    {isEditing ? (
                      <div className="cm-inline-editor">
                        <label className="cm-field-label">
                          서술(Predicate)
                          <input
                            type="text"
                            className="cm-input"
                            value={editPredicate}
                            onChange={(e) => setEditPredicate(e.target.value)}
                            data-testid={`fact-edit-predicate-${fact.fact_id}`}
                          />
                        </label>
                        <label className="cm-field-label" style={{ marginTop: "0.4rem" }}>
                          대상·내용(Object)
                          <textarea
                            className="cm-textarea"
                            rows={2}
                            value={editObjectText}
                            onChange={(e) => setEditObjectText(e.target.value)}
                            data-testid={`fact-edit-object-${fact.fact_id}`}
                          />
                        </label>
                        <div className="cm-inline-actions" style={{ marginTop: "0.5rem" }}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditingFactId(null)}
                          >
                            취소
                          </Button>
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleSaveEdit(fact)}
                            data-testid={`fact-save-edit-${fact.fact_id}`}
                          >
                            저장 (새 버전 생성)
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <p className="cm-fact-card__text">
                        <strong>{fact.predicate}:</strong> {fact.object_text}
                      </p>
                    )}

                    {supports ? (
                      <div className="cm-fact-supports-box">
                        {supports.items.length === 0 ? (
                          <span className="cm-muted">
                            연결된 원문 스팬(FactSupport) 없음 (메타데이터 기반)
                          </span>
                        ) : (
                          supports.items.map((s) => (
                            <div
                              key={s.support_id}
                              className="cm-fact-support-row mono"
                            >
                              <Badge
                                tone={
                                  s.support_type === "DIRECT"
                                    ? "success"
                                    : s.support_type === "CONTRADICTS"
                                      ? "danger"
                                      : "neutral"
                                }
                              >
                                {s.support_type}
                              </Badge>
                              <span>
                                {s.locator?.file_path || s.unit_type}
                                {s.locator?.start_line
                                  ? ` L${s.locator.start_line}–L${s.locator.end_line ?? s.locator.start_line}`
                                  : ""}
                              </span>
                              <span className="cm-muted">
                                {(s.revision_content_hash ?? "").slice(0, 18)}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    ) : null}

                    <div className="cm-fact-card__actions">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={loadingSupportId === fact.fact_id}
                        onClick={() => void handleInspectSupports(fact.fact_id)}
                      >
                        <FileSearch className="ui-icon-xs" aria-hidden="true" />
                        {supports ? "근거 위치 표시됨" : "원문 스팬 위치 보기"}
                      </Button>

                      <div className="cm-inline-actions">
                        {fact.status !== "REJECTED" ? (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => startEdit(fact)}
                              data-testid={`fact-edit-btn-${fact.fact_id}`}
                            >
                              <Pencil className="ui-icon-xs" aria-hidden="true" />
                              수정
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={isBusy}
                              onClick={async () => {
                                setBusyFactId(fact.fact_id);
                                await onRejectFact(
                                  fact,
                                  "USER_REJECTED_IN_FACT_REVIEW"
                                );
                                setBusyFactId(null);
                              }}
                              data-testid={`fact-reject-btn-${fact.fact_id}`}
                            >
                              <XCircle className="ui-icon-xs" aria-hidden="true" />
                              거절
                            </Button>
                            {fact.status !== "SUPPORTED" &&
                            fact.status !== "USER_CONFIRMED" ? (
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                disabled={isBusy}
                                onClick={async () => {
                                  setBusyFactId(fact.fact_id);
                                  await onApproveFact(fact);
                                  setBusyFactId(null);
                                }}
                                data-testid={`fact-approve-btn-${fact.fact_id}`}
                              >
                                <Check className="ui-icon-xs" aria-hidden="true" />
                                확인
                              </Button>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" data-testid="fact-drawer-close-btn">
              닫기
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
