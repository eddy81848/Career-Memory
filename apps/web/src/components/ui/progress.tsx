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
>(({ className, value = 0, tone = "default", size = "md", ...props }, ref) => {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <ProgressPrimitive.Root
      ref={ref}
      value={clamped}
      max={100}
      className={cn(
        "ui-progress",
        size === "sm" ? "ui-progress--sm" : "ui-progress--md",
        className
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        className={cn("ui-progress__indicator", TONE_CLASSES[tone])}
        style={{ transform: `translateX(-${100 - clamped}%)` }}
      />
    </ProgressPrimitive.Root>
  );
});

Progress.displayName = "Progress";
