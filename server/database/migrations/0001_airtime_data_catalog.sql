-- Migration: Airtime vs Data Catalog Refactor
-- 1. Add missing columns to billers table
ALTER TABLE billers ADD COLUMN IF NOT EXISTS vendor_slug TEXT UNIQUE;
ALTER TABLE billers ADD COLUMN IF NOT EXISTS skip_validation BOOLEAN DEFAULT false;
ALTER TABLE billers ADD COLUMN IF NOT EXISTS is_restricted BOOLEAN DEFAULT false;
ALTER TABLE billers ADD COLUMN IF NOT EXISTS handle_with_product_code BOOLEAN DEFAULT false;

-- 2. Add product_type column to subscription_plans table
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS product_type TEXT;

-- 3. Add check constraint for product_type
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_product_type_check;
ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_product_type_check
  CHECK (product_type IN ('airtime', 'data', 'electricity', 'paytv', 'betting_and_lottery'));

-- 4. Create composite index on subscription_plans (biller_id, product_type, is_active)
CREATE INDEX IF NOT EXISTS idx_subscription_plans_biller_product_active
  ON subscription_plans (biller_id, product_type, is_active);

-- 5. Backfill vendor_slug on existing billers if missing
UPDATE billers SET vendor_slug = UPPER(slug) WHERE vendor_slug IS NULL;

-- 6. Backfill product_type on existing plans for non-AIRTIME_AND_DATA groups
UPDATE subscription_plans sp
SET product_type = b.category
FROM billers b
WHERE sp.biller_id = b.id AND b.group_slug != 'AIRTIME_AND_DATA' AND (sp.product_type IS NULL OR sp.product_type = '');
