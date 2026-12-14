"use client";

import React from "react";
import { Lock } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui";
import type { LockedRepository } from "@/features/pipeline/types";

export interface RepoLockBadgeProps {
  repository: LockedRepository;
}

export function RepoLockBadge({ repository }: RepoLockBadgeProps) {
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="cm-repo-lock-badge"
            data-testid="repo-lock-badge"
            aria-label={`고정된 레포지토리: ${repository.fullName} (변경 불가)`}
          >
            <Lock className="ui-icon-xs" aria-hidden="true" />
            <span className="mono cm-repo-lock-badge__name">
              {repository.fullName}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          이 프로젝트는 <strong>{repository.fullName}</strong>에 고정되어
          있습니다. 다른 저장소를 분석하려면 &apos;새 프로젝트&apos;를 생성해
          주세요.
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
