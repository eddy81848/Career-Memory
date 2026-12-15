"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FileSearch,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  X,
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
  readOnly?: boolean;
  onDismissError?: () => void;
  onClose: () => void;
  onExtractFacts: (eventId: string) => Promise<void>;
  onApproveFact: (fact: FactSummaryItem) => Promise<void>;
  onEditFact: (input: {
    fact: FactSummaryItem;
    predicate: string;
    objectText: string;
  }) => Promise<{ ok: boolean; error?: string } | void>;
  onRejectFact: (fact: FactSummaryItem, reason: string) => Promise<void>;
  onReopenFact?: (fact: FactSummaryItem) => Promise<void>;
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
  readOnly = false,
  onDismissError,
  onClose,
  onExtractFacts,
  onApproveFact,
  onEditFact,
  onRejectFact,
  onReopenFact,
  onLoadSupports,
}: FactReviewDrawerProps) {
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editPredicate, setEditPredicate] = useState("");
  const [editObjectText, setEditObjectText] = useState("");
  const [busyAction, setBusyAction] = useState<{
    factId: string;
    kind: "edit" | "reject" | "approve" | "reopen";
  } | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [supportsByFact, setSupportsByFact] = useState<
    Record<string, FactSupportsResponse>
  >({});
  const [supportErrorByFact, setSupportErrorByFact] = useState<
    Record<string, string>
  >({});
  const [loadingSupportIds, setLoadingSupportIds] = useState<
    Record<string, boolean>
  >({});
  const drawerSessionRef = useRef(0);

  // Reset all transient drawer state whenever closed or switched to a different proposal/event
  useEffect(() => {
    drawerSessionRef.current += 1;
    setEditingFactId(null);
    setEditPredicate("");
    setEditObjectText("");
    setBusyAction(null);
    setExtracting(false);
    setSupportsByFact({});
    setSupportErrorByFact({});
    setLoadingSupportIds({});
  }, [open, proposal?.eventId]);

  const startEdit = (f: FactSummaryItem) => {
    setEditingFactId(f.fact_id);
    setEditPredicate(f.predicate);
    setEditObjectText(f.object_text);
  };

  const handleSaveEdit = async (f: FactSummaryItem) => {
    if (!editPredicate.trim() || !editObjectText.trim()) return;
    setBusyAction({ factId: f.fact_id, kind: "edit" });
    try {
      const res = await onEditFact({
        fact: f,
        predicate: editPredicate.trim(),
        objectText: editObjectText.trim(),
      });
      if (!res || res.ok) {
        setSupportsByFact((prev) => {
          const next = { ...prev };
          delete next[f.fact_id];
          return next;
        });
        setEditingFactId(null);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleInspectSupports = async (factId: string) => {
    if (supportsByFact[factId] || loadingSupportIds[factId]) return;
    const sessionId = drawerSessionRef.current;
    setLoadingSupportIds((prev) => ({ ...prev, [factId]: true }));
    setSupportErrorByFact((prev) => {
      const next = { ...prev };
      delete next[factId];
      return next;
    });
    try {
      const res = await onLoadSupports(factId);
      if (drawerSessionRef.current !== sessionId) return;
      if (res.ok && res.supports) {
        setSupportsByFact((prev) => ({ ...prev, [factId]: res.supports! }));
      } else {
        setSupportErrorByFact((prev) => ({
          ...prev,
          [factId]: res.error ?? "원문 스팬 위치를 불러오지 못했습니다.",
        }));
      }
    } catch (err) {
      if (drawerSessionRef.current !== sessionId) return;
      setSupportErrorByFact((prev) => ({
        ...prev,
        [factId]:
          err instanceof Error
            ? err.message
            : "원문 스팬 위치를 불러오지 못했습니다.",
      }));
    } finally {
      if (drawerSessionRef.current === sessionId) {
        setLoadingSupportIds((prev) => {
          const next = { ...prev };
          delete next[factId];
          return next;
        });
      }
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
              {readOnly
                ? "이전 단계 검토 내역을 읽기 전용으로 확인하고 있습니다. 사실을 변경하려면 Step 3부터 다시 검토를 진행해 주세요."
                : "사용자가 수정한 사실은 AI 재생성으로 임의로 덮어쓰지 않습니다. 원문 직접 지지(DIRECT)가 없는 수정 사실은 USER_CONFIRMED로 구분됩니다."}
            </div>
            {proposal && !readOnly ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading || extracting || busyAction !== null}
                onClick={async () => {
                  setExtracting(true);
                  try {
                    await onExtractFacts(proposal.eventId);
                  } finally {
                    setExtracting(false);
                  }
                }}
                data-testid="fact-drawer-reextract-btn"
              >
                {extracting ? (
                  <>
                    <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                    사실 추출 중...
                  </>
                ) : (
                  <>
                    <RefreshCw className="ui-icon-xs" aria-hidden="true" />
                    사실 추출
                  </>
                )}
              </Button>
            ) : null}
          </div>

          {/* Inline dismissible error banner — NEVER unmounts the facts list! */}
          {error ? (
            <div
              className="cm-callout cm-callout--warning"
              role="alert"
              data-testid="fact-drawer-error"
            >
              <AlertTriangle className="ui-icon-sm" aria-hidden="true" />
              <span style={{ flex: 1 }}>{error}</span>
              {onDismissError ? (
                <button
                  type="button"
                  className="cm-banner__close"
                  aria-label="오류 닫기"
                  onClick={onDismissError}
                >
                  <X className="ui-icon-xs" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}

          {loading ? (
            <div className="cm-inline-actions" style={{ padding: "1rem 0" }}>
              <Loader2 className="ui-icon-sm cm-spin" aria-hidden="true" />
              <span>
                {extracting
                  ? "작업 단위 원문에서 핵심 사실(Fact)을 추출하는 중..."
                  : "추출된 사실 목록을 불러오고 있습니다..."}
              </span>
            </div>
          ) : facts.length === 0 ? (
            <div className="cm-callout cm-callout--neutral">
              <ShieldAlert className="ui-icon-sm" aria-hidden="true" />
              <div className="cm-callout__body">
                아직 이 작업 단위에서 추출된 Canonical Fact가 없습니다.
                {!readOnly
                  ? " 상단의 '사실 추출' 또는 'AI 문장 생성'을 실행해 주세요."
                  : ""}
              </div>
            </div>
          ) : (
            <div className="cm-fact-list" data-testid="fact-review-list">
              {facts.map((fact) => {
                const meta =
                  FACT_STATUS_META[fact.status] ?? FACT_STATUS_META.CANDIDATE;
                const isEditing = !readOnly && editingFactId === fact.fact_id;
                const isBusy = busyAction?.factId === fact.fact_id;
                const busyKind = isBusy ? busyAction?.kind : null;
                const supports = supportsByFact[fact.fact_id];
                const supportErr = supportErrorByFact[fact.fact_id];
                const canMutateFact =
                  !readOnly &&
                  fact.status !== "REJECTED" &&
                  fact.status !== "SUPERSEDED";
                const canApproveFact =
                  !readOnly &&
                  (fact.status === "CANDIDATE" || fact.status === "CONFLICTED");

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
                        <label
                          className="cm-field-label"
                          style={{ marginTop: "0.4rem" }}
                        >
                          대상·내용(Object)
                          <textarea
                            className="cm-textarea"
                            rows={2}
                            value={editObjectText}
                            onChange={(e) => setEditObjectText(e.target.value)}
                            data-testid={`fact-edit-object-${fact.fact_id}`}
                          />
                        </label>
                        <div
                          className="cm-inline-actions"
                          style={{ marginTop: "0.5rem" }}
                        >
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => setEditingFactId(null)}
                          >
                            취소
                          </Button>
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            disabled={
                              isBusy ||
                              !editPredicate.trim() ||
                              !editObjectText.trim()
                            }
                            onClick={() => void handleSaveEdit(fact)}
                            data-testid={`fact-save-edit-${fact.fact_id}`}
                          >
                            {busyKind === "edit" ? (
                              <>
                                <Loader2
                                  className="ui-icon-xs ui-spin"
                                  aria-hidden="true"
                                />
                                저장 중...
                              </>
                            ) : (
                              "저장 (새 버전 생성)"
                            )}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <p className="cm-fact-card__text">
                        <strong>{fact.predicate}:</strong> {fact.object_text}
                      </p>
                    )}

                    {supportErr ? (
                      <div className="cm-callout cm-callout--warning">
                        <AlertTriangle className="ui-icon-xs" aria-hidden="true" />
                        <span>{supportErr}</span>
                      </div>
                    ) : null}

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
                        disabled={Boolean(loadingSupportIds[fact.fact_id])}
                        onClick={() => void handleInspectSupports(fact.fact_id)}
                      >
                        {loadingSupportIds[fact.fact_id] ? (
                          <Loader2
                            className="ui-icon-xs ui-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <FileSearch className="ui-icon-xs" aria-hidden="true" />
                        )}
                        {loadingSupportIds[fact.fact_id]
                          ? "불러오는 중..."
                          : supports
                            ? "근거 위치 표시됨"
                            : "원문 스팬 위치 보기"}
                      </Button>

                      <div className="cm-inline-actions">
                        {!readOnly && fact.status === "REJECTED" && onReopenFact ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isBusy}
                            onClick={async () => {
                              setBusyAction({
                                factId: fact.fact_id,
                                kind: "reopen",
                              });
                              try {
                                await onReopenFact(fact);
                              } finally {
                                setBusyAction(null);
                              }
                            }}
                            data-testid={`fact-reopen-btn-${fact.fact_id}`}
                          >
                            {busyKind === "reopen" ? (
                              <>
                                <Loader2
                                  className="ui-icon-xs ui-spin"
                                  aria-hidden="true"
                                />
                                복원 중...
                              </>
                            ) : (
                              <>
                                <RotateCcw className="ui-icon-xs" aria-hidden="true" />
                                거절 복원
                              </>
                            )}
                          </Button>
                        ) : null}
                        {canMutateFact ? (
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
                                setBusyAction({
                                  factId: fact.fact_id,
                                  kind: "reject",
                                });
                                try {
                                  await onRejectFact(
                                    fact,
                                    "USER_REJECTED_IN_FACT_REVIEW"
                                  );
                                } finally {
                                  setBusyAction(null);
                                }
                              }}
                              data-testid={`fact-reject-btn-${fact.fact_id}`}
                            >
                              {busyKind === "reject" ? (
                                <>
                                  <Loader2
                                    className="ui-icon-xs ui-spin"
                                    aria-hidden="true"
                                  />
                                  거절 중...
                                </>
                              ) : (
                                <>
                                  <XCircle className="ui-icon-xs" aria-hidden="true" />
                                  거절
                                </>
                              )}
                            </Button>
                            {canApproveFact ? (
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                disabled={isBusy}
                                onClick={async () => {
                                  setBusyAction({
                                    factId: fact.fact_id,
                                    kind: "approve",
                                  });
                                  try {
                                    await onApproveFact(fact);
                                  } finally {
                                    setBusyAction(null);
                                  }
                                }}
                                data-testid={`fact-approve-btn-${fact.fact_id}`}
                              >
                                {busyKind === "approve" ? (
                                  <>
                                    <Loader2
                                      className="ui-icon-xs ui-spin"
                                      aria-hidden="true"
                                    />
                                    확인 중...
                                  </>
                                ) : (
                                  <>
                                    <Check className="ui-icon-xs" aria-hidden="true" />
                                    확인
                                  </>
                                )}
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
            <Button
              type="button"
              variant="outline"
              data-testid="fact-drawer-close-btn"
            >
              닫기
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
