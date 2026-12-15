"""BYOK Multi-Provider Stage 2A/2B Fact Extraction & Stage 3A/3B/3C Claim Pipeline.

Guarantees:
- Ephemeral user API keys are NEVER persisted to PostgreSQL, audit logs, or generation_runs.
- Consent acknowledgement (``X-CM-AI-Consent-Ack: true``) is enforced fail-closed (0 calls without it).
- Strictly PUBLIC repositories only (PRIVATE / inactive / deletion-fenced resources fail closed).
- Zero DB connections held across external GitHub refetch or LLM HTTP calls.
- Stage 2A supports BOTH Plan C refetched ``content_units`` (producing ``SUPPORTED`` facts with
  verified ``cm-locator-v1`` ``fact_support``) AND verified-metadata fallback when ``content_units``
  are absent or yield 0 extractable spans (producing honest ``USER_CONFIRMED`` facts without ever
  fabricating ``SOURCE_VERIFIED`` provenance).
- Stage 3A/3B/3C validates outputs against T-106 JSON schemas (``claim_draft``,
  ``claim_atomization``, ``claim_support_validation``) with pairwise distinct stage run IDs,
  hallucination guards, and deterministic ``ClaimSupportValidator`` verification.
"""

from __future__ import annotations

import hashlib
import json
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from contextlib import AbstractContextManager
from datetime import UTC, datetime
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

from career_memory_api.auth.postgres_guard import workspace_scoped_transaction
from career_memory_api.authz import WorkspaceAccessContext
from career_memory_api.canonicalization import (
    CANONICALIZATION_VERSION,
    build_span_locator,
)
from career_memory_api.claims.atomizer import (
    CLAIM_ATOMIZATION_SCHEMA_ID,
    ClaimAtomDraftItem,
    compute_atomization_input_hash,
)
from career_memory_api.claims.context_builder import EligibleFactContextItem
from career_memory_api.claims.generator import (
    CLAIM_DRAFT_SCHEMA_ID,
    _check_manifest_hallucination_guards,
    compute_claim_generation_input_hash,
)
from career_memory_api.claims.models import (
    ClaimDetailResponse,
    ClaimError,
    ClaimGenerationStatus,
    GenerateEventClaimsRequest,
    GenerateEventClaimsResponse,
    RevalidateClaimRequest,
)
from career_memory_api.claims.postgres_service import (
    PostgresClaimService,
    _compute_fingerprint,
    _extract_metric_details,
)
from career_memory_api.claims.validator import (
    CLAIM_SUPPORT_VALIDATION_SCHEMA_ID,
    AtomFactBindingDraft,
    AtomValidationOutcome,
    ClaimSupportValidator,
    ContributionEvidenceSnapshot,
    FactEvidenceSnapshot,
    compute_claim_validation_input_hash,
)
from career_memory_api.conformance.ai_schemas import (
    SCHEMA_PACKAGE_VERSION,
    FactPromotionDecision,
    compute_expected_claim_verification,
    validate_stage_payload,
)
from career_memory_api.facts.extractor import (
    FACT_CANDIDATE_SCHEMA_ID,
    _is_binary_or_unextractable_text,
)
from career_memory_api.facts.models import (
    FactError,
    FactSemanticAttributes,
    FactSummaryItem,
    MetricDetailsModel,
    extract_semantic_attributes,
    verify_locator_in_unit_text,
)
from career_memory_api.facts.normalizer import build_canonical_fact_key
from career_memory_api.facts.postgres_service import PostgresFactService
from career_memory_api.facts.validator import FACT_SUPPORT_VALIDATION_SCHEMA_ID
from career_memory_api.jobs.models import AuditActorType
from career_memory_api.llm_gate import (
    BoundedStageRunner,
    HostedLlmApprovalConfig,
    LlmPolicyGate,
    LlmStageCode,
    assert_no_raw_text_or_secret_keys,
)
from career_memory_api.llm_gate.models import DEFAULT_FREE_ALTERNATIVES
from career_memory_api.resolver.models import (
    RefetchRequestInput,
    ResolutionStatus,
    format_utc_timestamp,
)
from career_memory_api.resolver.service import RefetchResolverService
from career_memory_api.schema_contracts.enums import (
    ClaimAtomStatus,
    ClaimAtomType,
    ClaimStatus,
    ContributionStatus,
    FactStatus,
    FactType,
    GenerationRunStatus,
    GenerationRunType,
    ResourceVisibility,
    ReviewActionType,
    SupportType,
    SupportValidator,
    WorkEventAnchorMode,
    WorkEventStatus,
)
from career_memory_api.schema_contracts.metadata_guard import assert_no_forbidden_raw_keys
from career_memory_api.work_events.models import extract_activity_summary
from career_memory_api.workspace_resources import WorkspaceResourceNotFoundError

from .client import ByokOpenAiCompatibleClient
from .models import (
    ByokErrorCode,
    ByokFactExtractionResponse,
    ByokLlmConfig,
    ByokLlmError,
    redact_byok_secrets,
)

ConnectionFactory = Callable[[], AbstractContextManager[psycopg.Connection]]

BYOK_FACT_EXTRACTOR_VERSION = "byok-fact-extractor-v1"
BYOK_FACT_EXTRACTOR_PROMPT_VERSION = "byok-fact-extractor-prompt-v1"
BYOK_FACT_VALIDATOR_VERSION = "byok-fact-validator-v1"
BYOK_FACT_VALIDATOR_PROMPT_VERSION = "byok-fact-validator-prompt-v1"

BYOK_CLAIM_GENERATOR_VERSION = "byok-claim-generator-v1"
BYOK_CLAIM_GENERATOR_PROMPT_VERSION = "byok-claim-generator-prompt-v1"
BYOK_CLAIM_ATOMIZER_VERSION = "byok-claim-atomizer-v1"
BYOK_CLAIM_ATOMIZER_PROMPT_VERSION = "byok-claim-atomizer-prompt-v1"
BYOK_CLAIM_VALIDATOR_VERSION = "byok-claim-validator-v1"
BYOK_CLAIM_VALIDATOR_PROMPT_VERSION = "byok-claim-validator-prompt-v1"

_MAX_EPHEMERAL_PROMPT_BYTES = 16 * 1024

_FACT_TYPE_ALIASES: dict[str, FactType] = {
    "PROBLEM": FactType.PROBLEM,
    "ACTION": FactType.ACTION,
    "SCOPE": FactType.ACTION,
    "TECHNOLOGY": FactType.TECHNOLOGY,
    "RESULT": FactType.RESULT,
    "OUTCOME": FactType.RESULT,
    "ROLE": FactType.ROLE,
    "METRIC": FactType.METRIC,
}

_ATOM_TYPE_ALIASES: dict[str, ClaimAtomType] = {
    "PROBLEM": ClaimAtomType.PROBLEM,
    "ACTION": ClaimAtomType.ACTION,
    "SCOPE": ClaimAtomType.ACTION,
    "TECHNOLOGY": ClaimAtomType.TECHNOLOGY,
    "RESULT": ClaimAtomType.RESULT,
    "OUTCOME": ClaimAtomType.RESULT,
    "ROLE": ClaimAtomType.ROLE,
    "METRIC": ClaimAtomType.METRIC,
}


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _parse_uuid_or_none(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError, AttributeError):
        return None


def _sha256_json(payload: Mapping[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return f"sha256:{hashlib.sha256(canonical.encode('utf-8')).hexdigest()}"


def _coerce_fact_type(raw: Any) -> FactType:
    cleaned = str(raw or "").strip().upper()
    return _FACT_TYPE_ALIASES.get(cleaned, FactType.ACTION)


def _coerce_atom_type(raw: Any) -> ClaimAtomType:
    cleaned = str(raw or "").strip().upper()
    return _ATOM_TYPE_ALIASES.get(cleaned, ClaimAtomType.ACTION)


def _coerce_confidence(raw: Any, default: float = 0.8) -> float:
    try:
        val = float(raw)
        if 0.0 <= val <= 1.0:
            return round(val, 4)
    except (TypeError, ValueError):
        pass
    return default


def _sanitize_short_text(value: Any, *, max_len: int, api_key: str) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    cleaned = redact_byok_secrets(raw, api_key=api_key)
    cleaned = " ".join(cleaned.split())
    return cleaned[:max_len]


def _coerce_metric_details(raw: Any) -> MetricDetailsModel | None:
    if not isinstance(raw, Mapping):
        return None
    try:
        return MetricDetailsModel.model_validate(dict(raw))
    except Exception:  # noqa: BLE001
        return None


def _coerce_semantic(raw: Mapping[str, Any], *, metric: MetricDetailsModel | None) -> FactSemanticAttributes:
    try:
        return extract_semantic_attributes(raw, metric_details=metric)
    except Exception:  # noqa: BLE001
        return FactSemanticAttributes()


def _locate_span_in_unit(unit_text: str, hint: str | None) -> dict[str, Any]:
    """Compute a verified ``cm-locator-v1`` span locator inside ``unit_text`` (hint is discarded)."""
    if not unit_text:
        raise ValueError("unit_text must be non-empty.")
    start = 0
    end = min(len(unit_text), 4000)
    if hint and hint.strip():
        needle = hint.strip()
        pos = unit_text.find(needle)
        if pos == -1:
            pos = unit_text.lower().find(needle.lower())
        if pos != -1:
            start = pos
            end = min(len(unit_text), pos + len(needle))
    if end <= start:
        start = 0
        end = len(unit_text)
    locator = build_span_locator(unit_text, start, end).to_dict()
    return locator


def _truncate_utf8(text: str, max_bytes: int) -> str:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", errors="ignore")


class ByokLlmPipelineService:
    """Orchestrates ephemeral BYOK Stage 2A/2B Fact Extraction and Stage 3A/3B/3C Claim Generation."""

    def __init__(
        self,
        *,
        api_connection_factory: ConnectionFactory,
        client: ByokOpenAiCompatibleClient,
        resolver: RefetchResolverService | None,
        fact_service: PostgresFactService,
        claim_service: PostgresClaimService,
        search_indexer: Any | None = None,
        now_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self._api_connection_factory = api_connection_factory
        self._client = client
        self._resolver = resolver
        self._fact_service = fact_service
        self._claim_service = claim_service
        self._search_indexer = search_indexer
        self._now_fn = now_fn or _utc_now
        # Standalone Stage 3C deterministic evaluator for adversarial claim validation
        dummy_runner = BoundedStageRunner(
            policy_gate=LlmPolicyGate(approval_config=HostedLlmApprovalConfig())
        )
        self._deterministic_claim_validator = ClaimSupportValidator(stage_runner=dummy_runner)

    # =========================================================================
    # 1. Stage 2A/2B BYOK Fact Extraction (POST /v1/facts/extractions)
    # =========================================================================
    def extract_event_facts_byok(
        self,
        access: WorkspaceAccessContext,
        *,
        event_id: str,
        config: ByokLlmConfig,
        preloaded_event_info: dict[str, Any] | None = None,
        out_matched_unit_ids: set[str] | None = None,
    ) -> ByokFactExtractionResponse:
        """Extract grounded facts for a WorkEvent using user-supplied BYOK LLM credentials."""
        evt_uuid = _parse_uuid_or_none(event_id)
        if evt_uuid is None:
            raise WorkspaceResourceNotFoundError()

        if not config.consent_acknowledged:
            return ByokFactExtractionResponse(
                event_id=evt_uuid,
                status="MANUAL_ONLY_BLOCKED",
                reason_code=ByokErrorCode.AI_CONSENT_REQUIRED.value,
                facts_created=0,
                facts=[],
            )

        # Tx 1 (read-only): check membership, event existence, PUBLIC repo policy, deletion fence, content_units
        if preloaded_event_info is not None:
            event_info = preloaded_event_info
        else:
            with self._api_connection_factory() as conn:
                with workspace_scoped_transaction(conn, access) as cur:
                    self._fact_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                    event_info = self._load_event_and_policy_context_in_tx(
                        cur, workspace_id=access.workspace_id, event_id=evt_uuid, for_claims=False
                    )

        # DB connection is now released BEFORE any external GitHub refetch or LLM HTTPS call!
        # Path A: Try active content_units via Plan C RefetchResolverService first
        unit_rows: list[dict[str, str]] = event_info["content_units"]
        if unit_rows and self._resolver is not None:
            path_a_resp = self._extract_facts_from_content_units_byok(
                access,
                event_info=event_info,
                config=config,
                out_matched_unit_ids=out_matched_unit_ids,
            )
            if path_a_resp is not None:
                return path_a_resp

        # Path B: Verified-Metadata Fallback (empty content_units or 0 extractable refetched spans)
        return self._extract_facts_from_metadata_byok(
            access,
            event_info=event_info,
            config=config,
        )

    def _extract_facts_from_content_units_byok(
        self,
        access: WorkspaceAccessContext,
        *,
        event_info: dict[str, Any],
        config: ByokLlmConfig,
        out_matched_unit_ids: set[str] | None = None,
    ) -> ByokFactExtractionResponse | None:
        """Path A: Ephemeral Plan C refetch -> Stage 2A extraction -> Stage 2B validation -> SUPPORTED."""
        assert self._resolver is not None
        evt_uuid: str = event_info["event_id"]
        unit_rows: list[dict[str, str]] = event_info["content_units"]
        op_id = f"byok-stage2-{evt_uuid}-{uuid.uuid4()}"

        resolved_units: list[dict[str, Any]] = []
        refetch_started = time.perf_counter()
        with self._resolver.open_operation_session(access, operation_id=op_id) as session:
            for uinfo in unit_rows:
                if len(resolved_units) >= 4 or (time.perf_counter() - refetch_started) >= 8.0:
                    break
                try:
                    resolution = self._resolver.resolve_unit(
                        session,
                        RefetchRequestInput(
                            access=access,
                            content_unit_id=uinfo["content_unit_id"],
                            operation_id=session.operation_id,
                            expected_revision_hash=uinfo["revision_hash"],
                            expected_unit_hash=uinfo["unit_hash"],
                            include_context=False,
                        ),
                    )
                except Exception:  # noqa: BLE001
                    continue
                if resolution.metadata.status is not ResolutionStatus.MATCHED:
                    continue
                if out_matched_unit_ids is not None:
                    out_matched_unit_ids.add(uinfo["content_unit_id"])
                text = ""
                if resolution.ephemeral_unit is not None:
                    text = resolution.ephemeral_unit.text
                elif resolution.ephemeral_span is not None:
                    text = resolution.ephemeral_span.text
                if not text or not text.strip() or _is_binary_or_unextractable_text(text):
                    continue
                resolved_units.append(
                    {
                        "info": uinfo,
                        "text": text,
                    }
                )

            if not resolved_units:
                return None

            # Stage 2A: Extract 1..4 grounded facts from ephemeral unit text
            extractor_run_id = str(uuid.uuid4())
            validator_run_id = str(uuid.uuid4())
            while validator_run_id == extractor_run_id:
                validator_run_id = str(uuid.uuid4())

            ephemeral_sections: list[str] = []
            remaining_bytes = _MAX_EPHEMERAL_PROMPT_BYTES
            for idx, item in enumerate(resolved_units):
                chunk = _truncate_utf8(item["text"], max(1024, remaining_bytes // max(1, len(resolved_units) - idx)))
                ephemeral_sections.append(
                    f"[UNIT {idx} | type={item['info']['unit_type']}]\n{chunk}"
                )
                remaining_bytes = max(0, remaining_bytes - len(chunk.encode("utf-8")))

            system_prompt_2a = (
                "You are a strict career evidence fact extractor. Extract 1 to 4 factual, verifiable "
                "engineering facts strictly grounded in the provided ephemeral GitHub source text. "
                "NEVER invent metrics, percentages, production traffic claims, or leadership titles not "
                "explicitly present in the source text. Write predicate and object_text clearly in Korean "
                "(keeping technical identifiers/libraries in their original English spelling). "
                "Allowed fact_type values: PROBLEM, ACTION, TECHNOLOGY, RESULT, ROLE, METRIC. "
                "Use METRIC ONLY when all 6 fields (value, unit, period, source_basis, environment_scope, "
                "measurement_scope) are explicitly stated in the source; otherwise use RESULT or ACTION. "
                "Reply strictly as a JSON object: "
                '{"facts": [{"unit_index": 0, "fact_type": "ACTION", "predicate": "...", '
                '"object_text": "...", "evidence_substring": "exact short phrase from unit text", '
                '"confidence": 0.9, "completion_state": "COMPLETED", "scope": "UNSPECIFIED", '
                '"environment_scope": "UNSPECIFIED", "causal_basis": "UNSPECIFIED", '
                '"metric_details": null}]}.'
            )
            user_prompt_2a = (
                f"WorkEvent Title: {event_info['title']}\n\n"
                + "\n\n".join(ephemeral_sections)
            )

            ext_input_hash = _sha256_json(
                {
                    "event_id": evt_uuid,
                    "unit_hashes": [r["info"]["unit_hash"] for r in resolved_units],
                    "extractor_version": BYOK_FACT_EXTRACTOR_VERSION,
                    "prompt_version": BYOK_FACT_EXTRACTOR_PROMPT_VERSION,
                }
            )
            ext_input_versions: dict[str, Any] = {
                "source_revision_ids": sorted({r["info"]["source_object_revision_id"] for r in resolved_units}),
                "source_revision_hashes": sorted({r["info"]["revision_hash"] for r in resolved_units}),
                "content_unit_ids": [r["info"]["content_unit_id"] for r in resolved_units],
                "content_unit_hashes": [r["info"]["unit_hash"] for r in resolved_units],
                "canonicalization_version": CANONICALIZATION_VERSION,
                "schema_version": SCHEMA_PACKAGE_VERSION,
            }

            try:
                chat_2a = self._client.complete_json(
                    config,
                    system_prompt=system_prompt_2a,
                    user_prompt=user_prompt_2a,
                    max_tokens=2048,
                    temperature=0.1,
                )
            except ByokLlmError as exc:
                self._record_failed_generation_run(
                    access,
                    run_id=extractor_run_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.FACT_CANDIDATE_EXTRACTION,
                    input_artifact_versions=ext_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_FACT_EXTRACTOR_PROMPT_VERSION,
                    algorithm_version=BYOK_FACT_EXTRACTOR_VERSION,
                    input_hash=ext_input_hash,
                    error_code=exc.error_code.value,
                    extra_meta={"extraction_source": "content_unit_byok", "provider": config.provider.value},
                )
                return ByokFactExtractionResponse(
                    event_id=evt_uuid,
                    status="FAILED",
                    reason_code=exc.error_code.value,
                    facts_created=0,
                    facts=[],
                )

            raw_facts = chat_2a.parsed_json.get("facts")
            if not isinstance(raw_facts, list) or not raw_facts:
                # Fall back cleanly to metadata extraction if source body produced 0 facts
                return None

            prepared_candidates: list[dict[str, Any]] = []
            for item in raw_facts[:4]:
                if not isinstance(item, Mapping):
                    continue
                unit_idx = 0
                raw_uidx = item.get("unit_index")
                if isinstance(raw_uidx, int) and 0 <= raw_uidx < len(resolved_units):
                    unit_idx = raw_uidx
                target_unit = resolved_units[unit_idx]
                uinfo = target_unit["info"]
                utext: str = target_unit["text"]

                predicate = _sanitize_short_text(item.get("predicate"), max_len=160, api_key=config.api_key)
                object_text = _sanitize_short_text(item.get("object_text"), max_len=400, api_key=config.api_key)
                if not predicate or not object_text:
                    continue

                ftype = _coerce_fact_type(item.get("fact_type"))
                metric = _coerce_metric_details(item.get("metric_details"))
                if ftype is FactType.METRIC and metric is None:
                    ftype = FactType.RESULT

                # Avoid unverified ROLE facts when no verified identity is bound (Normalizer gate)
                if ftype is FactType.ROLE:
                    ftype = FactType.ACTION

                semantic = _coerce_semantic(item, metric=metric)
                # Compute verified cm-locator-v1 span locator and IMMEDIATELY discard raw hint!
                raw_hint = item.get("evidence_substring")
                hint_str = str(raw_hint) if isinstance(raw_hint, str) else None
                locator = _locate_span_in_unit(utext, hint_str)
                del raw_hint, hint_str

                ok_loc, _, _ = verify_locator_in_unit_text(utext, locator)
                if not ok_loc:
                    locator = _locate_span_in_unit(utext, None)

                prepared_candidates.append(
                    {
                        "unit_index": unit_idx,
                        "unit_info": uinfo,
                        "fact_type": ftype,
                        "predicate": predicate,
                        "object_text": object_text,
                        "metric_details": metric,
                        "semantic": semantic,
                        "locator": locator,
                        "confidence": _coerce_confidence(item.get("confidence"), default=0.85),
                    }
                )

            if not prepared_candidates:
                return None

            # Stage 2B: Independent verification pass (distinct validator_run_id != extractor_run_id)
            system_prompt_2b = (
                "You are an independent strict fact support validator. For each candidate fact, check "
                "whether the ephemeral source text DIRECTLY supports the fact without exaggeration or "
                "hallucination. Reply strictly as JSON: "
                '{"validations": [{"index": 0, "support_type": "DIRECT", '
                '"promotion_decision": "PROMOTE_SUPPORTED"}]}. '
                "Allowed support_type: DIRECT, CONTEXT, CONTRADICTS. "
                "Allowed promotion_decision: PROMOTE_SUPPORTED, MARK_CONFLICTED, REJECT_UNSUPPORTED, DEFER_REVIEW."
            )
            cand_summary = [
                {
                    "index": idx,
                    "unit_index": c["unit_index"],
                    "fact_type": c["fact_type"].value,
                    "predicate": c["predicate"],
                    "object_text": c["object_text"],
                }
                for idx, c in enumerate(prepared_candidates)
            ]
            user_prompt_2b = (
                "Candidate Facts:\n"
                + json.dumps(cand_summary, ensure_ascii=False)
                + "\n\nSource Units:\n"
                + "\n\n".join(ephemeral_sections)
            )
            try:
                chat_2b = self._client.complete_json(
                    config,
                    system_prompt=system_prompt_2b,
                    user_prompt=user_prompt_2b,
                    max_tokens=1536,
                    temperature=0.0,
                )
            except ByokLlmError as exc:
                self._record_failed_generation_run(
                    access,
                    run_id=validator_run_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.FACT_SUPPORT_VALIDATION,
                    input_artifact_versions=ext_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_FACT_VALIDATOR_PROMPT_VERSION,
                    algorithm_version=BYOK_FACT_VALIDATOR_VERSION,
                    input_hash=ext_input_hash,
                    error_code=exc.error_code.value,
                    extra_meta={
                        "extractor_run_id": extractor_run_id,
                        "provider": config.provider.value,
                    },
                )
                return ByokFactExtractionResponse(
                    event_id=evt_uuid,
                    status="FAILED",
                    reason_code=exc.error_code.value,
                    facts_created=0,
                    facts=[],
                )

            val_map: dict[int, Mapping[str, Any]] = {}
            raw_vals = chat_2b.parsed_json.get("validations")
            if isinstance(raw_vals, list):
                for v in raw_vals:
                    if isinstance(v, Mapping) and isinstance(v.get("index"), int):
                        val_map[int(v["index"])] = v

        # Ephemeral refetch session is now CLOSED (zero raw source text retained)!
        ts = self._now_fn()
        persisted_fact_ids: list[str] = []
        created_count = 0

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._fact_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._fact_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )

                ext_run_meta: dict[str, Any] = {
                    "stage_code": LlmStageCode.STAGE_2A_FACT_CANDIDATE_EXTRACTION.value,
                    "output_schema_id": FACT_CANDIDATE_SCHEMA_ID,
                    "output_schema_version": SCHEMA_PACKAGE_VERSION,
                    "extraction_source": "content_unit_byok",
                    "provider": config.provider.value,
                    "model": config.model,
                    "candidate_count": len(prepared_candidates),
                }
                assert_no_forbidden_raw_keys(ext_run_meta, field_name="run_metadata")
                assert_no_raw_text_or_secret_keys(ext_run_meta, context="byok_stage2a.run_metadata")

                self._insert_generation_run_in_tx(
                    cur,
                    run_id=extractor_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.FACT_CANDIDATE_EXTRACTION,
                    input_artifact_versions=ext_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_FACT_EXTRACTOR_PROMPT_VERSION,
                    algorithm_version=BYOK_FACT_EXTRACTOR_VERSION,
                    input_hash=ext_input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=ext_run_meta,
                    latency_ms=chat_2a.latency_ms,
                    now=ts,
                )

                val_run_meta: dict[str, Any] = {
                    "stage_code": LlmStageCode.STAGE_2B_FACT_SUPPORT_VALIDATION.value,
                    "output_schema_id": FACT_SUPPORT_VALIDATION_SCHEMA_ID,
                    "output_schema_version": SCHEMA_PACKAGE_VERSION,
                    "extractor_run_id": extractor_run_id,
                    "provider": config.provider.value,
                    "model": config.model,
                    "validated_count": len(prepared_candidates),
                }
                assert_no_forbidden_raw_keys(val_run_meta, field_name="run_metadata")
                assert_no_raw_text_or_secret_keys(val_run_meta, context="byok_stage2b.run_metadata")

                val_input_hash = _sha256_json(
                    {
                        "event_id": evt_uuid,
                        "extractor_run_id": extractor_run_id,
                        "validator_version": BYOK_FACT_VALIDATOR_VERSION,
                        "prompt_version": BYOK_FACT_VALIDATOR_PROMPT_VERSION,
                    }
                )
                self._insert_generation_run_in_tx(
                    cur,
                    run_id=validator_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.FACT_SUPPORT_VALIDATION,
                    input_artifact_versions=ext_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_FACT_VALIDATOR_PROMPT_VERSION,
                    algorithm_version=BYOK_FACT_VALIDATOR_VERSION,
                    input_hash=val_input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=val_run_meta,
                    latency_ms=chat_2b.latency_ms,
                    now=ts,
                )

                for idx, cand in enumerate(prepared_candidates):
                    v_entry = val_map.get(idx)
                    if not isinstance(v_entry, Mapping):
                        # Fail-closed: if Stage 2B omitted this candidate, never promote to SUPPORTED.
                        support_type = SupportType.CONTEXT
                        decision = FactPromotionDecision.DEFER_REVIEW
                    else:
                        raw_stype = str(v_entry.get("support_type", "CONTEXT")).strip().upper()
                        raw_dec = str(
                            v_entry.get(
                                "promotion_decision", FactPromotionDecision.DEFER_REVIEW.value
                            )
                        ).strip().upper()
                        try:
                            support_type = SupportType(raw_stype)
                        except ValueError:
                            support_type = SupportType.CONTEXT
                        try:
                            decision = FactPromotionDecision(raw_dec)
                        except ValueError:
                            decision = FactPromotionDecision.DEFER_REVIEW
                    # Never write a DIRECT fact_support when Stage 2B deferred review.
                    if (
                        decision is not FactPromotionDecision.PROMOTE_SUPPORTED
                        and support_type is SupportType.DIRECT
                    ):
                        support_type = SupportType.CONTEXT

                    if (
                        decision is FactPromotionDecision.REJECT_UNSUPPORTED
                        or support_type is SupportType.CONTRADICTS
                    ):
                        continue

                    uinfo = cand["unit_info"]
                    semantic: FactSemanticAttributes = cand["semantic"]
                    metric: MetricDetailsModel | None = cand["metric_details"]
                    canonical_key = build_canonical_fact_key(
                        workspace_id=access.workspace_id,
                        event_id=evt_uuid,
                        fact_type=cand["fact_type"],
                        subject_identity_id=None,
                        predicate=cand["predicate"],
                        object_text=cand["object_text"],
                        semantic=semantic,
                    )

                    fact_status = (
                        FactStatus.SUPPORTED
                        if (
                            support_type is SupportType.DIRECT
                            and decision is FactPromotionDecision.PROMOTE_SUPPORTED
                        )
                        else FactStatus.CANDIDATE
                    )

                    fact_meta: dict[str, Any] = {
                        "canonical_key": canonical_key,
                        "extraction_source": "content_unit_byok",
                        "extractor_run_id": extractor_run_id,
                        "validator_run_id": validator_run_id,
                        "provider": config.provider.value,
                        "model": config.model,
                        "confidence": cand["confidence"],
                        "source_object_revision_id": uinfo["source_object_revision_id"],
                        "content_unit_id": uinfo["content_unit_id"],
                        "locator": dict(cand["locator"]),
                        "completion_state": semantic.completion_state.value,
                        "scope": semantic.scope.value,
                        "environment_scope": semantic.environment_scope.value,
                        "causal_basis": semantic.causal_basis.value,
                    }
                    if metric is not None:
                        fact_meta["metric_details"] = metric.model_dump(mode="json")

                    nv: dict[str, Any] = {
                        "completion_state": semantic.completion_state.value,
                        "scope": semantic.scope.value,
                        "environment_scope": semantic.environment_scope.value,
                        "causal_basis": semantic.causal_basis.value,
                    }
                    if metric is not None:
                        nv["metric_details"] = metric.model_dump(mode="json")

                    assert_no_forbidden_raw_keys(fact_meta, field_name="facts.fact_metadata")
                    assert_no_raw_text_or_secret_keys(fact_meta, context="facts.fact_metadata")
                    assert_no_forbidden_raw_keys(nv, field_name="facts.normalized_value")
                    assert_no_raw_text_or_secret_keys(nv, context="facts.normalized_value")

                    fid, was_created = self._upsert_fact_row_in_tx(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=evt_uuid,
                        canonical_key=canonical_key,
                        fact_type=cand["fact_type"],
                        predicate=cand["predicate"],
                        object_text=cand["object_text"],
                        normalized_value=nv,
                        fact_metadata=fact_meta,
                        status=fact_status,
                        extractor_version=BYOK_FACT_EXTRACTOR_VERSION,
                        now=ts,
                    )
                    if was_created:
                        created_count += 1
                    persisted_fact_ids.append(fid)

                    support_meta: dict[str, Any] = {
                        "locator": dict(cand["locator"]),
                        "verified_locator": dict(cand["locator"]),
                        "revision_content_hash": str(uinfo["revision_hash"]),
                        "extractor_run_id": extractor_run_id,
                        "validator_run_id": validator_run_id,
                        "checked_at": format_utc_timestamp(ts),
                        "resolution_status": ResolutionStatus.MATCHED.value,
                        "extraction_source": "content_unit_byok",
                        "provider": config.provider.value,
                    }
                    assert_no_forbidden_raw_keys(support_meta, field_name="fact_support.support_metadata")
                    assert_no_raw_text_or_secret_keys(support_meta, context="fact_support.support_metadata")

                    cur.execute(
                        """
                        INSERT INTO public.fact_support (
                            id, workspace_id, fact_id, content_unit_id,
                            support_type, extracted_span, support_metadata,
                            validator, validator_version, status, created_at
                        ) VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                            %s, NULL, %s,
                            %s, %s, 'ACTIVE', %s
                        )
                        ON CONFLICT (fact_id, content_unit_id, support_type)
                        DO UPDATE SET
                            support_metadata = EXCLUDED.support_metadata,
                            validator = EXCLUDED.validator,
                            validator_version = EXCLUDED.validator_version,
                            status = 'ACTIVE'
                        """,
                        (
                            str(uuid.uuid4()),
                            access.workspace_id,
                            fid,
                            uinfo["content_unit_id"],
                            support_type.value,
                            Jsonb(support_meta),
                            SupportValidator.MODEL.value,
                            BYOK_FACT_VALIDATOR_VERSION,
                            ts,
                        ),
                    )

                if not persisted_fact_ids:
                    return None

                self._sync_facts_search_in_tx(
                    cur, workspace_id=access.workspace_id, fact_ids=persisted_fact_ids, now=ts
                )
                self._fact_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._fact_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                hydrated = self._fact_service.hydrate_fact_summaries_in_tx(
                    cur, workspace_id=access.workspace_id, fact_ids=persisted_fact_ids
                )

        return ByokFactExtractionResponse(
            event_id=evt_uuid,
            status="SUCCEEDED",
            reason_code=None,
            facts_created=created_count,
            facts=hydrated,
        )

    def _extract_facts_from_metadata_byok(
        self,
        access: WorkspaceAccessContext,
        *,
        event_info: dict[str, Any],
        config: ByokLlmConfig,
    ) -> ByokFactExtractionResponse:
        """Path B: Verified-Metadata Fallback (zero raw text, honest USER_CONFIRMED facts)."""
        evt_uuid: str = event_info["event_id"]
        extractor_run_id = str(uuid.uuid4())

        # Build ephemeral in-memory context STRICTLY from already-persisted non-raw metadata
        metadata_ctx: dict[str, Any] = {
            "title": event_info["title"],
            "anchor_mode": event_info["anchor_mode"],
        }
        for key in ("problem", "action", "outcome"):
            val = event_info.get(key)
            if isinstance(val, str) and val.strip():
                metadata_ctx[key] = val.strip()

        act = extract_activity_summary(event_info.get("summary_metadata"))
        if act is not None:
            act_dump = act.model_dump(mode="json", exclude_none=True)
            # Only include structured non-raw activity fields
            allowed_act_keys = (
                "activity_kind",
                "pr_number",
                "pr_state",
                "summary_line",
                "commit_count",
                "changed_files",
                "additions",
                "deletions",
                "top_paths",
                "file_extensions",
                "labels",
            )
            metadata_ctx["activity_summary"] = {
                k: act_dump[k] for k in allowed_act_keys if k in act_dump
            }
        composite_members = event_info.get("composite_member_summaries")
        if isinstance(composite_members, list) and composite_members:
            metadata_ctx["merged_member_events"] = composite_members[:8]

        input_hash = _sha256_json(
            {
                "event_id": evt_uuid,
                "metadata_ctx": metadata_ctx,
                "extractor_version": BYOK_FACT_EXTRACTOR_VERSION,
                "mode": "event_metadata_byok",
            }
        )
        input_artifact_versions: dict[str, Any] = {
            "event_id": evt_uuid,
            "source_revision_ids": (
                [event_info["primary_revision_id"]]
                if event_info.get("primary_revision_id")
                else []
            ),
            "canonicalization_version": CANONICALIZATION_VERSION,
            "schema_version": SCHEMA_PACKAGE_VERSION,
        }

        system_prompt = (
            "You are a careful career evidence organizer. Given ONLY the verified structured GitHub "
            "WorkEvent metadata below (no raw diff or source body), extract 1 to 3 strictly grounded "
            "facts in natural Korean (keep library/file/tech names in English). "
            "NEVER invent metrics, percentages, production traffic claims, or leadership titles not "
            "explicitly present in the metadata. "
            "Allowed fact_type values: PROBLEM, ACTION, TECHNOLOGY, RESULT, METRIC. "
            "Use METRIC ONLY if an explicit 6-element metric exists in the metadata; otherwise use "
            "ACTION, TECHNOLOGY, PROBLEM, or RESULT. "
            "Reply strictly as a JSON object: "
            '{"facts": [{"fact_type": "ACTION", "predicate": "...", "object_text": "...", '
            '"confidence": 0.8, "completion_state": "COMPLETED", "scope": "UNSPECIFIED", '
            '"environment_scope": "UNSPECIFIED", "causal_basis": "UNSPECIFIED", '
            '"metric_details": null}]}.'
        )
        user_prompt = json.dumps(metadata_ctx, ensure_ascii=False, indent=2)

        try:
            chat_res = self._client.complete_json(
                config,
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                max_tokens=2048,
                temperature=0.1,
            )
        except ByokLlmError as exc:
            self._record_failed_generation_run(
                access,
                run_id=extractor_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.FACT_CANDIDATE_EXTRACTION,
                input_artifact_versions=input_artifact_versions,
                model=config.model_label,
                prompt_version=BYOK_FACT_EXTRACTOR_PROMPT_VERSION,
                algorithm_version=BYOK_FACT_EXTRACTOR_VERSION,
                input_hash=input_hash,
                error_code=exc.error_code.value,
                extra_meta={
                    "extraction_source": "event_metadata_byok",
                    "provider": config.provider.value,
                },
            )
            return ByokFactExtractionResponse(
                event_id=evt_uuid,
                status="FAILED",
                reason_code=exc.error_code.value,
                facts_created=0,
                facts=[],
            )

        raw_facts = chat_res.parsed_json.get("facts")
        candidates: list[dict[str, Any]] = []
        if isinstance(raw_facts, list):
            for item in raw_facts[:3]:
                if not isinstance(item, Mapping):
                    continue
                predicate = _sanitize_short_text(item.get("predicate"), max_len=160, api_key=config.api_key)
                object_text = _sanitize_short_text(item.get("object_text"), max_len=400, api_key=config.api_key)
                if not predicate or not object_text:
                    continue
                ftype = _coerce_fact_type(item.get("fact_type"))
                metric = _coerce_metric_details(item.get("metric_details"))
                if ftype is FactType.METRIC and metric is None:
                    ftype = FactType.RESULT
                if ftype is FactType.ROLE:
                    ftype = FactType.ACTION
                semantic = _coerce_semantic(item, metric=metric)
                candidates.append(
                    {
                        "fact_type": ftype,
                        "predicate": predicate,
                        "object_text": object_text,
                        "metric_details": metric,
                        "semantic": semantic,
                        "confidence": _coerce_confidence(item.get("confidence"), default=0.75),
                    }
                )

        if not candidates:
            self._record_failed_generation_run(
                access,
                run_id=extractor_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.FACT_CANDIDATE_EXTRACTION,
                input_artifact_versions=input_artifact_versions,
                model=config.model_label,
                prompt_version=BYOK_FACT_EXTRACTOR_PROMPT_VERSION,
                algorithm_version=BYOK_FACT_EXTRACTOR_VERSION,
                input_hash=input_hash,
                error_code=ByokErrorCode.AI_RESPONSE_INVALID.value,
                extra_meta={
                    "extraction_source": "event_metadata_byok",
                    "provider": config.provider.value,
                },
            )
            return ByokFactExtractionResponse(
                event_id=evt_uuid,
                status="FAILED",
                reason_code=ByokErrorCode.AI_RESPONSE_INVALID.value,
                facts_created=0,
                facts=[],
            )

        ts = self._now_fn()
        persisted_ids: list[str] = []
        created_count = 0

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._fact_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._fact_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                run_meta: dict[str, Any] = {
                    "stage_code": LlmStageCode.STAGE_2A_FACT_CANDIDATE_EXTRACTION.value,
                    "output_schema_id": FACT_CANDIDATE_SCHEMA_ID,
                    "output_schema_version": SCHEMA_PACKAGE_VERSION,
                    "extraction_source": "event_metadata_byok",
                    "provider": config.provider.value,
                    "model": config.model,
                    "candidate_count": len(candidates),
                }
                assert_no_forbidden_raw_keys(run_meta, field_name="run_metadata")
                assert_no_raw_text_or_secret_keys(run_meta, context="byok_metadata_stage2.run_metadata")

                self._insert_generation_run_in_tx(
                    cur,
                    run_id=extractor_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.FACT_CANDIDATE_EXTRACTION,
                    input_artifact_versions=input_artifact_versions,
                    model=config.model_label,
                    prompt_version=BYOK_FACT_EXTRACTOR_PROMPT_VERSION,
                    algorithm_version=BYOK_FACT_EXTRACTOR_VERSION,
                    input_hash=input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=run_meta,
                    latency_ms=chat_res.latency_ms,
                    now=ts,
                )

                for cand in candidates:
                    semantic = cand["semantic"]
                    metric = cand["metric_details"]
                    canonical_key = build_canonical_fact_key(
                        workspace_id=access.workspace_id,
                        event_id=evt_uuid,
                        fact_type=cand["fact_type"],
                        subject_identity_id=None,
                        predicate=cand["predicate"],
                        object_text=cand["object_text"],
                        semantic=semantic,
                    )
                    fact_meta: dict[str, Any] = {
                        "canonical_key": canonical_key,
                        "extraction_source": "event_metadata_byok",
                        "extractor_run_id": extractor_run_id,
                        "provider": config.provider.value,
                        "model": config.model,
                        "confidence": cand["confidence"],
                        "completion_state": semantic.completion_state.value,
                        "scope": semantic.scope.value,
                        "environment_scope": semantic.environment_scope.value,
                        "causal_basis": semantic.causal_basis.value,
                    }
                    if event_info.get("primary_revision_id"):
                        fact_meta["source_object_revision_id"] = event_info["primary_revision_id"]
                    if metric is not None:
                        fact_meta["metric_details"] = metric.model_dump(mode="json")

                    nv: dict[str, Any] = {
                        "completion_state": semantic.completion_state.value,
                        "scope": semantic.scope.value,
                        "environment_scope": semantic.environment_scope.value,
                        "causal_basis": semantic.causal_basis.value,
                    }
                    if metric is not None:
                        nv["metric_details"] = metric.model_dump(mode="json")

                    assert_no_forbidden_raw_keys(fact_meta, field_name="facts.fact_metadata")
                    assert_no_raw_text_or_secret_keys(fact_meta, context="facts.fact_metadata")
                    assert_no_forbidden_raw_keys(nv, field_name="facts.normalized_value")
                    assert_no_raw_text_or_secret_keys(nv, context="facts.normalized_value")

                    # Metadata-only fallback persists USER_CONFIRMED (honest Plan C provenance:
                    # never claims SOURCE_VERIFIED without an active verified content_unit span).
                    fid, was_created = self._upsert_fact_row_in_tx(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=evt_uuid,
                        canonical_key=canonical_key,
                        fact_type=cand["fact_type"],
                        predicate=cand["predicate"],
                        object_text=cand["object_text"],
                        normalized_value=nv,
                        fact_metadata=fact_meta,
                        status=FactStatus.USER_CONFIRMED,
                        extractor_version=BYOK_FACT_EXTRACTOR_VERSION,
                        now=ts,
                    )
                    if was_created:
                        created_count += 1
                    persisted_ids.append(fid)

                self._sync_facts_search_in_tx(
                    cur, workspace_id=access.workspace_id, fact_ids=persisted_ids, now=ts
                )
                self._fact_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._fact_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                hydrated = self._fact_service.hydrate_fact_summaries_in_tx(
                    cur, workspace_id=access.workspace_id, fact_ids=persisted_ids
                )

        return ByokFactExtractionResponse(
            event_id=evt_uuid,
            status="SUCCEEDED",
            reason_code=None,
            facts_created=created_count,
            facts=hydrated,
        )

    # =========================================================================
    # 2. Stage 3A -> 3B -> 3C BYOK Claim Generation (POST /v1/claims/generations)
    # =========================================================================
    def generate_event_claims_byok(
        self,
        access: WorkspaceAccessContext,
        *,
        idempotency_key: str,
        request: GenerateEventClaimsRequest,
        config: ByokLlmConfig,
    ) -> GenerateEventClaimsResponse:
        """Auto-extract facts if needed, then execute BYOK Stage 3A -> 3B -> 3C grounded claims."""
        evt_uuid = _parse_uuid_or_none(request.confirmed_event_id)
        if evt_uuid is None:
            raise WorkspaceResourceNotFoundError()

        if not config.consent_acknowledged:
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.MANUAL_ONLY_BLOCKED,
                reason_code=ByokErrorCode.AI_CONSENT_REQUIRED.value,
                free_alternatives=[alt.value for alt in DEFAULT_FREE_ALTERNATIVES],
                claims=[],
            )

        fingerprint = _compute_fingerprint(
            {
                "action": "GENERATE_EVENT_CLAIMS",
                "confirmed_event_id": evt_uuid,
                "input_fact_ids": (
                    sorted(request.input_fact_ids) if request.input_fact_ids is not None else None
                ),
            }
        )

        # Tx 1: Idempotency replay + event preconditions + existing eligible facts check
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                replay = self._check_claim_generation_replay_in_tx(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    idempotency_key=idempotency_key,
                    fingerprint=fingerprint,
                )
                if replay is not None:
                    return replay

                event_info = self._load_event_and_policy_context_in_tx(
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid, for_claims=True
                )
                eligible_facts = self._load_byok_eligible_facts_in_tx(
                    cur,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    deletion_fenced=False,
                )

        # Validate explicit input_fact_ids if caller supplied a non-empty list
        has_explicit_facts = bool(request.input_fact_ids)
        if has_explicit_facts:
            assert request.input_fact_ids is not None
            eligible_by_id = {f.fact_id: f for f in eligible_facts}
            ineligible = [fid for fid in request.input_fact_ids if fid not in eligible_by_id]
            if ineligible:
                raise ClaimError(
                    status_code=422,
                    code="INELIGIBLE_INPUT_FACT_IDS",
                    message=(
                        "All input_fact_ids must be active same-event SUPPORTED or USER_CONFIRMED facts."
                    ),
                    details={"ineligible_fact_ids": sorted(set(ineligible))},
                )
            selected_set = set(request.input_fact_ids)
            eligible_facts = [f for f in eligible_facts if f.fact_id in selected_set]

        # Step 1: Auto Fact Extraction when 0 eligible facts exist (and no explicit input_fact_ids)
        # Keep ephemeral matched unit IDs verified during this request's Stage 2A refetch so Stage 3C
        # avoids a redundant second GitHub round-trip for the exact same units (Plan C zero-raw preserved).
        stage2_matched_unit_ids: set[str] = set()
        if not eligible_facts and not has_explicit_facts:
            ext_resp = self.extract_event_facts_byok(
                access,
                event_id=evt_uuid,
                config=config,
                preloaded_event_info=event_info,
                out_matched_unit_ids=stage2_matched_unit_ids,
            )
            if ext_resp.status != "SUCCEEDED":
                gen_status = (
                    ClaimGenerationStatus.MANUAL_ONLY_BLOCKED
                    if ext_resp.status == "MANUAL_ONLY_BLOCKED"
                    else ClaimGenerationStatus.DRAFT_INVALID
                )
                return GenerateEventClaimsResponse(
                    event_id=evt_uuid,
                    generation_status=gen_status,
                    reason_code=ext_resp.reason_code or ByokErrorCode.AI_UPSTREAM_ERROR.value,
                    free_alternatives=(
                        [alt.value for alt in DEFAULT_FREE_ALTERNATIVES]
                        if gen_status is ClaimGenerationStatus.MANUAL_ONLY_BLOCKED
                        else []
                    ),
                    claims=[],
                )
            with self._api_connection_factory() as conn:
                with workspace_scoped_transaction(conn, access) as cur:
                    self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                    eligible_facts = self._load_byok_eligible_facts_in_tx(
                        cur,
                        workspace_id=access.workspace_id,
                        event_id=evt_uuid,
                        deletion_fenced=False,
                    )

        if not eligible_facts:
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                reason_code="NO_ELIGIBLE_SUPPORTED_FACTS",
                free_alternatives=[],
                claims=[],
            )

        # Deterministic sort for stable hashing & manifest ordering
        eligible_facts.sort(key=lambda f: (f.fact_type.value, f.fact_id))
        eligible_map = {f.fact_id: f for f in eligible_facts}

        # Step 2: Pairwise distinct stage run IDs (Stage 3A != Stage 3B != Stage 3C)
        generator_run_id = str(uuid.uuid4())
        atomizer_run_id = str(uuid.uuid4())
        while atomizer_run_id == generator_run_id:
            atomizer_run_id = str(uuid.uuid4())
        validation_run_id = str(uuid.uuid4())
        while validation_run_id in (generator_run_id, atomizer_run_id):
            validation_run_id = str(uuid.uuid4())

        # =====================================================================
        # Stage 3A: BYOK Claim Draft Generation (Korean, grounded in facts)
        # =====================================================================
        all_rev_ids = sorted({rid for f in eligible_facts for rid in f.active_revision_ids})
        all_cu_ids = sorted({cid for f in eligible_facts for cid in f.active_content_unit_ids})
        bundle_hash = _sha256_json(
            {
                "event_id": evt_uuid,
                "facts": [
                    {
                        "fact_id": f.fact_id,
                        "input_hash": f.canonical_input_hash(),
                        "version": f.version,
                    }
                    for f in eligible_facts
                ],
            }
        )
        gen_input_hash = compute_claim_generation_input_hash(
            event_id=evt_uuid,
            bundle_input_hash=bundle_hash,
            generator_version=BYOK_CLAIM_GENERATOR_VERSION,
            prompt_version=BYOK_CLAIM_GENERATOR_PROMPT_VERSION,
        )
        gen_input_versions: dict[str, Any] = {
            "fact_ids": [f.fact_id for f in eligible_facts],
            "content_unit_ids": all_cu_ids,
            "source_revision_ids": all_rev_ids,
            "canonicalization_version": CANONICALIZATION_VERSION,
            "schema_version": SCHEMA_PACKAGE_VERSION,
        }

        manifest_for_llm = {
            "event_title": event_info["title"],
            "confirmed_event_id": evt_uuid,
            "facts": [
                {
                    "fact_id": f.fact_id,
                    "fact_type": f.fact_type.value,
                    "status": f.status.value,
                    "predicate": f.predicate,
                    "object_text": f.object_text,
                    "completion_state": f.semantic.completion_state.value,
                    "scope": f.semantic.scope.value,
                    "environment_scope": f.semantic.environment_scope.value,
                    "causal_basis": f.semantic.causal_basis.value,
                    **(
                        {"metric_details": f.metric_details.model_dump(mode="json")}
                        if f.metric_details is not None
                        else {}
                    ),
                }
                for f in eligible_facts
            ],
        }
        system_prompt_3a = (
            "You are a resume & career-memory claim writer. Write ONE concise, natural Korean "
            "engineering achievement statement (1-2 sentences) strictly grounded ONLY in the facts "
            "provided below. STRICT RULES:\n"
            "1. NEVER invent numbers, percentages, latencies, multipliers, or metrics not in the facts.\n"
            "2. NEVER claim production/live-traffic deployment unless a fact explicitly has "
            "environment_scope=PRODUCTION.\n"
            "3. NEVER claim personal leadership titles ('tech lead', 'solely led', 'owned end-to-end') "
            "unless a verified individual ROLE fact exists.\n"
            "4. Include all fact_ids you used in input_fact_ids (subset of the provided fact_ids).\n"
            'Reply strictly as JSON: {"claim_text": "한국어 성과 문장", "input_fact_ids": ["..."]}.'
        )
        user_prompt_3a = json.dumps(manifest_for_llm, ensure_ascii=False, indent=2)

        try:
            chat_3a = self._client.complete_json(
                config,
                system_prompt=system_prompt_3a,
                user_prompt=user_prompt_3a,
                max_tokens=1536,
                temperature=0.2,
            )
        except ByokLlmError as exc:
            self._record_failed_generation_run(
                access,
                run_id=generator_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.CLAIM_DRAFT_GENERATION,
                input_artifact_versions=gen_input_versions,
                model=config.model_label,
                prompt_version=BYOK_CLAIM_GENERATOR_PROMPT_VERSION,
                algorithm_version=BYOK_CLAIM_GENERATOR_VERSION,
                input_hash=gen_input_hash,
                error_code=exc.error_code.value,
                extra_meta={
                    "idempotency_key": idempotency_key,
                    "request_fingerprint": fingerprint,
                    "generation_status": ClaimGenerationStatus.DRAFT_INVALID.value,
                    "provider": config.provider.value,
                },
            )
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                reason_code=exc.error_code.value,
                free_alternatives=[],
                claims=[],
            )

        claim_text = _sanitize_short_text(
            chat_3a.parsed_json.get("claim_text"), max_len=1000, api_key=config.api_key
        )
        raw_used_ids = chat_3a.parsed_json.get("input_fact_ids")
        used_fact_ids: list[str] = []
        if isinstance(raw_used_ids, list):
            for raw_fid in raw_used_ids:
                fid = str(raw_fid).strip()
                if fid in eligible_map and fid not in used_fact_ids:
                    used_fact_ids.append(fid)
        if not used_fact_ids:
            used_fact_ids = [f.fact_id for f in eligible_facts]

        draft_payload = {
            "schema_version": SCHEMA_PACKAGE_VERSION,
            "generator_run_id": generator_run_id,
            "confirmed_event_id": evt_uuid,
            "input_fact_ids": used_fact_ids,
            "claim_version": 1,
            "claim_text": claim_text,
            "status": ClaimStatus.DRAFT.value,
        }
        draft_violations = validate_stage_payload("claim_draft", draft_payload, raise_on_error=False)
        hallucination_err = (
            _check_manifest_hallucination_guards(
                claim_text=claim_text,
                selected_facts=tuple(eligible_map[fid] for fid in used_fact_ids),
            )
            if not draft_violations
            else None
        )
        if draft_violations or hallucination_err is not None:
            err_code = hallucination_err or "AI_SCHEMA_INVALID"
            self._record_failed_generation_run(
                access,
                run_id=generator_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.CLAIM_DRAFT_GENERATION,
                input_artifact_versions=gen_input_versions,
                model=config.model_label,
                prompt_version=BYOK_CLAIM_GENERATOR_PROMPT_VERSION,
                algorithm_version=BYOK_CLAIM_GENERATOR_VERSION,
                input_hash=gen_input_hash,
                error_code=err_code,
                extra_meta={
                    "idempotency_key": idempotency_key,
                    "request_fingerprint": fingerprint,
                    "generation_status": ClaimGenerationStatus.DRAFT_INVALID.value,
                    "provider": config.provider.value,
                },
            )
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                reason_code=err_code,
                free_alternatives=[],
                claims=[],
            )

        # Persist Stage 3A generation_runs + DRAFT claim
        ts_3a = self._now_fn()
        created_claim_id = str(uuid.uuid4())
        gen_run_meta: dict[str, Any] = {
            "stage_code": LlmStageCode.STAGE_3A_CLAIM_GENERATION.value,
            "output_schema_id": CLAIM_DRAFT_SCHEMA_ID,
            "output_schema_version": SCHEMA_PACKAGE_VERSION,
            "generation_status": ClaimGenerationStatus.SUCCEEDED.value,
            "eligible_fact_count": len(eligible_facts),
            "idempotency_key": idempotency_key,
            "request_fingerprint": fingerprint,
            "free_alternatives": [],
            "provider": config.provider.value,
            "model": config.model,
        }
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._claim_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                self._insert_generation_run_in_tx(
                    cur,
                    run_id=generator_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.CLAIM_DRAFT_GENERATION,
                    input_artifact_versions=gen_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_CLAIM_GENERATOR_PROMPT_VERSION,
                    algorithm_version=BYOK_CLAIM_GENERATOR_VERSION,
                    input_hash=gen_input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=gen_run_meta,
                    latency_ms=chat_3a.latency_ms,
                    now=ts_3a,
                )
                cur.execute(
                    """
                    INSERT INTO public.claims (
                        id, workspace_id, event_id, generator_run_id,
                        version, claim_text, status, created_at, updated_at
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                        1, %s, 'DRAFT', %s, %s
                    )
                    """,
                    (
                        created_claim_id,
                        access.workspace_id,
                        evt_uuid,
                        generator_run_id,
                        claim_text,
                        ts_3a,
                        ts_3a,
                    ),
                )
                self._claim_service._insert_audit_event(  # noqa: SLF001
                    cur,
                    workspace_id=access.workspace_id,
                    actor_type=AuditActorType.SYSTEM,
                    actor_id=access.user_id,
                    action="CLAIM_DRAFT_GENERATED",
                    target_type="CLAIM",
                    target_id=created_claim_id,
                    redacted_metadata={
                        "event_id": evt_uuid,
                        "generator_run_id": generator_run_id,
                        "input_fact_ids": used_fact_ids,
                        "version": 1,
                        "provider": config.provider.value,
                    },
                    created_at=ts_3a,
                )

        # =====================================================================
        # Stage 3B: BYOK Claim Atomization (distinct atomizer_run_id)
        # =====================================================================
        atom_input_hash = compute_atomization_input_hash(
            claim_id=created_claim_id,
            claim_version=1,
            claim_text=claim_text,
            atomizer_version=BYOK_CLAIM_ATOMIZER_VERSION,
            prompt_version=BYOK_CLAIM_ATOMIZER_PROMPT_VERSION,
        )
        atom_input_versions: dict[str, Any] = {
            "claim_id": created_claim_id,
            "claim_version": 1,
            "canonicalization_version": CANONICALIZATION_VERSION,
            "schema_version": SCHEMA_PACKAGE_VERSION,
        }
        system_prompt_3b = (
            "You are a claim atomizer. Decompose the Korean career achievement claim into 1 to 5 "
            "atomic, independently verifiable propositions preserving the exact meaning without adding "
            "new facts. Allowed atom_type values: PROBLEM, ACTION, TECHNOLOGY, RESULT, ROLE, METRIC. "
            "Use ACTION, TECHNOLOGY, PROBLEM, or RESULT unless the claim explicitly states a measured "
            "performance/business KPI outcome (METRIC, e.g. 'latency reduced by 25%') or an individual "
            "role title (ROLE). NEVER classify configuration constants, thresholds, size limits, timeouts, "
            "or versions (e.g. '400 MB', '5s', '60 req/min', 'v2') as METRIC; classify those as ACTION or TECHNOLOGY. "
            "Reply strictly as JSON with contiguous 0-based ordinals: "
            '{"atoms": [{"ordinal": 0, "atom_type": "ACTION", "atom_text": "..."}]}.'
        )
        user_prompt_3b = json.dumps(
            {"claim_id": created_claim_id, "claim_version": 1, "claim_text": claim_text},
            ensure_ascii=False,
        )

        try:
            chat_3b = self._client.complete_json(
                config,
                system_prompt=system_prompt_3b,
                user_prompt=user_prompt_3b,
                max_tokens=1536,
                temperature=0.0,
            )
        except ByokLlmError as exc:
            self._record_failed_generation_run(
                access,
                run_id=atomizer_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.CLAIM_ATOMIZATION,
                input_artifact_versions=atom_input_versions,
                model=config.model_label,
                prompt_version=BYOK_CLAIM_ATOMIZER_PROMPT_VERSION,
                algorithm_version=BYOK_CLAIM_ATOMIZER_VERSION,
                input_hash=atom_input_hash,
                error_code=exc.error_code.value,
                extra_meta={
                    "generator_run_id": generator_run_id,
                    "provider": config.provider.value,
                },
            )
            self._update_claim_generation_outcome(
                access,
                generator_run_id=generator_run_id,
                claim_id=created_claim_id,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                error_code=exc.error_code.value,
            )
            detail = self._claim_service.get_claim_detail(access, claim_id=created_claim_id)
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                reason_code=exc.error_code.value,
                free_alternatives=[],
                claims=[detail],
            )

        raw_atoms_list = chat_3b.parsed_json.get("atoms")
        normalized_atoms: list[dict[str, Any]] = []
        if isinstance(raw_atoms_list, list):
            for raw_a in raw_atoms_list[:6]:
                if not isinstance(raw_a, Mapping):
                    continue
                atext = _sanitize_short_text(raw_a.get("atom_text"), max_len=500, api_key=config.api_key)
                if not atext:
                    continue
                normalized_atoms.append(
                    {
                        "ordinal": len(normalized_atoms),
                        "atom_type": _coerce_atom_type(raw_a.get("atom_type")).value,
                        "atom_text": atext,
                    }
                )
        if not normalized_atoms:
            normalized_atoms = [
                {
                    "ordinal": 0,
                    "atom_type": ClaimAtomType.ACTION.value,
                    "atom_text": claim_text,
                }
            ]

        atom_payload = {
            "schema_version": SCHEMA_PACKAGE_VERSION,
            "atomizer_run_id": atomizer_run_id,
            "generator_run_id": generator_run_id,
            "claim_id": created_claim_id,
            "claim_version": 1,
            "atoms": normalized_atoms,
        }
        atom_violations = validate_stage_payload("claim_atomization", atom_payload, raise_on_error=False)
        if atom_violations:
            self._record_failed_generation_run(
                access,
                run_id=atomizer_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.CLAIM_ATOMIZATION,
                input_artifact_versions=atom_input_versions,
                model=config.model_label,
                prompt_version=BYOK_CLAIM_ATOMIZER_PROMPT_VERSION,
                algorithm_version=BYOK_CLAIM_ATOMIZER_VERSION,
                input_hash=atom_input_hash,
                error_code="AI_SCHEMA_INVALID",
                extra_meta={"generator_run_id": generator_run_id, "provider": config.provider.value},
            )
            self._update_claim_generation_outcome(
                access,
                generator_run_id=generator_run_id,
                claim_id=created_claim_id,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                error_code="AI_SCHEMA_INVALID",
            )
            detail = self._claim_service.get_claim_detail(access, claim_id=created_claim_id)
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                reason_code="AI_SCHEMA_INVALID",
                free_alternatives=[],
                claims=[detail],
            )

        atom_drafts = tuple(
            ClaimAtomDraftItem(
                ordinal=int(a["ordinal"]),
                atom_type=ClaimAtomType(str(a["atom_type"])),
                atom_text=str(a["atom_text"]),
                initial_status=ClaimAtomStatus.UNSUPPORTED,
            )
            for a in normalized_atoms
        )

        # Persist Stage 3B generation_runs + UNSUPPORTED claim_atoms
        ts_3b = self._now_fn()
        atom_id_by_ordinal: dict[int, str] = {}
        atom_run_meta: dict[str, Any] = {
            "stage_code": LlmStageCode.STAGE_3B_CLAIM_ATOMIZATION.value,
            "output_schema_id": CLAIM_ATOMIZATION_SCHEMA_ID,
            "output_schema_version": SCHEMA_PACKAGE_VERSION,
            "generator_run_id": generator_run_id,
            "atom_count": len(atom_drafts),
            "provider": config.provider.value,
            "model": config.model,
        }
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._insert_generation_run_in_tx(
                    cur,
                    run_id=atomizer_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.CLAIM_ATOMIZATION,
                    input_artifact_versions=atom_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_CLAIM_ATOMIZER_PROMPT_VERSION,
                    algorithm_version=BYOK_CLAIM_ATOMIZER_VERSION,
                    input_hash=atom_input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=atom_run_meta,
                    latency_ms=chat_3b.latency_ms,
                    now=ts_3b,
                )
                for atom in atom_drafts:
                    aid = str(uuid.uuid4())
                    atom_id_by_ordinal[atom.ordinal] = aid
                    cur.execute(
                        """
                        INSERT INTO public.claim_atoms (
                            id, workspace_id, claim_id, ordinal, atom_type,
                            atom_text, status, created_at
                        ) VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s, %s,
                            %s, 'UNSUPPORTED', %s
                        )
                        """,
                        (
                            aid,
                            access.workspace_id,
                            created_claim_id,
                            atom.ordinal,
                            atom.atom_type.value,
                            atom.atom_text,
                            ts_3b,
                        ),
                    )
                fact_snapshots, contributions, identity_eligibilities = (
                    self._claim_service._load_event_evidence_snapshots(  # noqa: SLF001
                        cur, workspace_id=access.workspace_id, event_id=evt_uuid
                    )
                )

        # =====================================================================
        # Stage 3C: BYOK Claim Support Validation + Deterministic Adversarial Guard
        # =====================================================================
        # Live Plan C refetch of all active DIRECT content_units on SUPPORTED facts
        candidate_unit_ids = sorted(
            {
                cu_id
                for f in fact_snapshots.values()
                if f.status is FactStatus.SUPPORTED
                for fs_id in f.active_direct_support_ids
                for (cu_id, _, u_policy, u_tomb) in [f.support_units[fs_id]]
                if u_policy == "ACTIVE" and not u_tomb
            }
        )
        matched_units: set[str] = set(stage2_matched_unit_ids) & set(candidate_unit_ids)
        remaining_units = [cu_id for cu_id in candidate_unit_ids if cu_id not in matched_units]
        if remaining_units and self._resolver is not None:
            op_id = f"byok-stage3c-refetch-{created_claim_id}-{uuid.uuid4()}"
            with self._resolver.open_operation_session(access, operation_id=op_id) as session:
                for cu_id in remaining_units:
                    with self._resolver.resolve_unit(
                        session,
                        RefetchRequestInput(
                            access=access,
                            content_unit_id=cu_id,
                            operation_id=op_id,
                            include_context=False,
                        ),
                    ) as resolved:
                        if resolved.metadata.status is ResolutionStatus.MATCHED:
                            matched_units.add(cu_id)

        val_input_hash = compute_claim_validation_input_hash(
            claim_id=created_claim_id,
            claim_version=1,
            atomizer_run_id=atomizer_run_id,
            fact_ids=list(fact_snapshots.keys()),
            validator_version=BYOK_CLAIM_VALIDATOR_VERSION,
            prompt_version=BYOK_CLAIM_VALIDATOR_PROMPT_VERSION,
        )
        val_input_versions: dict[str, Any] = {
            "claim_id": created_claim_id,
            "claim_version": 1,
            "fact_ids": sorted(fact_snapshots.keys()),
            "contribution_ids": sorted(c.contribution_id for c in contributions),
            "content_unit_ids": sorted(matched_units) or all_cu_ids,
            "source_revision_ids": all_rev_ids,
            "canonicalization_version": CANONICALIZATION_VERSION,
            "schema_version": SCHEMA_PACKAGE_VERSION,
        }

        system_prompt_3c = (
            "You are an independent strict claim support validator. For each claim atom, map it to "
            "the exact supporting fact_ids from the event's canonical facts list. "
            "Mark supported=true ONLY if the fact(s) genuinely support the atom without inventing "
            "numbers, scopes, roles, or causal claims. "
            "Reply strictly as JSON: "
            '{"atom_validations": [{"ordinal": 0, "supported": true, "support_type": "DIRECT", '
            '"fact_ids": ["<fact_id>"], "unsupported_reason": null}]}.'
        )
        user_prompt_3c = json.dumps(
            {
                "event_id": evt_uuid,
                "claim_id": created_claim_id,
                "atoms": [a.to_stage3b_dict() for a in atom_drafts],
                "facts": [
                    {
                        "fact_id": f.fact_id,
                        "fact_type": f.fact_type.value,
                        "status": f.status.value,
                        "predicate": f.predicate,
                        "object_text": f.object_text,
                    }
                    for f in sorted(fact_snapshots.values(), key=lambda x: x.fact_id)
                    if f.status in (FactStatus.SUPPORTED, FactStatus.USER_CONFIRMED)
                ],
            },
            ensure_ascii=False,
            indent=2,
        )

        try:
            chat_3c = self._client.complete_json(
                config,
                system_prompt=system_prompt_3c,
                user_prompt=user_prompt_3c,
                max_tokens=1536,
                temperature=0.0,
            )
        except ByokLlmError as exc:
            self._record_failed_generation_run(
                access,
                run_id=validation_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.CLAIM_SUPPORT_VALIDATION,
                input_artifact_versions=val_input_versions,
                model=config.model_label,
                prompt_version=BYOK_CLAIM_VALIDATOR_PROMPT_VERSION,
                algorithm_version=BYOK_CLAIM_VALIDATOR_VERSION,
                input_hash=val_input_hash,
                error_code=exc.error_code.value,
                extra_meta={
                    "generator_run_id": generator_run_id,
                    "atomizer_run_id": atomizer_run_id,
                    "provider": config.provider.value,
                },
            )
            self._update_claim_generation_outcome(
                access,
                generator_run_id=generator_run_id,
                claim_id=created_claim_id,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                error_code=exc.error_code.value,
            )
            detail = self._claim_service.get_claim_detail(access, claim_id=created_claim_id)
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                reason_code=exc.error_code.value,
                free_alternatives=[],
                claims=[detail],
            )

        # Assemble authoritative T-106 claim_support_validation.v1 payload + deterministic guard check
        llm_val_by_ord: dict[int, Mapping[str, Any]] = {}
        raw_val_list = chat_3c.parsed_json.get("atom_validations")
        if isinstance(raw_val_list, list):
            for rv in raw_val_list:
                if isinstance(rv, Mapping) and isinstance(rv.get("ordinal"), int):
                    llm_val_by_ord[int(rv["ordinal"])] = rv

        schema_atom_validations: list[dict[str, Any]] = []
        extra_user_confirmed_fids_by_ord: dict[int, list[str]] = {}
        prelim_statuses: list[str] = []

        for atom in atom_drafts:
            llm_entry = llm_val_by_ord.get(atom.ordinal)
            entry, uc_fids = self._build_stage3c_proposed_atom(
                atom=atom,
                llm_entry=llm_entry,
                event_id=evt_uuid,
                fact_snapshots=fact_snapshots,
                contributions=contributions,
            )
            schema_atom_validations.append(entry)
            extra_user_confirmed_fids_by_ord[atom.ordinal] = uc_fids
            prelim_statuses.append(str(entry["status"]))

        stage3c_payload = {
            "schema_version": SCHEMA_PACKAGE_VERSION,
            "validation_run_id": validation_run_id,
            "generator_run_id": generator_run_id,
            "atomizer_run_id": atomizer_run_id,
            "claim_id": created_claim_id,
            "claim_version": 1,
            "atom_validations": schema_atom_validations,
            "computed_verification": compute_expected_claim_verification(prelim_statuses).value,
        }
        val_violations = validate_stage_payload(
            "claim_support_validation", stage3c_payload, raise_on_error=False
        )
        if val_violations:
            self._record_failed_generation_run(
                access,
                run_id=validation_run_id,
                event_id=evt_uuid,
                run_type=GenerationRunType.CLAIM_SUPPORT_VALIDATION,
                input_artifact_versions=val_input_versions,
                model=config.model_label,
                prompt_version=BYOK_CLAIM_VALIDATOR_PROMPT_VERSION,
                algorithm_version=BYOK_CLAIM_VALIDATOR_VERSION,
                input_hash=val_input_hash,
                error_code="AI_SCHEMA_INVALID",
                extra_meta={
                    "generator_run_id": generator_run_id,
                    "atomizer_run_id": atomizer_run_id,
                    "provider": config.provider.value,
                },
            )
            self._update_claim_generation_outcome(
                access,
                generator_run_id=generator_run_id,
                claim_id=created_claim_id,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                error_code="AI_SCHEMA_INVALID",
            )
            detail = self._claim_service.get_claim_detail(access, claim_id=created_claim_id)
            return GenerateEventClaimsResponse(
                event_id=evt_uuid,
                generation_status=ClaimGenerationStatus.DRAFT_INVALID,
                reason_code="AI_SCHEMA_INVALID",
                free_alternatives=[],
                claims=[detail],
            )

        # Run authoritative deterministic ClaimSupportValidator guards on EVERY atom
        proposed_by_ord = {int(e["ordinal"]): e for e in schema_atom_validations}
        outcomes: list[AtomValidationOutcome] = []
        for atom in atom_drafts:
            outcome = self._deterministic_claim_validator._evaluate_single_atom(  # noqa: SLF001
                atom=atom,
                proposed=proposed_by_ord.get(atom.ordinal),
                event_id=evt_uuid,
                fact_snapshots=fact_snapshots,
                contributions=contributions,
                identity_eligibilities=identity_eligibilities,
                matched_content_unit_ids=frozenset(matched_units),
            )
            outcomes.append(outcome)

        computed_verif = compute_expected_claim_verification([o.status.value for o in outcomes])
        all_supported_or_confirmed = bool(outcomes) and all(
            o.status in (ClaimAtomStatus.SUPPORTED, ClaimAtomStatus.USER_CONFIRMED)
            for o in outcomes
        )
        next_claim_status = (
            ClaimStatus.SUPPORT_VALIDATED if all_supported_or_confirmed else ClaimStatus.DRAFT_INVALID
        )
        final_gen_status = (
            ClaimGenerationStatus.SUCCEEDED
            if next_claim_status is ClaimStatus.SUPPORT_VALIDATED
            else ClaimGenerationStatus.DRAFT_INVALID
        )
        final_reason_code = (
            None
            if final_gen_status is ClaimGenerationStatus.SUCCEEDED
            else "UNSUPPORTED_ATOMS_PRESENT"
        )

        # Persist Stage 3C generation_runs + atom statuses + claim_atom_support + claims + search_documents
        ts_3c = self._now_fn()
        atom_validation_details = {
            str(o.ordinal): {
                "unsupported_reason": o.unsupported_reason,
                "role_contribution_grounding": o.role_contribution_grounding,
                "metric_grounding": o.metric_grounding,
            }
            for o in outcomes
        }
        val_run_meta: dict[str, Any] = {
            "stage_code": LlmStageCode.STAGE_3C_CLAIM_SUPPORT_VALIDATION.value,
            "output_schema_id": CLAIM_SUPPORT_VALIDATION_SCHEMA_ID,
            "output_schema_version": SCHEMA_PACKAGE_VERSION,
            "generator_run_id": generator_run_id,
            "atomizer_run_id": atomizer_run_id,
            "computed_verification": computed_verif.value,
            "next_claim_status": next_claim_status.value,
            "atom_validation_details": atom_validation_details,
            "provider": config.provider.value,
            "model": config.model,
        }
        assert_no_forbidden_raw_keys(val_run_meta, field_name="run_metadata")
        assert_no_raw_text_or_secret_keys(val_run_meta, context="byok_stage3c.run_metadata")

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._claim_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                self._insert_generation_run_in_tx(
                    cur,
                    run_id=validation_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.CLAIM_SUPPORT_VALIDATION,
                    input_artifact_versions=val_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_CLAIM_VALIDATOR_PROMPT_VERSION,
                    algorithm_version=BYOK_CLAIM_VALIDATOR_VERSION,
                    input_hash=val_input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=val_run_meta,
                    latency_ms=chat_3c.latency_ms,
                    now=ts_3c,
                )

                for outcome in outcomes:
                    aid = atom_id_by_ordinal.get(outcome.ordinal)
                    if aid is None:
                        continue
                    cur.execute(
                        """
                        UPDATE public.claim_atoms
                        SET status = %s
                        WHERE workspace_id = %s::uuid
                          AND id = %s::uuid
                        """,
                        (outcome.status.value, access.workspace_id, aid),
                    )
                    cur.execute(
                        """
                        DELETE FROM public.claim_atom_support
                        WHERE workspace_id = %s::uuid
                          AND claim_atom_id = %s::uuid
                        """,
                        (access.workspace_id, aid),
                    )
                    seen_fids: set[str] = set()
                    for binding in outcome.fact_bindings:
                        if binding.fact_id in seen_fids:
                            continue
                        seen_fids.add(binding.fact_id)
                        cur.execute(
                            """
                            INSERT INTO public.claim_atom_support (
                                id, workspace_id, claim_atom_id, fact_id,
                                support_type, validation_run_id, status, created_at
                            ) VALUES (
                                %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                                %s, %s::uuid, 'ACTIVE', %s
                            )
                            """,
                            (
                                str(uuid.uuid4()),
                                access.workspace_id,
                                aid,
                                binding.fact_id,
                                binding.support_type.value,
                                validation_run_id,
                                ts_3c,
                            ),
                        )
                    # Also bind USER_CONFIRMED facts (e.g. metadata fallback) to claim_atom_support
                    # so GET /v1/claims/{id}/supports and atoms[i].fact_ids expose full lineage!
                    if outcome.status is ClaimAtomStatus.USER_CONFIRMED:
                        for uc_fid in extra_user_confirmed_fids_by_ord.get(outcome.ordinal, ()):
                            if uc_fid in seen_fids:
                                continue
                            seen_fids.add(uc_fid)
                            cur.execute(
                                """
                                INSERT INTO public.claim_atom_support (
                                    id, workspace_id, claim_atom_id, fact_id,
                                    support_type, validation_run_id, status, created_at
                                ) VALUES (
                                    %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                                    'DIRECT', %s::uuid, 'ACTIVE', %s
                                )
                                """,
                                (
                                    str(uuid.uuid4()),
                                    access.workspace_id,
                                    aid,
                                    uc_fid,
                                    validation_run_id,
                                    ts_3c,
                                ),
                            )

                cur.execute(
                    """
                    UPDATE public.claims
                    SET status = %s,
                        last_verified_at = %s,
                        last_verification_run_id = %s::uuid,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (
                        next_claim_status.value,
                        ts_3c,
                        validation_run_id,
                        ts_3c,
                        access.workspace_id,
                        created_claim_id,
                    ),
                )
                cur.execute(
                    """
                    UPDATE public.generation_runs
                    SET run_metadata = run_metadata || %s::jsonb
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (
                        json.dumps(
                            {
                                "generation_status": final_gen_status.value,
                                "error_code": final_reason_code,
                            }
                        ),
                        access.workspace_id,
                        generator_run_id,
                    ),
                )
                self._claim_service._sync_search_claims_if_configured(  # noqa: SLF001
                    cur,
                    workspace_id=access.workspace_id,
                    claim_ids=[created_claim_id],
                    now=ts_3c,
                )
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._claim_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                detail = self._claim_service.get_claim_detail_in_tx(
                    cur, workspace_id=access.workspace_id, claim_id=created_claim_id
                )

        return GenerateEventClaimsResponse(
            event_id=evt_uuid,
            generation_status=final_gen_status,
            reason_code=final_reason_code,
            free_alternatives=[],
            claims=[detail],
        )

    # =========================================================================
    # 3. BYOK Stage 3B -> 3C Revalidation on Edited Claim (POST /v1/claims/{id}/actions/revalidate)
    # =========================================================================
    def revalidate_claim_version_byok(
        self,
        access: WorkspaceAccessContext,
        *,
        claim_id: str,
        idempotency_key: str,
        request: RevalidateClaimRequest,
        config: ByokLlmConfig,
    ) -> ClaimDetailResponse:
        """Revalidate an edited Claim version using BYOK Stage 3B/3C + deterministic adversarial guards.

        Allows faithful Korean/English manual edits to bind semantically to canonical same-event Facts
        while preserving every Plan C refetch, T-106 schema, pairwise-distinct run ID, and exaggeration guard.
        Falls back cleanly to offline deterministic revalidation if the BYOK provider fails transiently.
        """
        if not config.consent_acknowledged:
            return self._claim_service.revalidate_claim_version(
                access,
                claim_id=claim_id,
                idempotency_key=idempotency_key,
                request=request,
            )

        claim_uuid = _parse_uuid_or_none(claim_id)
        if claim_uuid is None:
            raise WorkspaceResourceNotFoundError()

        fingerprint = _compute_fingerprint(
            {
                "action": "REVALIDATE_CLAIM",
                "claim_id": claim_uuid,
                "expected_version": request.expected_version,
            }
        )

        # Phase 1: Preconditions, idempotency replay, deletion fence, and canonical fact snapshot (no LLM calls in TX)
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                locked = self._claim_service._lock_claim_row(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, claim_id=claim_uuid
                )
                replay = self._claim_service._check_idempotency_replay(  # noqa: SLF001
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.REOPEN,
                    claim_id=claim_uuid,
                    idempotency_key=idempotency_key,
                    fingerprint=fingerprint,
                )
                if replay is not None:
                    return self._claim_service._build_claim_detail(  # noqa: SLF001
                        cur, workspace_id=access.workspace_id, row=locked
                    )
                evt_uuid = str(locked[2])
                self._claim_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                current_version = int(locked[4])
                current_status = ClaimStatus(str(locked[6]))
                if current_version != request.expected_version:
                    raise ClaimError(
                        status_code=409,
                        code="CLAIM_VERSION_CONFLICT",
                        message=(
                            f"Expected claim version {request.expected_version}, "
                            f"but current version is {current_version}."
                        ),
                    )
                if current_status in (
                    ClaimStatus.APPROVED,
                    ClaimStatus.SUPERSEDED,
                    ClaimStatus.REJECTED,
                ):
                    raise ClaimError(
                        status_code=409,
                        code="CLAIM_NOT_REVALIDATABLE",
                        message=f"Claim in status {current_status.value!r} cannot be revalidated.",
                    )
                claim_text = str(locked[5])
                gen_run_id = (
                    str(locked[3])
                    if locked[3] is not None
                    else f"manual-edit-{claim_uuid}-v{current_version}"
                )
                _, vis = self._claim_service._lookup_event_resource_info(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                fact_snapshots, contributions, identity_eligibilities = (
                    self._claim_service._load_event_evidence_snapshots(  # noqa: SLF001
                        cur, workspace_id=access.workspace_id, event_id=evt_uuid
                    )
                )

        if vis is not ResourceVisibility.PUBLIC:
            return self._claim_service.revalidate_claim_version(
                access,
                claim_id=claim_id,
                idempotency_key=idempotency_key,
                request=request,
            )

        eligible_fact_snaps = [
            f
            for f in sorted(fact_snapshots.values(), key=lambda x: x.fact_id)
            if f.status in (FactStatus.SUPPORTED, FactStatus.USER_CONFIRMED)
        ]
        if not eligible_fact_snaps:
            return self._claim_service.revalidate_claim_version(
                access,
                claim_id=claim_id,
                idempotency_key=idempotency_key,
                request=request,
            )

        atomizer_run_id = str(uuid.uuid4())
        validation_run_id = str(uuid.uuid4())

        # Stage 3B: BYOK Semantic Atomization of the edited claim text
        atom_input_hash = compute_atomization_input_hash(
            claim_id=claim_uuid,
            claim_version=current_version,
            claim_text=claim_text,
            atomizer_version=BYOK_CLAIM_ATOMIZER_VERSION,
            prompt_version=BYOK_CLAIM_ATOMIZER_PROMPT_VERSION,
        )
        atom_input_versions: dict[str, Any] = {
            "claim_id": claim_uuid,
            "claim_version": current_version,
            "canonicalization_version": CANONICALIZATION_VERSION,
            "schema_version": SCHEMA_PACKAGE_VERSION,
        }
        system_prompt_3b = (
            "You are a claim atomizer. Decompose the Korean or English career achievement claim into "
            "1 to 5 atomic, independently verifiable propositions preserving the exact meaning without adding "
            "new facts. Allowed atom_type values: PROBLEM, ACTION, TECHNOLOGY, RESULT, ROLE, METRIC. "
            "Use ACTION, TECHNOLOGY, PROBLEM, or RESULT unless the claim explicitly states a measured "
            "performance/business KPI outcome (METRIC, e.g. 'latency reduced by 25%') or an individual "
            "role title (ROLE). NEVER classify configuration constants, thresholds, size limits, timeouts, "
            "or versions (e.g. '400 MB', '5s', '60 req/min', 'v2') as METRIC; classify those as ACTION or TECHNOLOGY. "
            "Reply strictly as JSON with contiguous 0-based ordinals: "
            '{"atoms": [{"ordinal": 0, "atom_type": "ACTION", "atom_text": "..."}]}.'
        )
        user_prompt_3b = json.dumps(
            {"claim_id": claim_uuid, "claim_version": current_version, "claim_text": claim_text},
            ensure_ascii=False,
        )

        try:
            chat_3b = self._client.complete_json(
                config,
                system_prompt=system_prompt_3b,
                user_prompt=user_prompt_3b,
                max_tokens=1536,
                temperature=0.0,
            )
        except ByokLlmError:
            return self._claim_service.revalidate_claim_version(
                access,
                claim_id=claim_id,
                idempotency_key=idempotency_key,
                request=request,
            )

        raw_atoms_list = chat_3b.parsed_json.get("atoms")
        normalized_atoms: list[dict[str, Any]] = []
        if isinstance(raw_atoms_list, list):
            for raw_a in raw_atoms_list[:6]:
                if not isinstance(raw_a, Mapping):
                    continue
                atext = _sanitize_short_text(raw_a.get("atom_text"), max_len=500, api_key=config.api_key)
                if not atext:
                    continue
                normalized_atoms.append(
                    {
                        "ordinal": len(normalized_atoms),
                        "atom_type": _coerce_atom_type(raw_a.get("atom_type")).value,
                        "atom_text": atext,
                    }
                )
        if not normalized_atoms:
            normalized_atoms = [
                {
                    "ordinal": 0,
                    "atom_type": ClaimAtomType.ACTION.value,
                    "atom_text": claim_text,
                }
            ]

        atom_payload = {
            "schema_version": SCHEMA_PACKAGE_VERSION,
            "atomizer_run_id": atomizer_run_id,
            "generator_run_id": gen_run_id,
            "claim_id": claim_uuid,
            "claim_version": current_version,
            "atoms": normalized_atoms,
        }
        if validate_stage_payload("claim_atomization", atom_payload, raise_on_error=False):
            return self._claim_service.revalidate_claim_version(
                access,
                claim_id=claim_id,
                idempotency_key=idempotency_key,
                request=request,
            )

        atom_drafts = tuple(
            ClaimAtomDraftItem(
                ordinal=int(a["ordinal"]),
                atom_type=ClaimAtomType(str(a["atom_type"])),
                atom_text=str(a["atom_text"]),
                initial_status=ClaimAtomStatus.UNSUPPORTED,
            )
            for a in normalized_atoms
        )

        # Stage 3C: Live Plan C Refetch of SUPPORTED DIRECT content_units + BYOK Semantic Validation
        candidate_unit_ids = sorted(
            {
                cu_id
                for f in fact_snapshots.values()
                if f.status is FactStatus.SUPPORTED
                for fs_id in f.active_direct_support_ids
                for (cu_id, _, u_policy, u_tomb) in [f.support_units[fs_id]]
                if u_policy == "ACTIVE" and not u_tomb
            }
        )
        matched_units: set[str] = set()
        if candidate_unit_ids and self._resolver is not None:
            op_id = f"byok-reval-refetch-{claim_uuid}-{uuid.uuid4()}"
            with self._resolver.open_operation_session(access, operation_id=op_id) as session:
                for cu_id in candidate_unit_ids:
                    with self._resolver.resolve_unit(
                        session,
                        RefetchRequestInput(
                            access=access,
                            content_unit_id=cu_id,
                            operation_id=op_id,
                            include_context=False,
                        ),
                    ) as resolved:
                        if resolved.metadata.status is ResolutionStatus.MATCHED:
                            matched_units.add(cu_id)

        all_cu_ids = sorted(
            {
                cu_id
                for f in fact_snapshots.values()
                for (cu_id, _, _, _) in f.support_units.values()
            }
        )
        all_rev_ids = sorted(
            {
                rev_id
                for f in fact_snapshots.values()
                for (_, rev_id, _, _) in f.support_units.values()
            }
        )
        val_input_hash = compute_claim_validation_input_hash(
            claim_id=claim_uuid,
            claim_version=current_version,
            atomizer_run_id=atomizer_run_id,
            fact_ids=list(fact_snapshots.keys()),
            validator_version=BYOK_CLAIM_VALIDATOR_VERSION,
            prompt_version=BYOK_CLAIM_VALIDATOR_PROMPT_VERSION,
        )
        val_input_versions: dict[str, Any] = {
            "claim_id": claim_uuid,
            "claim_version": current_version,
            "fact_ids": sorted(fact_snapshots.keys()),
            "contribution_ids": sorted(c.contribution_id for c in contributions),
            "content_unit_ids": sorted(matched_units) or all_cu_ids,
            "source_revision_ids": all_rev_ids,
            "canonicalization_version": CANONICALIZATION_VERSION,
            "schema_version": SCHEMA_PACKAGE_VERSION,
        }

        system_prompt_3c = (
            "You are an independent strict claim support validator. For each claim atom (which may be "
            "in Korean or English), map it to the exact supporting fact_ids from the event's canonical facts list. "
            "Mark supported=true ONLY if the fact(s) genuinely support the atom without inventing "
            "numbers, scopes, roles, or causal claims. Accurate Korean translations or paraphrases of "
            "English canonical facts ARE supported. "
            "Reply strictly as JSON: "
            '{"atom_validations": [{"ordinal": 0, "supported": true, "support_type": "DIRECT", '
            '"fact_ids": ["<fact_id>"], "unsupported_reason": null}]}.'
        )
        user_prompt_3c = json.dumps(
            {
                "event_id": evt_uuid,
                "claim_id": claim_uuid,
                "atoms": [a.to_stage3b_dict() for a in atom_drafts],
                "facts": [
                    {
                        "fact_id": f.fact_id,
                        "fact_type": f.fact_type.value,
                        "status": f.status.value,
                        "predicate": f.predicate,
                        "object_text": f.object_text,
                    }
                    for f in eligible_fact_snaps
                ],
            },
            ensure_ascii=False,
            indent=2,
        )

        try:
            chat_3c = self._client.complete_json(
                config,
                system_prompt=system_prompt_3c,
                user_prompt=user_prompt_3c,
                max_tokens=1536,
                temperature=0.0,
            )
        except ByokLlmError:
            return self._claim_service.revalidate_claim_version(
                access,
                claim_id=claim_id,
                idempotency_key=idempotency_key,
                request=request,
            )

        llm_val_by_ord: dict[int, Mapping[str, Any]] = {}
        raw_val_list = chat_3c.parsed_json.get("atom_validations")
        if isinstance(raw_val_list, list):
            for rv in raw_val_list:
                if isinstance(rv, Mapping) and isinstance(rv.get("ordinal"), int):
                    llm_val_by_ord[int(rv["ordinal"])] = rv

        schema_atom_validations: list[dict[str, Any]] = []
        extra_user_confirmed_fids_by_ord: dict[int, list[str]] = {}
        prelim_statuses: list[str] = []

        for atom in atom_drafts:
            llm_entry = llm_val_by_ord.get(atom.ordinal)
            entry, uc_fids = self._build_stage3c_proposed_atom(
                atom=atom,
                llm_entry=llm_entry,
                event_id=evt_uuid,
                fact_snapshots=fact_snapshots,
                contributions=contributions,
            )
            schema_atom_validations.append(entry)
            extra_user_confirmed_fids_by_ord[atom.ordinal] = uc_fids
            prelim_statuses.append(str(entry["status"]))

        stage3c_payload = {
            "schema_version": SCHEMA_PACKAGE_VERSION,
            "validation_run_id": validation_run_id,
            "generator_run_id": gen_run_id,
            "atomizer_run_id": atomizer_run_id,
            "claim_id": claim_uuid,
            "claim_version": current_version,
            "atom_validations": schema_atom_validations,
            "computed_verification": compute_expected_claim_verification(prelim_statuses).value,
        }
        if validate_stage_payload("claim_support_validation", stage3c_payload, raise_on_error=False):
            return self._claim_service.revalidate_claim_version(
                access,
                claim_id=claim_id,
                idempotency_key=idempotency_key,
                request=request,
            )

        # Authoritative deterministic ClaimSupportValidator guards on EVERY atom
        proposed_by_ord = {int(e["ordinal"]): e for e in schema_atom_validations}
        outcomes: list[AtomValidationOutcome] = []
        for atom in atom_drafts:
            outcome = self._deterministic_claim_validator._evaluate_single_atom(  # noqa: SLF001
                atom=atom,
                proposed=proposed_by_ord.get(atom.ordinal),
                event_id=evt_uuid,
                fact_snapshots=fact_snapshots,
                contributions=contributions,
                identity_eligibilities=identity_eligibilities,
                matched_content_unit_ids=frozenset(matched_units),
            )
            outcomes.append(outcome)

        computed_verif = compute_expected_claim_verification([o.status.value for o in outcomes])
        all_supported_or_confirmed = bool(outcomes) and all(
            o.status in (ClaimAtomStatus.SUPPORTED, ClaimAtomStatus.USER_CONFIRMED)
            for o in outcomes
        )
        next_claim_status = (
            ClaimStatus.SUPPORT_VALIDATED if all_supported_or_confirmed else ClaimStatus.DRAFT_INVALID
        )

        # Single atomic commit transaction persisting Stage 3B + Stage 3C + atoms + support + review/audit
        ts_commit = self._now_fn()
        atom_run_meta: dict[str, Any] = {
            "stage_code": LlmStageCode.STAGE_3B_CLAIM_ATOMIZATION.value,
            "output_schema_id": CLAIM_ATOMIZATION_SCHEMA_ID,
            "output_schema_version": SCHEMA_PACKAGE_VERSION,
            "generator_run_id": gen_run_id,
            "atom_count": len(atom_drafts),
            "provider": config.provider.value,
            "model": config.model,
            "revalidation": True,
        }
        atom_validation_details = {
            str(o.ordinal): {
                "unsupported_reason": o.unsupported_reason,
                "role_contribution_grounding": o.role_contribution_grounding,
                "metric_grounding": o.metric_grounding,
            }
            for o in outcomes
        }
        val_run_meta: dict[str, Any] = {
            "stage_code": LlmStageCode.STAGE_3C_CLAIM_SUPPORT_VALIDATION.value,
            "output_schema_id": CLAIM_SUPPORT_VALIDATION_SCHEMA_ID,
            "output_schema_version": SCHEMA_PACKAGE_VERSION,
            "generator_run_id": gen_run_id,
            "atomizer_run_id": atomizer_run_id,
            "computed_verification": computed_verif.value,
            "next_claim_status": next_claim_status.value,
            "atom_validation_details": atom_validation_details,
            "provider": config.provider.value,
            "model": config.model,
            "revalidation": True,
        }
        assert_no_raw_text_or_secret_keys(atom_run_meta, context="byok.revalidate.stage3b")
        assert_no_raw_text_or_secret_keys(val_run_meta, context="byok.revalidate.stage3c")

        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                locked_commit = self._claim_service._lock_claim_row(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, claim_id=claim_uuid
                )
                replay_commit = self._claim_service._check_idempotency_replay(  # noqa: SLF001
                    cur,
                    workspace_id=access.workspace_id,
                    action=ReviewActionType.REOPEN,
                    claim_id=claim_uuid,
                    idempotency_key=idempotency_key,
                    fingerprint=fingerprint,
                )
                if replay_commit is not None:
                    return self._claim_service._build_claim_detail(  # noqa: SLF001
                        cur, workspace_id=access.workspace_id, row=locked_commit
                    )
                if int(locked_commit[4]) != request.expected_version:
                    raise ClaimError(
                        status_code=409,
                        code="CLAIM_VERSION_CONFLICT",
                        message=(
                            f"Expected claim version {request.expected_version}, "
                            f"but current version is {int(locked_commit[4])}."
                        ),
                    )
                self._claim_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                    cur, workspace_id=access.workspace_id, event_id=evt_uuid
                )
                self._insert_generation_run_in_tx(
                    cur,
                    run_id=atomizer_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.CLAIM_ATOMIZATION,
                    input_artifact_versions=atom_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_CLAIM_ATOMIZER_PROMPT_VERSION,
                    algorithm_version=BYOK_CLAIM_ATOMIZER_VERSION,
                    input_hash=atom_input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=atom_run_meta,
                    latency_ms=chat_3b.latency_ms,
                    now=ts_commit,
                )
                self._insert_generation_run_in_tx(
                    cur,
                    run_id=validation_run_id,
                    workspace_id=access.workspace_id,
                    event_id=evt_uuid,
                    run_type=GenerationRunType.CLAIM_SUPPORT_VALIDATION,
                    input_artifact_versions=val_input_versions,
                    model=config.model_label,
                    prompt_version=BYOK_CLAIM_VALIDATOR_PROMPT_VERSION,
                    algorithm_version=BYOK_CLAIM_VALIDATOR_VERSION,
                    input_hash=val_input_hash,
                    status=GenerationRunStatus.SUCCEEDED,
                    error_code=None,
                    run_metadata=val_run_meta,
                    latency_ms=chat_3c.latency_ms,
                    now=ts_commit,
                )
                cur.execute(
                    """
                    DELETE FROM public.claim_atoms
                    WHERE workspace_id = %s::uuid
                      AND claim_id = %s::uuid
                    """,
                    (access.workspace_id, claim_uuid),
                )
                for outcome in outcomes:
                    aid = str(uuid.uuid4())
                    cur.execute(
                        """
                        INSERT INTO public.claim_atoms (
                            id, workspace_id, claim_id, ordinal, atom_type,
                            atom_text, status, created_at
                        ) VALUES (
                            %s::uuid, %s::uuid, %s::uuid, %s, %s,
                            %s, %s, %s
                        )
                        """,
                        (
                            aid,
                            access.workspace_id,
                            claim_uuid,
                            outcome.ordinal,
                            outcome.atom_type.value,
                            outcome.atom_text,
                            outcome.status.value,
                            ts_commit,
                        ),
                    )
                    seen_fids: set[str] = set()
                    for binding in outcome.fact_bindings:
                        if binding.fact_id in seen_fids:
                            continue
                        seen_fids.add(binding.fact_id)
                        cur.execute(
                            """
                            INSERT INTO public.claim_atom_support (
                                id, workspace_id, claim_atom_id, fact_id,
                                support_type, validation_run_id, status, created_at
                            ) VALUES (
                                %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                                %s, %s::uuid, 'ACTIVE', %s
                            )
                            """,
                            (
                                str(uuid.uuid4()),
                                access.workspace_id,
                                aid,
                                binding.fact_id,
                                binding.support_type.value,
                                validation_run_id,
                                ts_commit,
                            ),
                        )
                    if outcome.status is ClaimAtomStatus.USER_CONFIRMED:
                        for uc_fid in extra_user_confirmed_fids_by_ord.get(outcome.ordinal, ()):
                            if uc_fid in seen_fids:
                                continue
                            seen_fids.add(uc_fid)
                            cur.execute(
                                """
                                INSERT INTO public.claim_atom_support (
                                    id, workspace_id, claim_atom_id, fact_id,
                                    support_type, validation_run_id, status, created_at
                                ) VALUES (
                                    %s::uuid, %s::uuid, %s::uuid, %s::uuid,
                                    'DIRECT', %s::uuid, 'ACTIVE', %s
                                )
                                """,
                                (
                                    str(uuid.uuid4()),
                                    access.workspace_id,
                                    aid,
                                    uc_fid,
                                    validation_run_id,
                                    ts_commit,
                                ),
                            )

                cur.execute(
                    """
                    UPDATE public.claims
                    SET status = %s,
                        last_verified_at = %s,
                        last_verification_run_id = %s::uuid,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (
                        next_claim_status.value,
                        ts_commit,
                        validation_run_id,
                        ts_commit,
                        access.workspace_id,
                        claim_uuid,
                    ),
                )
                self._claim_service._sync_search_claims_if_configured(  # noqa: SLF001
                    cur,
                    workspace_id=access.workspace_id,
                    claim_ids=[claim_uuid],
                    now=ts_commit,
                )
                detail = self._claim_service.get_claim_detail_in_tx(
                    cur, workspace_id=access.workspace_id, claim_id=claim_uuid
                )
                self._claim_service._insert_review_action(  # noqa: SLF001
                    cur,
                    workspace_id=access.workspace_id,
                    target_id=claim_uuid,
                    action=ReviewActionType.REOPEN,
                    actor_user_id=access.user_id,
                    from_version=detail.version,
                    to_version=detail.version,
                    idempotency_key=idempotency_key,
                    reason="REVALIDATE_CLAIM_VERSION",
                    action_metadata={
                        "request_fingerprint": fingerprint,
                        "atomizer_run_id": atomizer_run_id,
                        "validation_run_id": detail.last_verification_run_id,
                        "new_status": detail.status.value,
                        "computed_verification": detail.computed_verification.value,
                    },
                    created_at=ts_commit,
                )
                self._claim_service._insert_audit_event(  # noqa: SLF001
                    cur,
                    workspace_id=access.workspace_id,
                    actor_type=AuditActorType.USER,
                    actor_id=access.user_id,
                    action="CLAIM_REVALIDATED",
                    target_type="CLAIM",
                    target_id=claim_uuid,
                    redacted_metadata={
                        "version": detail.version,
                        "new_status": detail.status.value,
                        "computed_verification": detail.computed_verification.value,
                        "support_graph_epoch": detail.support_graph_epoch,
                    },
                    created_at=ts_commit,
                )
                return detail

    # =========================================================================
    # Internal Helpers
    # =========================================================================
    @staticmethod
    def _build_stage3c_proposed_atom(
        *,
        atom: ClaimAtomDraftItem,
        llm_entry: Mapping[str, Any] | None,
        event_id: str,
        fact_snapshots: Mapping[str, FactEvidenceSnapshot],
        contributions: Sequence[ContributionEvidenceSnapshot],
    ) -> tuple[dict[str, Any], list[str]]:
        if llm_entry is None or not bool(llm_entry.get("supported")):
            reason = (
                str(llm_entry.get("unsupported_reason"))
                if isinstance(llm_entry, Mapping) and llm_entry.get("unsupported_reason")
                else "VALIDATOR_MARKED_UNSUPPORTED"
            )
            return (
                {
                    "ordinal": atom.ordinal,
                    "atom_type": atom.atom_type.value,
                    "status": ClaimAtomStatus.UNSUPPORTED.value,
                    "fact_bindings": [],
                    "unsupported_reason": reason,
                },
                [],
            )

        raw_stype = str(llm_entry.get("support_type", "DIRECT")).strip().upper()
        try:
            stype = SupportType(raw_stype)
        except ValueError:
            return (
                {
                    "ordinal": atom.ordinal,
                    "atom_type": atom.atom_type.value,
                    "status": ClaimAtomStatus.UNSUPPORTED.value,
                    "fact_bindings": [],
                    "unsupported_reason": "INVALID_VALIDATOR_SUPPORT_TYPE",
                },
                [],
            )

        raw_fids = llm_entry.get("fact_ids")
        matched_fids: list[str] = []
        if isinstance(raw_fids, list):
            for raw_fid in raw_fids:
                fid = str(raw_fid).strip()
                if fid in fact_snapshots and fact_snapshots[fid].event_id == event_id and fid not in matched_fids:
                    matched_fids.append(fid)

        if not matched_fids:
            return (
                {
                    "ordinal": atom.ordinal,
                    "atom_type": atom.atom_type.value,
                    "status": ClaimAtomStatus.UNSUPPORTED.value,
                    "fact_bindings": [],
                    "unsupported_reason": "NO_MATCHING_CANONICAL_FACT",
                },
                [],
            )

        bindings: list[dict[str, Any]] = []
        source_backed_facts: list[FactEvidenceSnapshot] = []
        user_confirmed_fids: list[str] = []

        for fid in matched_fids:
            fact = fact_snapshots[fid]
            if fact.active_direct_support_ids:
                fs_id = fact.active_direct_support_ids[0]
                cu_id, rev_id, _, _ = fact.support_units[fs_id]
                bindings.append(
                    {
                        "fact_id": fact.fact_id,
                        "support_type": stype.value,
                        "fact_support_ids": list(fact.active_direct_support_ids),
                        "source_object_revision_id": rev_id,
                        "content_unit_id": cu_id,
                    }
                )
                if fact.status is FactStatus.SUPPORTED and stype is SupportType.DIRECT:
                    source_backed_facts.append(fact)
            elif fact.status is FactStatus.USER_CONFIRMED and stype is SupportType.DIRECT:
                user_confirmed_fids.append(fact.fact_id)

        if stype is SupportType.CONTRADICTS:
            return (
                {
                    "ordinal": atom.ordinal,
                    "atom_type": atom.atom_type.value,
                    "status": ClaimAtomStatus.UNSUPPORTED.value,
                    "fact_bindings": bindings,
                    "unsupported_reason": "CONTRADICTED_BY_CANONICAL_FACT",
                },
                [],
            )

        # Source-backed SUPPORTED atom
        if source_backed_facts:
            entry: dict[str, Any] = {
                "ordinal": atom.ordinal,
                "atom_type": atom.atom_type.value,
                "status": ClaimAtomStatus.SUPPORTED.value,
                "fact_bindings": bindings,
            }
            if atom.atom_type is ClaimAtomType.ROLE:
                subj_ids = {f.subject_identity_id for f in source_backed_facts if f.subject_identity_id}
                matching_contrib = next(
                    (
                        c
                        for c in contributions
                        if c.event_id == event_id
                        and (not subj_ids or c.identity_id in subj_ids)
                        and c.status is ContributionStatus.SOURCE_SUPPORTED
                        and c.active_supporting_fact_ids
                    ),
                    None,
                )
                if matching_contrib is not None:
                    entry["role_contribution_grounding"] = {
                        "subject_identity_id": matching_contrib.identity_id,
                        "confirmed_event_id": event_id,
                        "role": matching_contrib.role.value,
                        "active_contribution_support_fact_ids": list(
                            matching_contrib.active_supporting_fact_ids
                        ),
                    }
            elif atom.atom_type is ClaimAtomType.METRIC:
                mfact = next((f for f in source_backed_facts if f.metric_details is not None), None)
                if mfact is not None and mfact.metric_details is not None:
                    entry["metric_grounding"] = mfact.metric_details.model_dump(mode="json")
            return entry, user_confirmed_fids

        # Honest USER_CONFIRMED atom (from USER_CONFIRMED / metadata-fallback facts)
        if user_confirmed_fids:
            return (
                {
                    "ordinal": atom.ordinal,
                    "atom_type": atom.atom_type.value,
                    "status": ClaimAtomStatus.USER_CONFIRMED.value,
                    "fact_bindings": bindings,
                },
                user_confirmed_fids,
            )

        return (
            {
                "ordinal": atom.ordinal,
                "atom_type": atom.atom_type.value,
                "status": ClaimAtomStatus.UNSUPPORTED.value,
                "fact_bindings": bindings,
                "unsupported_reason": "NO_DIRECT_FACT_SUPPORT",
            },
            [],
        )

    def _load_event_and_policy_context_in_tx(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        for_claims: bool,
    ) -> dict[str, Any]:
        cur.execute(
            """
            SELECT
                id::text,
                status,
                anchor_mode,
                title,
                problem,
                action,
                outcome,
                summary_metadata,
                primary_anchor_source_object_id::text
            FROM public.work_events
            WHERE workspace_id = %s::uuid
              AND id = %s::uuid
            """,
            (workspace_id, event_id),
        )
        ev_row = cur.fetchone()
        if ev_row is None:
            raise WorkspaceResourceNotFoundError()

        ev_status = WorkEventStatus(str(ev_row[1]))
        anchor_mode = WorkEventAnchorMode(str(ev_row[2]))

        if for_claims:
            if self._claim_service._has_active_deletion_fence_for_event(  # noqa: SLF001
                cur, workspace_id=workspace_id, event_id=event_id
            ):
                raise ClaimError(
                    status_code=409,
                    code="DELETION_PENDING",
                    message="Claim generation blocked while a linked source resource deletion is active.",
                )
            if ev_status is not WorkEventStatus.CONFIRMED:
                raise ClaimError(
                    status_code=409,
                    code="EVENT_NOT_CONFIRMED",
                    message=(
                        f"Target WorkEvent must be CONFIRMED before claim generation "
                        f"(current status: {ev_status.value})."
                    ),
                )
            cur.execute(
                """
                SELECT 1
                FROM public.event_composite_memberships
                WHERE workspace_id = %s::uuid
                  AND member_event_id = %s::uuid
                  AND status = 'ACTIVE'
                LIMIT 1
                """,
                (workspace_id, event_id),
            )
            if cur.fetchone() is not None:
                raise ClaimError(
                    status_code=409,
                    code="EVENT_IS_COMPOSITE_MEMBER",
                    message=(
                        "WorkEvent is an active member of a USER_COMPOSITE event; generate claims "
                        "on the composite event instead."
                    ),
                )
        else:
            self._fact_service._assert_no_active_deletion_fence_for_event(  # noqa: SLF001
                cur, workspace_id=workspace_id, event_id=event_id
            )

        # Collect linked source_objects and verify PUBLIC & ACTIVE resource policy.
        # For USER_COMPOSITE events (ADR-015 / T-304B), evidence spans all ACTIVE member events.
        source_object_ids: set[str] = set()
        primary_so_id = str(ev_row[8]) if ev_row[8] is not None else None
        if primary_so_id is not None:
            source_object_ids.add(primary_so_id)

        member_event_ids: list[str] = [event_id]
        composite_member_summaries: list[dict[str, Any]] = []
        if anchor_mode is WorkEventAnchorMode.USER_COMPOSITE:
            cur.execute(
                """
                SELECT
                    m.member_event_id::text,
                    me.primary_anchor_source_object_id::text,
                    me.title,
                    me.summary_metadata
                FROM public.event_composite_memberships m
                INNER JOIN public.work_events me
                    ON me.workspace_id = m.workspace_id
                   AND me.id = m.member_event_id
                WHERE m.workspace_id = %s::uuid
                  AND m.composite_event_id = %s::uuid
                  AND m.status = 'ACTIVE'
                ORDER BY m.ordinal ASC, m.member_event_id ASC
                """,
                (workspace_id, event_id),
            )
            for m_ev_id, m_primary_so, m_title, m_summary_meta in cur.fetchall():
                member_event_ids.append(str(m_ev_id))
                if m_primary_so is not None:
                    so_str = str(m_primary_so)
                    source_object_ids.add(so_str)
                    if primary_so_id is None:
                        primary_so_id = so_str
                m_act = extract_activity_summary(m_summary_meta)
                entry: dict[str, Any] = {"title": str(m_title)}
                if m_act is not None and m_act.summary_line:
                    entry["summary_line"] = m_act.summary_line
                composite_member_summaries.append(entry)

        cur.execute(
            """
            SELECT source_object_id::text
            FROM public.event_memberships
            WHERE workspace_id = %s::uuid
              AND event_id = ANY(%s::uuid[])
              AND status = 'ACTIVE'
            """,
            (workspace_id, member_event_ids),
        )
        for (so_id,) in cur.fetchall():
            source_object_ids.add(str(so_id))

        sorted_so_ids = sorted(source_object_ids)
        if sorted_so_ids:
            cur.execute(
                """
                SELECT DISTINCT sr.id::text, sr.visibility, sr.status
                FROM public.source_objects so
                INNER JOIN public.source_resources sr
                    ON sr.workspace_id = so.workspace_id
                   AND sr.id = so.source_resource_id
                WHERE so.workspace_id = %s::uuid
                  AND so.id = ANY(%s::uuid[])
                """,
                (workspace_id, sorted_so_ids),
            )
            for _, vis, res_status in cur.fetchall():
                if str(vis) != ResourceVisibility.PUBLIC.value:
                    err_cls = ClaimError if for_claims else FactError
                    raise err_cls(
                        status_code=403,
                        code="PRIVATE_REPO_LLM_FORBIDDEN",
                        message="BYOK LLM processing is restricted to PUBLIC repositories.",
                    )
                if str(res_status) != "ACTIVE":
                    err_cls = ClaimError if for_claims else FactError
                    raise err_cls(
                        status_code=403,
                        code="SOURCE_POLICY_BLOCKED",
                        message="Linked source resource is not ACTIVE.",
                    )

        primary_revision_id: str | None = None
        if primary_so_id is not None:
            cur.execute(
                """
                SELECT id::text
                FROM public.source_object_revisions
                WHERE workspace_id = %s::uuid
                  AND source_object_id = %s::uuid
                  AND is_tombstone = FALSE
                ORDER BY observed_at DESC, id DESC
                LIMIT 1
                """,
                (workspace_id, primary_so_id),
            )
            rev_row = cur.fetchone()
            if rev_row is not None:
                primary_revision_id = str(rev_row[0])

        content_unit_limit = 6 if anchor_mode is WorkEventAnchorMode.USER_COMPOSITE else 4
        content_units: list[dict[str, str]] = []
        if sorted_so_ids:
            cur.execute(
                """
                SELECT
                    cu.id::text,
                    cu.source_object_revision_id::text,
                    cu.unit_type,
                    cu.content_hash,
                    rev.content_hash,
                    sr.id::text,
                    sr.visibility
                FROM public.content_units cu
                INNER JOIN public.source_object_revisions rev
                    ON rev.workspace_id = cu.workspace_id
                   AND rev.id = cu.source_object_revision_id
                INNER JOIN public.source_objects so
                    ON so.workspace_id = rev.workspace_id
                   AND so.id = rev.source_object_id
                INNER JOIN public.source_resources sr
                    ON sr.workspace_id = so.workspace_id
                   AND sr.id = so.source_resource_id
                WHERE cu.workspace_id = %s::uuid
                  AND cu.policy_state = 'ACTIVE'
                  AND rev.is_tombstone = FALSE
                  AND sr.visibility = 'PUBLIC'
                  AND sr.status = 'ACTIVE'
                  AND so.id = ANY(%s::uuid[])
                ORDER BY
                    CASE cu.unit_type
                        WHEN 'PR_BODY_SECTION' THEN 0
                        WHEN 'COMMIT_MESSAGE' THEN 1
                        WHEN 'REVIEW_COMMENT' THEN 2
                        WHEN 'ISSUE_COMMENT' THEN 3
                        ELSE 4
                    END ASC,
                    cu.ordinal ASC,
                    cu.id ASC
                LIMIT %s
                """,
                (workspace_id, sorted_so_ids, content_unit_limit),
            )
            for row in cur.fetchall():
                content_units.append(
                    {
                        "content_unit_id": str(row[0]),
                        "source_object_revision_id": str(row[1]),
                        "unit_type": str(row[2]),
                        "unit_hash": str(row[3]),
                        "revision_hash": str(row[4]),
                        "source_resource_id": str(row[5]),
                        "visibility": str(row[6]),
                    }
                )

        return {
            "event_id": str(ev_row[0]),
            "status": ev_status.value,
            "anchor_mode": anchor_mode.value,
            "title": str(ev_row[3]),
            "problem": str(ev_row[4]) if ev_row[4] is not None else None,
            "action": str(ev_row[5]) if ev_row[5] is not None else None,
            "outcome": str(ev_row[6]) if ev_row[6] is not None else None,
            "summary_metadata": dict(ev_row[7] or {}),
            "composite_member_summaries": composite_member_summaries,
            "primary_source_object_id": primary_so_id,
            "primary_revision_id": primary_revision_id,
            "content_units": content_units,
        }

    def _load_byok_eligible_facts_in_tx(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        deletion_fenced: bool,
    ) -> list[EligibleFactContextItem]:
        """Load active same-event SUPPORTED (with active DIRECT support) and USER_CONFIRMED facts."""
        cur.execute(
            """
            SELECT
                f.id::text,
                f.event_id::text,
                f.version,
                f.fact_type,
                f.predicate,
                f.object_text,
                f.status,
                f.subject_identity_id::text,
                f.normalized_value,
                f.fact_metadata
            FROM public.facts f
            WHERE f.workspace_id = %s::uuid
              AND f.event_id = %s::uuid
              AND f.status IN ('SUPPORTED', 'USER_CONFIRMED')
            ORDER BY f.fact_type ASC, f.id ASC
            """,
            (workspace_id, event_id),
        )
        fact_rows = cur.fetchall()
        fact_ids = [str(r[0]) for r in fact_rows]
        support_rows_by_fact: dict[str, list[tuple[Any, ...]]] = {}
        if fact_ids:
            cur.execute(
                """
                SELECT
                    fs.fact_id::text,
                    fs.id::text,
                    fs.support_type,
                    fs.status,
                    cu.id::text,
                    cu.policy_state,
                    rev.id::text,
                    rev.is_tombstone,
                    so.source_resource_id::text,
                    sr.visibility,
                    sr.status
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
                WHERE fs.workspace_id = %s::uuid
                  AND fs.fact_id = ANY(%s::uuid[])
                """,
                (workspace_id, fact_ids),
            )
            for srow in cur.fetchall():
                support_rows_by_fact.setdefault(str(srow[0]), []).append(srow)

        eligible: list[EligibleFactContextItem] = []
        for frow in fact_rows:
            fid = str(frow[0])
            fstatus = FactStatus(str(frow[6]))
            nv = dict(frow[8]) if frow[8] is not None else None
            fm = dict(frow[9] or {})
            metric = _extract_metric_details(nv, fm)
            semantic = extract_semantic_attributes(nv, metric_details=metric)

            active_direct_fs: list[str] = []
            active_cus: list[str] = []
            active_revs: list[str] = []
            unit_policies: dict[str, str] = {}
            rev_tombs: dict[str, bool] = {}
            has_contra = False
            res_id = "event-resource"
            vis = ResourceVisibility.PUBLIC

            for sr in support_rows_by_fact.get(fid, []):
                if str(sr[3]) != "ACTIVE":
                    continue
                if str(sr[2]) == "CONTRADICTS":
                    has_contra = True
                elif str(sr[2]) == "DIRECT" and str(sr[10]) == "ACTIVE":
                    active_direct_fs.append(str(sr[1]))
                    active_cus.append(str(sr[4]))
                    active_revs.append(str(sr[6]))
                    unit_policies[str(sr[4])] = str(sr[5])
                    rev_tombs[str(sr[6])] = bool(sr[7])
                    res_id = str(sr[8])
                    vis = ResourceVisibility(str(sr[9]))

            if has_contra:
                continue
            if fstatus is FactStatus.SUPPORTED:
                has_valid_unit = any(
                    unit_policies.get(cid) == "ACTIVE" for cid in active_cus
                )
                has_non_tomb = any(not rev_tombs.get(rid, True) for rid in active_revs)
                if not (active_direct_fs and has_valid_unit and has_non_tomb):
                    continue

            eligible.append(
                EligibleFactContextItem(
                    fact_id=fid,
                    event_id=str(frow[1]),
                    version=int(frow[2]),
                    fact_type=FactType(str(frow[3])),
                    predicate=str(frow[4]),
                    object_text=str(frow[5]),
                    status=fstatus,
                    subject_identity_id=str(frow[7]) if frow[7] is not None else None,
                    normalized_value=nv,
                    metric_details=metric,
                    semantic=semantic,
                    has_active_direct_support=bool(active_direct_fs),
                    has_active_contradicts=False,
                    active_direct_fact_support_ids=tuple(sorted(set(active_direct_fs))),
                    active_content_unit_ids=tuple(sorted(set(active_cus))),
                    active_revision_ids=tuple(sorted(set(active_revs))),
                    unit_policy_states=unit_policies,
                    revision_tombstone_flags=rev_tombs,
                    source_resource_id=res_id,
                    visibility=vis,
                    deletion_fenced=deletion_fenced,
                )
            )
        return eligible

    def _check_claim_generation_replay_in_tx(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        idempotency_key: str,
        fingerprint: str,
    ) -> GenerateEventClaimsResponse | None:
        cur.execute(
            """
            SELECT id::text, run_metadata
            FROM public.generation_runs
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
              AND run_type = 'CLAIM_DRAFT_GENERATION'
              AND run_metadata ->> 'idempotency_key' = %s
            ORDER BY started_at DESC
            LIMIT 1
            """,
            (workspace_id, event_id, idempotency_key),
        )
        prev_run = cur.fetchone()
        if prev_run is None:
            return None
        prev_meta = dict(prev_run[1] or {})
        if prev_meta.get("request_fingerprint") not in (None, fingerprint):
            raise ClaimError(
                status_code=409,
                code="IDEMPOTENCY_CONFLICT",
                message="Idempotency-Key was already used with a different claim generation payload.",
            )
        prev_gen_status = ClaimGenerationStatus(
            str(prev_meta.get("generation_status", ClaimGenerationStatus.DRAFT_INVALID.value))
        )
        cur.execute(
            """
            SELECT id::text
            FROM public.claims
            WHERE workspace_id = %s::uuid
              AND generator_run_id = %s::uuid
            ORDER BY created_at ASC
            """,
            (workspace_id, str(prev_run[0])),
        )
        prev_claims = [
            self._claim_service.get_claim_detail_in_tx(
                cur, workspace_id=workspace_id, claim_id=str(r[0])
            )
            for r in cur.fetchall()
        ]
        return GenerateEventClaimsResponse(
            event_id=event_id,
            generation_status=prev_gen_status,
            reason_code=prev_meta.get("error_code"),
            free_alternatives=list(prev_meta.get("free_alternatives", [])),
            claims=prev_claims,
        )

    @staticmethod
    def _upsert_fact_row_in_tx(
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        event_id: str,
        canonical_key: str,
        fact_type: FactType,
        predicate: str,
        object_text: str,
        normalized_value: dict[str, Any],
        fact_metadata: dict[str, Any],
        status: FactStatus,
        extractor_version: str,
        now: datetime,
    ) -> tuple[str, bool]:
        cur.execute(
            """
            SELECT id::text, status
            FROM public.facts
            WHERE workspace_id = %s::uuid
              AND event_id = %s::uuid
              AND status NOT IN ('REJECTED', 'SUPERSEDED')
              AND fact_metadata ->> 'canonical_key' = %s
            ORDER BY version DESC, created_at ASC
            LIMIT 1
            """,
            (workspace_id, event_id, canonical_key),
        )
        existing = cur.fetchone()
        if existing is not None:
            existing_id = str(existing[0])
            existing_status = FactStatus(str(existing[1]))
            if existing_status is FactStatus.CANDIDATE and status in (
                FactStatus.SUPPORTED,
                FactStatus.USER_CONFIRMED,
            ):
                cur.execute(
                    """
                    UPDATE public.facts
                    SET status = %s,
                        fact_metadata = fact_metadata || %s::jsonb,
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (status.value, json.dumps(fact_metadata), now, workspace_id, existing_id),
                )
            return existing_id, False

        fact_id = str(uuid.uuid4())
        cur.execute(
            """
            INSERT INTO public.facts (
                id, workspace_id, event_id, version, supersedes_fact_id,
                fact_type, subject_identity_id, predicate, object_text,
                normalized_value, fact_metadata, status, extractor_version,
                created_at, updated_at
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, 1, NULL,
                %s, NULL, %s, %s,
                %s, %s, %s, %s,
                %s, %s
            )
            """,
            (
                fact_id,
                workspace_id,
                event_id,
                fact_type.value,
                predicate,
                object_text,
                Jsonb(normalized_value),
                Jsonb(fact_metadata),
                status.value,
                extractor_version,
                now,
                now,
            ),
        )
        return fact_id, True

    def _sync_facts_search_in_tx(
        self,
        cur: psycopg.Cursor,
        *,
        workspace_id: str,
        fact_ids: Sequence[str],
        now: datetime,
    ) -> None:
        if self._search_indexer is None:
            return
        for fid in fact_ids:
            self._search_indexer.sync_fact_in_tx(
                cur, workspace_id=workspace_id, fact_id=fid, now=now
            )

    @staticmethod
    def _insert_generation_run_in_tx(
        cur: psycopg.Cursor,
        *,
        run_id: str,
        workspace_id: str,
        event_id: str,
        run_type: GenerationRunType,
        input_artifact_versions: dict[str, Any],
        model: str,
        prompt_version: str,
        algorithm_version: str,
        input_hash: str,
        status: GenerationRunStatus,
        error_code: str | None,
        run_metadata: dict[str, Any],
        latency_ms: int | None,
        now: datetime,
    ) -> None:
        assert_no_forbidden_raw_keys(input_artifact_versions, field_name="input_artifact_versions")
        assert_no_forbidden_raw_keys(run_metadata, field_name="run_metadata")
        assert_no_raw_text_or_secret_keys(run_metadata, context="generation_runs.run_metadata")
        cur.execute(
            """
            INSERT INTO public.generation_runs (
                id, workspace_id, event_id, run_type, input_artifact_versions,
                model, prompt_version, algorithm_version, input_hash,
                status, latency_ms, error_code, run_metadata, started_at, completed_at
            ) VALUES (
                %s::uuid, %s::uuid, %s::uuid, %s, %s,
                %s, %s, %s, %s,
                %s, %s, %s, %s, %s, %s
            )
            """,
            (
                run_id,
                workspace_id,
                event_id,
                run_type.value,
                Jsonb(input_artifact_versions),
                model,
                prompt_version,
                algorithm_version,
                input_hash,
                status.value,
                latency_ms,
                error_code,
                Jsonb(run_metadata),
                now,
                now,
            ),
        )

    def _record_failed_generation_run(
        self,
        access: WorkspaceAccessContext,
        *,
        run_id: str,
        event_id: str,
        run_type: GenerationRunType,
        input_artifact_versions: dict[str, Any],
        model: str,
        prompt_version: str,
        algorithm_version: str,
        input_hash: str,
        error_code: str,
        extra_meta: dict[str, Any] | None = None,
    ) -> None:
        ts = self._now_fn()
        meta: dict[str, Any] = {"error_code": error_code}
        if extra_meta:
            meta.update(extra_meta)
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                self._claim_service._assert_live_workspace_membership(cur, access)  # noqa: SLF001
                self._insert_generation_run_in_tx(
                    cur,
                    run_id=run_id,
                    workspace_id=access.workspace_id,
                    event_id=event_id,
                    run_type=run_type,
                    input_artifact_versions=input_artifact_versions,
                    model=model,
                    prompt_version=prompt_version,
                    algorithm_version=algorithm_version,
                    input_hash=input_hash,
                    status=GenerationRunStatus.FAILED,
                    error_code=error_code,
                    run_metadata=meta,
                    latency_ms=None,
                    now=ts,
                )

    def _update_claim_generation_outcome(
        self,
        access: WorkspaceAccessContext,
        *,
        generator_run_id: str,
        claim_id: str,
        generation_status: ClaimGenerationStatus,
        error_code: str | None,
    ) -> None:
        ts = self._now_fn()
        with self._api_connection_factory() as conn:
            with workspace_scoped_transaction(conn, access) as cur:
                cur.execute(
                    """
                    UPDATE public.claims
                    SET status = 'DRAFT_INVALID',
                        updated_at = %s
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (ts, access.workspace_id, claim_id),
                )
                cur.execute(
                    """
                    UPDATE public.generation_runs
                    SET run_metadata = run_metadata || %s::jsonb
                    WHERE workspace_id = %s::uuid
                      AND id = %s::uuid
                    """,
                    (
                        json.dumps(
                            {
                                "generation_status": generation_status.value,
                                "error_code": error_code,
                            }
                        ),
                        access.workspace_id,
                        generator_run_id,
                    ),
                )


__all__ = [
    "BYOK_CLAIM_ATOMIZER_PROMPT_VERSION",
    "BYOK_CLAIM_ATOMIZER_VERSION",
    "BYOK_CLAIM_GENERATOR_PROMPT_VERSION",
    "BYOK_CLAIM_GENERATOR_VERSION",
    "BYOK_CLAIM_VALIDATOR_PROMPT_VERSION",
    "BYOK_CLAIM_VALIDATOR_VERSION",
    "BYOK_FACT_EXTRACTOR_PROMPT_VERSION",
    "BYOK_FACT_EXTRACTOR_VERSION",
    "BYOK_FACT_VALIDATOR_PROMPT_VERSION",
    "BYOK_FACT_VALIDATOR_VERSION",
    "ByokLlmPipelineService",
]
