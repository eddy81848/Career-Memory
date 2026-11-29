"use client";

import React, { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { ClaimReviewAdapter } from "@/adapters/claim-review-adapter";
import { Badge, Button, InfoTooltip } from "@/components/ui";
import type {
  ClaimDetailResponse,
  ClaimSupportsResponse,
} from "@/domain/claim-review-models";
import {
  extractMetricSixElementPills,
  extractRoleGroundingSummary,
  formatAtomBlockReason,
  formatAtomStatusBadge,
  formatAtomTypeLabel,
  formatFactStatusBadge,
  formatFactTypeLabel,
  formatSupportTypeBadge,
} from "@/domain/claim-review-presenter";
import { EphemeralSourceViewer } from "./EphemeralSourceViewer";

/**
 * Interactive Provenance Citation Drill-Down:
 * Claim -> Claim Item -> Key Fact -> Source Unit + Ephemeral Source Viewer.
 */

interface ClaimProvenanceDrilldownProps {
  adapter: ClaimReviewAdapter;
  claim: ClaimDetailResponse;
  supports: ClaimSupportsResponse | null;
  isLoadingSupports: boolean;
  mutationsLocked: boolean;
}

export function ClaimProvenanceDrilldown({
  adapter,
  claim,
  supports,
  isLoadingSupports,
  mutationsLocked,
}: ClaimProvenanceDrilldownProps) {
  const [expandedAtomIds, setExpandedAtomIds] = useState<Record<string, boolean>>(
    () => {
      const initial: Record<string, boolean> = {};
      if (claim.atoms[0]) {
        initial[claim.atoms[0].atom_id] = true;
      }
      return initial;
    }
  );

  const toggleAtom = (atomId: string) => {
    setExpandedAtomIds((prev) => ({ ...prev, [atomId]: !prev[atomId] }));
  };

  const supportsByAtomId = new Map(
    (supports?.atoms ?? []).map((item) => [item.atom_id, item])
  );

  return (
    <section
      className="subcard provenance-drilldown"
      aria-labelledby="provenance-drilldown-heading"
      data-testid="claim-provenance-drilldown"
    >
      <div className="subcard__header">
        <div>
          <div className="section-header__title-wrap">
            <h4 id="provenance-drilldown-heading" className="subcard__title">
              세부 근거 확인
            </h4>
            <InfoTooltip
              label="세부 근거 확인 안내"
              content="성과 문장을 구성하는 각 세부 항목이 어떤 핵심 사실과 실제 저장소 원문에 연결되어 있는지 단계별로 확인할 수 있습니다. 원문은 저장하지 않으며 필요할 때만 실시간으로 대조합니다."
            />
          </div>
          <p className="field-help">
            항목별 연결 근거를 펼치고, 필요할 때 &apos;원문 보기&apos;로 실제
            저장소 내용을 실시간 대조할 수 있습니다.
          </p>
        </div>
        <Badge tone="neutral">세부 항목 {claim.atoms.length}개</Badge>
      </div>

      {isLoadingSupports && !supports && (
        <p className="field-help" role="status">
          연결된 근거 정보를 불러오는 중입니다...
        </p>
      )}

      <ul className="stage-list" data-testid="claim-atoms-list">
        {claim.atoms.map((atom) => {
          const atomStatusBadge = formatAtomStatusBadge(atom.status);
          const isOpen = Boolean(expandedAtomIds[atom.atom_id]);
          const atomSupports = supportsByAtomId.get(atom.atom_id)?.supports ?? [];
          const roleSummary = extractRoleGroundingSummary(atom);
          const atomBlockReason = formatAtomBlockReason(atom);
          const metricInfo =
            atom.atom_type === "METRIC"
              ? extractMetricSixElementPills(atom.metric_details)
              : null;

          return (
            <li
              key={atom.atom_id}
              className={`atom-card atom-card--${atom.status.toLowerCase()}`}
              data-testid={`claim-atom-${atom.atom_id}`}
              data-atom-type={atom.atom_type}
              data-atom-status={atom.status}
            >
              <div className="atom-card__header">
                <div className="status-banner__badges">
                  <Badge tone="neutral">
                    항목 {atom.ordinal} · {formatAtomTypeLabel(atom.atom_type)}
                  </Badge>
                  <Badge
                    tone={atomStatusBadge.tone}
                    data-testid={`atom-status-${atom.atom_id}`}
                  >
                    {atomStatusBadge.label}
                  </Badge>
                  <Badge tone="neutral">연결 근거 {atomSupports.length}건</Badge>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`toggle-atom-${atom.atom_id}`}
                  aria-expanded={isOpen}
                  onClick={() => toggleAtom(atom.atom_id)}
                >
                  {isOpen ? (
                    <>
                      <ChevronUp className="ui-icon-xs" aria-hidden="true" />
                      근거 접기
                    </>
                  ) : (
                    <>
                      <ChevronDown className="ui-icon-xs" aria-hidden="true" />
                      근거 펼치기
                    </>
                  )}
                </Button>
              </div>

              <p className="atom-card__text">{atom.atom_text}</p>

              {/* Per-atom block reason */}
              {atomBlockReason && (
                <p
                  className="inline-alert inline-alert--danger"
                  data-testid={`atom-block-reason-${atom.atom_id}`}
                >
                  {atomBlockReason}
                </p>
              )}

              {/* Role Grounding Pill */}
              {roleSummary && (
                <div
                  className="grounding-callout"
                  data-testid={`atom-role-grounding-${atom.atom_id}`}
                >
                  <div className="status-banner__badges">
                    <Badge
                      tone={
                        roleSummary.sourceVerifiedEligible ? "success" : "warning"
                      }
                    >
                      기여 역할: {roleSummary.roleDisplay} ·{" "}
                      {roleSummary.identityDisplay}
                    </Badge>
                  </div>
                  <p className="field-help">{roleSummary.note}</p>
                </div>
              )}

              {/* 6-Element Metric Pills */}
              {metricInfo && (
                <div
                  className="metric-pills-box"
                  data-testid={`atom-metric-pills-${atom.atom_id}`}
                >
                  <div className="section-header__title-wrap">
                    <p className="field-label" style={{ margin: 0 }}>
                      성과 지표 근거 요소 ({metricInfo.completeCount}/6)
                    </p>
                    <InfoTooltip
                      label="성과 지표 근거 요소 안내"
                      content="수치·단위·기간·측정 근거·환경·측정 범위의 6가지 요소가 원문에서 확인되어야 수치 성과로 인정됩니다."
                    />
                  </div>
                  <div className="metric-pills-row">
                    {metricInfo.pills.map((pill) => (
                      <Badge
                        key={pill.key}
                        tone={pill.present ? "success" : "danger"}
                        data-testid={`metric-pill-${atom.atom_id}-${pill.key}`}
                      >
                        {pill.label}: {pill.displayValue ?? "미기재"}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              {/* Expanded Provenance Tree: Fact -> Source Unit -> Ephemeral Viewer */}
              {isOpen && (
                <div
                  className="provenance-tree"
                  data-testid={`atom-provenance-tree-${atom.atom_id}`}
                >
                  {atomSupports.length === 0 ? (
                    <div
                      className="inline-alert inline-alert--danger"
                      data-testid={`atom-no-supports-${atom.atom_id}`}
                    >
                      이 항목을 뒷받침하는 핵심 사실이 연결되지 않았습니다. 문구를
                      다듬거나 과장된 표현을 줄인 뒤 근거를 다시 확인해 주세요.
                    </div>
                  ) : (
                    atomSupports.map((link) => {
                      const linkBadge = formatSupportTypeBadge(link.support_type);
                      const factBadge = formatFactStatusBadge(link.fact.status);

                      return (
                        <div
                          key={link.claim_atom_support_id}
                          className="provenance-fact-node"
                          data-testid={`provenance-fact-${link.fact.fact_id}`}
                        >
                          <div className="status-banner__badges">
                            <Badge tone={linkBadge.tone}>
                              {linkBadge.label}
                            </Badge>
                            <Badge tone={factBadge.tone}>
                              {factBadge.label}
                            </Badge>
                            <Badge tone="neutral">
                              {formatFactTypeLabel(link.fact.fact_type)} · v
                              {link.fact.version}
                            </Badge>
                          </div>

                          <p className="provenance-fact-node__text">
                            {link.fact.object_text}
                          </p>

                          {/* Connected Source Units + Ephemeral Source Viewer */}
                          {link.fact_supports.map((fs) => {
                            const fsBadge = formatSupportTypeBadge(
                              fs.support_type
                            );
                            return (
                              <div
                                key={fs.fact_support_id}
                                className="provenance-unit-node"
                                data-testid={`provenance-unit-${fs.content_unit_id}`}
                              >
                                <div className="status-banner__badges">
                                  <Badge tone={fsBadge.tone}>
                                    {fsBadge.label}
                                  </Badge>
                                  {fs.revision_is_tombstone && (
                                    <Badge tone="warning">보존 기록</Badge>
                                  )}
                                </div>

                                <EphemeralSourceViewer
                                  adapter={adapter}
                                  workspaceId={claim.workspace_id}
                                  contentUnitId={fs.content_unit_id}
                                  unitType={fs.unit_type}
                                  locator={fs.locator}
                                  revisionContentHash={fs.revision_content_hash}
                                  revisionObservedAt={fs.revision_observed_at}
                                  lastCheckedAt={fs.last_checked_at}
                                  sourceObjectRevisionId={
                                    fs.source_object_revision_id
                                  }
                                  lastVerifiedAt={claim.last_verified_at}
                                  lastResolutionStatus={fs.last_resolution_status}
                                  revisionIsTombstone={fs.revision_is_tombstone}
                                  disabledByPolicyOrFence={mutationsLocked}
                                />
                              </div>
                            );
                          })}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
