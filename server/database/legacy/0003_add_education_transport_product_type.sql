-- Migration: Add education and transport to product_type CHECK constraint
-- Extends subscription_plans.product_type check constraint to allow the
-- new education and transport categories added to ProductType in
-- catalog-taxonomy.ts. Also backfills existing plans whose product_type
-- is still using legacy category names.

UPDATE subscription_plans
SET product_type = 'education'
WHERE product_type IN ('education_and_lottery', 'education_and_lottery_ng');

UPDATE subscription_plans
SET product_type = 'transport'
WHERE product_type IN ('transport_and_toll', 'transport_and_toll_payment');

ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS subscription_plans_product_type_check;

ALTER TABLE subscription_plans ADD CONSTRAINT subscription_plans_product_type_check
  CHECK (product_type IN ('airtime', 'data', 'electricity', 'paytv', 'betting', 'education', 'transport'));
