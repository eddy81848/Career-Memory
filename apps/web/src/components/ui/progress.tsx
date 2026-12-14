"use client";

import * as React from "react";
import * as ProgressPrimitive from "@radix-ui/react-progress";
import { cn } from "./cn";

export type ProgressTone = "default" | "success" | "warning" | "danger";

export interface ProgressProps
  extends React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root> {
  value?: number;
  tone?: ProgressTone;
  size?: "sm" | "md";
}

const TONE_CLASSES: Record<ProgressTone, string> = {
  default: "ui-progress__indicator--default",
  success: "ui-progress__indicator--success",
  warning: "ui-progress__indicator--warning",
  danger: "ui-progress__indicator--danger",
};

export const Progress = React.forwardRef<
  React.ComponentRef<typeof ProgressPrimitive.Root>,
  ProgressProps
>(({ className, value = 0, max = 100, tone = "default", size = "md", ...props }, ref) => {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const safeVal = Number.isFinite(value) ? value : 0;
  const clamped = Math.max(0, Math.min(safeMax, Math.round(safeVal)));
  const pct = Math.max(0, Math.min(100, (clamped / safeMax) * 100));
  return (
    <ProgressPrimitive.Root
      ref={ref}
      {...props}
      value={clamped}
      max={safeMax}
      className={cn(
        "ui-progress",
        size === "sm" ? "ui-progress--sm" : "ui-progress--md",
        className
      )}
    >
      <ProgressPrimitive.Indicator
        className={cn("ui-progress__indicator", TONE_CLASSES[tone])}
        style={{ transform: `translateX(-${100 - pct}%)` }}
      />
    </ProgressPrimitive.Root>
  );
});

Progress.displayName = "Progress";
