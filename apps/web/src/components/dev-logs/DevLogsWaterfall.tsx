"use client";

import React, { useMemo, useState } from "react";
import type {
  DevBottleneckSummary,
  DevTelemetrySpan,
  DevWaterfallSortMode,
} from "@/domain/dev-logs-models";
import {
  computeWaterfallLayout,
  formatLatencyMs,
  formatPercent,
  formatStageCategoryLabel,
  formatTimestampUtc,
  sortWaterfallRows,
} from "@/domain/dev-logs-presenter";
import styles from "@/components/dev-logs/DevLogs.module.css";

export interface DevLogsWaterfallProps {
  spans: readonly DevTelemetrySpan[];
  totalLatencyMs?: number | null;
  bottleneckSummary?: DevBottleneckSummary | null;
}

const CATEGORY_BAR_COLORS: Record<string, string> = {
  AUTH: "#52525b",
  GITHUB_API: "#1e40af",
  CANONICALIZE_PARSE: "#0f766e",
  DB_PERSIST: "#4338ca",
  EVENT_BUILD: "#b45309",
  DERIVED_UNITS: "#6d28d9",
  DELETION: "#991b1b",
};

function getCategoryColor(category: string, status?: string): string {
  if (status === "FAIL") {
    return "#b91c1c";
  }
  return CATEGORY_BAR_COLORS[category] ?? "#3f3f46";
}

function getStatusBadgeClass(status: string): string {
  switch (status) {
    case "SUCCESS":
      return `${styles.statusBadge} ${styles.statusSuccess}`;
    case "FAIL":
      return `${styles.statusBadge} ${styles.statusFail}`;
    case "RUNNING":
      return `${styles.statusBadge} ${styles.statusRunning}`;
    default:
      return `${styles.statusBadge} ${styles.statusPending}`;
  }
}

export function DevLogsWaterfall({
  spans,
  totalLatencyMs,
  bottleneckSummary,
}: DevLogsWaterfallProps) {
  const [sortMode, setSortMode] = useState<DevWaterfallSortMode>("timeline");

  const layout = useMemo(
    () => computeWaterfallLayout(spans, totalLatencyMs, bottleneckSummary),
    [spans, totalLatencyMs, bottleneckSummary]
  );

  const sortedRows = useMemo(
    () => sortWaterfallRows(layout.rows, sortMode),
    [layout.rows, sortMode]
  );

  const axisTicks = useMemo(() => {
    const total = layout.totalDurationMs;
    return [0, 0.25, 0.5, 0.75, 1].map((ratio) =>
      formatLatencyMs(Math.round(total * ratio))
    );
  }, [layout.totalDurationMs]);

  return (
    <section
      className={styles.panelCard}
      aria-label="파이프라인 구간별 소요 시간 Waterfall 및 병목 분석"
    >
      <div className={styles.panelHeader}>
        <div>
          <h2 className={styles.panelTitle}>
            구간별 소요 시간 Waterfall &amp; 병목 분석
          </h2>
          <span className={styles.panelMeta}>
            총 {layout.rows.length}개 Span · 전체 실행 시간{" "}
            {formatLatencyMs(layout.totalDurationMs)}
          </span>
        </div>
        <div
          className={styles.sortToggleGroup}
          role="group"
          aria-label="구간 정렬 기준"
        >
          <button
            type="button"
            data-testid="dev-logs-waterfall-sort-timeline"
            className={`${styles.sortToggleBtn} ${
              sortMode === "timeline" ? styles.sortToggleBtnActive : ""
            }`}
            onClick={() => setSortMode("timeline")}
            aria-pressed={sortMode === "timeline"}
          >
            시간순
          </button>
          <button
            type="button"
            data-testid="dev-logs-waterfall-sort-latency"
            className={`${styles.sortToggleBtn} ${
              sortMode === "latency_desc" ? styles.sortToggleBtnActive : ""
            }`}
            onClick={() => setSortMode("latency_desc")}
            aria-pressed={sortMode === "latency_desc"}
          >
            지연 큰 순
          </button>
        </div>
      </div>

      <div className={styles.waterfallBody}>
        {layout.slowestSpanName && (
          <div
            className={styles.bottleneckCallout}
            data-testid="dev-logs-bottleneck-summary"
          >
            <div className={styles.bottleneckLeft}>
              <span className={styles.bottleneckBadge}>BOTTLENECK</span>
              <span className={styles.bottleneckSpanName}>
                {layout.slowestSpanName}
              </span>
              {layout.slowestStageCategory && (
                <span className={styles.categoryChip}>
                  <span
                    className={styles.categoryDot}
                    style={{
                      backgroundColor: getCategoryColor(
                        layout.slowestStageCategory
                      ),
                    }}
                  />
                  {layout.slowestStageCategory} (
                  {formatStageCategoryLabel(layout.slowestStageCategory)})
                </span>
              )}
            </div>
            <div className={styles.bottleneckMetrics}>
              <span>
                최장 지연: <strong>{formatLatencyMs(layout.slowestLatencyMs)}</strong>
              </span>
              <span>
                전체 대비{" "}
                <strong>{formatPercent(layout.slowestSharePercent)}</strong>
              </span>
            </div>
          </div>
        )}

        {/* Proportional Waterfall Timeline */}
        <div
          className={styles.waterfallChart}
          data-testid="dev-logs-waterfall"
        >
          <div className={styles.waterfallAxis}>
            <span>Span / 구간 카테고리</span>
            <div className={styles.axisTrackTicks} aria-hidden="true">
              {axisTicks.map((tick, idx) => (
                <span key={`${idx}-${tick}`}>{tick}</span>
              ))}
            </div>
            <span className={styles.axisRightHeader}>소요 시간 / 비중</span>
          </div>

          {sortedRows.length === 0 ? (
            <div className={styles.emptyState}>
              기록된 트레이싱 Span 데이터가 없습니다.
            </div>
          ) : (
            sortedRows.map((row) => {
              const barColor = getCategoryColor(
                row.span.stage_category,
                row.span.status
              );
              const rowClass = [
                styles.waterfallRow,
                row.span.status === "FAIL"
                  ? styles.waterfallRowFail
                  : row.isBottleneck
                    ? styles.waterfallRowBottleneck
                    : "",
              ]
                .filter(Boolean)
                .join(" ");

              return (
                <div
                  key={row.span.span_id}
                  className={rowClass}
                  data-testid={`dev-logs-waterfall-row-${row.span.span_id}`}
                  data-bottleneck={row.isBottleneck ? "true" : "false"}
                >
                  <div className={styles.waterfallSpanInfo}>
                    <div className={styles.waterfallSpanHeader}>
                      <span
                        className={styles.waterfallSpanLabel}
                        title={row.span.span_name}
                      >
                        {row.span.span_name}
                      </span>
                      {row.isBottleneck && (
                        <span className={styles.bottleneckBadge}>
                          BOTTLENECK
                        </span>
                      )}
                    </div>
                    <div className={styles.waterfallSpanHeader}>
                      <span className={styles.categoryChip}>
                        <span
                          className={styles.categoryDot}
                          style={{ backgroundColor: barColor }}
                        />
                        {row.span.stage_category}
                      </span>
                      <span className={getStatusBadgeClass(row.span.status)}>
                        {row.span.status}
                      </span>
                    </div>
                  </div>

                  <div
                    className={styles.waterfallTrack}
                    aria-label={`${row.span.span_name} offset ${row.offsetPercent.toFixed(1)}% width ${row.sharePercent.toFixed(1)}%`}
                  >
                    <div
                      className={`${styles.waterfallBar} ${
                        row.isBottleneck ? styles.waterfallBarBottleneck : ""
                      }`}
                      style={{
                        left: `${row.offsetPercent}%`,
                        width: `${row.barWidthPercent}%`,
                        backgroundColor: barColor,
                      }}
                      title={`${row.span.span_name} · offset ${formatLatencyMs(row.span.offset_ms)} · latency ${row.formattedLatency} (${row.formattedShare})`}
                    />
                  </div>

                  <div className={styles.waterfallRightStats}>
                    <span className={styles.waterfallLatencyVal}>
                      {row.formattedLatency}
                    </span>
                    <span className={styles.waterfallShareVal}>
                      {row.formattedShare} · +{formatLatencyMs(row.span.offset_ms)}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Category Breakdown Summary */}
        {layout.categoryBreakdown.length > 0 && (
          <div
            className={styles.categoryBreakdownGrid}
            aria-label="카테고리별 누적 소요 시간"
          >
            {layout.categoryBreakdown.map((cat) => (
              <div
                key={cat.category}
                className={`${styles.categorySummaryCard} ${
                  cat.isTopCategory ? styles.categorySummaryCardTop : ""
                }`}
              >
                <div className={styles.categorySummaryHeader}>
                  <span className={styles.categorySummaryName}>
                    <span
                      className={styles.categoryDot}
                      style={{ backgroundColor: getCategoryColor(cat.category) }}
                    />
                    {cat.category}
                  </span>
                  {cat.isTopCategory && (
                    <span className={styles.bottleneckBadge}>TOP</span>
                  )}
                </div>
                <div className={styles.categorySummaryMetrics}>
                  <span className={styles.categorySummaryLatency}>
                    {cat.formattedLatency}
                  </span>
                  <span className={styles.categorySummaryShare}>
                    {cat.formattedShare}
                  </span>
                </div>
                <span className={styles.kpiSub}>
                  {cat.label}
                  {cat.spanCount > 0 ? ` · ${cat.spanCount} spans` : ""}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Detailed Latency Table */}
        <div
          className={styles.tableWrap}
          data-testid="dev-logs-latency-table"
        >
          <table className={styles.latencyTable}>
            <thead>
              <tr>
                <th>단계 (Span)</th>
                <th>구간 (Category)</th>
                <th>상태</th>
                <th>시작 시각 (UTC)</th>
                <th>종료 시각 (UTC)</th>
                <th className={styles.numCell}>소요 시간</th>
                <th className={styles.numCell}>전체 비중</th>
              </tr>
            </thead>
            <tbody>
              {sortedRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className={styles.emptyState}>
                    표시할 구간 소요 시간 데이터가 없습니다.
                  </td>
                </tr>
              ) : (
                sortedRows.map((row) => {
                  const rowClass =
                    row.span.status === "FAIL"
                      ? styles.latencyTableRowFail
                      : row.isBottleneck
                        ? styles.latencyTableRowBottleneck
                        : undefined;
                  return (
                    <tr key={row.span.span_id} className={rowClass}>
                      <td className={styles.mono}>
                        <span>{row.span.span_name}</span>
                        {row.isBottleneck && (
                          <>
                            {" "}
                            <span className={styles.bottleneckBadge}>
                              BOTTLENECK
                            </span>
                          </>
                        )}
                      </td>
                      <td>
                        <span className={styles.categoryChip}>
                          <span
                            className={styles.categoryDot}
                            style={{
                              backgroundColor: getCategoryColor(
                                row.span.stage_category,
                                row.span.status
                              ),
                            }}
                          />
                          {row.span.stage_category}
                        </span>
                      </td>
                      <td>
                        <span className={getStatusBadgeClass(row.span.status)}>
                          {row.span.status}
                        </span>
                      </td>
                      <td className={`${styles.mono} ${styles.tabular}`}>
                        {formatTimestampUtc(row.span.started_at)}
                      </td>
                      <td className={`${styles.mono} ${styles.tabular}`}>
                        {formatTimestampUtc(row.span.ended_at)}
                      </td>
                      <td className={styles.numCell}>{row.formattedLatency}</td>
                      <td className={styles.numCell}>{row.formattedShare}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
