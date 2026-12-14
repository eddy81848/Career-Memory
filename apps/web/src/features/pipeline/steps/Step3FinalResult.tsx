"use client";

import React, { useMemo, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileCode,
  FileText,
  FolderKanban,
  Lock,
  Pencil,
  Plus,
  ShieldCheck,
  Undo2,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import {
  computeExportPolicyForProposals,
  renderCareerMemoryJson,
  renderCareerMemoryMarkdown,
} from "../engine";
import type {
  ExportFileFormat,
  FinalViewFormat,
  PipelineProject,
  ProposalItem,
} from "../types";

export interface Step3FinalResultProps {
  project: PipelineProject;
  busy: boolean;
  onEditProposal: (proposalId: string, nextText: string) => void;
  onUndoProposalEdit: (proposalId: string) => void;
  onUpdateDocument: (patch: {
    finalHeadline?: string;
    finalSummary?: string;
    finalFormat?: FinalViewFormat;
    showCitations?: boolean;
  }) => void;
  onExportFile: (format: ExportFileFormat) => Promise<void>;
  onOpenProjectHub: () => void;
  onCreateNewProject: () => void;
}

export function Step3FinalResult({
  project,
  busy,
  onEditProposal,
  onUndoProposalEdit,
  onUpdateDocument,
  onExportFile,
  onOpenProjectHub,
  onCreateNewProject,
}: Step3FinalResultProps) {
  const [editingHeader, setEditingHeader] = useState(false);
  const [headlineDraft, setHeadlineDraft] = useState(project.finalHeadline);
  const [summaryDraft, setSummaryDraft] = useState(project.finalSummary);

  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [itemTextDraft, setItemTextDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const [exportingFormat, setExportingFormat] =
    useState<ExportFileFormat | null>(null);

  const confirmedProposals = useMemo(
    () => project.proposals.filter((p) => p.status === "confirmed"),
    [project.proposals]
  );

  const exportPolicy = useMemo(
    () => computeExportPolicyForProposals(project.proposals),
    [project.proposals]
  );

  const markdownOutput = useMemo(
    () => renderCareerMemoryMarkdown(project),
    [project]
  );

  const jsonOutput = useMemo(
    () => renderCareerMemoryJson(project),
    [project]
  );

  const handleCopy = async () => {
    const textToCopy =
      project.finalFormat === "json" ? jsonOutput : markdownOutput;
    try {
      await navigator.clipboard.writeText(textToCopy);
    } catch {
      // Fallback in non-secure test contexts
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadExport = async (format: ExportFileFormat) => {
    setExportingFormat(format);
    await onExportFile(format);
    setExportingFormat(null);
  };

  const startItemEdit = (item: ProposalItem) => {
    setEditingItemId(item.id);
    setItemTextDraft(item.claimText);
  };

  const saveItemEdit = (proposalId: string) => {
    if (!itemTextDraft.trim()) return;
    onEditProposal(proposalId, itemTextDraft.trim());
    setEditingItemId(null);
    setItemTextDraft("");
  };

  return (
    <section className="cm-step-canvas" data-testid="step-3-final-result">
      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">STEP 4 OF 4 · FINAL CAREER MEMORY</p>
          <h1 className="cm-step-title">최종 결과물 확인 · 문구 편집 및 내보내기</h1>
          <p className="cm-step-desc">
            확정된 성과 문장을 이력서·포트폴리오 형식으로 미리 보고 문구를
            직접 다듬은 뒤, 원문 인용구 없는(Zero-Quote) Markdown/JSON으로
            내보내세요.
          </p>
        </div>

        <div className="cm-final-toolbar">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleCopy}
            data-testid="final-copy-btn"
          >
            {copied ? (
              <>
                <Check className="ui-icon-xs cm-text-success" aria-hidden="true" />
                복사 완료
              </>
            ) : (
              <>
                <Copy className="ui-icon-xs" aria-hidden="true" />
                복사
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={
              busy || exportingFormat !== null || confirmedProposals.length === 0
            }
            onClick={() => handleDownloadExport("MARKDOWN")}
            data-testid="final-export-md-btn"
          >
            <Download className="ui-icon-xs" aria-hidden="true" />
            {exportingFormat === "MARKDOWN" ? "내보내는 중..." : "Markdown (.md)"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={
              busy || exportingFormat !== null || confirmedProposals.length === 0
            }
            onClick={() => handleDownloadExport("JSON")}
            data-testid="final-export-json-btn"
          >
            <FileCode className="ui-icon-xs" aria-hidden="true" />
            {exportingFormat === "JSON" ? "내보내는 중..." : "JSON (.json)"}
          </Button>
        </div>
      </div>

      {/* Zero-Quote Policy Bar */}
      <div className="cm-policy-strip">
        <div className="cm-policy-strip__left">
          <ShieldCheck className="ui-icon-sm cm-text-success" aria-hidden="true" />
          <Badge tone="success">Zero-Quote Export (원문 코드 인용 0건)</Badge>
          <Badge tone={exportPolicy === "SOURCE_VERIFIED_ONLY" ? "success" : "info"}>
            정책: {exportPolicy}
          </Badge>
          <span className="mono">승인 항목 {confirmedProposals.length}건</span>
        </div>

        <label className="cm-toggle-label">
          <input
            type="checkbox"
            checked={project.showCitations}
            onChange={(e) =>
              onUpdateDocument({ showCitations: e.target.checked })
            }
            data-testid="final-citations-toggle"
          />
          <span>근거 링크 · Anchor 출처 표시</span>
        </label>
      </div>

      {/* Format Switcher Tabs */}
      <Tabs
        value={project.finalFormat}
        onValueChange={(v) =>
          onUpdateDocument({ finalFormat: v as FinalViewFormat })
        }
      >
        <TabsList aria-label="최종 결과물 표시 포맷">
          <TabsTrigger value="resume" data-testid="format-tab-resume">
            이력서 불릿
          </TabsTrigger>
          <TabsTrigger value="portfolio" data-testid="format-tab-portfolio">
            포트폴리오 카드
          </TabsTrigger>
          <TabsTrigger value="markdown" data-testid="format-tab-markdown">
            Markdown 원문
          </TabsTrigger>
          <TabsTrigger value="json" data-testid="format-tab-json">
            JSON 구조
          </TabsTrigger>
        </TabsList>

        <TabsContent value="resume">
          <div className="cm-doc-sheet" data-testid="final-resume-canvas">
            <div className="cm-doc-sheet__header">
              {editingHeader ? (
                <div className="cm-inline-editor">
                  <input
                    type="text"
                    className="cm-input"
                    value={headlineDraft}
                    onChange={(e) => setHeadlineDraft(e.target.value)}
                    aria-label="문서 제목 편집"
                    data-testid="final-headline-input"
                  />
                  <textarea
                    className="cm-textarea"
                    rows={2}
                    value={summaryDraft}
                    onChange={(e) => setSummaryDraft(e.target.value)}
                    aria-label="문서 요약 편집"
                    data-testid="final-summary-input"
                  />
                  <div className="cm-inline-editor__actions">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setEditingHeader(false);
                        setHeadlineDraft(project.finalHeadline);
                        setSummaryDraft(project.finalSummary);
                      }}
                    >
                      취소
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        onUpdateDocument({
                          finalHeadline: headlineDraft.trim(),
                          finalSummary: summaryDraft.trim(),
                        });
                        setEditingHeader(false);
                      }}
                      data-testid="final-header-save-btn"
                    >
                      저장
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="cm-doc-sheet__title-row">
                    <div>
                      <div className="cm-doc-sheet__repo mono">
                        <Lock className="ui-icon-xs" aria-hidden="true" />
                        {project.lockedRepository?.fullName ?? project.title}
                      </div>
                      <h2 className="cm-doc-sheet__headline">
                        {project.finalHeadline ||
                          `${project.lockedRepository?.fullName ?? project.title} 주요 기술 성과`}
                      </h2>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setHeadlineDraft(project.finalHeadline);
                        setSummaryDraft(project.finalSummary);
                        setEditingHeader(true);
                      }}
                      data-testid="final-header-edit-btn"
                    >
                      <Pencil className="ui-icon-xs" aria-hidden="true" />
                      헤더 편집
                    </Button>
                  </div>
                  <p className="cm-doc-sheet__summary">{project.finalSummary}</p>
                </>
              )}
            </div>

            <ul className="cm-resume-list">
              {confirmedProposals.map((item) => {
                const isEditing = editingItemId === item.id;
                return (
                  <li
                    key={item.id}
                    className="cm-resume-item"
                    data-testid={`final-item-${item.id}`}
                  >
                    <div className="cm-resume-item__top">
                      <span className="cm-resume-item__title">{item.title}</span>
                      <div className="cm-resume-item__badges">
                        <Badge
                          tone={
                            item.verification === "SOURCE_VERIFIED"
                              ? "success"
                              : "info"
                          }
                        >
                          {item.verification}
                        </Badge>
                        <span className="mono cm-resume-item__period">
                          {item.periodLabel}
                        </span>
                      </div>
                    </div>

                    {isEditing ? (
                      <div className="cm-inline-editor">
                        <textarea
                          className="cm-textarea"
                          rows={3}
                          value={itemTextDraft}
                          onChange={(e) => setItemTextDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                              e.preventDefault();
                              saveItemEdit(item.id);
                            } else if (e.key === "Escape") {
                              setEditingItemId(null);
                            }
                          }}
                          aria-label="최종 성과 문장 직접 수정"
                          data-testid={`final-item-textarea-${item.id}`}
                        />
                        <div className="cm-inline-editor__actions">
                          <span className="cm-kbd-hint">⌘/Ctrl+Enter 저장 · Esc 취소</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setEditingItemId(null)}
                          >
                            취소
                          </Button>
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            onClick={() => saveItemEdit(item.id)}
                            data-testid={`final-item-save-${item.id}`}
                          >
                            <Check className="ui-icon-xs" aria-hidden="true" />
                            문구 저장
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="cm-resume-item__body-row">
                        <p
                          className="cm-resume-item__text"
                          data-testid={`final-item-text-${item.id}`}
                        >
                          {item.claimText}
                        </p>
                        <div className="cm-resume-item__controls">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => startItemEdit(item)}
                            data-testid={`final-item-edit-${item.id}`}
                          >
                            <Pencil className="ui-icon-xs" aria-hidden="true" />
                            문구 수정
                          </Button>
                          {item.editHistory.length > 0 ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => onUndoProposalEdit(item.id)}
                              data-testid={`final-item-undo-${item.id}`}
                            >
                              <Undo2 className="ui-icon-xs" aria-hidden="true" />
                              되돌리기
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    )}

                    {project.showCitations ? (
                      <div className="cm-resume-item__citation mono">
                        <span>
                          근거: {item.anchorType} · {item.anchorRef}
                        </span>
                        {item.sourceUrl ? (
                          <a
                            href={item.sourceUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="cm-inline-link"
                          >
                            GitHub 원문
                            <ExternalLink className="ui-icon-xs" aria-hidden="true" />
                          </a>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        </TabsContent>

        <TabsContent value="portfolio">
          <div className="cm-portfolio-grid" data-testid="final-portfolio-canvas">
            {confirmedProposals.map((item) => (
              <Card key={item.id} className="cm-portfolio-card">
                <CardContent>
                  <div className="cm-portfolio-card__top">
                    <Badge tone="neutral">{item.category}</Badge>
                    <span className="mono cm-portfolio-card__period">
                      {item.periodLabel}
                    </span>
                  </div>
                  <h3 className="cm-portfolio-card__title">{item.title}</h3>
                  <p className="cm-portfolio-card__text">{item.claimText}</p>
                  <div className="cm-chip-row">
                    {item.tags.map((tag) => (
                      <span key={tag} className="cm-tag-pill mono">
                        #{tag}
                      </span>
                    ))}
                  </div>
                  <div className="cm-portfolio-card__foot">
                    <Badge
                      tone={
                        item.verification === "SOURCE_VERIFIED"
                          ? "success"
                          : "info"
                      }
                    >
                      {item.verification}
                    </Badge>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        onUpdateDocument({ finalFormat: "resume" });
                        startItemEdit(item);
                      }}
                    >
                      <Pencil className="ui-icon-xs" aria-hidden="true" />
                      수정
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        </TabsContent>

        <TabsContent value="markdown">
          <Card>
            <CardContent>
              <div className="cm-code-preview-head">
                <FileText className="ui-icon-xs" aria-hidden="true" />
                <span className="mono">career-memory.md (Zero-Quote)</span>
              </div>
              <pre
                className="cm-code-preview mono"
                data-testid="final-markdown-pre"
              >
                {markdownOutput}
              </pre>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="json">
          <Card>
            <CardContent>
              <div className="cm-code-preview-head">
                <FileCode className="ui-icon-xs" aria-hidden="true" />
                <span className="mono">career-memory.json (Zero-Quote)</span>
              </div>
              <pre className="cm-code-preview mono" data-testid="final-json-pre">
                {jsonOutput}
              </pre>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {project.exportReceipts.length > 0 ? (
        <Card data-testid="export-receipts-card">
          <CardContent>
            <h3 className="cm-section-subhead">최근 내보내기 감사 이력</h3>
            <ul className="cm-receipt-list">
              {project.exportReceipts.map((r) => (
                <li key={r.exportId} className="cm-receipt-row">
                  <span className="cm-receipt-row__left">
                    <CheckCircle2
                      className="ui-icon-xs cm-text-success"
                      aria-hidden="true"
                    />
                    <strong className="mono">{r.format}</strong>
                    <Badge tone="neutral">{r.policy}</Badge>
                    <span>
                      {r.claimCount}건 · 원문 인용구 0건(Zero-Quote)
                    </span>
                  </span>
                  <span className="mono cm-receipt-row__time">
                    {new Date(r.createdAt).toLocaleTimeString("ko-KR")}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      <div className="cm-final-footer">
        <Button
          type="button"
          variant="outline"
          onClick={onOpenProjectHub}
          data-testid="final-open-hub-btn"
        >
          <FolderKanban className="ui-icon-xs" aria-hidden="true" />
          내 프로젝트 목록으로
        </Button>
        <Button
          type="button"
          variant="primary"
          onClick={onCreateNewProject}
          data-testid="final-new-project-btn"
        >
          <Plus className="ui-icon-xs" aria-hidden="true" />
          새 프로젝트로 다른 레포지토리 정리
        </Button>
      </div>
    </section>
  );
}
