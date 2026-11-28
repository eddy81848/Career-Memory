import type { Metadata } from "next";
import React from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Career Memory — GitHub 활동 기반 경력 정리",
  description:
    "GitHub 공개 저장소 활동을 분석해 경력 이벤트와 근거 기반 성과 문장을 정리하는 워크스페이스",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
