"use client";

import React, { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  FolderGit2,
  Lock,
  Plus,
  Search,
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
  onDeleteProject: (projectId: string) => void;
  onOpenMemoryOps?: () => void;
}

export function ProjectHubView({
  mode = "demo",
  projects,
  activeProjectId,
  onResumeProject,
  onCreateNewProject,
  onDeleteProject,
  onOpenMemoryOps,
}: ProjectHubViewProps) {
  const [pendingDeleteProject, setPendingDeleteProject] =
    useState<PipelineProject | null>(null);

  return (
    <section className="cm-hub" data-testid="project-hub-view">
      <div className="cm-step-header">
        <div>
          <p className="cm-eyebrow">CAREER MEMORY PROJECTS</p>
          <h1 className="cm-step-title">내 프로젝트 대시보드</h1>
          <p className="cm-step-desc">
            진행하던 프로젝트를 선택하면 마지막으로 작업하던 파이프라인 단계로
            바로 이어서 시작합니다. 다른 레포지토리를 분석하려면 새 프로젝트를
            생성해 주세요.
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
            const isServerBacked =
              mode !== "demo" && project.lockedRepository !== null;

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
                    {isServerBacked ? (
                      onOpenMemoryOps ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`${project.title} 저장소 영구 삭제 관리 열기`}
                          onClick={onOpenMemoryOps}
                          title="서버에 저장된 프로젝트는 검색·삭제 관리(OD-003)에서 영구 삭제할 수 있습니다."
                        >
                          <Search className="ui-icon-xs" aria-hidden="true" />
                          삭제 관리
                        </Button>
                      ) : null
                    ) : projects.length > 1 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`${project.title} 프로젝트 삭제`}
                        onClick={() => setPendingDeleteProject(project)}
                      >
                        <Trash2 className="ui-icon-xs" aria-hidden="true" />
                      </Button>
                    ) : null}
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
          if (!open) setPendingDeleteProject(null);
        }}
      >
        <DialogContent className="ui-dialog__content--sm">
          <DialogHeader>
            <DialogTitle className="cm-rollback-title">
              <AlertTriangle
                className="ui-icon-sm cm-rollback-title__icon"
                aria-hidden="true"
              />
              프로젝트를 삭제하시겠습니까?
            </DialogTitle>
            <DialogDescription>
              <strong>
                {pendingDeleteProject?.lockedRepository?.fullName ??
                  pendingDeleteProject?.title}
              </strong>{" "}
              프로젝트의 로컬 작업 상태가 목록에서 제거됩니다.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setPendingDeleteProject(null)}
            >
              취소
            </Button>
            <Button
              type="button"
              variant="danger"
              data-testid="hub-confirm-delete-btn"
              onClick={() => {
                if (pendingDeleteProject) {
                  onDeleteProject(pendingDeleteProject.id);
                }
                setPendingDeleteProject(null);
              }}
            >
              프로젝트 삭제
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
