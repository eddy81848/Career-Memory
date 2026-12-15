-- Migration 0100: Account Withdrawal (Full Workspace Data Wipe + Membership Revocation)
--                 and Clean-Slate Re-Login Onboarding in `auth_ctx`.
--
-- Security & Conformance Invariants:
-- 1. All new objects live strictly in `auth_ctx` schema (NOT `public`), preserving
--    exact 46 `public` tables, 46/46 FORCE RLS, 62 Composite FKs, 51 Plan C CHECK
--    constraints, and 0 direct runtime table grant changes on `public.users`,
--    `public.workspaces`, or `public.workspace_memberships`.
-- 2. `auth_ctx.account_withdrawals` is inaccessible directly to PUBLIC, cm_api_app,
--    and cm_worker_app.
-- 3. `auth_ctx.withdraw_current_account` and `auth_ctx.rejoin_withdrawn_account` are
--    narrowly scoped SECURITY DEFINER helpers owned by the privileged migration role
--    (BYPASSRLS), executable ONLY by `cm_api_app` (never PUBLIC, cm_worker_app, anon,
--    or authenticated).
-- 4. `auth_ctx.rejoin_withdrawn_account` ONLY provisions a fresh workspace for a user
--    who ALREADY exists in `public.users` AND has an active self-withdrawal record
--    (`withdrawn_at IS NOT NULL AND rejoined_at IS NULL`). Unenrolled strangers and
--    admin-revoked users remain fail-closed (`NULL` -> 403 WORKSPACE_SCOPE_VIOLATION).
-- 5. Fully idempotent and safe to re-apply.

SET ROLE cm_migrator;

CREATE TABLE IF NOT EXISTS auth_ctx.account_withdrawals (
    user_id             uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
    withdrawn_at        timestamptz NOT NULL,
    rejoined_at         timestamptz NULL,
    withdrawal_count    integer NOT NULL DEFAULT 1 CHECK (withdrawal_count >= 1),
    last_workspace_id   uuid NULL,
    last_workspace_name text NULL,
    github_login        text NULL,
    github_external_id  text NULL,
    updated_at          timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE auth_ctx.account_withdrawals FROM PUBLIC, cm_api_app, cm_worker_app;

RESET ROLE;

-- =============================================================================
-- 1. Account Withdrawal: Wipe owned workspace data, revoke memberships, record state
-- =============================================================================
CREATE OR REPLACE FUNCTION auth_ctx.withdraw_current_account(
    p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth_ctx
AS $$
DECLARE
    v_user_id          uuid;
    v_ws_id            uuid;
    v_ws_name          text;
    v_now              timestamptz := now();
    v_gh_login         text;
    v_gh_ext_id        text;
    v_target_ws_id     uuid;
    v_other_active_cnt integer;
    v_purged_ws_ids    jsonb := '[]'::jsonb;
BEGIN
    v_user_id := auth_ctx.current_user_id();
    v_ws_id := auth_ctx.current_workspace_id();

    IF v_user_id IS NULL OR v_ws_id IS NULL THEN
        RAISE EXCEPTION 'Missing authenticated user or workspace context for account withdrawal.'
            USING ERRCODE = '42501';
    END IF;

    -- Require an active OWNER membership on the scoped workspace.
    PERFORM 1
    FROM public.workspace_memberships
    WHERE workspace_id = v_ws_id
      AND user_id = v_user_id
      AND role = 'OWNER'
      AND revoked_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Active workspace OWNER membership is required for account withdrawal.'
            USING ERRCODE = '42501';
    END IF;

    SELECT w.name
    INTO v_ws_name
    FROM public.workspaces w
    WHERE w.id = v_ws_id;

    -- Preserve GitHub handle/external ID metadata so clean-slate re-login can reconnect
    -- public read access smoothly without storing any secret tokens.
    SELECT eim.username, eim.external_user_id
    INTO v_gh_login, v_gh_ext_id
    FROM public.external_identity_mappings eim
    JOIN public.workspaces w ON w.id = eim.workspace_id
    WHERE (w.owner_user_id = v_user_id OR w.id = v_ws_id)
      AND eim.provider = 'GITHUB'
      AND (eim.username IS NOT NULL OR eim.external_user_id IS NOT NULL)
    ORDER BY eim.verified_at DESC NULLS LAST, eim.created_at DESC
    LIMIT 1;

    IF v_gh_ext_id IS NULL THEN
        SELECT sa.external_account_id
        INTO v_gh_ext_id
        FROM public.source_accounts sa
        JOIN public.workspaces w ON w.id = sa.workspace_id
        WHERE (w.owner_user_id = v_user_id OR w.id = v_ws_id)
          AND sa.provider = 'GITHUB'
          AND sa.external_account_id IS NOT NULL
        ORDER BY sa.created_at DESC
        LIMIT 1;
    END IF;

    -- Authorize immutable revision/version snapshot purge inside this transaction only.
    PERFORM set_config('app.allow_revision_purge', 'on', true);

    FOR v_target_ws_id IN
        SELECT w.id
        FROM public.workspaces w
        WHERE w.owner_user_id = v_user_id
           OR w.id = v_ws_id
        ORDER BY w.id ASC
        FOR UPDATE
    LOOP
        SELECT count(*)
        INTO v_other_active_cnt
        FROM public.workspace_memberships m
        WHERE m.workspace_id = v_target_ws_id
          AND m.user_id <> v_user_id
          AND m.revoked_at IS NULL;

        -- Only wipe workspace data when this user is the sole active member/owner.
        IF v_other_active_cnt = 0 THEN
            DELETE FROM public.api_idempotency_records      WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.claim_atom_support           WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.contribution_support         WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.deletion_component_receipts  WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.event_composite_memberships  WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.event_constraints            WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.event_memberships            WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.export_claims                WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.external_identity_mappings   WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.fact_support                 WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.job_side_effect_ledger       WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.oauth_connect_states         WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.orphan_secret_cleanups       WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.outbox_consumed_effects      WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.runtime_pause_controls       WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.search_entries               WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.search_runs                  WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.sync_checkpoints             WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.sync_commit_pr_associations  WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.sync_item_outcomes           WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.sync_run_event_promotions    WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.sync_run_page_observations   WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.work_event_versions          WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.workspace_quota_ledgers      WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.claim_atoms                  WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.content_units                WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.contributions                WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.deletion_jobs                WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.exports                      WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.facts                        WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.jobs                         WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.outbox_events                WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.review_actions               WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.claims                       WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.identities                   WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.source_object_revisions      WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.sync_runs                    WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.generation_runs              WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.work_events                  WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.source_objects               WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.source_resources             WHERE workspace_id = v_target_ws_id;
            DELETE FROM public.source_accounts              WHERE workspace_id = v_target_ws_id;

            INSERT INTO public.audit_events (
                id, workspace_id, actor_type, actor_id,
                action, target_type, target_id, redacted_metadata, created_at
            )
            VALUES (
                gen_random_uuid(),
                v_target_ws_id,
                'USER',
                v_user_id,
                'ACCOUNT_WITHDRAWN',
                'USER',
                v_user_id,
                jsonb_build_object(
                    'workspace_id', v_target_ws_id::text,
                    'reason_present', (p_reason IS NOT NULL AND length(btrim(p_reason)) > 0)
                ),
                v_now
            );

            v_purged_ws_ids := v_purged_ws_ids || jsonb_build_array(v_target_ws_id::text);
        END IF;
    END LOOP;

    -- Soft-delete all active memberships for this user so old workspace tokens fail closed.
    UPDATE public.workspace_memberships
    SET revoked_at = v_now
    WHERE user_id = v_user_id
      AND revoked_at IS NULL;

    INSERT INTO auth_ctx.account_withdrawals (
        user_id,
        withdrawn_at,
        rejoined_at,
        withdrawal_count,
        last_workspace_id,
        last_workspace_name,
        github_login,
        github_external_id,
        updated_at
    )
    VALUES (
        v_user_id,
        v_now,
        NULL,
        1,
        v_ws_id,
        NULLIF(btrim(COALESCE(v_ws_name, '')), ''),
        NULLIF(btrim(COALESCE(v_gh_login, '')), ''),
        NULLIF(btrim(COALESCE(v_gh_ext_id, '')), ''),
        v_now
    )
    ON CONFLICT (user_id) DO UPDATE SET
        withdrawn_at = EXCLUDED.withdrawn_at,
        rejoined_at = NULL,
        withdrawal_count = auth_ctx.account_withdrawals.withdrawal_count + 1,
        last_workspace_id = EXCLUDED.last_workspace_id,
        last_workspace_name = COALESCE(
            EXCLUDED.last_workspace_name,
            auth_ctx.account_withdrawals.last_workspace_name
        ),
        github_login = COALESCE(
            EXCLUDED.github_login,
            auth_ctx.account_withdrawals.github_login
        ),
        github_external_id = COALESCE(
            EXCLUDED.github_external_id,
            auth_ctx.account_withdrawals.github_external_id
        ),
        updated_at = EXCLUDED.updated_at;

    RETURN jsonb_build_object(
        'withdrawn', true,
        'user_id', v_user_id::text,
        'purged_workspace_ids', v_purged_ws_ids,
        'withdrawn_at', v_now
    );
END;
$$;

-- =============================================================================
-- 2. Clean-Slate Re-Login for Self-Withdrawn Users Only (Never Unenrolled Strangers)
-- =============================================================================
CREATE OR REPLACE FUNCTION auth_ctx.rejoin_withdrawn_account(
    p_workspace_name     text DEFAULT NULL,
    p_email              text DEFAULT NULL,
    p_display_name       text DEFAULT NULL,
    p_github_login       text DEFAULT NULL,
    p_github_external_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth_ctx
AS $$
DECLARE
    v_issuer           text;
    v_subject          text;
    v_user_id          uuid;
    v_user_email       text;
    v_user_name        text;
    v_last_ws_name     text;
    v_saved_gh_login   text;
    v_saved_gh_ext_id  text;
    v_existing_ws_id   uuid;
    v_new_ws_id        uuid;
    v_ws_name          text;
    v_ident_id         uuid;
    v_gh_login         text;
    v_gh_ext_id        text;
    v_now              timestamptz := now();
BEGIN
    v_issuer := NULLIF(btrim(COALESCE(current_setting('app.current_auth_issuer', true), '')), '');
    v_subject := NULLIF(btrim(COALESCE(current_setting('app.current_auth_subject', true), '')), '');

    IF v_issuer IS NULL OR v_subject IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT
        u.id,
        u.email,
        u.name,
        aw.last_workspace_name,
        aw.github_login,
        aw.github_external_id
    INTO
        v_user_id,
        v_user_email,
        v_user_name,
        v_last_ws_name,
        v_saved_gh_login,
        v_saved_gh_ext_id
    FROM public.users u
    JOIN auth_ctx.account_withdrawals aw ON aw.user_id = u.id
    WHERE u.auth_issuer = v_issuer
      AND u.auth_subject = v_subject
      AND aw.withdrawn_at IS NOT NULL
      AND aw.rejoined_at IS NULL
    FOR UPDATE OF aw;

    -- Fail closed for unenrolled strangers and admin-revoked users.
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    -- Idempotency guard against concurrent login requests: reuse active workspace if already created.
    SELECT m.workspace_id
    INTO v_existing_ws_id
    FROM public.workspace_memberships m
    WHERE m.user_id = v_user_id
      AND m.revoked_at IS NULL
    ORDER BY m.created_at DESC
    LIMIT 1;

    IF v_existing_ws_id IS NOT NULL THEN
        UPDATE auth_ctx.account_withdrawals
        SET rejoined_at = v_now,
            last_workspace_id = v_existing_ws_id,
            updated_at = v_now
        WHERE user_id = v_user_id;

        RETURN jsonb_build_object(
            'rejoined', true,
            'user_id', v_user_id::text,
            'workspace_id', v_existing_ws_id::text
        );
    END IF;

    IF NULLIF(btrim(COALESCE(p_email, '')), '') IS NOT NULL
       OR NULLIF(btrim(COALESCE(p_display_name, '')), '') IS NOT NULL THEN
        UPDATE public.users
        SET email = COALESCE(NULLIF(btrim(COALESCE(p_email, '')), ''), email),
            name = COALESCE(NULLIF(btrim(COALESCE(p_display_name, '')), ''), name)
        WHERE id = v_user_id;
    END IF;

    v_ws_name := COALESCE(
        NULLIF(btrim(COALESCE(p_workspace_name, '')), ''),
        NULLIF(btrim(COALESCE(v_last_ws_name, '')), ''),
        'Career Memory Workspace'
    );
    v_new_ws_id := gen_random_uuid();

    INSERT INTO public.workspaces (id, owner_user_id, name, created_at)
    VALUES (v_new_ws_id, v_user_id, v_ws_name, v_now);

    INSERT INTO public.workspace_memberships (workspace_id, user_id, role, revoked_at, created_at)
    VALUES (v_new_ws_id, v_user_id, 'OWNER', NULL, v_now);

    v_gh_login := COALESCE(
        NULLIF(btrim(COALESCE(p_github_login, '')), ''),
        NULLIF(btrim(COALESCE(v_saved_gh_login, '')), '')
    );
    v_gh_ext_id := COALESCE(
        NULLIF(btrim(COALESCE(p_github_external_id, '')), ''),
        NULLIF(btrim(COALESCE(v_saved_gh_ext_id, '')), ''),
        v_gh_login,
        'gh-' || substr(replace(v_user_id::text, '-', ''), 1, 12)
    );

    v_ident_id := gen_random_uuid();
    INSERT INTO public.identities (
        id, workspace_id, display_name, identity_type, canonical_user_id, status, created_at, updated_at
    )
    VALUES (
        v_ident_id,
        v_new_ws_id,
        COALESCE(
            NULLIF(btrim(COALESCE(p_display_name, '')), ''),
            NULLIF(btrim(COALESCE(v_user_name, '')), ''),
            v_gh_login,
            'Career Memory User'
        ),
        'PERSON',
        v_user_id,
        'ACTIVE',
        v_now,
        v_now
    );

    IF v_gh_login IS NOT NULL THEN
        INSERT INTO public.external_identity_mappings (
            id, workspace_id, identity_id, provider, external_user_id,
            username, verification_method, status, verified_at, created_at
        )
        VALUES (
            gen_random_uuid(),
            v_new_ws_id,
            v_ident_id,
            'GITHUB',
            v_gh_ext_id,
            v_gh_login,
            'OAUTH_ACCOUNT',
            'VERIFIED',
            v_now,
            v_now
        );
    END IF;

    INSERT INTO public.source_accounts (
        id, workspace_id, provider, external_account_id,
        token_secret_ref, scopes, status, revoked_at, created_at
    )
    VALUES (
        gen_random_uuid(),
        v_new_ws_id,
        'GITHUB',
        v_gh_ext_id,
        'hosted:github-public-read:v1',
        ARRAY['read:user']::text[],
        'ACTIVE',
        NULL,
        v_now
    );

    INSERT INTO public.audit_events (
        id, workspace_id, actor_type, actor_id,
        action, target_type, target_id, redacted_metadata, created_at
    )
    VALUES (
        gen_random_uuid(),
        v_new_ws_id,
        'USER',
        v_user_id,
        'ACCOUNT_REJOINED',
        'WORKSPACE',
        v_new_ws_id,
        jsonb_build_object(
            'workspace_id', v_new_ws_id::text,
            'fresh_onboarding', true
        ),
        v_now
    );

    UPDATE auth_ctx.account_withdrawals
    SET rejoined_at = v_now,
        last_workspace_id = v_new_ws_id,
        last_workspace_name = v_ws_name,
        github_login = COALESCE(v_gh_login, github_login),
        github_external_id = COALESCE(v_gh_ext_id, github_external_id),
        updated_at = v_now
    WHERE user_id = v_user_id;

    RETURN jsonb_build_object(
        'rejoined', true,
        'user_id', v_user_id::text,
        'workspace_id', v_new_ws_id::text,
        'workspace_name', v_ws_name
    );
END;
$$;

REVOKE ALL ON FUNCTION auth_ctx.withdraw_current_account(text) FROM PUBLIC, cm_worker_app;
REVOKE ALL ON FUNCTION auth_ctx.rejoin_withdrawn_account(text, text, text, text, text) FROM PUBLIC, cm_worker_app;

GRANT EXECUTE ON FUNCTION auth_ctx.withdraw_current_account(text) TO cm_api_app;
GRANT EXECUTE ON FUNCTION auth_ctx.rejoin_withdrawn_account(text, text, text, text, text) TO cm_api_app;

DO $$
DECLARE
    v_role text;
BEGIN
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE ALL ON TABLE auth_ctx.account_withdrawals FROM %I', v_role);
            EXECUTE format('REVOKE ALL ON FUNCTION auth_ctx.withdraw_current_account(text) FROM %I', v_role);
            EXECUTE format('REVOKE ALL ON FUNCTION auth_ctx.rejoin_withdrawn_account(text, text, text, text, text) FROM %I', v_role);
        END IF;
    END LOOP;
END
$$;
