-- Super Productivity — Phase 6.5E Migration 004: Reversible Document Trash & Recovery
-- Adds recoverable trash metadata to public.documents without destroying prior migrations.
-- Preserves SECURITY INVOKER and PostgreSQL RLS enforcement on every RPC.

ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS trashed_at timestamptz,
  ADD COLUMN IF NOT EXISTS trashed_date_key date;

-- Enforce strictly one LIVE (non-deleted, non-trashed) daily page per user per date.
DROP INDEX IF EXISTS public.documents_unique_live_daily_idx;
CREATE UNIQUE INDEX documents_unique_live_daily_idx
  ON public.documents (owner_id, date_key)
  WHERE kind = 'daily' AND date_key IS NOT NULL AND deleted_at IS NULL AND trashed_at IS NULL;

-- Update document payload builder to include trashedAt (epoch ms) and trashedDateKey
CREATE OR REPLACE FUNCTION public.sp_build_document_payload(p_owner uuid, p_doc_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_doc public.documents%ROWTYPE;
  v_tasks jsonb;
  v_modules jsonb;
  v_completed jsonb;
BEGIN
  SELECT * INTO v_doc
  FROM public.documents
  WHERE owner_id = p_owner AND id = p_doc_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'id', t.id,
          'title', t.title,
          'checked', t.checked,
          'from', t.anchor_from,
          'indent', t.indent,
          'categoryId', t.category_id,
          'goalId', t.goal_id
        )
      )
      ORDER BY t.anchor_from ASC, t.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM public.tasks t
  WHERE t.owner_id = p_owner AND t.document_id = p_doc_id AND t.deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'id', m.id,
          'at', m.anchor_at,
          'kind', m.kind,
          'categoryId', m.category_id,
          'goalId', m.goal_id,
          'pinned', true,
          'collapsed', m.collapsed,
          'period', m.period
        )
      )
      ORDER BY m.anchor_at ASC, m.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_modules
  FROM public.pinned_modules m
  WHERE m.owner_id = p_owner AND m.document_id = p_doc_id AND m.deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_object_agg(
      c.task_id,
      jsonb_strip_nulls(
        jsonb_build_object(
          'date', to_char(c.earned_date, 'YYYY-MM-DD'),
          'title', c.title,
          'categoryId', c.category_id,
          'goalId', c.goal_id
        )
      )
    ),
    '{}'::jsonb
  )
  INTO v_completed
  FROM public.task_completions c
  WHERE c.owner_id = p_owner
    AND c.document_id = p_doc_id
    AND c.task_id IS NOT NULL
    AND c.deleted_at IS NULL
    AND c.reversed_at IS NULL;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'id', v_doc.id,
      'content', v_doc.content,
      'lastModified', v_doc.last_modified_ms,
      'dateKey', CASE WHEN v_doc.date_key IS NOT NULL THEN to_char(v_doc.date_key, 'YYYY-MM-DD') ELSE NULL END,
      'title', v_doc.title,
      'pinned', v_doc.pinned,
      'trashedAt', CASE WHEN v_doc.trashed_at IS NOT NULL THEN (EXTRACT(EPOCH FROM v_doc.trashed_at) * 1000)::bigint ELSE NULL END,
      'trashedDateKey', CASE WHEN v_doc.trashed_date_key IS NOT NULL THEN to_char(v_doc.trashed_date_key, 'YYYY-MM-DD') ELSE NULL END,
      'scheduleDates', v_doc.schedule_dates,
      'scheduleInstants', v_doc.schedule_instants,
      'retainedBlocks', v_doc.retained_blocks,
      'tasks', v_tasks,
      'modules', v_modules,
      'completed', v_completed,
      'revision', v_doc.revision,
      'deletedAt', v_doc.deleted_at
    )
  );
END;
$$;

-- Update sync_push_batch to persist reversible trashed_at / trashed_date_key metadata
-- while keeping conflict detection, optimistic locking, and anti-resurrection intact.
CREATE OR REPLACE FUNCTION public.sync_push_batch(
  p_device_id text,
  p_operations jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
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
  v_goal_id text;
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
        owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, deleted_at
      ) VALUES (
        v_owner,
        NULLIF(v_payload->>'email', ''),
        COALESCE(NULLIF(v_payload->>'timezone', ''), 'UTC'),
        CASE WHEN NULLIF(v_payload->>'startedDate', '') IS NOT NULL THEN (v_payload->>'startedDate')::date ELSE NULL END,
        COALESCE(v_payload->>'singleContent', ''),
        NULLIF(v_payload->>'activeDocumentId', ''),
        COALESCE(v_payload->'preferences', '{}'::jsonb),
        v_new_rev,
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

      -- Prevent stale resurrection of permanently deleted documents
      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      -- Optimistic concurrency check (also protects editing a page trashed on another device)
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
          SET deleted_at = now(), revision = v_new_rev
          WHERE owner_id = v_owner AND id = v_entity_id;

          UPDATE public.tasks
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;

          UPDATE public.pinned_modules
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;
        END IF;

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

        -- Enforce one live (non-trashed) daily page per user per date with graceful conflict reporting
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

        -- Sync normalized tasks for this document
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

        -- Sync normalized pinned_modules for this document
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

        -- Sync document task_completions (preserved even when document is trashed)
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

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.goal_categories SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.goal_categories (owner_id, id, name, alias, sort_order, revision, deleted_at)
        VALUES (v_owner, v_entity_id, v_payload->>'name', v_payload->>'alias', COALESCE((v_payload->>'sortOrder')::integer, 0), v_new_rev, NULL)
        ON CONFLICT (owner_id, id) DO UPDATE SET
          name = EXCLUDED.name,
          alias = EXCLUDED.alias,
          sort_order = EXCLUDED.sort_order,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'goal' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goals WHERE owner_id = v_owner AND id = v_entity_id;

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
        v_goal_weekly := CASE WHEN v_payload ? 'weekly' AND jsonb_typeof(v_payload->'weekly') = 'number' THEN (v_payload->>'weekly')::numeric ELSE NULL END;
        v_goal_monthly := CASE WHEN v_payload ? 'monthly' AND jsonb_typeof(v_payload->'monthly') = 'number' THEN (v_payload->>'monthly')::numeric ELSE NULL END;

        INSERT INTO public.goals (
          owner_id, id, category_id, name, alias, method, unit, weekly_target, monthly_target, archived_at, revision, deleted_at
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
          owner_id, id, task_id, title, date_key, start_minute, end_minute, start_at_ms, end_at_ms, timezone, revision, deleted_at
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
        UPDATE public.snapshots SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.snapshots (owner_id, id, document_id, content, char_count, captured_at, revision, deleted_at)
        VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'documentId', ''),
          COALESCE(v_payload->>'content', ''),
          GREATEST(0, COALESCE((v_payload->>'charCount')::integer, char_length(COALESCE(v_payload->>'content', '')))),
          COALESCE((v_payload->>'timestamp')::timestamptz, now()),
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
          owner_id, id, task_id, task_identifier, title, original_line, section, earned_date, completed_at, reversed_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'taskIdentifier', ''),
          NULLIF(v_payload->>'taskIdentifier', ''),
          COALESCE(v_payload->>'content', ''),
          NULLIF(v_payload->>'originalLine', ''),
          NULLIF(v_payload->>'section', ''),
          COALESCE(NULLIF(substring(v_payload->>'completedAt' FROM 1 FOR 10), '')::date, CURRENT_DATE),
          COALESCE((v_payload->>'completedAt')::timestamptz, now()),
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

    ELSE
      RAISE EXCEPTION 'Unsupported entityType: %', v_entity_type USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'serverTime', now(),
    'latestSeq', v_latest_seq,
    'results', v_results
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sp_build_document_payload(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_push_batch(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sp_build_document_payload(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_push_batch(text, jsonb) TO authenticated;
