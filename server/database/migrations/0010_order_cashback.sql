-- Orders completed before cashback existed earn none.
UPDATE public.orders SET cashback_amount = 0 WHERE status = 'COMPLETED';--> statement-breakpoint

-- Rates agreed with RovelSub (Dec 2026). Keyed by billers.slug in lower case; one listed
-- provider can be several billers at CoralPay (e.g. IKEDC, IKEDC DIRECT, IKEDC VAS).
-- No row = no cashback: LCC, LASG Cowry, betting, WAEC and every provider not listed.
-- "Trips Local" is still to be confirmed, so only the international plan has a rule.
INSERT INTO public.cashback_rules (biller_slug, plan_slug, rate_percent, max_amount)
SELECT slug, NULL, 0.1, 50 FROM unnest(ARRAY[
  -- TV
  'dstv', 'gotv', 'startimes', 'startimes_vas', 'showmax',
  -- Electricity
  'ekedc', 'ekedc_direct', 'ekedc2_direct', 'eko_electric', 'aple', 'aple-kayz', 'bedc', 'eedc', 'yedc',
  'phedc', 'phed_2', 'abuja_disco', 'aedc_airvend', 'aedc_direct', 'aedc_redtech', 'aedc_vas', 'kedco',
  'ikedc', 'ikedc_direct', 'ikedc_vas', 'kaedco', 'kaduna_disco', 'kaduna_electric', 'jedc', 'aes_jos', 'ibedc',
  -- Transport
  'shuttlers', 'karrygo', 'wakanow',
  -- Internet
  'ipnx', 'swift', 'smile', 'vdt',
  -- Solar
  'lumos', 'green_light_planet', 'switch_solar', 'privida'
]) AS slug
UNION ALL
SELECT slug, NULL, 0.7, 150 FROM unnest(ARRAY[
  'jamb',
  'mtn', 'airtel', 'glo', '9mobile',
  'pas_solar', 'sossai', 'oolu_solar', 'cloud_energy', 'a4t'
]) AS slug
UNION ALL
VALUES
  ('trips', 'international_trips', 0.1, 50),
  -- In case MTN Postpaid arrives as a plan of MTN, not as its own provider
  ('mtn', 'mtn_postpaid', 0.1, 50);--> statement-breakpoint

-- On RovelSub's list but not in CoralPay's sandbox. The slugs are likely spellings, so the
-- rate is ready if one matches on production; an unmatched row does nothing. `pnpm db:check`
-- lists providers without a rate: use it after the first production sync.
INSERT INTO public.cashback_rules (biller_slug, rate_percent, max_amount)
SELECT slug, 0.7, 150 FROM unnest(ARRAY[
  'husk_power', 'huskpower', 'azuri', 'azuri_solar', 'azuri_technologies',
  'buypower_grid', 'buy_power_grid', 'bee_bee_jump', 'beebeejump', 'beebee_jump',
  '9solar', '9_solar', 'nine_solar', 'zola_electric', 'zola'
]) AS slug
UNION ALL
SELECT slug, 0.1, 50 FROM unnest(ARRAY[
  'mtn_postpaid', 'asolar', 'a_solar', 'wavelength',
  'a1_power', 'a1_power_technologies', 'a1_power_technologies_limited'
]) AS slug;--> statement-breakpoint

-- Credits the cashback of one delivered order: rate x order amount, rounded down to the
-- kobo, at most the rule's maximum. Safe to call again and again: the order is locked,
-- cashback_amount records the result, and the reference cashback_<orderId> is UNIQUE.
-- Lock order (order, then wallet) matches reverse_subscription_debit.
CREATE FUNCTION public.credit_order_cashback(p_order_id uuid) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
DECLARE
  v_order  RECORD;
  v_rule   RECORD;
  v_wallet RECORD;
  v_amount NUMERIC(12, 2) := 0;
BEGIN
  SELECT o.id, o.user_id, o.amount, o.status, o.financial_status, o.cashback_amount,
         p.name AS plan_name, p.slug AS plan_slug, b.slug AS biller_slug
  INTO v_order
  FROM orders o
  JOIN subscription_plans p ON p.id = o.plan_id
  LEFT JOIN billers b ON b.id = p.biller_id
  WHERE o.id = p_order_id
  FOR UPDATE OF o;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found: %', p_order_id;
  END IF;
  IF v_order.cashback_amount IS NOT NULL THEN
    RETURN jsonb_build_object('result', 'ALREADY_DONE', 'amount', v_order.cashback_amount);
  END IF;
  IF v_order.status <> 'COMPLETED' OR v_order.financial_status <> 'DEBITED' THEN
    RETURN jsonb_build_object('result', 'NOT_DELIVERED', 'amount', 0);
  END IF;

  -- A rule for this plan wins over the provider's rule
  SELECT rate_percent, max_amount INTO v_rule
  FROM cashback_rules
  WHERE biller_slug = lower(v_order.biller_slug)
    AND (plan_slug IS NULL OR plan_slug = v_order.plan_slug)
    AND is_active
  ORDER BY plan_slug NULLS LAST
  LIMIT 1;

  IF FOUND THEN
    v_amount := LEAST(trunc(v_order.amount * v_rule.rate_percent / 100, 2), v_rule.max_amount);
  END IF;

  IF v_amount <= 0 THEN
    UPDATE orders SET cashback_amount = 0 WHERE id = p_order_id;
    RETURN jsonb_build_object('result', 'NONE', 'amount', 0);
  END IF;

  SELECT id, balance, status INTO v_wallet FROM wallets WHERE user_id = v_order.user_id FOR UPDATE;
  -- Left undone, so it is credited by the daily job once the wallet is active again
  IF NOT FOUND OR lower(v_wallet.status::text) <> 'active' THEN
    RETURN jsonb_build_object('result', 'WALLET_NOT_ACTIVE', 'amount', 0);
  END IF;

  INSERT INTO transactions (wallet_id, user_id, type, amount, reference, description, status, metadata, virtual_account_no)
  VALUES (
    v_wallet.id, v_order.user_id, 'credit', v_amount, 'cashback_' || p_order_id,
    'Cashback: ' || v_order.plan_name, 'success',
    jsonb_build_object(
      'order_id', p_order_id,
      'order_amount', v_order.amount,
      'rate_percent', v_rule.rate_percent,
      'max_amount', v_rule.max_amount,
      'before_balance', v_wallet.balance,
      'after_balance', v_wallet.balance + v_amount
    ),
    ''
  );
  UPDATE wallets SET balance = balance + v_amount, updated_at = now() WHERE id = v_wallet.id;
  UPDATE orders SET cashback_amount = v_amount WHERE id = p_order_id;

  RETURN jsonb_build_object('result', 'CREDITED', 'amount', v_amount);
END;
$$;--> statement-breakpoint

-- Cashback gets its own total: it is neither money the customer added nor a purchase undone.
-- Balance = total_credited + total_cashback - total_spent.
CREATE OR REPLACE FUNCTION public.get_wallet_totals(p_user_id text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path = public
    AS $$
  SELECT jsonb_build_object(
    'total_credited', COALESCE(SUM(amount) FILTER (WHERE type = 'credit' AND NOT starts_with(reference, 'refund_') AND NOT starts_with(reference, 'cashback_')), 0),
    'total_cashback', COALESCE(SUM(amount) FILTER (WHERE type = 'credit' AND starts_with(reference, 'cashback_')), 0),
    'total_spent', COALESCE(SUM(amount) FILTER (WHERE type = 'debit'), 0)
                 - COALESCE(SUM(amount) FILTER (WHERE type = 'credit' AND starts_with(reference, 'refund_')), 0)
  )
  FROM transactions
  WHERE user_id = p_user_id AND status = 'success';
$$;
