-- Closes two races that the API alone cannot: buying the same thing twice at the same
-- moment, and running several BVN checks at once. Apply before shipping the code that uses it.
--
-- The new parameters are optional and off by default, so code that doesn't send them
-- behaves as before. Dropped first: another signature would be a second function.
DROP FUNCTION public.process_cart_checkout(text, jsonb, text);--> statement-breakpoint
DROP FUNCTION public.process_subscription_debit(text, uuid, text, text, numeric);--> statement-breakpoint
CREATE FUNCTION public.process_subscription_debit(p_user_id text, p_plan_id uuid, p_idempotency_key text, p_target text, p_amount numeric DEFAULT NULL::numeric, p_duplicate_window_minutes integer DEFAULT NULL, p_batch_key text DEFAULT NULL) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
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
  v_duplicate_id    UUID;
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

  -- 2b. The same purchase under another key, still waiting for the vendor. Checked under
  --     the wallet lock, so of two simultaneous requests the second sees the first.
  --     Lines of one cart (p_batch_key) don't count against each other.
  IF p_duplicate_window_minutes IS NOT NULL THEN
    SELECT id INTO v_duplicate_id
    FROM orders
    WHERE user_id = p_user_id
      AND plan_id = p_plan_id
      AND target_identifier = p_target
      AND status = 'PENDING_FULFILLMENT'
      AND created_at >= now() - make_interval(mins => p_duplicate_window_minutes)
      AND (p_batch_key IS NULL OR NOT starts_with(idempotency_key, p_batch_key || '-'))
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Duplicate pending order: %', v_duplicate_id;
    END IF;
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
$$;--> statement-breakpoint
CREATE FUNCTION public.process_cart_checkout(p_user_id text, p_items jsonb, p_master_idempotency_key text, p_duplicate_window_minutes integer DEFAULT NULL) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_item           JSONB;
  v_result         JSONB;
  v_results        JSONB := '[]'::JSONB;
  v_total_cost     NUMERIC(12, 2) := 0;
  v_wallet_balance NUMERIC(12, 2);
  v_item_plan_id   UUID;
  v_item_price     NUMERIC(12, 2);
  v_item_amount    NUMERIC(12, 2);
BEGIN
  -- 1. Pre-flight total cost calculation
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    IF EXISTS (SELECT 1 FROM orders WHERE idempotency_key = v_item->>'idempotency_key') THEN
      CONTINUE;
    END IF;

    v_item_plan_id := (v_item->>'plan_id')::UUID;

    SELECT price INTO v_item_price
    FROM subscription_plans
    WHERE id = v_item_plan_id AND is_active = true;

    IF FOUND THEN
      IF v_item_price > 0 THEN
        v_total_cost := v_total_cost + v_item_price;
      ELSE
        -- Variable plan → use client amount
        v_item_amount := COALESCE((v_item->>'amount')::NUMERIC, 0);
        IF v_item_amount <= 0 THEN
          RAISE EXCEPTION 'Amount is required for variable-price plan %', v_item_plan_id;
        END IF;
        v_total_cost := v_total_cost + v_item_amount;
      END IF;
    END IF;
  END LOOP;

  SELECT balance INTO v_wallet_balance FROM wallets WHERE user_id = p_user_id;
  IF FOUND AND v_wallet_balance < v_total_cost THEN
    RAISE EXCEPTION 'Insufficient wallet balance. Required: %, Available: %', v_total_cost, v_wallet_balance;
  END IF;

  -- 2. Process each item
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_result := process_subscription_debit(
      p_user_id,
      (v_item->>'plan_id')::UUID,
      v_item->>'idempotency_key',
      v_item->>'target',
      (v_item->>'amount')::NUMERIC,         -- pass client amount
      p_duplicate_window_minutes,
      p_master_idempotency_key
    );
    v_results := v_results || jsonb_build_array(v_result);
  END LOOP;

  RETURN jsonb_build_object(
    'orders', v_results,
    'master_idempotency_key', p_master_idempotency_key
  );
END;
$$;--> statement-breakpoint
-- Reserves a BVN check for one user. One at a time per user and per BVN, so parallel
-- requests can't pass the attempt limit, open two accounts, or share one BVN.
-- OK also records the BVN (hash only) as pending, unless the user is already verified.
CREATE FUNCTION public.claim_bvn_check(p_user_id text, p_bvn_hash text, p_max_attempts integer, p_hold_seconds integer) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
DECLARE
  v_row      RECORD;
  v_status   bvn_verification_status := 'pending';
  v_attempts INTEGER := 0;
BEGIN
  -- Always BVN first, then user: a fixed order can't deadlock
  PERFORM pg_advisory_xact_lock(hashtextextended('bvn:' || p_bvn_hash, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('bvn-user:' || p_user_id, 0));

  SELECT status, attempt_count, claimed_until INTO v_row
  FROM bvn_verifications
  WHERE user_id = p_user_id;
  IF FOUND THEN
    v_status := v_row.status;
    v_attempts := v_row.attempt_count;
    IF v_row.claimed_until > clock_timestamp() THEN
      RETURN jsonb_build_object('result', 'IN_PROGRESS', 'status', v_status, 'attempts', v_attempts);
    END IF;
  END IF;

  IF v_status <> 'verified' AND v_attempts >= p_max_attempts THEN
    RETURN jsonb_build_object('result', 'MAX_ATTEMPTS', 'status', v_status, 'attempts', v_attempts);
  END IF;

  -- Another user who has an account with this BVN, or is opening one right now
  IF EXISTS (
    SELECT 1 FROM bvn_verifications b
    WHERE b.bvn_hash = p_bvn_hash
      AND b.user_id <> p_user_id
      AND (b.claimed_until > clock_timestamp()
           OR EXISTS (SELECT 1 FROM virtual_accounts a WHERE a.user_id = b.user_id))
  ) THEN
    RETURN jsonb_build_object('result', 'IN_USE', 'status', v_status, 'attempts', v_attempts);
  END IF;

  INSERT INTO bvn_verifications AS b (user_id, bvn_hash, status, claimed_until)
  VALUES (p_user_id, p_bvn_hash, 'pending', clock_timestamp() + make_interval(secs => p_hold_seconds))
  ON CONFLICT (user_id) DO UPDATE
  SET claimed_until = EXCLUDED.claimed_until,
      bvn_hash = CASE WHEN b.status = 'verified' THEN b.bvn_hash ELSE EXCLUDED.bvn_hash END,
      failure_reason = CASE WHEN b.status = 'verified' THEN b.failure_reason END,
      status = CASE WHEN b.status = 'verified' THEN b.status ELSE 'pending' END,
      updated_at = now();

  RETURN jsonb_build_object('result', 'OK', 'status', v_status, 'attempts', v_attempts);
END;
$$;
