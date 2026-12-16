-- ============================================================================
-- PROPOSED MIGRATION 008 — Category Color Sync
-- STATUS: PROPOSED FOR REVIEW ONLY — DO NOT APPLY TO PRODUCTION WITHOUT
--         EXPLICIT OWNER APPROVAL.
-- ============================================================================
--
-- Design summary:
-- 1. Adds optional validated `color` column to `public.goal_categories`
--    restricted to the 8 canonical palette names (NULL implies Jade fallback).
-- 2. Preserves existing server `color` when older clients omit the `color`
--    key during `goal_category` upsert in `sync_push_batch`.
-- 3. Emits `color` in `sync_bootstrap` and `sync_changes` payloads when set.
-- ============================================================================

ALTER TABLE public.goal_categories
  ADD COLUMN IF NOT EXISTS color text
  CHECK (
    color IS NULL OR color IN (
      'Jade', 'Ocean', 'Iris', 'Rose', 'Ember', 'Honey', 'Lagoon', 'Moss'
    )
  );

-- Helper: normalize and validate optional category color from client payload.
-- Returns:
--   NULL when client sends 'Jade' or null (canonical default fallback)
--   Validated palette name otherwise
-- Raises invalid_parameter_value (22023) on unknown palette names.
CREATE OR REPLACE FUNCTION public.sp_validate_category_color(p_raw text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_raw IS NULL OR trim(p_raw) = '' OR trim(p_raw) = 'Jade' THEN
    RETURN NULL;
  END IF;
  IF trim(p_raw) IN ('Ocean', 'Iris', 'Rose', 'Ember', 'Honey', 'Lagoon', 'Moss') THEN
    RETURN trim(p_raw);
  END IF;
  RAISE EXCEPTION 'Invalid category color: %', p_raw USING ERRCODE = '22023';
END;
$$;

-- Note for review / integration into sync_push_batch (goal_category branch):
--   v_has_color := (v_payload ? 'color');
--   v_cat_color := CASE WHEN v_has_color THEN public.sp_validate_category_color(v_payload->>'color') ELSE NULL END;
--
--   INSERT INTO public.goal_categories (owner_id, id, name, alias, color, sort_order, revision, deleted_at)
--   VALUES (v_owner, v_entity_id, ..., v_cat_color, ..., v_new_rev, NULL)
--   ON CONFLICT (owner_id, id) DO UPDATE SET
--     name = EXCLUDED.name,
--     alias = EXCLUDED.alias,
--     -- Older clients omitting `color` MUST preserve the existing server color:
--     color = CASE WHEN v_has_color THEN v_cat_color ELSE public.goal_categories.color END,
--     revision = EXCLUDED.revision,
--     deleted_at = NULL;
--
-- And in sync_bootstrap & sp_record_change for `goal_category`:
--   jsonb_strip_nulls(jsonb_build_object(
--     'id', id, 'name', name, 'alias', alias, 'color', color, 'revision', revision
--   ))
