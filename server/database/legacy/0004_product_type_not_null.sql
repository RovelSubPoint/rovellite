-- Migration: Make subscription_plans.product_type NOT NULL
-- The airtime/data catalog plan requires every plan to have a product_type;
-- a NULL one never appears in any category. The catalog sync now sets it for
-- every group, so run this AFTER one full successful sync.
--
-- Fails loudly (and changes nothing) if any NULL rows remain, listing a sample,
-- rather than guessing a value. Fix those rows via the sync, then re-run.

DO $$
DECLARE
  null_count integer;
  sample text;
BEGIN
  SELECT count(*) INTO null_count
  FROM subscription_plans
  WHERE product_type IS NULL;

  IF null_count > 0 THEN
    SELECT string_agg(id::text || ' (' || slug || ')', ', ') INTO sample
    FROM (
      SELECT id, slug FROM subscription_plans WHERE product_type IS NULL LIMIT 10
    ) s;

    RAISE EXCEPTION 'Cannot set product_type NOT NULL: % plan(s) have no product_type. Sample: %', null_count, sample;
  END IF;
END
$$;

ALTER TABLE subscription_plans ALTER COLUMN product_type SET NOT NULL;
