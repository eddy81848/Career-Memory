-- Migration 0090: RLS InitPlan Optimization, Parallel-Safe Context Functions, and Query/FK Indexes
--
-- Performance & Tuning Invariants:
-- 1. Marks auth_ctx.* helpers STABLE PARALLEL SAFE (single current_setting() read) and
--    cm_jsonb_contains_forbidden_* IMMUTABLE STRICT PARALLEL SAFE.
-- 2. Rewrites all 134 public RLS policies (preserving exact policy names, commands, and roles)
--    to wrap auth_ctx.*() / current_setting(...) in (SELECT ...) InitPlans and de-correlate
--    the 23 workspace_memberships EXISTS checks into One-Time Filter InitPlans.
-- 3. Adds targeted B-tree/partial/functional indexes covering hot read/write/pagination queries
--    and unindexed CASCADE/SET NULL composite foreign keys.
-- 4. Drops 3 strictly redundant B-tree indexes already covered by UNIQUE constraints.
-- 5. Fully idempotent and preserves 46 public tables, 46/46 FORCE RLS, 62 Composite FKs,
--    51 Plan C CHECK constraints, and 0 catalog drift against expected_db_catalog_snapshot.json.

SET ROLE cm_migrator;

-- =============================================================================
-- 1. Parallel-safe, single-read auth_ctx & Plan C JSONB helper functions
-- =============================================================================

CREATE OR REPLACE FUNCTION auth_ctx.current_workspace_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $function$
    SELECT CASE
        WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN val::uuid
        ELSE NULL
    END
    FROM (SELECT COALESCE(current_setting('app.current_workspace_id', true), '') AS val) AS s;
$function$;

CREATE OR REPLACE FUNCTION auth_ctx.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $function$
    SELECT CASE
        WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN val::uuid
        ELSE NULL
    END
    FROM (SELECT COALESCE(current_setting('app.current_user_id', true), '') AS val) AS s;
$function$;

CREATE OR REPLACE FUNCTION auth_ctx.current_subject_id()
RETURNS uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $function$
    SELECT COALESCE(
        auth_ctx.current_user_id(),
        (
            SELECT CASE
                WHEN val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN val::uuid
                ELSE NULL
            END
            FROM (SELECT COALESCE(current_setting('app.current_subject_id', true), '') AS val) AS s
        )
    );
$function$;

CREATE OR REPLACE FUNCTION auth_ctx.allow_revision_purge()
RETURNS boolean
LANGUAGE sql
STABLE
PARALLEL SAFE
AS $function$
    SELECT COALESCE(current_setting('app.allow_revision_purge', true), '') = 'on';
$function$;

ALTER FUNCTION public.cm_jsonb_contains_forbidden_raw_key(jsonb) PARALLEL SAFE;
ALTER FUNCTION public.cm_jsonb_contains_forbidden_secret_key(jsonb) PARALLEL SAFE;

-- =============================================================================
-- 2. Rewrite all 134 public RLS policies with (SELECT ...) InitPlans
--    & uncorrelated workspace_memberships EXISTS checks
-- =============================================================================

DROP POLICY IF EXISTS api_idempotency_records_api_isolation ON public.api_idempotency_records;
CREATE POLICY api_idempotency_records_api_isolation
    ON public.api_idempotency_records
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS audit_events_api_isolation ON public.audit_events;
CREATE POLICY audit_events_api_isolation
    ON public.audit_events
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS audit_events_worker_isolation ON public.audit_events;
CREATE POLICY audit_events_worker_isolation
    ON public.audit_events
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atom_support_api_workspace_isolation ON public.claim_atom_support;
CREATE POLICY claim_atom_support_api_workspace_isolation
    ON public.claim_atom_support
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atom_support_worker_workspace_insert ON public.claim_atom_support;
CREATE POLICY claim_atom_support_worker_workspace_insert
    ON public.claim_atom_support
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atom_support_worker_workspace_select ON public.claim_atom_support;
CREATE POLICY claim_atom_support_worker_workspace_select
    ON public.claim_atom_support
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atom_support_worker_workspace_update ON public.claim_atom_support;
CREATE POLICY claim_atom_support_worker_workspace_update
    ON public.claim_atom_support
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atoms_api_workspace_isolation ON public.claim_atoms;
CREATE POLICY claim_atoms_api_workspace_isolation
    ON public.claim_atoms
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atoms_worker_workspace_insert ON public.claim_atoms;
CREATE POLICY claim_atoms_worker_workspace_insert
    ON public.claim_atoms
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atoms_worker_workspace_select ON public.claim_atoms;
CREATE POLICY claim_atoms_worker_workspace_select
    ON public.claim_atoms
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claim_atoms_worker_workspace_update ON public.claim_atoms;
CREATE POLICY claim_atoms_worker_workspace_update
    ON public.claim_atoms
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claims_api_workspace_isolation ON public.claims;
CREATE POLICY claims_api_workspace_isolation
    ON public.claims
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claims_worker_workspace_insert ON public.claims;
CREATE POLICY claims_worker_workspace_insert
    ON public.claims
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claims_worker_workspace_select ON public.claims;
CREATE POLICY claims_worker_workspace_select
    ON public.claims
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS claims_worker_workspace_update ON public.claims;
CREATE POLICY claims_worker_workspace_update
    ON public.claims
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS content_units_api_workspace_isolation ON public.content_units;
CREATE POLICY content_units_api_workspace_isolation
    ON public.content_units
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS content_units_worker_workspace_insert ON public.content_units;
CREATE POLICY content_units_worker_workspace_insert
    ON public.content_units
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS content_units_worker_workspace_select ON public.content_units;
CREATE POLICY content_units_worker_workspace_select
    ON public.content_units
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS content_units_worker_workspace_update ON public.content_units;
CREATE POLICY content_units_worker_workspace_update
    ON public.content_units
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contribution_support_api_workspace_isolation ON public.contribution_support;
CREATE POLICY contribution_support_api_workspace_isolation
    ON public.contribution_support
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contribution_support_worker_workspace_insert ON public.contribution_support;
CREATE POLICY contribution_support_worker_workspace_insert
    ON public.contribution_support
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contribution_support_worker_workspace_select ON public.contribution_support;
CREATE POLICY contribution_support_worker_workspace_select
    ON public.contribution_support
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contribution_support_worker_workspace_update ON public.contribution_support;
CREATE POLICY contribution_support_worker_workspace_update
    ON public.contribution_support
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contributions_api_workspace_isolation ON public.contributions;
CREATE POLICY contributions_api_workspace_isolation
    ON public.contributions
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contributions_worker_workspace_insert ON public.contributions;
CREATE POLICY contributions_worker_workspace_insert
    ON public.contributions
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contributions_worker_workspace_select ON public.contributions;
CREATE POLICY contributions_worker_workspace_select
    ON public.contributions
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS contributions_worker_workspace_update ON public.contributions;
CREATE POLICY contributions_worker_workspace_update
    ON public.contributions
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS deletion_component_receipts_api_workspace_isolation ON public.deletion_component_receipts;
CREATE POLICY deletion_component_receipts_api_workspace_isolation
    ON public.deletion_component_receipts
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS deletion_component_receipts_worker_workspace_isolation ON public.deletion_component_receipts;
CREATE POLICY deletion_component_receipts_worker_workspace_isolation
    ON public.deletion_component_receipts
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS deletion_jobs_api_isolation ON public.deletion_jobs;
CREATE POLICY deletion_jobs_api_isolation
    ON public.deletion_jobs
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS deletion_jobs_worker_isolation ON public.deletion_jobs;
CREATE POLICY deletion_jobs_worker_isolation
    ON public.deletion_jobs
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_composite_memberships_api_workspace_isolation ON public.event_composite_memberships;
CREATE POLICY event_composite_memberships_api_workspace_isolation
    ON public.event_composite_memberships
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_composite_memberships_worker_workspace_insert ON public.event_composite_memberships;
CREATE POLICY event_composite_memberships_worker_workspace_insert
    ON public.event_composite_memberships
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_composite_memberships_worker_workspace_select ON public.event_composite_memberships;
CREATE POLICY event_composite_memberships_worker_workspace_select
    ON public.event_composite_memberships
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_composite_memberships_worker_workspace_update ON public.event_composite_memberships;
CREATE POLICY event_composite_memberships_worker_workspace_update
    ON public.event_composite_memberships
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_constraints_api_workspace_isolation ON public.event_constraints;
CREATE POLICY event_constraints_api_workspace_isolation
    ON public.event_constraints
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_constraints_worker_workspace_insert ON public.event_constraints;
CREATE POLICY event_constraints_worker_workspace_insert
    ON public.event_constraints
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_constraints_worker_workspace_select ON public.event_constraints;
CREATE POLICY event_constraints_worker_workspace_select
    ON public.event_constraints
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_constraints_worker_workspace_update ON public.event_constraints;
CREATE POLICY event_constraints_worker_workspace_update
    ON public.event_constraints
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_memberships_api_workspace_isolation ON public.event_memberships;
CREATE POLICY event_memberships_api_workspace_isolation
    ON public.event_memberships
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_memberships_worker_workspace_insert ON public.event_memberships;
CREATE POLICY event_memberships_worker_workspace_insert
    ON public.event_memberships
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_memberships_worker_workspace_select ON public.event_memberships;
CREATE POLICY event_memberships_worker_workspace_select
    ON public.event_memberships
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS event_memberships_worker_workspace_update ON public.event_memberships;
CREATE POLICY event_memberships_worker_workspace_update
    ON public.event_memberships
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS export_claims_api_workspace_isolation ON public.export_claims;
CREATE POLICY export_claims_api_workspace_isolation
    ON public.export_claims
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS export_claims_worker_workspace_insert ON public.export_claims;
CREATE POLICY export_claims_worker_workspace_insert
    ON public.export_claims
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS export_claims_worker_workspace_select ON public.export_claims;
CREATE POLICY export_claims_worker_workspace_select
    ON public.export_claims
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS export_claims_worker_workspace_update ON public.export_claims;
CREATE POLICY export_claims_worker_workspace_update
    ON public.export_claims
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS exports_api_workspace_isolation ON public.exports;
CREATE POLICY exports_api_workspace_isolation
    ON public.exports
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS exports_worker_workspace_insert ON public.exports;
CREATE POLICY exports_worker_workspace_insert
    ON public.exports
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS exports_worker_workspace_select ON public.exports;
CREATE POLICY exports_worker_workspace_select
    ON public.exports
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS exports_worker_workspace_update ON public.exports;
CREATE POLICY exports_worker_workspace_update
    ON public.exports
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS external_identity_mappings_api_workspace_isolation ON public.external_identity_mappings;
CREATE POLICY external_identity_mappings_api_workspace_isolation
    ON public.external_identity_mappings
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS external_identity_mappings_worker_workspace_insert ON public.external_identity_mappings;
CREATE POLICY external_identity_mappings_worker_workspace_insert
    ON public.external_identity_mappings
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS external_identity_mappings_worker_workspace_select ON public.external_identity_mappings;
CREATE POLICY external_identity_mappings_worker_workspace_select
    ON public.external_identity_mappings
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS external_identity_mappings_worker_workspace_update ON public.external_identity_mappings;
CREATE POLICY external_identity_mappings_worker_workspace_update
    ON public.external_identity_mappings
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS fact_support_api_workspace_isolation ON public.fact_support;
CREATE POLICY fact_support_api_workspace_isolation
    ON public.fact_support
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS fact_support_worker_workspace_insert ON public.fact_support;
CREATE POLICY fact_support_worker_workspace_insert
    ON public.fact_support
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS fact_support_worker_workspace_select ON public.fact_support;
CREATE POLICY fact_support_worker_workspace_select
    ON public.fact_support
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS fact_support_worker_workspace_update ON public.fact_support;
CREATE POLICY fact_support_worker_workspace_update
    ON public.fact_support
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS facts_api_workspace_isolation ON public.facts;
CREATE POLICY facts_api_workspace_isolation
    ON public.facts
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS facts_worker_workspace_insert ON public.facts;
CREATE POLICY facts_worker_workspace_insert
    ON public.facts
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS facts_worker_workspace_select ON public.facts;
CREATE POLICY facts_worker_workspace_select
    ON public.facts
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS facts_worker_workspace_update ON public.facts;
CREATE POLICY facts_worker_workspace_update
    ON public.facts
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS generation_runs_api_workspace_isolation ON public.generation_runs;
CREATE POLICY generation_runs_api_workspace_isolation
    ON public.generation_runs
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS generation_runs_worker_workspace_insert ON public.generation_runs;
CREATE POLICY generation_runs_worker_workspace_insert
    ON public.generation_runs
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS generation_runs_worker_workspace_select ON public.generation_runs;
CREATE POLICY generation_runs_worker_workspace_select
    ON public.generation_runs
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS generation_runs_worker_workspace_update ON public.generation_runs;
CREATE POLICY generation_runs_worker_workspace_update
    ON public.generation_runs
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS identities_api_workspace_isolation ON public.identities;
CREATE POLICY identities_api_workspace_isolation
    ON public.identities
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS identities_worker_workspace_insert ON public.identities;
CREATE POLICY identities_worker_workspace_insert
    ON public.identities
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS identities_worker_workspace_select ON public.identities;
CREATE POLICY identities_worker_workspace_select
    ON public.identities
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS identities_worker_workspace_update ON public.identities;
CREATE POLICY identities_worker_workspace_update
    ON public.identities
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS job_side_effect_ledger_api_select ON public.job_side_effect_ledger;
CREATE POLICY job_side_effect_ledger_api_select
    ON public.job_side_effect_ledger
    FOR SELECT
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS job_side_effect_ledger_worker_isolation ON public.job_side_effect_ledger;
CREATE POLICY job_side_effect_ledger_worker_isolation
    ON public.job_side_effect_ledger
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS jobs_api_isolation ON public.jobs;
CREATE POLICY jobs_api_isolation
    ON public.jobs
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS jobs_worker_isolation ON public.jobs;
CREATE POLICY jobs_worker_isolation
    ON public.jobs
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS oauth_connect_states_api_isolation ON public.oauth_connect_states;
CREATE POLICY oauth_connect_states_api_isolation
    ON public.oauth_connect_states
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND actor_user_id = (SELECT auth_ctx.current_user_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND actor_user_id = (SELECT auth_ctx.current_user_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS orphan_secret_cleanups_api_isolation ON public.orphan_secret_cleanups;
CREATE POLICY orphan_secret_cleanups_api_isolation
    ON public.orphan_secret_cleanups
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND actor_user_id = (SELECT auth_ctx.current_user_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND actor_user_id = (SELECT auth_ctx.current_user_id())
    );
DROP POLICY IF EXISTS orphan_secret_cleanups_worker_rw ON public.orphan_secret_cleanups;
CREATE POLICY orphan_secret_cleanups_worker_rw
    ON public.orphan_secret_cleanups
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS orphan_secret_cleanups_worker_update ON public.orphan_secret_cleanups;
CREATE POLICY orphan_secret_cleanups_worker_update
    ON public.orphan_secret_cleanups
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS outbox_consumed_effects_api_select ON public.outbox_consumed_effects;
CREATE POLICY outbox_consumed_effects_api_select
    ON public.outbox_consumed_effects
    FOR SELECT
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS outbox_consumed_effects_worker_isolation ON public.outbox_consumed_effects;
CREATE POLICY outbox_consumed_effects_worker_isolation
    ON public.outbox_consumed_effects
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS outbox_events_api_isolation ON public.outbox_events;
CREATE POLICY outbox_events_api_isolation
    ON public.outbox_events
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS outbox_events_worker_isolation ON public.outbox_events;
CREATE POLICY outbox_events_worker_isolation
    ON public.outbox_events
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS review_actions_api_workspace_isolation ON public.review_actions;
CREATE POLICY review_actions_api_workspace_isolation
    ON public.review_actions
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS review_actions_worker_workspace_select ON public.review_actions;
CREATE POLICY review_actions_worker_workspace_select
    ON public.review_actions
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS runtime_pause_controls_api_workspace_isolation ON public.runtime_pause_controls;
CREATE POLICY runtime_pause_controls_api_workspace_isolation
    ON public.runtime_pause_controls
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS runtime_pause_controls_worker_workspace_isolation ON public.runtime_pause_controls;
CREATE POLICY runtime_pause_controls_worker_workspace_isolation
    ON public.runtime_pause_controls
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS search_entries_api_workspace_isolation ON public.search_entries;
CREATE POLICY search_entries_api_workspace_isolation
    ON public.search_entries
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS search_entries_worker_workspace_isolation ON public.search_entries;
CREATE POLICY search_entries_worker_workspace_isolation
    ON public.search_entries
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS search_runs_api_workspace_isolation ON public.search_runs;
CREATE POLICY search_runs_api_workspace_isolation
    ON public.search_runs
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS search_runs_worker_workspace_isolation ON public.search_runs;
CREATE POLICY search_runs_worker_workspace_isolation
    ON public.search_runs
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_accounts_api_isolation ON public.source_accounts;
CREATE POLICY source_accounts_api_isolation
    ON public.source_accounts
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS source_accounts_worker_select ON public.source_accounts;
CREATE POLICY source_accounts_worker_select
    ON public.source_accounts
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_object_revisions_api_workspace_isolation ON public.source_object_revisions;
CREATE POLICY source_object_revisions_api_workspace_isolation
    ON public.source_object_revisions
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_object_revisions_worker_workspace_insert ON public.source_object_revisions;
CREATE POLICY source_object_revisions_worker_workspace_insert
    ON public.source_object_revisions
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_object_revisions_worker_workspace_select ON public.source_object_revisions;
CREATE POLICY source_object_revisions_worker_workspace_select
    ON public.source_object_revisions
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_objects_api_workspace_isolation ON public.source_objects;
CREATE POLICY source_objects_api_workspace_isolation
    ON public.source_objects
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_objects_worker_workspace_insert ON public.source_objects;
CREATE POLICY source_objects_worker_workspace_insert
    ON public.source_objects
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_objects_worker_workspace_select ON public.source_objects;
CREATE POLICY source_objects_worker_workspace_select
    ON public.source_objects
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_objects_worker_workspace_update ON public.source_objects;
CREATE POLICY source_objects_worker_workspace_update
    ON public.source_objects
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_resources_api_workspace_isolation ON public.source_resources;
CREATE POLICY source_resources_api_workspace_isolation
    ON public.source_resources
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_resources_worker_workspace_select ON public.source_resources;
CREATE POLICY source_resources_worker_workspace_select
    ON public.source_resources
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS source_resources_worker_workspace_update ON public.source_resources;
CREATE POLICY source_resources_worker_workspace_update
    ON public.source_resources
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_checkpoints_api_isolation ON public.sync_checkpoints;
CREATE POLICY sync_checkpoints_api_isolation
    ON public.sync_checkpoints
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS sync_checkpoints_worker_isolation ON public.sync_checkpoints;
CREATE POLICY sync_checkpoints_worker_isolation
    ON public.sync_checkpoints
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_commit_pr_associations_api_isolation ON public.sync_commit_pr_associations;
CREATE POLICY sync_commit_pr_associations_api_isolation
    ON public.sync_commit_pr_associations
    FOR SELECT
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS sync_commit_pr_associations_worker_insert ON public.sync_commit_pr_associations;
CREATE POLICY sync_commit_pr_associations_worker_insert
    ON public.sync_commit_pr_associations
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_commit_pr_associations_worker_select ON public.sync_commit_pr_associations;
CREATE POLICY sync_commit_pr_associations_worker_select
    ON public.sync_commit_pr_associations
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_commit_pr_associations_worker_update ON public.sync_commit_pr_associations;
CREATE POLICY sync_commit_pr_associations_worker_update
    ON public.sync_commit_pr_associations
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_item_outcomes_api_isolation ON public.sync_item_outcomes;
CREATE POLICY sync_item_outcomes_api_isolation
    ON public.sync_item_outcomes
    FOR SELECT
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS sync_item_outcomes_worker_insert ON public.sync_item_outcomes;
CREATE POLICY sync_item_outcomes_worker_insert
    ON public.sync_item_outcomes
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_item_outcomes_worker_select ON public.sync_item_outcomes;
CREATE POLICY sync_item_outcomes_worker_select
    ON public.sync_item_outcomes
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_item_outcomes_worker_update ON public.sync_item_outcomes;
CREATE POLICY sync_item_outcomes_worker_update
    ON public.sync_item_outcomes
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_run_event_promotions_api_isolation ON public.sync_run_event_promotions;
CREATE POLICY sync_run_event_promotions_api_isolation
    ON public.sync_run_event_promotions
    FOR SELECT
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS sync_run_event_promotions_worker_insert ON public.sync_run_event_promotions;
CREATE POLICY sync_run_event_promotions_worker_insert
    ON public.sync_run_event_promotions
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_run_event_promotions_worker_select ON public.sync_run_event_promotions;
CREATE POLICY sync_run_event_promotions_worker_select
    ON public.sync_run_event_promotions
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_run_page_observations_api_isolation ON public.sync_run_page_observations;
CREATE POLICY sync_run_page_observations_api_isolation
    ON public.sync_run_page_observations
    FOR SELECT
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS sync_run_page_observations_worker_insert ON public.sync_run_page_observations;
CREATE POLICY sync_run_page_observations_worker_insert
    ON public.sync_run_page_observations
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_run_page_observations_worker_select ON public.sync_run_page_observations;
CREATE POLICY sync_run_page_observations_worker_select
    ON public.sync_run_page_observations
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_run_page_observations_worker_update ON public.sync_run_page_observations;
CREATE POLICY sync_run_page_observations_worker_update
    ON public.sync_run_page_observations
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS sync_runs_api_isolation ON public.sync_runs;
CREATE POLICY sync_runs_api_isolation
    ON public.sync_runs
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS sync_runs_worker_isolation ON public.sync_runs;
CREATE POLICY sync_runs_worker_isolation
    ON public.sync_runs
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS users_api_self_or_subject_select ON public.users;
CREATE POLICY users_api_self_or_subject_select
    ON public.users
    FOR SELECT
    TO cm_api_app
    USING (
        id = (SELECT auth_ctx.current_user_id())
        OR (
            auth_issuer = (SELECT NULLIF(current_setting('app.current_auth_issuer', true), ''))
            AND auth_subject = (SELECT NULLIF(current_setting('app.current_auth_subject', true), ''))
        )
    );
DROP POLICY IF EXISTS work_event_versions_api_workspace_isolation ON public.work_event_versions;
CREATE POLICY work_event_versions_api_workspace_isolation
    ON public.work_event_versions
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS work_event_versions_worker_workspace_insert ON public.work_event_versions;
CREATE POLICY work_event_versions_worker_workspace_insert
    ON public.work_event_versions
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS work_event_versions_worker_workspace_select ON public.work_event_versions;
CREATE POLICY work_event_versions_worker_workspace_select
    ON public.work_event_versions
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS work_events_api_workspace_isolation ON public.work_events;
CREATE POLICY work_events_api_workspace_isolation
    ON public.work_events
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS work_events_worker_workspace_insert ON public.work_events;
CREATE POLICY work_events_worker_workspace_insert
    ON public.work_events
    FOR INSERT
    TO cm_worker_app
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS work_events_worker_workspace_select ON public.work_events;
CREATE POLICY work_events_worker_workspace_select
    ON public.work_events
    FOR SELECT
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS work_events_worker_workspace_update ON public.work_events;
CREATE POLICY work_events_worker_workspace_update
    ON public.work_events
    FOR UPDATE
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS workspace_memberships_api_self_active_select ON public.workspace_memberships;
CREATE POLICY workspace_memberships_api_self_active_select
    ON public.workspace_memberships
    FOR SELECT
    TO cm_api_app
    USING (
        user_id = (SELECT auth_ctx.current_user_id()) AND revoked_at IS NULL
    );
DROP POLICY IF EXISTS workspace_quota_ledgers_api_workspace_isolation ON public.workspace_quota_ledgers;
CREATE POLICY workspace_quota_ledgers_api_workspace_isolation
    ON public.workspace_quota_ledgers
    FOR ALL
    TO cm_api_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );
DROP POLICY IF EXISTS workspace_quota_ledgers_worker_workspace_isolation ON public.workspace_quota_ledgers;
CREATE POLICY workspace_quota_ledgers_worker_workspace_isolation
    ON public.workspace_quota_ledgers
    FOR ALL
    TO cm_worker_app
    USING (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    )
    WITH CHECK (
        workspace_id = (SELECT auth_ctx.current_workspace_id())
    );
DROP POLICY IF EXISTS workspaces_api_active_member_select ON public.workspaces;
CREATE POLICY workspaces_api_active_member_select
    ON public.workspaces
    FOR SELECT
    TO cm_api_app
    USING (
        id = (SELECT auth_ctx.current_workspace_id())
        AND (SELECT EXISTS (
            SELECT 1
            FROM public.workspace_memberships m
            WHERE m.workspace_id = (SELECT auth_ctx.current_workspace_id())
              AND m.user_id = (SELECT auth_ctx.current_user_id())
              AND m.revoked_at IS NULL
        ))
    );

-- =============================================================================
-- 3. Hot Query, Pagination, Session, Search & Unindexed Cascade-FK Indexes
-- =============================================================================

-- P0: work_events keyset pagination, status counts, and session default confirmed lookup
CREATE INDEX IF NOT EXISTS idx_work_events_ws_sort_ts_id
    ON public.work_events (
        workspace_id,
        (COALESCE(occurred_end_at, occurred_start_at, created_at)) DESC,
        id DESC
    );

CREATE INDEX IF NOT EXISTS idx_work_events_ws_status_sort_ts_id
    ON public.work_events (
        workspace_id,
        status,
        (COALESCE(occurred_end_at, occurred_start_at, created_at)) DESC,
        id DESC
    );

CREATE INDEX IF NOT EXISTS idx_work_events_ws_confirmed_updated
    ON public.work_events (workspace_id, updated_at DESC, created_at DESC)
    WHERE status = 'CONFIRMED';

-- P0: review_actions idempotency replay lookup & ordered target history
CREATE INDEX IF NOT EXISTS idx_review_actions_ws_type_idem_created
    ON public.review_actions (workspace_id, target_type, idempotency_key, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_review_actions_ws_target_created
    ON public.review_actions (workspace_id, target_type, target_id, created_at ASC, id ASC);

-- P0: sync_commit_pr_associations hot DIRECT_COMMIT badge/detail lookup & cascade FKs
CREATE INDEX IF NOT EXISTS idx_sync_commit_pr_assoc_ws_commit_observed
    ON public.sync_commit_pr_associations (workspace_id, commit_source_object_id, observed_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_sync_commit_pr_assoc_ws_resource
    ON public.sync_commit_pr_associations (workspace_id, source_resource_id);

-- P0: search_entries version+entity filter (avoids full-workspace scan on search & degraded check)
CREATE INDEX IF NOT EXISTS idx_search_entries_ws_ver_type
    ON public.search_entries (workspace_id, index_version, entity_type);

-- P1: facts & claims pagination, generator/verification runs, and supersession chains
CREATE INDEX IF NOT EXISTS idx_facts_ws_created_id
    ON public.facts (workspace_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_facts_ws_event_created_id
    ON public.facts (workspace_id, event_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_claims_ws_created_id
    ON public.claims (workspace_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_claims_ws_event_created_id
    ON public.claims (workspace_id, event_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_claims_ws_generator_run
    ON public.claims (workspace_id, generator_run_id, created_at ASC)
    WHERE generator_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_claims_ws_supersedes
    ON public.claims (workspace_id, supersedes_claim_id)
    WHERE supersedes_claim_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_claims_ws_last_verif_run
    ON public.claims (workspace_id, last_verification_run_id)
    WHERE last_verification_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_claim_atoms_ws_claim_ordinal
    ON public.claim_atoms (workspace_id, claim_id, ordinal ASC, id ASC);

-- P1: GET /v1/session Index-Only Scan for active source_objects counts & source_accounts
CREATE INDEX IF NOT EXISTS idx_source_objects_ws_resource_active_type
    ON public.source_objects (workspace_id, source_resource_id, object_type)
    WHERE lifecycle_state = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_source_accounts_ws_status_created
    ON public.source_accounts (workspace_id, status, created_at DESC, id ASC);

-- P1: external_identity_mappings non-revoked resolution lookups (external_user_id, lower(username), email_hash)
CREATE INDEX IF NOT EXISTS idx_ext_identity_mappings_ws_prov_ext_user_nonrev
    ON public.external_identity_mappings (workspace_id, provider, external_user_id)
    WHERE status <> 'REVOKED' AND external_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ext_identity_mappings_ws_prov_lower_username_nonrev
    ON public.external_identity_mappings (workspace_id, provider, lower(username))
    WHERE status <> 'REVOKED' AND username IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ext_identity_mappings_ws_prov_email_hash_nonrev
    ON public.external_identity_mappings (workspace_id, provider, email_hash)
    WHERE status <> 'REVOKED' AND email_hash IS NOT NULL;

-- P1: exports list & export_claims ordered hydration
CREATE INDEX IF NOT EXISTS idx_exports_ws_created_id
    ON public.exports (workspace_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_export_claims_ws_export_ordinal
    ON public.export_claims (workspace_id, export_id, ordinal ASC, id ASC);

-- P1: jobs, deletion_jobs, sync_runs, outbox_events, generation_runs, workspaces
CREATE INDEX IF NOT EXISTS idx_jobs_ws_created_id
    ON public.jobs (workspace_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_ws_sync_run_created
    ON public.jobs (workspace_id, target_sync_run_id, created_at DESC)
    WHERE target_sync_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_deletion_jobs_ws_requested_id
    ON public.deletion_jobs (workspace_id, requested_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_deletion_jobs_ws_pending_partial
    ON public.deletion_jobs (workspace_id, requested_at ASC)
    WHERE status IN ('PENDING', 'PARTIAL');

CREATE INDEX IF NOT EXISTS idx_deletion_jobs_ws_resource
    ON public.deletion_jobs (workspace_id, source_resource_id);

CREATE INDEX IF NOT EXISTS idx_sync_runs_ws_summary_pending
    ON public.sync_runs (workspace_id, updated_at ASC)
    WHERE status = 'SUCCESS'
      AND import_ready = true
      AND processing_status IN ('NOT_STARTED', 'RUNNING');

CREATE INDEX IF NOT EXISTS idx_outbox_events_ws_agg_pending
    ON public.outbox_events (workspace_id, aggregate_type, aggregate_id)
    WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_generation_runs_ws_event_type_started
    ON public.generation_runs (workspace_id, event_id, run_type, started_at DESC)
    WHERE event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspaces_owner_user_id
    ON public.workspaces (owner_user_id);

-- P1: Remaining unindexed active-delete CASCADE / SET NULL foreign keys & active event_memberships
CREATE INDEX IF NOT EXISTS idx_sync_item_outcomes_ws_source_object
    ON public.sync_item_outcomes (workspace_id, source_object_id)
    WHERE source_object_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sync_item_outcomes_ws_resource
    ON public.sync_item_outcomes (workspace_id, source_resource_id);

CREATE INDEX IF NOT EXISTS idx_sync_run_event_promotions_ws_work_event
    ON public.sync_run_event_promotions (workspace_id, work_event_id);

CREATE INDEX IF NOT EXISTS idx_work_event_versions_ws_anchor
    ON public.work_event_versions (workspace_id, primary_anchor_source_object_id)
    WHERE primary_anchor_source_object_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_event_composite_memberships_ws_member
    ON public.event_composite_memberships (workspace_id, member_event_id);

CREATE INDEX IF NOT EXISTS idx_event_memberships_ws_event_active_rel
    ON public.event_memberships (workspace_id, event_id, relation_class, source_object_id)
    WHERE status = 'ACTIVE';

-- =============================================================================
-- 4. Drop 3 strictly redundant B-tree indexes (covered by UNIQUE constraints)
-- =============================================================================

DROP INDEX IF EXISTS public.idx_work_event_versions_workspace_event;
DROP INDEX IF EXISTS public.idx_deletion_component_receipts_workspace_job;
DROP INDEX IF EXISTS public.idx_workspace_quota_ledgers_workspace_period;

RESET ROLE;
