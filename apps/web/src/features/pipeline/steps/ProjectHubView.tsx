"use client";

import React from "react";
import {
  ArrowRight,
  FolderGit2,
  Lock,
  Plus,
  Trash2,
} from "lucide-react";
import { Badge, Button, Card, CardContent, Progress } from "@/components/ui";
import {
  computeProjectProgressPercent,
} from "../engine";
import {
  PIPELINE_STEPS,
  type PipelineProject,
} from "../types";

export interface ProjectHubViewProps {
  projects: PipelineProject[];
  activeProjectId: string | null;
  onResumeProject: (projectId: string) => void;
  onCreateNewProject: () => void;
  onDeleteProject: (projectId: string) => void;
}

export function ProjectHubView({
  projects,
  activeProjectId,
  onResumeProject,
  onCreateNewProject,
  onDeleteProject,
}: ProjectHubViewProps) {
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
            const confirmedCount = project.proposals.filter(
              (p) => p.status === "confirmed"
            ).length;
            const isCurrent = project.id === activeProjectId;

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
                        tone={project.currentStep === 4 ? "success" : "info"}
                      >
                        Step {project.currentStep}/4 · {stepMeta?.shortTitle}
                      </Badge>
                      {project.lockedRepository ? (
                        <span className="cm-hub-card__lock mono">
                          <Lock className="ui-icon-xs" aria-hidden="true" />
                          고정됨
                        </span>
                      ) : (
                        <Badge tone="neutral">레포 미선택</Badge>
                      )}
                    </div>
                    {projects.length > 1 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`${project.title} 프로젝트 삭제`}
                        onClick={() => onDeleteProject(project.id)}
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
                      tone={project.currentStep === 4 ? "success" : "default"}
                      aria-label={`${project.title} 진행률`}
                    />
                  </div>

                  <div className="cm-hub-card__meta">
                    <span>
                      작업 단위 {project.workEvents.length}건 · 컨펌된 성과{" "}
                      {confirmedCount} / {project.proposals.length}건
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
    </section>
  );
}
