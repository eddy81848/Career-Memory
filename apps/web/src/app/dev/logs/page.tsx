import React from "react";
import type { DevLogsAdapterMode } from "@/adapters/dev-logs-adapter";
import { DevLogsApp } from "@/components/dev-logs/DevLogsApp";

function resolveRuntimeMode(): DevLogsAdapterMode {
  const mode = (process.env.NEXT_PUBLIC_API_MODE || "mock")
    .trim()
    .toLowerCase();
  if (mode === "hosted") return "hosted";
  if (mode === "live") return "live";
  return "mock";
}

export default function DevLogsPage() {
  const initialMode = resolveRuntimeMode();
  return <DevLogsApp initialMode={initialMode} />;
}
