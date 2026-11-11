-- Migration: enforce checkout pricing inside process_subscription_debit
--
-- Defence in depth for docs/vulunability_found.md. The API already resolves the
-- amount in server/utils/checkout-pricing.ts, but the RPC used
-- COALESCE(p_amount, plan.price) — any caller passing p_amount could buy a
-- fixed-price plan at any price. The RPC now applies the same rule itself:
--
--   fixed-price plan    → charged plan.price; a p_amount that differs is rejected
--   variable-price plan → p_amount required, >= 50 NGN, rounded to kobo
--   (variable = price 0 or metadata.coralpay.isVariableAmount, same as the API)
--
-- Also:
--   * The wallet row is locked BEFORE the idempotency lookup, so two concurrent
--     requests with the same key are serialised per user: the second sees the
--     first's order and replays instead of debiting again (previously this
--     relied on a unique constraint on orders.idempotency_key, if one exists).
--   * A replayed key must belong to the same user, plan and target, and (when
--     p_amount is given) the same amount — otherwise it is rejected instead of
--     returning another checkout's order.
--
-- Signature, return shape, ledger row and order row are unchanged.
-- Error messages are mapped by mapDebitRpcError() in server/utils/wallet.ts.

CREATE OR REPLACE FUNCTION public.process_subscription_debit(
  p_user_id text,
  p_plan_id uuid,
  p_idempotency_key text,
  p_target text,
  p_amount numeric DEFAULT NULL::numeric
)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
  c_min_variable_amount CONSTANT NUMERIC(12, 2) := 50;
  v_existing_order  RECORD;
  v_wallet          RECORD;
  v_plan            RECORD;
  v_is_variable     BOOLEAN;
  v_final_amount    NUMERIC(12, 2);
  v_new_balance     NUMERIC(12, 2);
  v_order_id        UUID;
  v_tx_reference    TEXT;
  v_description     TEXT;
BEGIN
  -- 1. Lock the user's wallet first: serialises concurrent checkouts per user,
  --    so the idempotency check below sees any order committed before us.
  SELECT id, balance, status
  INTO v_wallet
  FROM wallets
  WHERE user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for user';
  END IF;

  -- 2. Idempotency: a replayed key returns the original order only when it
  --    describes the same checkout.
  SELECT id, user_id, status, amount, plan_id, target_identifier
  INTO v_existing_order
  FROM orders
  WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_order.user_id <> p_user_id
      OR v_existing_order.plan_id <> p_plan_id
      OR v_existing_order.target_identifier <> p_target
      OR (p_amount IS NOT NULL AND v_existing_order.amount <> ROUND(p_amount, 2)) THEN
      RAISE EXCEPTION 'Idempotency key was already used for a different checkout';
    END IF;

    SELECT name, service_provider
    INTO v_plan
    FROM subscription_plans
    WHERE id = v_existing_order.plan_id;
    RETURN jsonb_build_object(
      'order_id', v_existing_order.id,
      'status', v_existing_order.status,
      'amount', v_existing_order.amount,
      'plan_name', COALESCE(v_plan.name, ''),
      'service_provider', COALESCE(v_plan.service_provider::TEXT, ''),
      'target', v_existing_order.target_identifier,
      'idempotency_key', p_idempotency_key,
      'already_processed', TRUE
    );
  END IF;

  -- 3. Validate plan existence and active status
  SELECT id, name, price, service_provider, is_active, metadata
  INTO v_plan
  FROM subscription_plans
  WHERE id = p_plan_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Subscription plan not found';
  END IF;
  IF NOT v_plan.is_active THEN
    RAISE EXCEPTION 'Subscription plan is not active';
  END IF;

  -- 4. Authoritative amount (same rule as resolveCheckoutAmount in the API)
  v_is_variable := v_plan.price = 0
    OR COALESCE((v_plan.metadata -> 'coralpay' ->> 'isVariableAmount')::BOOLEAN, FALSE);

  IF v_is_variable THEN
    IF p_amount IS NULL THEN
      RAISE EXCEPTION 'Amount is required for a variable-price plan';
    END IF;
    IF p_amount < c_min_variable_amount THEN
      RAISE EXCEPTION 'Amount is below the minimum of % NGN', c_min_variable_amount;
    END IF;
    v_final_amount := ROUND(p_amount, 2);
  ELSE
    IF p_amount IS NOT NULL AND ROUND(p_amount, 2) <> v_plan.price THEN
      RAISE EXCEPTION 'Amount % does not match the plan price %', ROUND(p_amount, 2), v_plan.price;
    END IF;
    v_final_amount := v_plan.price;
  END IF;

  -- Wallet status active check
  IF LOWER(v_wallet.status::TEXT) <> 'active' THEN
    RAISE EXCEPTION 'Wallet is not active';
  END IF;

  -- 5. Validate sufficient balance
  IF v_wallet.balance < v_final_amount THEN
    RAISE EXCEPTION 'Insufficient wallet balance';
  END IF;

  -- 6. Debit wallet
  v_new_balance := v_wallet.balance - v_final_amount;
  UPDATE wallets
  SET balance = v_new_balance,
      updated_at = now()
  WHERE id = v_wallet.id;

  -- 7. Insert transaction ledger line (debit)
  v_tx_reference := 'checkout_' || p_idempotency_key;
  v_description := 'Subscription: ' || v_plan.name;
  INSERT INTO transactions (
    wallet_id, user_id, type, amount, reference,
    description, status, metadata, virtual_account_no
  ) VALUES (
    v_wallet.id,
    p_user_id,
    'debit',
    v_final_amount,
    v_tx_reference,
    v_description,
    'success',
    jsonb_build_object(
      'plan_id', p_plan_id,
      'target', p_target,
      'idempotency_key', p_idempotency_key
    ),
    ''
  );

  -- 8. Create PENDING_FULFILLMENT order
  INSERT INTO orders (
    user_id, plan_id, idempotency_key,
    target_identifier, amount, status
  ) VALUES (
    p_user_id,
    p_plan_id,
    p_idempotency_key,
    p_target,
    v_final_amount,
    'PENDING_FULFILLMENT'
  )
  RETURNING id INTO v_order_id;

  RETURN jsonb_build_object(
    'order_id', v_order_id,
    'status', 'PENDING_FULFILLMENT',
    'amount', v_final_amount,
    'plan_name', v_plan.name,
    'service_provider', v_plan.service_provider,
    'target', p_target,
    'idempotency_key', p_idempotency_key,
    'already_processed', FALSE
  );
END;
$function$;

-- Belt and braces: one order per idempotency key, enforced by the database.
-- Skipped (with a NOTICE listing a sample) if duplicate keys already exist —
-- reconcile those first, then re-run this migration.
DO $$
DECLARE
  dup_sample text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
    WHERE i.indrelid = 'public.orders'::regclass AND i.indisunique
      AND a.attname = 'idempotency_key' AND array_length(i.indkey, 1) = 1
  ) THEN
    RETURN;
  END IF;

  SELECT string_agg(idempotency_key, ', ') INTO dup_sample
  FROM (
    SELECT idempotency_key FROM orders GROUP BY idempotency_key HAVING count(*) > 1 LIMIT 10
  ) d;

  IF dup_sample IS NOT NULL THEN
    RAISE NOTICE 'orders.idempotency_key has duplicates (%); unique index NOT created', dup_sample;
    RETURN;
  END IF;

  CREATE UNIQUE INDEX orders_idempotency_key_unique ON public.orders (idempotency_key);
END
$$;
