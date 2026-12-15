"use client";

import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  FolderGit2,
  Loader2,
  Lock,
  Plus,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Progress,
} from "@/components/ui";
import { computeProjectProgressPercent } from "../engine";
import type { PreviewDeleteProjectResult } from "../adapters/pipeline-adapter";
import {
  PIPELINE_STEPS,
  type PipelineProject,
  type PipelineRuntimeMode,
} from "../types";

export interface ProjectHubViewProps {
  mode?: PipelineRuntimeMode;
  projects: PipelineProject[];
  activeProjectId: string | null;
  onResumeProject: (projectId: string) => void;
  onCreateNewProject: () => void;
  onDeleteProject: (
    project: PipelineProject
  ) => Promise<{ ok: boolean; error?: string }> | void;
  onPreviewDeleteProject?: (
    repoId: string
  ) => Promise<PreviewDeleteProjectResult>;
  onOpenMemoryOps?: () => void;
}

export function ProjectHubView({
  mode = "demo",
  projects,
  activeProjectId,
  onResumeProject,
  onCreateNewProject,
  onDeleteProject,
  onPreviewDeleteProject,
}: ProjectHubViewProps) {
  const [pendingDeleteProject, setPendingDeleteProject] =
    useState<PipelineProject | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [impactLoading, setImpactLoading] = useState(false);
  const [impactCounts, setImpactCounts] =
    useState<PreviewDeleteProjectResult["impact"] | null>(null);

  const pendingServerRepoId =
    mode !== "demo" ? pendingDeleteProject?.lockedRepository?.repoId ?? null : null;

  useEffect(() => {
    let cancelled = false;
    setDeleteError(null);
    setImpactCounts(null);

    if (!pendingServerRepoId || !onPreviewDeleteProject) {
      setImpactLoading(false);
      return;
    }

    setImpactLoading(true);
    void onPreviewDeleteProject(pendingServerRepoId)
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.impact) {
          setImpactCounts(res.impact);
        }
      })
      .catch(() => {
        // Non-blocking preview; delete still works
      })
      .finally(() => {
        if (!cancelled) setImpactLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [pendingServerRepoId, onPreviewDeleteProject]);

  const handleConfirmDelete = async () => {
    if (!pendingDeleteProject || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await onDeleteProject(pendingDeleteProject);
      if (res && !res.ok) {
        setDeleteError(res.error ?? "프로젝트 삭제에 실패했습니다.");
        return;
      }
      setPendingDeleteProject(null);
    } catch (err) {
      setDeleteError(
        err instanceof Error
          ? err.message
          : "프로젝트 삭제 중 오류가 발생했습니다."
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className="cm-hub" data-testid="project-hub-view">
      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">CAREER MEMORY PROJECTS</p>
          <h1 className="cm-step-title">내 프로젝트 대시보드</h1>
          <p className="cm-step-desc">
            진행하던 프로젝트를 선택하면 마지막으로 작업하던 파이프라인 단계로
            바로 이어서 시작합니다. 필요 없는 프로젝트는 휴지통 버튼으로 바로
            삭제하고, Step 1에서 언제든 공개 저장소를 다시 찾아 추가할 수
            있습니다.
          </p>
        </div>
        <Button
          type="button"
          variant="primary"
          onClick={onCreateNewProject}
          data-testid="hub-new-project-btn"
        >
          <Plus className="ui-icon-sm" aria-hidden="true" />
          새 프로젝트 시작
        </Button>
      </div>

      {projects.length === 0 ? (
        <Card>
          <CardContent>
            <div className="cm-empty-state">
              <FolderGit2 className="cm-empty-state__icon" aria-hidden="true" />
              <h3>아직 생성된 프로젝트가 없습니다</h3>
              <p>
                GitHub 공개 저장소 1개를 선택해 근거 기반 Career Memory를
                만들어 보세요.
              </p>
              <Button type="button" variant="primary" onClick={onCreateNewProject}>
                <Plus className="ui-icon-xs" aria-hidden="true" />
                첫 프로젝트 만들기
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="cm-hub-grid">
          {projects.map((project) => {
            const pct = computeProjectProgressPercent(project);
            const stepMeta = PIPELINE_STEPS.find(
              (s) => s.id === project.currentStep
            );
            const activeWorkEventsCount = project.workEvents.filter(
              (e) => e.status !== "REJECTED"
            ).length;
            const activeProposalsCount = project.proposals.filter(
              (p) => p.status !== "excluded"
            ).length;
            const confirmedCount = project.proposals.filter(
              (p) => p.status === "confirmed"
            ).length;
            const isCurrent = project.id === activeProjectId;
            const isRunning = project.analysis.phase === "running";
            const isFailed =
              project.analysis.phase === "failed" ||
              project.analysis.phase === "rate_limited";

            return (
              <Card
                key={project.id}
                className={`cm-hub-card ${isCurrent ? "cm-hub-card--active" : ""}`}
                data-testid={`hub-project-card-${project.id}`}
              >
                <CardContent>
                  <div className="cm-hub-card__top">
                    <div className="cm-hub-card__badges">
                      <Badge
                        tone={
                          isFailed
                            ? "danger"
                            : project.currentStep === 4
                              ? "success"
                              : "info"
                        }
                      >
                        Step {project.currentStep}/4 · {stepMeta?.shortTitle}
                      </Badge>
                      {isRunning ? (
                        <Badge tone="info">진행 중</Badge>
                      ) : isFailed ? (
                        <Badge tone="danger">
                          {project.analysis.phase === "rate_limited"
                            ? "한도 대기"
                            : "오류 발생"}
                        </Badge>
                      ) : null}
                      {project.lockedRepository ? (
                        <span className="cm-hub-card__lock mono">
                          <Lock className="ui-icon-xs" aria-hidden="true" />
                          고정됨
                        </span>
                      ) : (
                        <Badge tone="neutral">레포 미선택</Badge>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      disabled={isRunning}
                      aria-label={`${project.lockedRepository?.fullName ?? project.title} 프로젝트 삭제`}
                      title={
                        isRunning
                          ? "진행 중인 작업이 끝난 뒤 삭제할 수 있습니다."
                          : "프로젝트 삭제"
                      }
                      data-testid={`hub-delete-project-btn-${project.id}`}
                      onClick={() => setPendingDeleteProject(project)}
                    >
                      <Trash2 className="ui-icon-xs" aria-hidden="true" />
                    </Button>
                  </div>

                  <h2 className="cm-hub-card__title mono">
                    {project.lockedRepository?.fullName ?? project.title}
                  </h2>

                  <div className="cm-hub-card__progress">
                    <div className="cm-hub-card__progress-row">
                      <span>진행률</span>
                      <span className="mono">{pct}%</span>
                    </div>
                    <Progress
                      value={pct}
                      size="sm"
                      tone={
                        isFailed
                          ? "danger"
                          : project.currentStep === 4
                            ? "success"
                            : "default"
                      }
                      aria-label={`${project.title} 진행률`}
                    />
                  </div>

                  <div className="cm-hub-card__meta">
                    <span>
                      작업 단위 {activeWorkEventsCount}건 · 컨펌된 성과{" "}
                      {confirmedCount} / {activeProposalsCount}건
                    </span>
                    <span className="mono">
                      {new Date(project.updatedAt).toLocaleDateString("ko-KR")}
                    </span>
                  </div>

                  <Button
                    type="button"
                    variant={isCurrent ? "primary" : "outline"}
                    onClick={() => onResumeProject(project.id)}
                    data-testid={`hub-resume-btn-${project.id}`}
                  >
                    Step {project.currentStep}부터 이어하기
                    <ArrowRight className="ui-icon-xs" aria-hidden="true" />
                  </Button>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog
        open={pendingDeleteProject !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setPendingDeleteProject(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent
          className="ui-dialog__content--sm"
          data-testid="hub-delete-confirm-modal"
        >
          <DialogHeader>
            <DialogTitle className="cm-rollback-title">
              <AlertTriangle
                className="ui-icon-sm cm-rollback-title__icon"
                aria-hidden="true"
              />
              프로젝트를 삭제하시겠습니까?
            </DialogTitle>
            <DialogDescription>
              {pendingServerRepoId ? (
                <>
                  <strong className="mono">
                    {pendingDeleteProject?.lockedRepository?.fullName ??
                      pendingDeleteProject?.title}
                  </strong>{" "}
                  프로젝트와 서버에 저장된 작업 단위·사실·성과 문장 기록이 즉시
                  삭제됩니다. 삭제 후에도 Step 1에서 같은 공개 저장소를 다시
                  찾아 언제든 새로 시작할 수 있습니다.
                </>
              ) : (
                <>
                  <strong>
                    {pendingDeleteProject?.lockedRepository?.fullName ??
                      pendingDeleteProject?.title}
                  </strong>{" "}
                  프로젝트가 목록에서 즉시 삭제됩니다.
                </>
              )}
            </DialogDescription>
          </DialogHeader>

          {pendingServerRepoId ? (
            <div className="cm-inline-note" style={{ marginTop: 4 }}>
              {impactLoading ? (
                <span>삭제될 서버 기록 수를 확인하는 중...</span>
              ) : impactCounts ? (
                <span className="mono">
                  삭제 대상: 작업 단위 {impactCounts.workEvents}건 · 사실{" "}
                  {impactCounts.facts}건 · 성과 문장 {impactCounts.claims}건 ·
                  내보내기 {impactCounts.exports}건
                </span>
              ) : (
                <span>
                  저장소 연결 해제 및 관련 파생 데이터 영구 삭제가 즉시
                  진행됩니다.
                </span>
              )}
            </div>
          ) : null}

          {deleteError ? (
            <div className="cm-banner cm-banner--danger" role="alert">
              <div className="cm-banner__left">
                <AlertCircle className="ui-icon-xs" aria-hidden="true" />
                <span>{deleteError}</span>
              </div>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={deleting}
              onClick={() => {
                setPendingDeleteProject(null);
                setDeleteError(null);
              }}
            >
              취소
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={deleting}
              data-testid="hub-confirm-delete-btn"
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? (
                <>
                  <Loader2 className="ui-icon-xs ui-spin" aria-hidden="true" />
                  삭제 중...
                </>
              ) : (
                "프로젝트 삭제"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
