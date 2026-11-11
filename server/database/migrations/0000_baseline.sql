-- 0000_baseline: schema of the live Supabase DB (public schema) when Drizzle
-- took over, incl. RPCs, triggers and RLS policies. Source: pg_dump --schema-only
-- (server 15.8, pg_dump 18.6), cleaned for drizzle's migrator: psql-only
-- \restrict lines, `SET transaction_timeout` (PG17+), the empty search_path and
-- CREATE SCHEMA public were removed.
--
-- Already applied on staging/prod (recorded by `pnpm db:baseline`); it only runs
-- on a fresh database (`pnpm db:local:reset`). Never edit: fix forward.
--
-- PostgreSQL database dump
--


-- Dumped from database version 15.8
-- Dumped by pg_dump version 18.6 (Postgres.app)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--



--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--



--
-- Name: bvn_verification_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.bvn_verification_status AS ENUM (
    'pending',
    'processing',
    'verified',
    'name_mismatch',
    'bvn_invalid',
    'service_error',
    'failed'
);


--
-- Name: order_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.order_status AS ENUM (
    'PENDING_FULFILLMENT',
    'COMPLETED',
    'FAILED'
);


--
-- Name: service_provider; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.service_provider AS ENUM (
    'CORALPAY',
    'SOCHITEL'
);


--
-- Name: user_role; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.user_role AS ENUM (
    'user',
    'admin'
);


--
-- Name: user_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.user_status AS ENUM (
    'active',
    'suspended',
    'blocked'
);


--
-- Name: credit_wallet_with_transaction(text, uuid, numeric, text, text, text, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.credit_wallet_with_transaction(p_user_id text, p_wallet_id uuid, p_amount numeric, p_virtual_account_no text, p_reference text, p_description text, p_metadata jsonb DEFAULT '{}'::jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  v_wallet wallets%ROWTYPE;
BEGIN
  -- Lock wallet
  SELECT * INTO v_wallet
  FROM wallets
  WHERE id = p_wallet_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found: %', p_wallet_id;
  END IF;

  -- Ownership validation
  IF v_wallet.user_id != p_user_id THEN
    RAISE EXCEPTION 'Wallet does not belong to user';
  END IF;

  -- Status validation (enum-safe: compare by text)
  -- NOTE: compares against the new enum label 'active' (lowercase)
  IF v_wallet.status::text NOT IN ('active') THEN
    RAISE EXCEPTION 'Wallet is not active. Current status: %', v_wallet.status::text;
  END IF;

  -- Amount validation
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;

  IF p_amount::numeric(15,2) != p_amount THEN
    RAISE EXCEPTION 'Amount exceeds allowed precision (15,2)';
  END IF;

  -- Reference validation
  IF p_reference IS NULL OR length(trim(p_reference)) = 0 THEN
    RAISE EXCEPTION 'Transaction reference is required';
  END IF;

  -- Idempotency check
  IF EXISTS (
    SELECT 1 FROM transactions WHERE reference = p_reference
  ) THEN
    RAISE EXCEPTION 'Duplicate transaction reference: %', p_reference;
  END IF;

  -- Extend metadata with audit trail
  p_metadata := COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
    'before_balance', v_wallet.balance,
    'after_balance', v_wallet.balance + p_amount
  );

  -- Update wallet
  UPDATE wallets
  SET balance = balance + p_amount,
      updated_at = now()
  WHERE id = p_wallet_id
  RETURNING * INTO v_wallet;

  -- Insert transaction
  INSERT INTO transactions (
    wallet_id,
    user_id,
    type,
    amount,
    reference,
    description,
    status,
    virtual_account_no,
    metadata,
    created_at
  ) VALUES (
    p_wallet_id,
    p_user_id,
    'credit',
    p_amount,
    p_reference,
    p_description,
    'success',
    p_virtual_account_no,
    p_metadata,
    now()
  );

END;
$$;


--
-- Name: full_name_force_lowercase(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.full_name_force_lowercase() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.full_name := lower(NEW.full_name);
  RETURN NEW;
END;
$$;


--
-- Name: get_referral_lineage(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_referral_lineage(p_inviter text) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
  select jsonb_build_object(
    'referred_count', count(*),
    'referred_user_ids', coalesce(
      array_agg(referred_user_id order by referred_user_id),
      '{}'
    )
  )
  from public.referrals
  where inviter_user_id = p_inviter;
$$;


--
-- Name: handle_new_user(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_new_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$begin
  insert into public.profiles (
    user_id, 
    email,  -- Add this
    full_name, 
    role
  )
  values (
    new.id,
    new.email,  -- Get email from auth.users
    coalesce(new.raw_user_meta_data->>'name', ''),
    'user'
  );
  return new;
end;$$;


--
-- Name: increment_balance(text, numeric); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.increment_balance(p_user_id text, p_amount numeric) RETURNS numeric
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  new_balance numeric;
BEGIN
  -- Strong input validation
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Amount must be positive' 
    USING ERRCODE = 'check_violation';
  END IF;

  -- Atomic operation: Lock the row first
  SELECT balance + p_amount 
    INTO new_balance
  FROM wallets 
  WHERE user_id = p_user_id
  FOR UPDATE;   -- key: Row-level lock

  -- Check if wallet exists
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for user %', p_user_id 
    USING ERRCODE = 'no_data_found';
  END IF;

  -- Perform the update (now safe because row is locked)
  UPDATE wallets
  SET balance = new_balance,
      updated_at = now()
  WHERE user_id = p_user_id;

  RETURN new_balance;
END;
$$;


--
-- Name: introspect_user_tables(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.introspect_user_tables() RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_result jsonb;
  v_has_profiles boolean := EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname = 'public'
      AND c.relname = 'profiles'
  );
  v_has_wallets boolean := EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname = 'public'
      AND c.relname = 'wallets'
  );
  v_has_audit_logs boolean := EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname = 'public'
      AND c.relname = 'audit_logs'
  );
BEGIN
  SELECT jsonb_build_object(
    'profiles', CASE WHEN v_has_profiles THEN (
      SELECT jsonb_build_object(
        'columns', (
          SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
              'column', c.column_name,
              'data_type', c.data_type,
              'udt_name', c.udt_name,
              'is_nullable', c.is_nullable = 'YES',
              'default_expr', c.column_default
            ) ORDER BY c.ordinal_position
          ), '[]'::jsonb)
          FROM information_schema.columns c
          WHERE c.table_schema = 'public'
            AND c.table_name = 'profiles'
        ),
        'user_id_uniques', (
          SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
              'name', k.name,
              'kind', k.kind,
              'columns', k.columns
            ) ORDER BY k.name
          ), '[]'::jsonb)
          FROM (
            SELECT
              con.conname AS name,
              'unique_constraint'::text AS kind,
              (
                SELECT COALESCE(array_agg(att.attname ORDER BY u.ord), ARRAY[]::text[])
                FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
                JOIN pg_attribute att
                  ON att.attrelid = con.conrelid
                 AND att.attnum   = u.attnum
              ) AS columns
            FROM pg_constraint con
            WHERE con.conrelid = 'public.profiles'::regclass
              AND con.contype = 'u'
              AND EXISTS (
                SELECT 1
                FROM unnest(con.conkey) AS uk(attnum)
                JOIN pg_attribute att
                  ON att.attrelid = con.conrelid
                 AND att.attnum   = uk.attnum
                WHERE att.attname = 'user_id'
              )

            UNION ALL

            SELECT
              i.relname AS name,
              'unique_index'::text AS kind,
              (
                SELECT COALESCE(array_agg(att.attname ORDER BY u.ord), ARRAY[]::text[])
                FROM unnest(idx.indkey) WITH ORDINALITY AS u(attnum, ord)
                JOIN pg_attribute att
                  ON att.attrelid = idx.indrelid
                 AND att.attnum   = u.attnum
              ) AS columns
            FROM pg_index idx
            JOIN pg_class i ON i.oid = idx.indexrelid
            WHERE idx.indrelid = 'public.profiles'::regclass
              AND idx.indisunique = true
              AND EXISTS (
                SELECT 1
                FROM unnest(idx.indkey) AS uk(attnum)
                JOIN pg_attribute att
                  ON att.attrelid = idx.indrelid
                 AND att.attnum   = uk.attnum
                WHERE att.attname = 'user_id'
              )
          ) k
        )
      )
    ) ELSE NULL END,

    'wallets', CASE WHEN v_has_wallets THEN (
      SELECT jsonb_build_object(
        'columns', (
          SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
              'column', c.column_name,
              'data_type', c.data_type,
              'udt_name', c.udt_name,
              'is_nullable', c.is_nullable = 'YES',
              'default_expr', c.column_default
            ) ORDER BY c.ordinal_position
          ), '[]'::jsonb)
          FROM information_schema.columns c
          WHERE c.table_schema = 'public'
            AND c.table_name = 'wallets'
        ),
        'user_id_uniques', (
          SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
              'name', k.name,
              'kind', k.kind,
              'columns', k.columns
            ) ORDER BY k.name
          ), '[]'::jsonb)
          FROM (
            SELECT
              con.conname AS name,
              'unique_constraint'::text AS kind,
              (
                SELECT COALESCE(array_agg(att.attname ORDER BY u.ord), ARRAY[]::text[])
                FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
                JOIN pg_attribute att
                  ON att.attrelid = con.conrelid
                 AND att.attnum   = u.attnum
              ) AS columns
            FROM pg_constraint con
            WHERE con.conrelid = 'public.wallets'::regclass
              AND con.contype = 'u'
              AND EXISTS (
                SELECT 1
                FROM unnest(con.conkey) AS uk(attnum)
                JOIN pg_attribute att
                  ON att.attrelid = con.conrelid
                 AND att.attnum   = uk.attnum
                WHERE att.attname = 'user_id'
              )

            UNION ALL

            SELECT
              i.relname AS name,
              'unique_index'::text AS kind,
              (
                SELECT COALESCE(array_agg(att.attname ORDER BY u.ord), ARRAY[]::text[])
                FROM unnest(idx.indkey) WITH ORDINALITY AS u(attnum, ord)
                JOIN pg_attribute att
                  ON att.attrelid = idx.indrelid
                 AND att.attnum   = u.attnum
              ) AS columns
            FROM pg_index idx
            JOIN pg_class i ON i.oid = idx.indexrelid
            WHERE idx.indrelid = 'public.wallets'::regclass
              AND idx.indisunique = true
              AND EXISTS (
                SELECT 1
                FROM unnest(idx.indkey) AS uk(attnum)
                JOIN pg_attribute att
                  ON att.attrelid = idx.indrelid
                 AND att.attnum   = uk.attnum
                WHERE att.attname = 'user_id'
              )
          ) k
        )
      )
    ) ELSE NULL END,

    'audit_logs', CASE WHEN v_has_audit_logs THEN (
      SELECT jsonb_build_object(
        'columns', (
          SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
              'column', c.column_name,
              'data_type', c.data_type,
              'udt_name', c.udt_name,
              'is_nullable', c.is_nullable = 'YES',
              'default_expr', c.column_default
            ) ORDER BY c.ordinal_position
          ), '[]'::jsonb)
          FROM information_schema.columns c
          WHERE c.table_schema = 'public'
            AND c.table_name = 'audit_logs'
        )
      )
    ) ELSE NULL END,

    'enums', (
      SELECT jsonb_build_object(
        'user_status_exists', EXISTS (
          SELECT 1 FROM pg_type t
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public' AND t.typname = 'user_status'
        ),
        'user_status_labels', COALESCE((
          SELECT jsonb_agg(e.enumlabel ORDER BY e.oid)
          FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public'
            AND t.typname = 'user_status'
        ), '[]'::jsonb)
      )
    )
  )
  INTO v_result;

  RETURN v_result;
END;
$$;


--
-- Name: process_cart_checkout(text, jsonb, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.process_cart_checkout(p_user_id text, p_items jsonb, p_master_idempotency_key text) RETURNS jsonb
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
      (v_item->>'amount')::NUMERIC          -- pass client amount
    );
    v_results := v_results || jsonb_build_array(v_result);
  END LOOP;

  RETURN jsonb_build_object(
    'orders', v_results,
    'master_idempotency_key', p_master_idempotency_key
  );
END;
$$;


--
-- Name: process_subscription_debit(text, uuid, text, text, numeric); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.process_subscription_debit(p_user_id text, p_plan_id uuid, p_idempotency_key text, p_target text, p_amount numeric DEFAULT NULL::numeric) RETURNS jsonb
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
$$;


--
-- Name: reverse_subscription_debit(uuid, text, numeric, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.reverse_subscription_debit(p_order_id uuid, p_user_id text, p_amount numeric, p_error_message text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_wallet          RECORD;
  v_order           RECORD;
  v_new_balance     NUMERIC(12, 2);
  v_refund_tx_id    UUID;
BEGIN
  -- 1. Verify the order exists and is in 'PENDING_FULFILLMENT' status
  SELECT id, status, plan_id, target_identifier, amount
  INTO v_order
  FROM orders
  WHERE id = p_order_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found for order_id: % and user_id: %', p_order_id, p_user_id;
  END IF;

  IF v_order.status <> 'PENDING_FULFILLMENT' THEN
    RAISE EXCEPTION 'Order has already been processed (status: %)', v_order.status;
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
  v_new_balance := v_wallet.balance + p_amount;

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
    p_amount,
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

  -- 6. Flip the order status to FAILED
  UPDATE orders
  SET status = 'FAILED',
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


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.profiles (
    user_id text NOT NULL,
    email text NOT NULL,
    full_name text NOT NULL,
    avatar_url text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    phone text NOT NULL,
    bio text,
    location text NOT NULL,
    role public.user_role DEFAULT 'user'::public.user_role NOT NULL,
    verified boolean DEFAULT false NOT NULL,
    referred_by text,
    status public.user_status DEFAULT 'active'::public.user_status NOT NULL,
    invite_code text NOT NULL,
    CONSTRAINT email_format_check CHECK ((email ~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'::text)),
    CONSTRAINT full_name_requirements CHECK (((char_length(full_name) >= 6) AND (char_length(full_name) <= 50) AND (full_name ~ '^[a-z\s\-]+$'::text))),
    CONSTRAINT location_must_be_nigeria CHECK ((location = 'Nigeria'::text)),
    CONSTRAINT phone_format_check CHECK ((phone ~ '^\+234\d{10}$'::text))
);


--
-- Name: COLUMN profiles.role; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.profiles.role IS 'role that describes access and privileges';


--
-- Name: sync_profile_with_wallet(text, text, text, public.user_role, text, text, text, text, boolean, text, public.user_status, numeric, text, public.user_status); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_profile_with_wallet(p_user_id text, p_email text, p_full_name text, p_role public.user_role DEFAULT 'user'::public.user_role, p_avatar_url text DEFAULT NULL::text, p_phone text DEFAULT NULL::text, p_bio text DEFAULT NULL::text, p_location text DEFAULT NULL::text, p_verified boolean DEFAULT false, p_referred_by text DEFAULT NULL::text, p_profile_status public.user_status DEFAULT 'active'::public.user_status, p_wallet_balance numeric DEFAULT 0, p_wallet_currency text DEFAULT 'NGN'::text, p_wallet_status public.user_status DEFAULT 'active'::public.user_status) RETURNS public.profiles
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  v_profile public.profiles;
begin
  -- Basic guard: ensure we don't create duplicates
  if exists (select 1 from public.profiles where user_id = p_user_id) then
    raise exception 'profile already exists for user_id=%', p_user_id;
  end if;

  insert into public.profiles (
    user_id, email, full_name, avatar_url, phone, bio, location, role, verified, referred_by, status
  )
  values (
    p_user_id, p_email, p_full_name, p_avatar_url, p_phone, p_bio, p_location, p_role, p_verified, p_referred_by, p_profile_status
  )
  returning * into v_profile;

  -- Wallet must be created together (required by your requirement)
  insert into public.wallets (
    user_id, balance, currency, status
  )
  values (
    p_user_id, p_wallet_balance, p_wallet_currency, p_wallet_status
  );

  return v_profile;
end;
$$;


--
-- Name: sync_profile_with_wallet(text, text, text, public.user_role, text, text, text, text, boolean, text, public.user_status, text, numeric, text, public.user_status); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_profile_with_wallet(p_user_id text, p_email text, p_full_name text, p_role public.user_role DEFAULT 'user'::public.user_role, p_avatar_url text DEFAULT NULL::text, p_phone text DEFAULT NULL::text, p_bio text DEFAULT NULL::text, p_location text DEFAULT NULL::text, p_verified boolean DEFAULT false, p_used_invite_code text DEFAULT NULL::text, p_profile_status public.user_status DEFAULT 'active'::public.user_status, p_invite_code text DEFAULT NULL::text, p_wallet_balance numeric DEFAULT 0, p_wallet_currency text DEFAULT 'NGN'::text, p_wallet_status public.user_status DEFAULT 'active'::public.user_status) RETURNS public.profiles
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  v_profile public.profiles;
  v_inviter_id text := null;
begin
  -- Guard: ensure we don't create duplicates
  if exists (select 1 from public.profiles where user_id = p_user_id) then
    raise exception 'profile already exists for user_id=%', p_user_id;
  end if;

  -- Lookup and STRICTLY validate Inviter ID if a code was provided
  if p_used_invite_code is not null AND p_used_invite_code <> '' then
    select user_id into v_inviter_id 
    from public.profiles 
    where invite_code = p_used_invite_code;
    
    -- Hard Error: If code was passed but no user owns it, block everything
    if v_inviter_id is null then
      raise exception 'The referral code % is invalid.', p_used_invite_code;
    end if;
  end if;

  -- Create the Profile
  insert into public.profiles (
    user_id, email, full_name, avatar_url, phone, bio,
    location, role, verified, referred_by, status, invite_code
  )
  values (
    p_user_id, p_email, p_full_name, p_avatar_url, p_phone, p_bio,
    p_location, p_role, p_verified, v_inviter_id, p_profile_status, p_invite_code
  )
  returning * into v_profile;

  -- Create the Wallet
  insert into public.wallets (user_id, balance, currency, status)
  values (p_user_id, p_wallet_balance, p_wallet_currency, p_wallet_status);

  -- Create the Referral Record
  if v_inviter_id is not null then
    insert into public.referrals (inviter_user_id, referred_user_id)
    values (v_inviter_id, p_user_id);
  end if;

  return v_profile;
end;
$$;


--
-- Name: sync_profile_with_wallet(text, text, text, public.user_role, text, text, text, text, boolean, text, public.user_status, text, jsonb, numeric, text, public.user_status); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_profile_with_wallet(p_user_id text, p_email text, p_full_name text, p_role public.user_role DEFAULT 'user'::public.user_role, p_avatar_url text DEFAULT NULL::text, p_phone text DEFAULT NULL::text, p_bio text DEFAULT NULL::text, p_location text DEFAULT NULL::text, p_verified boolean DEFAULT false, p_referred_by text DEFAULT NULL::text, p_profile_status public.user_status DEFAULT 'active'::public.user_status, p_invite_code text DEFAULT NULL::text, p_referral_lineage jsonb DEFAULT NULL::jsonb, p_wallet_balance numeric DEFAULT 0, p_wallet_currency text DEFAULT 'NGN'::text, p_wallet_status public.user_status DEFAULT 'active'::public.user_status) RETURNS public.profiles
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  v_profile public.profiles;
begin
  -- Basic guard: ensure we don't create duplicates
  if exists (select 1 from public.profiles where user_id = p_user_id) then
    raise exception 'profile already exists for user_id=%', p_user_id;
  end if;

  insert into public.profiles (
    user_id,
    email,
    full_name,
    avatar_url,
    phone,
    bio,
    location,
    role,
    verified,
    referred_by,
    status,
    invite_code,
    referral_lineage
  )
  values (
    p_user_id,
    p_email,
    p_full_name,
    p_avatar_url,
    p_phone,
    p_bio,
    p_location,
    p_role,
    p_verified,
    p_referred_by,
    p_profile_status,
    p_invite_code,
    p_referral_lineage
  )
  returning * into v_profile;

  -- Wallet must be created together
  insert into public.wallets (
    user_id,
    balance,
    currency,
    status
  )
  values (
    p_user_id,
    p_wallet_balance,
    p_wallet_currency,
    p_wallet_status
  );

  return v_profile;
end;
$$;


--
-- Name: audit_biller_snapshot; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_biller_snapshot (
    id uuid,
    slug character varying(80),
    vendor_slug text,
    category character varying(50),
    is_active boolean
);


--
-- Name: audit_plan_snapshot; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_plan_snapshot (
    id uuid,
    slug text,
    biller_id uuid,
    is_active boolean,
    price numeric(12,2),
    product_type text,
    metadata jsonb
);


--
-- Name: billers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.billers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    coralpay_biller_id integer,
    name character varying(150) NOT NULL,
    slug character varying(80) NOT NULL,
    group_slug character varying(80) NOT NULL,
    category character varying(50) NOT NULL,
    skip_validation boolean DEFAULT false,
    handle_with_product_code boolean DEFAULT false,
    is_restricted boolean DEFAULT false,
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    vendor_slug text
);


--
-- Name: bvn_verifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bvn_verifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    bvn_hash text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    name_match_result text,
    name_match_percentage text,
    palmpay_response jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    failure_reason text,
    status public.bvn_verification_status DEFAULT 'pending'::public.bvn_verification_status NOT NULL
);


--
-- Name: cart_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.cart_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    cart_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    target_identifier text NOT NULL,
    amount numeric(12,2),
    product_name text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: carts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.carts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: orders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    plan_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    target_identifier text NOT NULL,
    amount numeric(12,2) NOT NULL,
    status public.order_status DEFAULT 'PENDING_FULFILLMENT'::public.order_status NOT NULL,
    vendor_request jsonb,
    vendor_response jsonb,
    error_message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    vendor_tx_id character varying(100),
    fulfillment_token text
);


--
-- Name: referrals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.referrals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    inviter_user_id text NOT NULL,
    referred_user_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT no_self_referral_check CHECK ((inviter_user_id <> referred_user_id))
);


--
-- Name: subscription_plans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.subscription_plans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    price numeric(12,2) NOT NULL,
    service_provider public.service_provider NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    biller_id uuid,
    slug text,
    product_type text NOT NULL,
    CONSTRAINT subscription_plans_price_check CHECK ((price >= (0)::numeric)),
    CONSTRAINT subscription_plans_product_type_check CHECK ((product_type = ANY (ARRAY['airtime'::text, 'data'::text, 'electricity'::text, 'paytv'::text, 'betting'::text, 'education'::text, 'transport'::text])))
);


--
-- Name: transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.transactions (
    id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
    wallet_id uuid NOT NULL,
    virtual_account_no text NOT NULL,
    type text NOT NULL,
    amount numeric(15,2) NOT NULL,
    reference text NOT NULL,
    status text DEFAULT 'success'::text NOT NULL,
    description text,
    metadata jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id text NOT NULL,
    CONSTRAINT transactions_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT transactions_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text]))),
    CONSTRAINT transactions_type_check CHECK ((type = ANY (ARRAY['credit'::text, 'debit'::text])))
);


--
-- Name: virtual_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.virtual_accounts (
    id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
    user_id text NOT NULL,
    provider text DEFAULT 'palmpay'::text NOT NULL,
    virtual_account_no text NOT NULL,
    virtual_account_name text NOT NULL,
    status text NOT NULL,
    app_id text NOT NULL,
    raw_response jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: wallets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wallets (
    id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
    user_id text NOT NULL,
    balance numeric(15,2) DEFAULT 0.00 NOT NULL,
    currency text DEFAULT 'NGN'::text NOT NULL,
    status public.user_status DEFAULT 'active'::public.user_status NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT wallets_balance_check CHECK ((balance >= (0)::numeric))
);


--
-- Name: billers billers_coralpay_biller_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billers
    ADD CONSTRAINT billers_coralpay_biller_id_key UNIQUE (coralpay_biller_id);


--
-- Name: billers billers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billers
    ADD CONSTRAINT billers_pkey PRIMARY KEY (id);


--
-- Name: billers billers_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billers
    ADD CONSTRAINT billers_slug_key UNIQUE (slug);


--
-- Name: billers billers_vendor_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billers
    ADD CONSTRAINT billers_vendor_slug_key UNIQUE (vendor_slug);


--
-- Name: bvn_verifications bvn_verifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bvn_verifications
    ADD CONSTRAINT bvn_verifications_pkey PRIMARY KEY (id);


--
-- Name: cart_items cart_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cart_items
    ADD CONSTRAINT cart_items_pkey PRIMARY KEY (id);


--
-- Name: cart_items cart_items_unique_item; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cart_items
    ADD CONSTRAINT cart_items_unique_item UNIQUE (cart_id, plan_id, target_identifier);


--
-- Name: carts carts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.carts
    ADD CONSTRAINT carts_pkey PRIMARY KEY (id);


--
-- Name: carts carts_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.carts
    ADD CONSTRAINT carts_user_id_key UNIQUE (user_id);


--
-- Name: orders orders_idempotency_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_idempotency_key_key UNIQUE (idempotency_key);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: profiles profiles_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_email_key UNIQUE (email);


--
-- Name: profiles profiles_invite_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_invite_code_key UNIQUE (invite_code);


--
-- Name: profiles profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (user_id);


--
-- Name: referrals referrals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_pkey PRIMARY KEY (id);


--
-- Name: referrals referrals_referred_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_referred_user_id_key UNIQUE (referred_user_id);


--
-- Name: subscription_plans subscription_plans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscription_plans
    ADD CONSTRAINT subscription_plans_pkey PRIMARY KEY (id);


--
-- Name: transactions transactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_pkey PRIMARY KEY (id);


--
-- Name: transactions transactions_reference_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_reference_key UNIQUE (reference);


--
-- Name: bvn_verifications unique_user_bvn; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bvn_verifications
    ADD CONSTRAINT unique_user_bvn UNIQUE (user_id);


--
-- Name: wallets unique_wallet_user; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallets
    ADD CONSTRAINT unique_wallet_user UNIQUE (id, user_id);


--
-- Name: virtual_accounts virtual_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.virtual_accounts
    ADD CONSTRAINT virtual_accounts_pkey PRIMARY KEY (id);


--
-- Name: virtual_accounts virtual_accounts_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.virtual_accounts
    ADD CONSTRAINT virtual_accounts_user_id_key UNIQUE (user_id);


--
-- Name: virtual_accounts virtual_accounts_virtual_account_no_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.virtual_accounts
    ADD CONSTRAINT virtual_accounts_virtual_account_no_key UNIQUE (virtual_account_no);


--
-- Name: wallets wallets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallets
    ADD CONSTRAINT wallets_pkey PRIMARY KEY (id);


--
-- Name: wallets wallets_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallets
    ADD CONSTRAINT wallets_user_id_key UNIQUE (user_id);


--
-- Name: idx_billers_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_billers_category ON public.billers USING btree (category);


--
-- Name: idx_billers_group_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_billers_group_slug ON public.billers USING btree (group_slug);


--
-- Name: idx_bvn_verifications_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bvn_verifications_status ON public.bvn_verifications USING btree (status);


--
-- Name: idx_bvn_verifications_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bvn_verifications_user_id ON public.bvn_verifications USING btree (user_id);


--
-- Name: idx_cart_items_cart_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cart_items_cart_id ON public.cart_items USING btree (cart_id);


--
-- Name: idx_cart_items_plan_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cart_items_plan_id ON public.cart_items USING btree (plan_id);


--
-- Name: idx_carts_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_carts_user_id ON public.carts USING btree (user_id);


--
-- Name: idx_orders_idempotency_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_orders_idempotency_key ON public.orders USING btree (idempotency_key);


--
-- Name: idx_orders_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_orders_user_id ON public.orders USING btree (user_id);


--
-- Name: idx_orders_vendor_tx_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_orders_vendor_tx_id ON public.orders USING btree (vendor_tx_id);


--
-- Name: idx_profiles_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_profiles_user_id ON public.profiles USING btree (user_id);


--
-- Name: idx_subscription_plans_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subscription_plans_active ON public.subscription_plans USING btree (is_active) WHERE (is_active = true);


--
-- Name: idx_subscription_plans_biller_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subscription_plans_biller_id ON public.subscription_plans USING btree (biller_id);


--
-- Name: idx_subscription_plans_biller_product_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subscription_plans_biller_product_active ON public.subscription_plans USING btree (biller_id, product_type, is_active);


--
-- Name: idx_transactions_reference; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_transactions_reference ON public.transactions USING btree (reference);


--
-- Name: idx_transactions_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_transactions_user_id ON public.transactions USING btree (user_id);


--
-- Name: idx_transactions_wallet_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_transactions_wallet_id ON public.transactions USING btree (wallet_id);


--
-- Name: idx_virtual_accounts_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_virtual_accounts_user_id ON public.virtual_accounts USING btree (user_id);


--
-- Name: idx_virtual_accounts_va_no; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_virtual_accounts_va_no ON public.virtual_accounts USING btree (virtual_account_no);


--
-- Name: idx_wallets_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wallets_user_id ON public.wallets USING btree (user_id);


--
-- Name: referrals_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX referrals_created_at_idx ON public.referrals USING btree (created_at);


--
-- Name: referrals_inviter_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX referrals_inviter_user_id_idx ON public.referrals USING btree (inviter_user_id);


--
-- Name: subscription_plans_slug_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX subscription_plans_slug_unique ON public.subscription_plans USING btree (slug);


--
-- Name: profiles trg_full_name_force_lowercase; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_full_name_force_lowercase BEFORE INSERT OR UPDATE OF full_name ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.full_name_force_lowercase();


--
-- Name: bvn_verifications bvn_verifications_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bvn_verifications
    ADD CONSTRAINT bvn_verifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;


--
-- Name: cart_items cart_items_cart_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cart_items
    ADD CONSTRAINT cart_items_cart_id_fkey FOREIGN KEY (cart_id) REFERENCES public.carts(id) ON DELETE CASCADE;


--
-- Name: cart_items cart_items_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cart_items
    ADD CONSTRAINT cart_items_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.subscription_plans(id);


--
-- Name: virtual_accounts fk_virtual_accounts_user_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.virtual_accounts
    ADD CONSTRAINT fk_virtual_accounts_user_id FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;


--
-- Name: transactions fk_wallet_user_match; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT fk_wallet_user_match FOREIGN KEY (wallet_id, user_id) REFERENCES public.wallets(id, user_id) ON DELETE CASCADE;


--
-- Name: orders orders_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.subscription_plans(id);


--
-- Name: orders orders_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id);


--
-- Name: referrals referrals_inviter_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_inviter_user_id_fkey FOREIGN KEY (inviter_user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;


--
-- Name: referrals referrals_referred_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_referred_user_id_fkey FOREIGN KEY (referred_user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;


--
-- Name: subscription_plans subscription_plans_biller_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscription_plans
    ADD CONSTRAINT subscription_plans_biller_id_fkey FOREIGN KEY (biller_id) REFERENCES public.billers(id) ON DELETE SET NULL;


--
-- Name: transactions transactions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;


--
-- Name: transactions transactions_wallet_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES public.wallets(id) ON DELETE CASCADE;


--
-- Name: wallets wallets_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallets
    ADD CONSTRAINT wallets_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;


--
-- Name: profiles Anon insert own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anon insert own profile" ON public.profiles FOR INSERT WITH CHECK (((user_id = ''::text) OR true));


--
-- Name: profiles Anon read own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anon read own profile" ON public.profiles FOR SELECT USING (((user_id = ''::text) OR true));


--
-- Name: audit_biller_snapshot; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.audit_biller_snapshot ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_plan_snapshot; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.audit_plan_snapshot ENABLE ROW LEVEL SECURITY;

--
-- Name: billers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.billers ENABLE ROW LEVEL SECURITY;

--
-- Name: billers billers_public_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY billers_public_read ON public.billers FOR SELECT USING (true);


--
-- Name: billers billers_service_role_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY billers_service_role_write ON public.billers USING ((auth.role() = 'service_role'::text));


--
-- Name: bvn_verifications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.bvn_verifications ENABLE ROW LEVEL SECURITY;

--
-- Name: cart_items; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.cart_items ENABLE ROW LEVEL SECURITY;

--
-- Name: carts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.carts ENABLE ROW LEVEL SECURITY;

--
-- Name: orders; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

--
-- Name: profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: referrals; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;

--
-- Name: subscription_plans; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.subscription_plans ENABLE ROW LEVEL SECURITY;

--
-- Name: transactions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;

--
-- Name: virtual_accounts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.virtual_accounts ENABLE ROW LEVEL SECURITY;

--
-- Name: wallets; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;

--
-- PostgreSQL database dump complete
--

-- Restore session settings changed above, so later migrations in the same
-- run are unaffected
RESET statement_timeout;
RESET lock_timeout;
RESET idle_in_transaction_session_timeout;
RESET check_function_bodies;
RESET xmloption;
RESET client_min_messages;
RESET row_security;
RESET default_tablespace;
RESET default_table_access_method;
