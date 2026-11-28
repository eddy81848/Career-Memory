"use client";

import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { HelpCircle } from "lucide-react";
import { cn } from "./cn";

export const TooltipProvider = TooltipPrimitive.Provider;
export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn("ui-tooltip-content", className)}
      {...props}
    />
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = "TooltipContent";

export interface InfoTooltipProps {
  content: React.ReactNode;
  label?: string;
  className?: string;
  testId?: string;
}

export function InfoTooltip({
  content,
  label = "자세한 안내 보기",
  className,
  testId,
}: InfoTooltipProps) {
  return (
    <TooltipProvider delayDuration={180}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={cn("ui-info-tooltip-trigger", className)}
            aria-label={label}
            data-testid={testId}
          >
            <HelpCircle className="ui-icon-xs" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" align="center">
          {content}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
