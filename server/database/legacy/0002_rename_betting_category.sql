-- Migration: Rename betting_and_lottery → betting
-- The API now exposes "betting" as the canonical category.
-- BETTING_AND_LOTTERY is only the CoralPay vendor group name.

-- Backfill existing rows before changing the constraint
UPDATE subscription_plans
SET product_type = 'betting'
WHERE product_type = 'betting_and_lottery';

UPDATE billers
SET category = 'betting'
WHERE category = 'betting_and_lottery';

-- Replace the CHECK constraint with the updated enum
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_product_type_check;
ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_product_type_check
  CHECK (product_type IN ('airtime', 'data', 'electricity', 'paytv', 'betting'));
