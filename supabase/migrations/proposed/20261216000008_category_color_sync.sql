-- ============================================================================
-- PROPOSED MIGRATION 008 — Category Color Sync
-- STATUS: PROPOSED FOR REVIEW ONLY — DO NOT APPLY TO PRODUCTION WITHOUT
--         EXPLICIT OWNER APPROVAL.
-- ============================================================================
--
-- Phase 9.1 release-blocker resolution (full executable SQL based on 006 + 007):
-- 1. Adds nullable validated `color` column on `public.goal_categories`.
-- 2. Distinguishes 3 states faithfully:
--    - Legacy unset: DB `color IS NULL` -> `color` key OMITTED from bootstrap & changes.
--    - Explicit Jade: DB `color = 'Jade'` -> persisted as `'Jade'` and returned as `'color': 'Jade'`.
--    - Named color: `'Ocean' | 'Iris' | 'Rose' | 'Ember' | 'Honey' | 'Lagoon' | 'Moss'`.
-- 3. Legacy clients omitting the `color` key preserve stored `goal_categories.color`
--    and emit the canonical stored category payload in `sync_changes`.
-- 4. Adds optimistic concurrency (`edit_conflict`) on `goal_category` so stale
--    revisions cannot overwrite newer remote colors or names.
-- 5. Publishes `'supportsCategoryColors': true` in `sync_bootstrap()` alongside
--    `workspaceGeneration`.
-- ============================================================================

ALTER TABLE public.goal_categories
  ADD COLUMN IF NOT EXISTS color text
  CHECK (
    color IS NULL OR color IN (
      'Jade', 'Ocean', 'Iris', 'Rose', 'Ember', 'Honey', 'Lagoon', 'Moss'
    )
  );

-- Validates optional category color while preserving explicit 'Jade' distinct from NULL (legacy unset).
ALTER TABLE public.calendar_blocks ADD COLUMN IF NOT EXISTS reminder_minutes integer
  CHECK (reminder_minutes IN (-1,0,5,10,15,30));

CREATE OR REPLACE FUNCTION public.sp_validate_category_color(p_raw jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_val text;
BEGIN
  IF p_raw IS NULL OR jsonb_typeof(p_raw) = 'null' THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_raw) <> 'string' THEN
    RAISE EXCEPTION 'Invalid category color type: %', jsonb_typeof(p_raw) USING ERRCODE = '22023';
  END IF;
  v_val := trim(p_raw #>> '{}');
  IF v_val IN ('Jade', 'Ocean', 'Iris', 'Rose', 'Ember', 'Honey', 'Lagoon', 'Moss') THEN
    RETURN v_val;
  END IF;
  RAISE EXCEPTION 'Invalid category color: %', v_val USING ERRCODE = '22023';
END;
$$;

-- Canonical category payload builder: omits `color` ONLY when DB `color IS NULL` (legacy unset);
-- emits `'color': 'Jade'` when explicitly set to `'Jade'`, or the other 7 named colors.
CREATE OR REPLACE FUNCTION public.sp_build_category_payload(p_owner uuid, p_cat_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_payload jsonb;
BEGIN
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'id', id,
    'name', name,
    'alias', alias,
    'color', color,
    'revision', revision
  ))
  INTO v_payload
  FROM public.goal_categories
  WHERE owner_id = p_owner AND id = p_cat_id;

  RETURN v_payload;
END;
$$;

-- Active sync_push_batch with real goal_category color sync, legacy omission preservation,
-- optimistic concurrency conflict reporting, and 007 workspace generation guard.
CREATE OR REPLACE FUNCTION public.sync_push_batch(
  p_device_id text,
  p_operations jsonb,
  p_expected_generation bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_workspace_gen bigint;
  v_op jsonb;
  v_op_id text;
  v_entity_type text;
  v_entity_id text;
  v_action text;
  v_base_rev bigint;
  v_payload jsonb;
  v_existing_op public.sync_operations%ROWTYPE;
  v_existing_rev bigint;
  v_existing_deleted timestamptz;
  v_new_rev bigint;
  v_results jsonb := '[]'::jsonb;
  v_latest_seq bigint := 0;
  v_remote_payload jsonb;
  v_collision_id text;
  v_doc_kind text;
  v_doc_date date;
  v_doc_trashed_at timestamptz;
  v_doc_trashed_date date;
  v_task jsonb;
  v_task_ids text[];
  v_mod jsonb;
  v_mod_ids text[];
  v_comp_key text;
  v_comp_val jsonb;
  v_comp_ids text[];
  v_goal_weekly numeric;
  v_goal_monthly numeric;
  v_cat_id text;
  v_cat_has_color boolean;
  v_cat_color text;
  v_goal_id text;
  v_hist_id text;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_device_id IS NULL OR char_length(trim(p_device_id)) = 0 THEN
    RAISE EXCEPTION 'device_id is required' USING ERRCODE = '22023';
  END IF;

  IF p_operations IS NULL OR jsonb_typeof(p_operations) <> 'array' THEN
    RAISE EXCEPTION 'operations must be a JSON array' USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_operations) > 50 THEN
    RAISE EXCEPTION 'Batch exceeds maximum size of 50 operations' USING ERRCODE = '22023';
  END IF;

  -- Acquire single shared per-owner workspace lock & verify workspace_generation
  PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || v_owner::text, 0));

  SELECT COALESCE(workspace_generation, 1) INTO v_workspace_gen
  FROM public.user_profiles
  WHERE owner_id = v_owner;
  v_workspace_gen := COALESCE(v_workspace_gen, 1);

  IF p_expected_generation IS NULL THEN
    IF v_workspace_gen > 1 THEN
      RAISE EXCEPTION 'generation_mismatch: client upgrade required after workspace reset (server=%)', v_workspace_gen
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF p_expected_generation <> v_workspace_gen THEN
    RAISE EXCEPTION 'generation_mismatch: stale workspace generation (client=%, server=%)', p_expected_generation, v_workspace_gen
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM set_config('sp.verified_owner', v_owner::text, true);
  PERFORM set_config('sp.verified_generation', v_workspace_gen::text, true);

  FOR v_op IN SELECT value FROM jsonb_array_elements(p_operations)
  LOOP
    v_op_id := v_op->>'operationId';
    v_entity_type := v_op->>'entityType';
    v_entity_id := v_op->>'entityId';
    v_action := COALESCE(v_op->>'action', 'upsert');
    v_base_rev := CASE
      WHEN v_op ? 'baseRevision' AND jsonb_typeof(v_op->'baseRevision') = 'number'
      THEN (v_op->>'baseRevision')::bigint
      ELSE NULL
    END;
    v_payload := COALESCE(v_op->'payload', '{}'::jsonb);

    IF v_op_id IS NULL OR v_entity_type IS NULL OR v_entity_id IS NULL THEN
      RAISE EXCEPTION 'Malformed operation in batch' USING ERRCODE = '22023';
    END IF;

    -- 1. Idempotency check
    SELECT * INTO v_existing_op
    FROM public.sync_operations
    WHERE owner_id = v_owner AND operation_id = v_op_id;

    IF FOUND THEN
      v_results := v_results || jsonb_build_array(
        jsonb_build_object(
          'operationId', v_op_id,
          'entityType', v_entity_type,
          'entityId', v_entity_id,
          'status', v_existing_op.status,
          'revision', v_existing_op.result_revision,
          'deduplicated', true
        ) || COALESCE(v_existing_op.result_payload, '{}'::jsonb)
      );
      CONTINUE;
    END IF;

    v_existing_rev := NULL;
    v_existing_deleted := NULL;
    v_new_rev := NULL;
    v_remote_payload := NULL;

    -- 2. Entity-specific handling
    IF v_entity_type = 'profile' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.user_profiles WHERE owner_id = v_owner;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      INSERT INTO public.user_profiles (
        owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, workspace_generation, deleted_at
      ) VALUES (
        v_owner,
        NULLIF(v_payload->>'email', ''),
        COALESCE(NULLIF(v_payload->>'timezone', ''), 'UTC'),
        CASE WHEN NULLIF(v_payload->>'startedDate', '') IS NOT NULL THEN (v_payload->>'startedDate')::date ELSE NULL END,
        COALESCE(v_payload->>'singleContent', ''),
        NULLIF(v_payload->>'activeDocumentId', ''),
        COALESCE(v_payload->'preferences', '{}'::jsonb),
        v_new_rev,
        v_workspace_gen,
        NULL
      )
      ON CONFLICT (owner_id) DO UPDATE SET
        email = COALESCE(EXCLUDED.email, public.user_profiles.email),
        timezone = EXCLUDED.timezone,
        started_date = COALESCE(EXCLUDED.started_date, public.user_profiles.started_date),
        single_content = EXCLUDED.single_content,
        active_document_id = EXCLUDED.active_document_id,
        preferences = EXCLUDED.preferences,
        revision = v_new_rev,
        deleted_at = NULL;

      PERFORM public.sp_record_change(v_owner, 'profile', v_owner::text, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'document_order' THEN
      SELECT revision INTO v_existing_rev FROM public.document_orders WHERE owner_id = v_owner;
      v_new_rev := COALESCE(v_existing_rev, 0) + 1;

      INSERT INTO public.document_orders (owner_id, ordered_ids, revision, deleted_at)
      VALUES (
        v_owner,
        ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_payload->'orderedIds', '[]'::jsonb))),
        v_new_rev,
        NULL
      )
      ON CONFLICT (owner_id) DO UPDATE SET
        ordered_ids = EXCLUDED.ordered_ids,
        revision = v_new_rev,
        deleted_at = NULL;

      PERFORM public.sp_record_change(v_owner, 'document_order', 'order', 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'document' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.documents WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      IF v_existing_rev IS NOT NULL AND v_base_rev IS NOT NULL AND v_existing_rev > v_base_rev THEN
        v_remote_payload := jsonb_build_object(
          'conflictKind', CASE WHEN v_existing_deleted IS NOT NULL THEN 'delete_conflict' ELSE 'edit_conflict' END,
          'remoteRevision', v_existing_rev,
          'remotePayload', public.sp_build_document_payload(v_owner, v_entity_id)
        );
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      IF v_action = 'delete' THEN
        v_new_rev := COALESCE(v_existing_rev, 0) + 1;
        IF v_existing_rev IS NOT NULL THEN
          UPDATE public.documents
          SET deleted_at = now(),
              content = '',
              title = NULL,
              retained_blocks = '{}'::jsonb,
              schedule_dates = '{}'::jsonb,
              schedule_instants = '{}'::jsonb,
              revision = v_new_rev
          WHERE owner_id = v_owner AND id = v_entity_id;

          UPDATE public.tasks
          SET deleted_at = now(), title = '', revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;

          UPDATE public.pinned_modules
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;

          UPDATE public.task_completions
          SET deleted_at = now(), title = '', original_line = NULL, section = NULL, revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND id LIKE ('doc:' || v_entity_id || ':%') AND deleted_at IS NULL;
        END IF;

        DELETE FROM public.sync_changes
        WHERE owner_id = v_owner AND entity_type = 'document'
          AND entity_id = v_entity_id AND action = 'upsert';
        UPDATE public.sync_operations SET result_payload = result_payload - 'remotePayload'
        WHERE owner_id = v_owner AND entity_type = 'document'
          AND result_payload #>> '{remotePayload,id}' = v_entity_id;
        PERFORM public.sp_record_change(v_owner, 'document', v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id, 'deletedAt', now()), v_op_id, p_device_id);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, 'delete', 'applied', v_new_rev);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
        );
      ELSE
        v_doc_trashed_at := CASE
          WHEN v_payload ? 'trashedAt' AND jsonb_typeof(v_payload->'trashedAt') = 'number'
          THEN to_timestamp((v_payload->>'trashedAt')::double precision / 1000.0)
          ELSE NULL
        END;
        v_doc_trashed_date := CASE
          WHEN NULLIF(v_payload->>'trashedDateKey', '') IS NOT NULL
          THEN (v_payload->>'trashedDateKey')::date
          ELSE NULL
        END;
        v_doc_date := CASE
          WHEN v_doc_trashed_at IS NULL AND NULLIF(v_payload->>'dateKey', '') IS NOT NULL
          THEN (v_payload->>'dateKey')::date
          ELSE NULL
        END;
        v_doc_kind := CASE WHEN v_doc_date IS NOT NULL THEN 'daily' ELSE 'regular' END;

        IF v_doc_kind = 'daily' AND v_doc_trashed_at IS NULL THEN
          SELECT id INTO v_collision_id
          FROM public.documents
          WHERE owner_id = v_owner AND kind = 'daily' AND date_key = v_doc_date
            AND deleted_at IS NULL AND trashed_at IS NULL AND id <> v_entity_id
          LIMIT 1;

          IF v_collision_id IS NOT NULL THEN
            SELECT revision INTO v_existing_rev FROM public.documents WHERE owner_id = v_owner AND id = v_collision_id;
            v_remote_payload := jsonb_build_object(
              'conflictKind', 'date_collision',
              'remoteRevision', v_existing_rev,
              'remotePayload', public.sp_build_document_payload(v_owner, v_collision_id)
            );
            INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
            VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
            v_results := v_results || jsonb_build_array(
              jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload
            );
            CONTINUE;
          END IF;
        END IF;

        v_new_rev := COALESCE(v_existing_rev, 0) + 1;
        INSERT INTO public.documents (
          owner_id, id, kind, title, date_key, content, pinned, last_modified_ms,
          trashed_at, trashed_date_key,
          schedule_dates, schedule_instants, retained_blocks, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          v_doc_kind,
          NULLIF(v_payload->>'title', ''),
          v_doc_date,
          COALESCE(v_payload->>'content', ''),
          CASE WHEN v_doc_trashed_at IS NOT NULL THEN false ELSE COALESCE((v_payload->>'pinned')::boolean, false) END,
          COALESCE((v_payload->>'lastModified')::bigint, (EXTRACT(EPOCH FROM now()) * 1000)::bigint),
          v_doc_trashed_at,
          v_doc_trashed_date,
          COALESCE(v_payload->'scheduleDates', '{}'::jsonb),
          COALESCE(v_payload->'scheduleInstants', '{}'::jsonb),
          COALESCE(v_payload->'retainedBlocks', '{}'::jsonb),
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          kind = EXCLUDED.kind,
          title = EXCLUDED.title,
          date_key = EXCLUDED.date_key,
          content = EXCLUDED.content,
          pinned = EXCLUDED.pinned,
          last_modified_ms = EXCLUDED.last_modified_ms,
          trashed_at = EXCLUDED.trashed_at,
          trashed_date_key = EXCLUDED.trashed_date_key,
          schedule_dates = EXCLUDED.schedule_dates,
          schedule_instants = EXCLUDED.schedule_instants,
          retained_blocks = EXCLUDED.retained_blocks,
          revision = v_new_rev,
          deleted_at = NULL;

        v_task_ids := ARRAY[]::text[];
        FOR v_task IN SELECT value FROM jsonb_array_elements(COALESCE(v_payload->'tasks', '[]'::jsonb))
        LOOP
          v_task_ids := array_append(v_task_ids, v_task->>'id');
          SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_task->>'categoryId', '');
          SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_task->>'goalId', '');

          INSERT INTO public.tasks (
            owner_id, id, document_id, title, checked, anchor_from, indent, category_id, goal_id, revision, deleted_at
          ) VALUES (
            v_owner,
            v_task->>'id',
            v_entity_id,
            COALESCE(v_task->>'title', ''),
            COALESCE((v_task->>'checked')::boolean, false),
            GREATEST(0, COALESCE((v_task->>'from')::integer, 0)),
            GREATEST(0, COALESCE((v_task->>'indent')::integer, 0)),
            v_cat_id,
            v_goal_id,
            v_new_rev,
            NULL
          )
          ON CONFLICT (owner_id, id) DO UPDATE SET
            document_id = EXCLUDED.document_id,
            title = EXCLUDED.title,
            checked = EXCLUDED.checked,
            anchor_from = EXCLUDED.anchor_from,
            indent = EXCLUDED.indent,
            category_id = EXCLUDED.category_id,
            goal_id = EXCLUDED.goal_id,
            revision = v_new_rev,
            deleted_at = NULL;
        END LOOP;

        UPDATE public.tasks
        SET deleted_at = now(), revision = v_new_rev
        WHERE owner_id = v_owner
          AND document_id = v_entity_id
          AND deleted_at IS NULL
          AND NOT (id = ANY(v_task_ids));

        v_mod_ids := ARRAY[]::text[];
        FOR v_mod IN SELECT value FROM jsonb_array_elements(COALESCE(v_payload->'modules', '[]'::jsonb))
        LOOP
          IF COALESCE((v_mod->>'pinned')::boolean, false) THEN
            v_mod_ids := array_append(v_mod_ids, v_mod->>'id');
            SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_mod->>'categoryId', '');
            SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_mod->>'goalId', '');

            INSERT INTO public.pinned_modules (
              owner_id, id, document_id, anchor_at, kind, category_id, goal_id, collapsed, period, revision, deleted_at
            ) VALUES (
              v_owner,
              v_mod->>'id',
              v_entity_id,
              GREATEST(0, COALESCE((v_mod->>'at')::integer, 0)),
              v_mod->>'kind',
              v_cat_id,
              v_goal_id,
              COALESCE((v_mod->>'collapsed')::boolean, false),
              NULLIF(v_mod->>'period', ''),
              v_new_rev,
              NULL
            )
            ON CONFLICT (owner_id, id) DO UPDATE SET
              document_id = EXCLUDED.document_id,
              anchor_at = EXCLUDED.anchor_at,
              kind = EXCLUDED.kind,
              category_id = EXCLUDED.category_id,
              goal_id = EXCLUDED.goal_id,
              collapsed = EXCLUDED.collapsed,
              period = EXCLUDED.period,
              revision = v_new_rev,
              deleted_at = NULL;
          END IF;
        END LOOP;

        UPDATE public.pinned_modules
        SET deleted_at = now(), revision = v_new_rev
        WHERE owner_id = v_owner
          AND document_id = v_entity_id
          AND deleted_at IS NULL
          AND NOT (id = ANY(v_mod_ids));

        v_comp_ids := ARRAY[]::text[];
        FOR v_comp_key, v_comp_val IN SELECT key, value FROM jsonb_each(COALESCE(v_payload->'completed', '{}'::jsonb))
        LOOP
          v_comp_ids := array_append(v_comp_ids, 'doc:' || v_entity_id || ':' || v_comp_key);
          SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_comp_val->>'categoryId', '');
          SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_comp_val->>'goalId', '');

          INSERT INTO public.task_completions (
            owner_id, id, document_id, task_id, title, category_id, goal_id, earned_date, completed_at, reversed_at, revision, deleted_at
          ) VALUES (
            v_owner,
            'doc:' || v_entity_id || ':' || v_comp_key,
            v_entity_id,
            v_comp_key,
            COALESCE(v_comp_val->>'title', ''),
            v_cat_id,
            v_goal_id,
            (v_comp_val->>'date')::date,
            now(),
            NULL,
            v_new_rev,
            NULL
          )
          ON CONFLICT (owner_id, id) DO UPDATE SET
            title = EXCLUDED.title,
            category_id = EXCLUDED.category_id,
            goal_id = EXCLUDED.goal_id,
            earned_date = EXCLUDED.earned_date,
            reversed_at = NULL,
            revision = v_new_rev,
            deleted_at = NULL;
        END LOOP;

        UPDATE public.task_completions
        SET reversed_at = now(), revision = v_new_rev
        WHERE owner_id = v_owner
          AND document_id = v_entity_id
          AND id LIKE ('doc:' || v_entity_id || ':%')
          AND reversed_at IS NULL
          AND deleted_at IS NULL
          AND NOT (id = ANY(v_comp_ids));

        PERFORM public.sp_record_change(
          v_owner,
          'document',
          v_entity_id,
          'upsert',
          v_new_rev,
          public.sp_build_document_payload(v_owner, v_entity_id),
          v_op_id,
          p_device_id
        );
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, 'upsert', 'applied', v_new_rev);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
        );
      END IF;

    ELSIF v_entity_type = 'goal_category' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goal_categories WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      -- Optimistic concurrency: never overwrite newer remote category color/name on stale baseRevision
      IF v_action = 'upsert' AND v_existing_deleted IS NULL AND v_existing_rev IS NOT NULL AND v_base_rev IS NOT NULL AND v_existing_rev > v_base_rev THEN
        v_remote_payload := jsonb_build_object(
          'conflictKind', 'edit_conflict',
          'remoteRevision', v_existing_rev,
          'remotePayload', public.sp_build_category_payload(v_owner, v_entity_id)
        );
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.goal_categories SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        v_cat_has_color := (v_payload ? 'color');
        v_cat_color := CASE
          WHEN v_cat_has_color THEN public.sp_validate_category_color(v_payload->'color')
          ELSE NULL
        END;

        INSERT INTO public.goal_categories (owner_id, id, name, alias, color, sort_order, revision, deleted_at)
        VALUES (
          v_owner,
          v_entity_id,
          v_payload->>'name',
          v_payload->>'alias',
          v_cat_color,
          COALESCE((v_payload->>'sortOrder')::integer, 0),
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          name = EXCLUDED.name,
          alias = EXCLUDED.alias,
          -- Legacy clients omitting `color` preserve stored color; explicit `color` (including 'Jade') updates it.
          color = CASE WHEN v_cat_has_color THEN v_cat_color ELSE public.goal_categories.color END,
          sort_order = EXCLUDED.sort_order,
          revision = v_new_rev,
          deleted_at = NULL;

        -- Emit canonical stored category row in sync_changes (preserves stored color for legacy edits)
        PERFORM public.sp_record_change(
          v_owner,
          v_entity_type,
          v_entity_id,
          'upsert',
          v_new_rev,
          public.sp_build_category_payload(v_owner, v_entity_id),
          v_op_id,
          p_device_id
        );
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'goal' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goals WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NULL AND v_existing_rev IS NOT NULL AND v_base_rev IS NOT NULL AND v_existing_rev > v_base_rev THEN
        SELECT jsonb_build_object(
          'conflictKind', 'edit_conflict', 'remoteRevision', revision,
          'remotePayload', jsonb_build_object('id', id, 'categoryId', category_id, 'name', name,
            'alias', alias, 'method', method, 'unit', unit, 'weekly', weekly_target,
            'monthly', monthly_target, 'targetHistory', target_history, 'archived', archived_at IS NOT NULL)
        ) INTO v_remote_payload FROM public.goals WHERE owner_id = v_owner AND id = v_entity_id;
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(jsonb_build_object('operationId', v_op_id,
          'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload);
        CONTINUE;
      END IF;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.goals SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        UPDATE public.goal_targets SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND goal_id = v_entity_id AND deleted_at IS NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        IF NOT (v_payload ? 'targetHistory') OR v_payload->'targetHistory' = 'null'::jsonb THEN
          SELECT target_history INTO v_remote_payload FROM public.goals
          WHERE owner_id = v_owner AND id = v_entity_id;
          IF v_remote_payload IS NOT NULL THEN
            v_payload := jsonb_set(v_payload, '{targetHistory}', v_remote_payload);
          END IF;
        END IF;
        v_goal_weekly := CASE WHEN v_payload ? 'weekly' AND jsonb_typeof(v_payload->'weekly') = 'number' THEN (v_payload->>'weekly')::numeric ELSE NULL END;
        v_goal_monthly := CASE WHEN v_payload ? 'monthly' AND jsonb_typeof(v_payload->'monthly') = 'number' THEN (v_payload->>'monthly')::numeric ELSE NULL END;

        INSERT INTO public.goals (
          owner_id, id, category_id, name, alias, method, unit, weekly_target, monthly_target, target_history, archived_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          v_payload->>'categoryId',
          v_payload->>'name',
          v_payload->>'alias',
          v_payload->>'method',
          v_payload->>'unit',
          v_goal_weekly,
          v_goal_monthly,
          NULLIF(v_payload->'targetHistory', 'null'::jsonb),
          CASE WHEN COALESCE((v_payload->>'archived')::boolean, false) THEN now() ELSE NULL END,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          category_id = EXCLUDED.category_id,
          name = EXCLUDED.name,
          alias = EXCLUDED.alias,
          method = EXCLUDED.method,
          unit = EXCLUDED.unit,
          weekly_target = EXCLUDED.weekly_target,
          monthly_target = EXCLUDED.monthly_target,
          target_history = EXCLUDED.target_history,
          archived_at = EXCLUDED.archived_at,
          revision = v_new_rev,
          deleted_at = NULL;

        IF v_goal_weekly IS NOT NULL THEN
          INSERT INTO public.goal_targets (owner_id, id, goal_id, cadence, target_amount, revision, deleted_at)
          VALUES (v_owner, v_entity_id || ':weekly', v_entity_id, 'weekly', v_goal_weekly, v_new_rev, NULL)
          ON CONFLICT (owner_id, id) DO UPDATE SET target_amount = EXCLUDED.target_amount, revision = v_new_rev, deleted_at = NULL;
        ELSE
          UPDATE public.goal_targets SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id || ':weekly' AND deleted_at IS NULL;
        END IF;

        IF v_goal_monthly IS NOT NULL THEN
          INSERT INTO public.goal_targets (owner_id, id, goal_id, cadence, target_amount, revision, deleted_at)
          VALUES (v_owner, v_entity_id || ':monthly', v_entity_id, 'monthly', v_goal_monthly, v_new_rev, NULL)
          ON CONFLICT (owner_id, id) DO UPDATE SET target_amount = EXCLUDED.target_amount, revision = v_new_rev, deleted_at = NULL;
        ELSE
          UPDATE public.goal_targets SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id || ':monthly' AND deleted_at IS NULL;
        END IF;

        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'goal_entry' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goal_entries WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.goal_entries SET deleted_at = now(), voided_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        SELECT category_id INTO v_cat_id FROM public.goals WHERE owner_id = v_owner AND id = v_payload->>'goalId';
        INSERT INTO public.goal_entries (
          owner_id, id, goal_id, category_id, task_id, earned_date, amount, source, voided_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          v_payload->>'goalId',
          v_cat_id,
          NULLIF(v_payload->>'taskId', ''),
          (v_payload->>'date')::date,
          (v_payload->>'amount')::numeric,
          CASE WHEN NULLIF(v_payload->>'taskId', '') IS NOT NULL THEN 'task' ELSE 'manual' END,
          NULL,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          goal_id = EXCLUDED.goal_id,
          category_id = EXCLUDED.category_id,
          task_id = EXCLUDED.task_id,
          earned_date = EXCLUDED.earned_date,
          amount = EXCLUDED.amount,
          voided_at = NULL,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'calendar_block' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.calendar_blocks WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      IF v_existing_rev IS NOT NULL AND v_base_rev IS NOT NULL AND v_existing_rev > v_base_rev THEN
        SELECT jsonb_strip_nulls(jsonb_build_object(
          'id', id, 'taskId', task_id, 'title', title, 'date', to_char(date_key, 'YYYY-MM-DD'),
          'start', start_minute, 'end', end_minute, 'startAt', start_at_ms, 'endAt', end_at_ms, 'zone', timezone
        )) INTO v_remote_payload
        FROM public.calendar_blocks WHERE owner_id = v_owner AND id = v_entity_id;

        v_remote_payload := jsonb_build_object(
          'conflictKind', CASE WHEN v_existing_deleted IS NOT NULL THEN 'delete_conflict' ELSE 'edit_conflict' END,
          'remoteRevision', v_existing_rev,
          'remotePayload', v_remote_payload
        );
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.calendar_blocks SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.calendar_blocks (
          owner_id, id, task_id, title, date_key, start_minute, end_minute, start_at_ms, end_at_ms, timezone, reminder_minutes, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'taskId', ''),
          COALESCE(v_payload->>'title', ''),
          (v_payload->>'date')::date,
          (v_payload->>'start')::integer,
          (v_payload->>'end')::integer,
          CASE WHEN v_payload ? 'startAt' AND jsonb_typeof(v_payload->'startAt') = 'number' THEN (v_payload->>'startAt')::bigint ELSE NULL END,
          CASE WHEN v_payload ? 'endAt' AND jsonb_typeof(v_payload->'endAt') = 'number' THEN (v_payload->>'endAt')::bigint ELSE NULL END,
          NULLIF(v_payload->>'zone', ''),
          CASE WHEN v_payload ? 'reminderMinutes' THEN COALESCE((v_payload->>'reminderMinutes')::integer,-1) END,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          task_id = EXCLUDED.task_id,
          title = EXCLUDED.title,
          date_key = EXCLUDED.date_key,
          start_minute = EXCLUDED.start_minute,
          end_minute = EXCLUDED.end_minute,
          start_at_ms = EXCLUDED.start_at_ms,
          end_at_ms = EXCLUDED.end_at_ms,
          timezone = EXCLUDED.timezone,
          reminder_minutes = EXCLUDED.reminder_minutes,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'snapshot' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.snapshots WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.snapshots SET deleted_at = now(), content = '', revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.snapshots (owner_id, id, document_id, content, char_count, captured_at, revision, deleted_at)
        VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'documentId', ''),
          COALESCE(v_payload->>'content', ''),
          GREATEST(0, COALESCE((v_payload->>'charCount')::integer, char_length(COALESCE(v_payload->>'content', '')))),
          COALESCE(NULLIF(v_payload->>'timestamp', '')::timestamptz, now()),
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          content = EXCLUDED.content,
          char_count = EXCLUDED.char_count,
          captured_at = EXCLUDED.captured_at,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'completed_task' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.task_completions WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.task_completions SET deleted_at = now(), reversed_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.task_completions (
          owner_id, id, task_identifier, title, original_line, section, earned_date, completed_at, reversed_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          COALESCE(NULLIF(v_payload->>'taskIdentifier', ''), v_entity_id),
          COALESCE(v_payload->>'content', ''),
          v_payload->>'originalLine',
          NULLIF(v_payload->>'section', ''),
          COALESCE(NULLIF(substring(v_payload->>'completedAt' FROM 1 FOR 10), '')::date, CURRENT_DATE),
          COALESCE(NULLIF(v_payload->>'completedAt', '')::timestamptz, now()),
          NULL,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          title = EXCLUDED.title,
          original_line = EXCLUDED.original_line,
          section = EXCLUDED.section,
          completed_at = EXCLUDED.completed_at,
          reversed_at = NULL,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'historical_activity' THEN
      v_hist_id := 'hist:' || v_entity_id;
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.task_completions WHERE owner_id = v_owner AND id = v_hist_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.task_completions SET deleted_at = now(), reversed_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_hist_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_payload->>'categoryId', '');
        SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_payload->>'goalId', '');

        INSERT INTO public.task_completions (
          owner_id, id, document_id, task_id, title, original_line, section, category_id, goal_id, earned_date, completed_at, reversed_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_hist_id,
          NULL,
          v_entity_id,
          '',
          NULL,
          NULL,
          v_cat_id,
          v_goal_id,
          (v_payload->>'date')::date,
          now(),
          NULL,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          category_id = EXCLUDED.category_id,
          goal_id = EXCLUDED.goal_id,
          earned_date = EXCLUDED.earned_date,
          title = '',
          original_line = NULL,
          section = NULL,
          reversed_at = NULL,
          revision = v_new_rev,
          deleted_at = NULL;

        PERFORM public.sp_record_change(
          v_owner,
          v_entity_type,
          v_entity_id,
          'upsert',
          v_new_rev,
          jsonb_strip_nulls(jsonb_build_object(
            'id', v_entity_id,
            'date', v_payload->>'date',
            'categoryId', v_cat_id,
            'goalId', v_goal_id
          )),
          v_op_id,
          p_device_id
        );
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSE
      RAISE EXCEPTION 'Unsupported entity type: %', v_entity_type USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes
  WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'results', v_results,
    'latestSeq', v_latest_seq,
    'workspaceGeneration', v_workspace_gen,
    'serverTime', now()
  );
END;
$$;

-- Active sync_bootstrap publishing supportsCategoryColors=true and canonical category colors
CREATE OR REPLACE FUNCTION public.sync_bootstrap()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_profile jsonb;
  v_documents jsonb;
  v_order text[];
  v_categories jsonb;
  v_goals jsonb;
  v_entries jsonb;
  v_blocks jsonb;
  v_snapshots jsonb;
  v_completed jsonb;
  v_historical jsonb;
  v_revisions jsonb;
  v_tombstones jsonb;
  v_latest_seq bigint := 0;
  v_workspace_gen bigint := 1;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(workspace_generation, 1) INTO v_workspace_gen
  FROM public.user_profiles
  WHERE owner_id = v_owner;
  v_workspace_gen := COALESCE(v_workspace_gen, 1);

  SELECT jsonb_strip_nulls(jsonb_build_object(
    'email', email,
    'timezone', timezone,
    'startedDate', CASE WHEN started_date IS NOT NULL THEN to_char(started_date, 'YYYY-MM-DD') ELSE NULL END,
    'singleContent', single_content,
    'activeDocumentId', active_document_id,
    'preferences', preferences,
    'revision', revision
  ))
  INTO v_profile
  FROM public.user_profiles
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(public.sp_build_document_payload(v_owner, d.id) ORDER BY d.created_at ASC, d.id ASC),
    '[]'::jsonb
  )
  INTO v_documents
  FROM public.documents d
  WHERE d.owner_id = v_owner AND d.deleted_at IS NULL;

  SELECT ordered_ids INTO v_order
  FROM public.document_orders
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'name', name, 'alias', alias, 'color', color, 'revision', revision
      ))
      ORDER BY sort_order ASC, created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_categories
  FROM public.goal_categories
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'categoryId', category_id, 'name', name, 'alias', alias,
        'targetHistory', target_history, 'method', method, 'unit', unit, 'weekly', weekly_target, 'monthly', monthly_target,
        'archived', CASE WHEN archived_at IS NOT NULL THEN true ELSE NULL END,
        'revision', revision
      ))
      ORDER BY sort_order ASC, created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_goals
  FROM public.goals
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'goalId', goal_id, 'date', to_char(earned_date, 'YYYY-MM-DD'),
        'amount', amount, 'taskId', task_id, 'revision', revision
      ))
      ORDER BY earned_date ASC, created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_entries
  FROM public.goal_entries
  WHERE owner_id = v_owner AND deleted_at IS NULL AND voided_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'taskId', task_id, 'title', title, 'date', to_char(date_key, 'YYYY-MM-DD'),
        'start', start_minute, 'end', end_minute, 'startAt', start_at_ms, 'endAt', end_at_ms,
        'zone', timezone, 'revision', revision
      )) || CASE WHEN reminder_minutes IS NULL THEN '{}'::jsonb
                 ELSE jsonb_build_object('reminderMinutes', NULLIF(reminder_minutes,-1)) END
      ORDER BY date_key ASC, start_minute ASC
    ),
    '[]'::jsonb
  )
  INTO v_blocks
  FROM public.calendar_blocks
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'timestamp', captured_at, 'content', content, 'charCount', char_count,
        'documentId', document_id, 'revision', revision
      ))
      ORDER BY captured_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_snapshots
  FROM public.snapshots
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'content', title, 'completedAt', completed_at,
        'originalLine', COALESCE(original_line, '- [x] ' || title),
        'taskIdentifier', COALESCE(task_identifier, id),
        'section', section, 'revision', revision
      ))
      ORDER BY completed_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_completed
  FROM public.task_completions
  WHERE owner_id = v_owner
    AND id NOT LIKE 'doc:%'
    AND id NOT LIKE 'hist:%'
    AND deleted_at IS NULL
    AND reversed_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', COALESCE(task_id, substring(id FROM 6)),
        'date', to_char(earned_date, 'YYYY-MM-DD'),
        'categoryId', category_id,
        'goalId', goal_id,
        'revision', revision
      ))
      ORDER BY earned_date ASC, id ASC
    ),
    '[]'::jsonb
  )
  INTO v_historical
  FROM public.task_completions
  WHERE owner_id = v_owner
    AND id LIKE 'hist:%'
    AND deleted_at IS NULL
    AND reversed_at IS NULL;

  SELECT COALESCE(jsonb_object_agg(k, rev), '{}'::jsonb) INTO v_revisions
  FROM (
    SELECT 'document:' || id AS k, revision AS rev FROM public.documents WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'goal_category:' || id, revision FROM public.goal_categories WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'goal:' || id, revision FROM public.goals WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'goal_entry:' || id, revision FROM public.goal_entries WHERE owner_id = v_owner AND deleted_at IS NULL AND voided_at IS NULL
    UNION ALL
    SELECT 'calendar_block:' || id, revision FROM public.calendar_blocks WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'snapshot:' || id, revision FROM public.snapshots WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'completed_task:' || id, revision FROM public.task_completions WHERE owner_id = v_owner AND id NOT LIKE 'doc:%' AND id NOT LIKE 'hist:%' AND deleted_at IS NULL AND reversed_at IS NULL
    UNION ALL
    SELECT 'historical_activity:' || COALESCE(task_id, substring(id FROM 6)), revision FROM public.task_completions WHERE owner_id = v_owner AND id LIKE 'hist:%' AND deleted_at IS NULL AND reversed_at IS NULL
    UNION ALL
    SELECT 'document_order:order', revision FROM public.document_orders WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'profile:' || owner_id::text, revision FROM public.user_profiles WHERE owner_id = v_owner AND deleted_at IS NULL
  ) live_revs;

  SELECT COALESCE(jsonb_object_agg(k, rev), '{}'::jsonb) INTO v_tombstones
  FROM (
    SELECT 'document:' || id AS k, revision AS rev FROM public.documents WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'goal_category:' || id, revision FROM public.goal_categories WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'goal:' || id, revision FROM public.goals WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'goal_entry:' || id, revision FROM public.goal_entries WHERE owner_id = v_owner AND (deleted_at IS NOT NULL OR voided_at IS NOT NULL)
    UNION ALL
    SELECT 'calendar_block:' || id, revision FROM public.calendar_blocks WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'snapshot:' || id, revision FROM public.snapshots WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'completed_task:' || id, revision FROM public.task_completions WHERE owner_id = v_owner AND id NOT LIKE 'doc:%' AND id NOT LIKE 'hist:%' AND (deleted_at IS NOT NULL OR reversed_at IS NOT NULL)
    UNION ALL
    SELECT 'historical_activity:' || COALESCE(task_id, substring(id FROM 6)), revision FROM public.task_completions WHERE owner_id = v_owner AND id LIKE 'hist:%' AND (deleted_at IS NOT NULL OR reversed_at IS NOT NULL)
  ) dead_revs;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'profile', v_profile,
    'documents', v_documents,
    'documentOrder', COALESCE(to_jsonb(v_order), '[]'::jsonb),
    'supportsCategoryColors', true,
    'goalCategories', v_categories,
    'goals', v_goals,
    'goalEntries', v_entries,
    'calendarBlocks', v_blocks,
    'snapshots', v_snapshots,
    'completedTasks', v_completed,
    'historicalActivity', v_historical,
    'revisions', v_revisions,
    'tombstones', v_tombstones,
    'latestSeq', v_latest_seq,
    'workspaceGeneration', v_workspace_gen,
    'serverTime', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sp_validate_category_color(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_build_category_payload(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_push_batch(text, jsonb, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_bootstrap() FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.sp_validate_category_color(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_build_category_payload(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_push_batch(text, jsonb, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_bootstrap() TO authenticated;
