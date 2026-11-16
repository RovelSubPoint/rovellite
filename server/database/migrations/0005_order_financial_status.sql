CREATE TYPE "public"."order_financial_status" AS ENUM('DEBITED', 'REFUNDED', 'REVIEW_REQUIRED');--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "financial_status" "order_financial_status" DEFAULT 'DEBITED' NOT NULL;--> statement-breakpoint
-- Backfill: only FAILED rows change (every FAILED order so far came from the refund RPC).
-- PENDING / COMPLETED keep the default DEBITED; no status or updated_at changes.
UPDATE "orders" o SET "financial_status" = 'REFUNDED'
 WHERE o."status" = 'FAILED'
   AND EXISTS (SELECT 1 FROM "transactions" t WHERE t."reference" = 'refund_' || o."id");--> statement-breakpoint
UPDATE "orders" SET "financial_status" = 'REVIEW_REQUIRED'
 WHERE "status" = 'FAILED' AND "financial_status" = 'DEBITED';--> statement-breakpoint
-- Refund RPC, same signature. Changes from the baseline:
--   * refuses an order already REFUNDED
--   * accepts PENDING_FULFILLMENT, or FAILED + REVIEW_REQUIRED (a vendor failure held
--     for review, refundable once the reversal policy allows it)
--   * p_amount must equal the order amount
--   * sets financial_status = 'REFUNDED' in the same transaction
CREATE OR REPLACE FUNCTION public.reverse_subscription_debit(p_order_id uuid, p_user_id text, p_amount numeric, p_error_message text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_wallet          RECORD;
  v_order           RECORD;
  v_new_balance     NUMERIC(12, 2);
  v_refund_tx_id    UUID;
BEGIN
  -- 1. Lock the order and verify it may be refunded
  SELECT id, status, financial_status, plan_id, target_identifier, amount
  INTO v_order
  FROM orders
  WHERE id = p_order_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found for order_id: % and user_id: %', p_order_id, p_user_id;
  END IF;

  IF v_order.financial_status = 'REFUNDED' THEN
    RAISE EXCEPTION 'Order has already been refunded';
  END IF;

  IF NOT (v_order.status = 'PENDING_FULFILLMENT'
          OR (v_order.status = 'FAILED' AND v_order.financial_status = 'REVIEW_REQUIRED')) THEN
    RAISE EXCEPTION 'Order has already been processed (status: %)', v_order.status;
  END IF;

  IF p_amount IS DISTINCT FROM v_order.amount THEN
    RAISE EXCEPTION 'Refund amount % does not match order amount %', p_amount, v_order.amount;
  END IF;

  -- 2. Lock the user's wallet row (SELECT FOR UPDATE)
  SELECT id, balance, status
  INTO v_wallet
  FROM wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for user';
  END IF;

  -- Wallet status active check (consistent with process_subscription_debit)
  IF LOWER(v_wallet.status::TEXT) <> 'active' THEN
    RAISE EXCEPTION 'Wallet is not active';
  END IF;

  -- 3. Calculate new balance
  v_new_balance := v_wallet.balance + v_order.amount;

  -- 4. Credit the wallet
  UPDATE wallets
  SET balance = v_new_balance,
      updated_at = now()
  WHERE id = v_wallet.id;

  -- 5. Insert a new CREDIT transaction ledger line for the refund (immutable debit preservation)
  INSERT INTO transactions (
    wallet_id, user_id, type, amount, reference,
    description, status, metadata, virtual_account_no
  ) VALUES (
    v_wallet.id,
    p_user_id,
    'credit',
    v_order.amount,
    'refund_' || p_order_id,
    'Refund: Order ' || p_order_id || ' fulfillment failed',
    'success',
    jsonb_build_object(
      'order_id', p_order_id,
      'refunded_at', now(),
      'original_amount', v_order.amount,
      'error_message', p_error_message
    ),
    ''
  )
  RETURNING id INTO v_refund_tx_id;

  -- 6. Flip the order to FAILED / REFUNDED
  UPDATE orders
  SET status = 'FAILED',
      financial_status = 'REFUNDED',
      error_message = p_error_message,
      updated_at = now()
  WHERE id = p_order_id;

  RETURN jsonb_build_object(
    'success', TRUE,
    'refund_transaction_id', v_refund_tx_id,
    'new_balance', v_new_balance
  );
END;
$$;
