"""Read-only Claim VerificationCalculator and deterministic support_graph_epoch (T-405A).

Computes ClaimVerification strictly read-only from ``public.v_claim_verification_summary``
plus active provenance, contributions, identity eligibility, deletion/policy fences, and
optional current-operation Plan C refetch matches. Never mutates persisted rows.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import psycopg

from career_memory_api.identities.postgres_service import (
    evaluate_identities_attribution_batch,
)
from career_memory_api.schema_contracts.enums import (
    ClaimAtomStatus,
    ClaimStatus,
    ClaimVerification,
)


def compute_support_graph_epoch(
    *,
    claim_id: str,
    claim_version: int,
    atoms_state: Sequence[Mapping[str, Any]],
    contribution_states: Sequence[Mapping[str, Any]],
    identity_states: Sequence[Mapping[str, Any]],
) -> str:
    """Compute canonical deterministic SHA-256 epoch over the complete Claim support graph."""
    normalized_atoms: list[dict[str, Any]] = []
    for atom in sorted(atoms_state, key=lambda a: str(a["atom_id"])):
        norm_supports: list[dict[str, Any]] = []
        for sup in sorted(atom.get("supports", ()), key=lambda s: str(s["cas_id"])):
            norm_fs = [
                {
                    "cu_hash": str(fs["cu_hash"]),
                    "cu_id": str(fs["cu_id"]),
                    "cu_policy_state": str(fs["cu_policy_state"]),
                    "fs_id": str(fs["fs_id"]),
                    "fs_status": str(fs["fs_status"]),
                    "fs_support_type": str(fs["fs_support_type"]),
                    "rev_hash": str(fs["rev_hash"]),
                    "rev_id": str(fs["rev_id"]),
                    "rev_is_tombstone": bool(fs["rev_is_tombstone"]),
                }
                for fs in sorted(sup.get("fact_supports", ()), key=lambda x: str(x["fs_id"]))
            ]
            norm_supports.append(
                {
                    "cas_id": str(sup["cas_id"]),
                    "cas_status": str(sup["cas_status"]),
                    "cas_support_type": str(sup["cas_support_type"]),
                    "fact_id": str(sup["fact_id"]),
                    "fact_status": str(sup["fact_status"]),
                    "fact_supports": norm_fs,
                    "fact_version": int(sup["fact_version"]),
                }
            )
        normalized_atoms.append(
            {
                "atom_id": str(atom["atom_id"]),
                "atom_status": str(atom["atom_status"]),
                "supports": norm_supports,
            }
        )

    normalized_contribs = [
        {
            "contribution_id": str(c["contribution_id"]),
            "identity_id": str(c["identity_id"]),
            "role": str(c["role"]),
            "status": str(c["status"]),
            "supports": sorted(
                (
                    {
                        "cs_id": str(cs["cs_id"]),
                        "cs_status": str(cs["cs_status"]),
                        "fact_id": str(cs["fact_id"]),
                    }
                    for cs in c.get("supports", ())
                ),
                key=lambda x: str(x["cs_id"]),
            ),
        }
        for c in sorted(contribution_states, key=lambda x: str(x["contribution_id"]))
    ]

    normalized_identities = [
        {
            "block_reason_code": (
                str(i["block_reason_code"]) if i.get("block_reason_code") is not None else None
            ),
            "can_support_source_verified": bool(i["can_support_source_verified"]),
            "can_support_user_confirmed": bool(i["can_support_user_confirmed"]),
            "identity_id": str(i["identity_id"]),
            "identity_status": str(i["identity_status"]),
            "identity_type": str(i["identity_type"]),
        }
        for i in sorted(identity_states, key=lambda x: str(x["identity_id"]))
    ]

    canonical = json.dumps(
        {
            "atoms": normalized_atoms,
            "claim_id": claim_id,
            "claim_version": int(claim_version),
            "contributions": normalized_contribs,
            "identities": normalized_identities,
        },
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return f"sha256:{hashlib.sha256(canonical.encode('utf-8')).hexdigest()}"


@dataclass(frozen=True, slots=True)
class ClaimVerificationEvaluation:
    """Read-only verification summary, epoch, and approvability diagnosis for one Claim."""

    claim_id: str
    claim_version: int
    claim_status: ClaimStatus
    computed_verification: ClaimVerification
    atom_count: int
    supported_atom_count: int
    user_confirmed_atom_count: int
    unsupported_atom_count: int
    stale_atom_count: int
    approvable: bool
    approval_block_reasons: tuple[str, ...]
    support_graph_epoch: str
    required_source_unit_ids: tuple[str, ...]
    has_identity_conflict: bool
    deletion_fenced: bool
    policy_blocked: bool


class VerificationCalculator:
    """Strictly read-only VerificationCalculator backed by PostgreSQL 18 views & provenance."""

    def evaluate_claims_batch(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        claim_ids: Sequence[str],
        current_op_matched_unit_ids: frozenset[str] | None = None,
    ) -> dict[str, ClaimVerificationEvaluation]:
        """Batch-evaluate many Claims in O(1) (~8) SQL round-trips with exact parity to single eval."""
        ordered_ids = list(dict.fromkeys(str(cid) for cid in claim_ids))
        if not ordered_ids:
            return {}

        # 1. Load claim metadata rows
        cur.execute(
            """
            SELECT
                c.id::text,
                c.event_id::text,
                c.version,
                c.status,
                c.last_verification_run_id::text
            FROM public.claims c
            WHERE c.workspace_id = %s::uuid
              AND c.id = ANY(%s::uuid[])
            """,
            (workspace_id, ordered_ids),
        )
        claim_meta: dict[str, tuple[str, int, ClaimStatus, str | None]] = {}
        for row in cur.fetchall():
            claim_meta[str(row[0])] = (
                str(row[1]),
                int(row[2]),
                ClaimStatus(str(row[3])),
                str(row[4]) if row[4] is not None else None,
            )
        found_claim_ids = [cid for cid in ordered_ids if cid in claim_meta]
        if not found_claim_ids:
            return {}

        # 2. Load all atoms across all claims in the batch
        cur.execute(
            """
            SELECT id::text, claim_id::text, ordinal, atom_type, status
            FROM public.claim_atoms
            WHERE workspace_id = %s::uuid
              AND claim_id = ANY(%s::uuid[])
            ORDER BY claim_id ASC, ordinal ASC, id ASC
            """,
            (workspace_id, found_claim_ids),
        )
        atom_rows_by_claim: dict[str, list[tuple[str, int, str, ClaimAtomStatus]]] = {
            cid: [] for cid in found_claim_ids
        }
        all_atom_ids: list[str] = []
        atom_status_global: dict[str, ClaimAtomStatus] = {}
        atom_claim_map: dict[str, str] = {}
        for ar in cur.fetchall():
            aid = str(ar[0])
            cid = str(ar[1])
            astatus = ClaimAtomStatus(str(ar[4]))
            atom_rows_by_claim.setdefault(cid, []).append((aid, int(ar[2]), str(ar[3]), astatus))
            all_atom_ids.append(aid)
            atom_status_global[aid] = astatus
            atom_claim_map[aid] = cid

        # 3 & 4. Load claim_atom_support -> facts and fact_support -> provenance in 2 batched queries
        supports_by_atom: dict[str, list[dict[str, Any]]] = {aid: [] for aid in all_atom_ids}
        referenced_identities_by_claim: dict[str, set[str]] = {cid: set() for cid in found_claim_ids}
        required_units_by_claim: dict[str, set[str]] = {cid: set() for cid in found_claim_ids}
        policy_blocked_by_claim: dict[str, bool] = {cid: False for cid in found_claim_ids}
        referenced_resources_by_claim: dict[str, set[str]] = {cid: set() for cid in found_claim_ids}

        if all_atom_ids:
            cur.execute(
                """
                SELECT
                    cas.id::text,
                    cas.claim_atom_id::text,
                    cas.status,
                    cas.support_type,
                    f.id::text,
                    f.version,
                    f.status,
                    f.subject_identity_id::text
                FROM public.claim_atom_support cas
                INNER JOIN public.facts f
                    ON f.workspace_id = cas.workspace_id
                   AND f.id = cas.fact_id
                WHERE cas.workspace_id = %s::uuid
                  AND cas.claim_atom_id = ANY(%s::uuid[])
                ORDER BY cas.id ASC
                """,
                (workspace_id, all_atom_ids),
            )
            cas_rows = cur.fetchall()
            all_fact_ids = sorted({str(r[4]) for r in cas_rows})
            for r in cas_rows:
                if r[7] is not None:
                    cid = atom_claim_map[str(r[1])]
                    referenced_identities_by_claim[cid].add(str(r[7]))

            fs_by_fact: dict[str, list[dict[str, Any]]] = {}
            fact_policy_blocked: dict[str, bool] = {}
            fact_resources: dict[str, set[str]] = {}
            if all_fact_ids:
                cur.execute(
                    """
                    SELECT
                        fs.id::text,
                        fs.fact_id::text,
                        fs.status,
                        fs.support_type,
                        cu.id::text,
                        cu.content_hash,
                        cu.policy_state,
                        rev.id::text,
                        rev.content_hash,
                        rev.is_tombstone,
                        so.source_resource_id::text,
                        sr.status,
                        sr.visibility,
                        sa.status
                    FROM public.fact_support fs
                    INNER JOIN public.content_units cu
                        ON cu.workspace_id = fs.workspace_id
                       AND cu.id = fs.content_unit_id
                    INNER JOIN public.source_object_revisions rev
                        ON rev.workspace_id = cu.workspace_id
                       AND rev.id = cu.source_object_revision_id
                    INNER JOIN public.source_objects so
                        ON so.workspace_id = rev.workspace_id
                       AND so.id = rev.source_object_id
                    INNER JOIN public.source_resources sr
                        ON sr.workspace_id = so.workspace_id
                       AND sr.id = so.source_resource_id
                    INNER JOIN public.source_accounts sa
                        ON sa.workspace_id = sr.workspace_id
                       AND sa.id = sr.source_account_id
                    WHERE fs.workspace_id = %s::uuid
                      AND fs.fact_id = ANY(%s::uuid[])
                    ORDER BY fs.id ASC
                    """,
                    (workspace_id, all_fact_ids),
                )
                for frow in cur.fetchall():
                    fid = str(frow[1])
                    cu_id = str(frow[4])
                    cu_policy = str(frow[6])
                    rev_tomb = bool(frow[9])
                    res_id = str(frow[10])
                    res_status = str(frow[11])
                    res_vis = str(frow[12])
                    acc_status = str(frow[13])
                    fact_resources.setdefault(fid, set()).add(res_id)

                    fs_entry = {
                        "fs_id": str(frow[0]),
                        "fs_status": str(frow[2]),
                        "fs_support_type": str(frow[3]),
                        "cu_id": cu_id,
                        "cu_hash": str(frow[5]),
                        "cu_policy_state": cu_policy,
                        "rev_id": str(frow[7]),
                        "rev_hash": str(frow[8]),
                        "rev_is_tombstone": rev_tomb,
                    }
                    fs_by_fact.setdefault(fid, []).append(fs_entry)

                    if str(frow[2]) == "ACTIVE" and str(frow[3]) == "DIRECT":
                        if (
                            cu_policy != "ACTIVE"
                            or rev_tomb
                            or res_status != "ACTIVE"
                            or res_vis != "PUBLIC"
                            or acc_status != "ACTIVE"
                        ):
                            fact_policy_blocked[fid] = True

            for r in cas_rows:
                cas_id = str(r[0])
                aid = str(r[1])
                cid = atom_claim_map[aid]
                cas_status = str(r[2])
                cas_stype = str(r[3])
                fid = str(r[4])
                f_ver = int(r[5])
                f_status = str(r[6])
                f_supports = fs_by_fact.get(fid, [])
                if fact_policy_blocked.get(fid):
                    policy_blocked_by_claim[cid] = True
                if fid in fact_resources:
                    referenced_resources_by_claim[cid].update(fact_resources[fid])

                supports_by_atom[aid].append(
                    {
                        "cas_id": cas_id,
                        "cas_status": cas_status,
                        "cas_support_type": cas_stype,
                        "fact_id": fid,
                        "fact_version": f_ver,
                        "fact_status": f_status,
                        "fact_supports": f_supports,
                    }
                )
                if (
                    atom_status_global.get(aid) is ClaimAtomStatus.SUPPORTED
                    and cas_status == "ACTIVE"
                    and cas_stype == "DIRECT"
                    and f_status == "SUPPORTED"
                ):
                    for fs in f_supports:
                        if fs["fs_status"] == "ACTIVE" and fs["fs_support_type"] == "DIRECT":
                            required_units_by_claim[cid].add(str(fs["cu_id"]))

        # 5 & 6. Load contributions & contribution_support across all distinct event_ids
        distinct_event_ids = sorted({claim_meta[cid][0] for cid in found_claim_ids})
        cur.execute(
            """
            SELECT id::text, event_id::text, identity_id::text, role, status
            FROM public.contributions
            WHERE workspace_id = %s::uuid
              AND event_id = ANY(%s::uuid[])
            ORDER BY id ASC
            """,
            (workspace_id, distinct_event_ids),
        )
        contrib_rows = cur.fetchall()
        contrib_rows_by_event: dict[str, list[tuple[str, str, str, str]]] = {
            eid: [] for eid in distinct_event_ids
        }
        all_contrib_ids: list[str] = []
        for r in contrib_rows:
            cid_c = str(r[0])
            eid = str(r[1])
            contrib_rows_by_event.setdefault(eid, []).append((cid_c, str(r[2]), str(r[3]), str(r[4])))
            all_contrib_ids.append(cid_c)

        for cid in found_claim_ids:
            ev_id = claim_meta[cid][0]
            for _, ident_id, _, _ in contrib_rows_by_event.get(ev_id, []):
                referenced_identities_by_claim[cid].add(ident_id)

        cs_by_contrib: dict[str, list[dict[str, Any]]] = {}
        if all_contrib_ids:
            cur.execute(
                """
                SELECT id::text, contribution_id::text, fact_id::text, status
                FROM public.contribution_support
                WHERE workspace_id = %s::uuid
                  AND contribution_id = ANY(%s::uuid[])
                ORDER BY id ASC
                """,
                (workspace_id, all_contrib_ids),
            )
            for cs_row in cur.fetchall():
                cs_by_contrib.setdefault(str(cs_row[1]), []).append(
                    {
                        "cs_id": str(cs_row[0]),
                        "fact_id": str(cs_row[2]),
                        "cs_status": str(cs_row[3]),
                    }
                )

        # 7. Batch-evaluate ALL referenced identities in 2 queries total
        all_identity_ids = sorted(
            {iid for idset in referenced_identities_by_claim.values() for iid in idset}
        )
        elig_by_id = evaluate_identities_attribution_batch(cur, workspace_id, all_identity_ids)

        # 8. Inverted deletion_jobs fence check across all events & referenced resources (1 query!)
        cur.execute(
            """
            SELECT DISTINCT source_resource_id::text
            FROM public.deletion_jobs
            WHERE workspace_id = %s::uuid
              AND status IN ('PENDING', 'RUNNING', 'PARTIAL')
            """,
            (workspace_id,),
        )
        active_fenced_resources = {str(r[0]) for r in cur.fetchall()}

        event_resources: dict[str, set[str]] = {}
        if active_fenced_resources and distinct_event_ids:
            cur.execute(
                """
                SELECT we.id::text, so.source_resource_id::text
                FROM public.work_events we
                INNER JOIN public.source_objects so
                    ON so.workspace_id = we.workspace_id
                   AND so.id = we.primary_anchor_source_object_id
                WHERE we.workspace_id = %s::uuid
                  AND we.id = ANY(%s::uuid[])
                UNION
                SELECT em.event_id::text, so.source_resource_id::text
                FROM public.event_memberships em
                INNER JOIN public.source_objects so
                    ON so.workspace_id = em.workspace_id
                   AND so.id = em.source_object_id
                WHERE em.workspace_id = %s::uuid
                  AND em.event_id = ANY(%s::uuid[])
                  AND em.status = 'ACTIVE'
                """,
                (workspace_id, distinct_event_ids, workspace_id, distinct_event_ids),
            )
            for ev_id_row, res_id_row in cur.fetchall():
                event_resources.setdefault(str(ev_id_row), set()).add(str(res_id_row))

        # Assemble exact ClaimVerificationEvaluation per claim
        results: dict[str, ClaimVerificationEvaluation] = {}
        for claim_id in found_claim_ids:
            event_id, claim_version, claim_status, last_verif_run_id = claim_meta[claim_id]
            c_atoms = atom_rows_by_claim.get(claim_id, [])
            atom_ids = [a[0] for a in c_atoms]
            atom_status_map = {a[0]: a[3] for a in c_atoms}

            unsupported_count = sum(
                1 for st in atom_status_map.values() if st is ClaimAtomStatus.UNSUPPORTED
            )
            stale_count = sum(1 for st in atom_status_map.values() if st is ClaimAtomStatus.STALE)
            supported_count = sum(
                1 for st in atom_status_map.values() if st is ClaimAtomStatus.SUPPORTED
            )
            user_confirmed_count = sum(
                1 for st in atom_status_map.values() if st is ClaimAtomStatus.USER_CONFIRMED
            )

            contribution_states = [
                {
                    "contribution_id": c_id,
                    "identity_id": c_ident,
                    "role": c_role,
                    "status": c_st,
                    "supports": cs_by_contrib.get(c_id, []),
                }
                for c_id, c_ident, c_role, c_st in contrib_rows_by_event.get(event_id, [])
            ]

            identity_states: list[dict[str, Any]] = []
            has_identity_conflict = False
            for ident_id in sorted(referenced_identities_by_claim[claim_id]):
                elig = elig_by_id[ident_id]
                identity_states.append(
                    {
                        "identity_id": elig.identity_id,
                        "identity_type": elig.identity_type.value,
                        "identity_status": elig.identity_status.value,
                        "can_support_source_verified": elig.can_support_source_verified,
                        "can_support_user_confirmed": elig.can_support_user_confirmed,
                        "block_reason_code": (
                            elig.block_reason_code.value
                            if elig.block_reason_code is not None
                            else None
                        ),
                    }
                )
                if not elig.can_support_source_verified and elig.block_reason_code is not None:
                    if elig.active_conflicted_mapping_count > 0 or not elig.can_support_user_confirmed:
                        has_identity_conflict = True

            linked_res = referenced_resources_by_claim[claim_id] | event_resources.get(event_id, set())
            deletion_fenced = bool(active_fenced_resources and (linked_res & active_fenced_resources))
            policy_blocked = policy_blocked_by_claim[claim_id]
            required_unit_ids = required_units_by_claim[claim_id]

            atoms_state = [
                {
                    "atom_id": a_id,
                    "atom_status": a_st.value,
                    "supports": supports_by_atom.get(a_id, []),
                }
                for a_id, _, _, a_st in c_atoms
            ]
            epoch = compute_support_graph_epoch(
                claim_id=claim_id,
                claim_version=claim_version,
                atoms_state=atoms_state,
                contribution_states=contribution_states,
                identity_states=identity_states,
            )

            view_atom_count = len(c_atoms)
            view_source_backed = 0
            view_user_confirmed = 0
            unverified_atom_present = False
            for aid in atom_ids:
                astatus = atom_status_map[aid]
                atom_sups = supports_by_atom.get(aid, [])
                has_direct_source = False
                has_cas_contradicts = False
                has_fs_contradicts = False
                for sup in atom_sups:
                    if sup["cas_status"] != "ACTIVE":
                        continue
                    if sup["cas_support_type"] == "CONTRADICTS":
                        has_cas_contradicts = True
                    f_sups = sup["fact_supports"]
                    for fs in f_sups:
                        if fs["fs_status"] == "ACTIVE" and fs["fs_support_type"] == "CONTRADICTS":
                            has_fs_contradicts = True
                    if (
                        astatus is ClaimAtomStatus.SUPPORTED
                        and sup["cas_support_type"] == "DIRECT"
                        and sup["fact_status"] == "SUPPORTED"
                    ):
                        for fs in f_sups:
                            if (
                                fs["fs_status"] == "ACTIVE"
                                and fs["fs_support_type"] == "DIRECT"
                                and fs["cu_policy_state"] == "ACTIVE"
                                and not fs["rev_is_tombstone"]
                            ):
                                has_direct_source = True
                is_source_backed = (
                    astatus is ClaimAtomStatus.SUPPORTED
                    and has_direct_source
                    and not has_cas_contradicts
                    and not has_fs_contradicts
                )
                if is_source_backed:
                    view_source_backed += 1
                if astatus is ClaimAtomStatus.USER_CONFIRMED:
                    view_user_confirmed += 1
                if not is_source_backed and astatus is not ClaimAtomStatus.USER_CONFIRMED:
                    unverified_atom_present = True

            if view_atom_count == 0 or unverified_atom_present:
                view_verification = ClaimVerification.UNVERIFIED
            elif view_source_backed == view_atom_count:
                view_verification = ClaimVerification.SOURCE_VERIFIED
            elif view_user_confirmed == view_atom_count:
                view_verification = ClaimVerification.USER_CONFIRMED
            else:
                view_verification = ClaimVerification.MIXED

            computed = view_verification
            if (
                claim_status is ClaimStatus.STALE
                or stale_count > 0
                or unsupported_count > 0
                or view_atom_count == 0
                or policy_blocked
                or deletion_fenced
            ):
                computed = ClaimVerification.UNVERIFIED
            elif computed is ClaimVerification.SOURCE_VERIFIED:
                if has_identity_conflict or view_source_backed != view_atom_count:
                    computed = ClaimVerification.UNVERIFIED
                elif current_op_matched_unit_ids is not None and not required_unit_ids.issubset(
                    current_op_matched_unit_ids
                ):
                    computed = ClaimVerification.UNVERIFIED

            block_reasons: list[str] = []
            if claim_status is ClaimStatus.APPROVED:
                block_reasons.append("CLAIM_ALREADY_APPROVED")
            elif claim_status is ClaimStatus.STALE:
                block_reasons.append("CLAIM_STALE")
            elif claim_status is ClaimStatus.DRAFT:
                block_reasons.append(
                    "UNVALIDATED_AFTER_EDIT" if claim_version > 1 else "CLAIM_NOT_VALIDATED"
                )
            elif claim_status is ClaimStatus.DRAFT_INVALID:
                block_reasons.append("CLAIM_DRAFT_INVALID")
            elif claim_status in (ClaimStatus.REJECTED, ClaimStatus.SUPERSEDED):
                block_reasons.append(f"CLAIM_{claim_status.value}")

            if view_atom_count == 0:
                block_reasons.append("NO_CLAIM_ATOMS")
            if unsupported_count > 0:
                block_reasons.append("UNSUPPORTED_ATOMS_PRESENT")
            if stale_count > 0:
                block_reasons.append("STALE_ATOMS_PRESENT")
            if last_verif_run_id is None:
                block_reasons.append("MISSING_VALIDATION_RUN")
            if has_identity_conflict:
                block_reasons.append("IDENTITY_CONFLICT")
            if deletion_fenced:
                block_reasons.append("DELETION_PENDING")
            if policy_blocked:
                block_reasons.append("SOURCE_POLICY_BLOCKED")
            if computed is ClaimVerification.UNVERIFIED and "CLAIM_NOT_VALIDATED" not in block_reasons:
                if "UNVERIFIED_CLAIM" not in block_reasons and not block_reasons:
                    block_reasons.append("UNVERIFIED_CLAIM")

            approvable = (
                claim_status is ClaimStatus.SUPPORT_VALIDATED
                and len(block_reasons) == 0
                and computed
                in (
                    ClaimVerification.SOURCE_VERIFIED,
                    ClaimVerification.USER_CONFIRMED,
                    ClaimVerification.MIXED,
                )
            )

            results[claim_id] = ClaimVerificationEvaluation(
                claim_id=claim_id,
                claim_version=claim_version,
                claim_status=claim_status,
                computed_verification=computed,
                atom_count=view_atom_count,
                supported_atom_count=supported_count,
                user_confirmed_atom_count=user_confirmed_count,
                unsupported_atom_count=unsupported_count,
                stale_atom_count=stale_count,
                approvable=approvable,
                approval_block_reasons=tuple(block_reasons),
                support_graph_epoch=epoch,
                required_source_unit_ids=tuple(sorted(required_unit_ids)),
                has_identity_conflict=has_identity_conflict,
                deletion_fenced=deletion_fenced,
                policy_blocked=policy_blocked,
            )

        return results

    def evaluate_claim(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        claim_id: str,
        current_op_matched_unit_ids: frozenset[str] | None = None,
    ) -> ClaimVerificationEvaluation:
        batch = self.evaluate_claims_batch(
            cur,
            workspace_id=workspace_id,
            claim_ids=[claim_id],
            current_op_matched_unit_ids=current_op_matched_unit_ids,
        )
        ev = batch.get(str(claim_id))
        if ev is None:
            raise LookupError(f"Claim {claim_id} not found in workspace {workspace_id}.")
        return ev


__all__ = [
    "ClaimVerificationEvaluation",
    "VerificationCalculator",
    "compute_support_graph_epoch",
]
