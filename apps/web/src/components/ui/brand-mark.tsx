import React from "react";
import { cn } from "./cn";

export interface BrandMarkProps {
  size?: number;
  className?: string;
  title?: string;
}

/**
 * Career Memory brand mark: a minimal stroke icon (three stacked timeline
 * nodes joined by a spine) that inherits `currentColor`. No filled box, no
 * gradients, no text initials.
 */
export function BrandMark({ size = 24, className, title }: BrandMarkProps) {
  const labelled = Boolean(title);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("brand-mark", className)}
      role={labelled ? "img" : undefined}
      aria-hidden={labelled ? undefined : true}
      aria-label={labelled ? title : undefined}
      focusable="false"
    >
      <path d="M6 5v14" />
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="12" r="2" />
      <circle cx="6" cy="19" r="2" />
      <path d="M10.5 5H19" />
      <path d="M10.5 12H16" />
      <path d="M10.5 19H18" />
    </svg>
  );
}
