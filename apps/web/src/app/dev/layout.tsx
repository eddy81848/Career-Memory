import type { Metadata } from "next";
import React from "react";
import styles from "@/components/dev-logs/DevLogs.module.css";

export const metadata: Metadata = {
  title: "Career Memory Developer Console",
  description:
    "Internal developer troubleshooting logs, failure diagnostics, and pipeline latency waterfall console.",
  robots: {
    index: false,
    follow: false,
  },
};

export default function DevConsoleLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return <div className={styles.devRoot}>{children}</div>;
}
