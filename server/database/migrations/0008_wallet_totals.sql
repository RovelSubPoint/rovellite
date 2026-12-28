-- Lifetime totals for the dashboard, read from the ledger. A refund undoes a purchase:
-- it lowers total_spent and is not counted as money credited.
CREATE FUNCTION public.get_wallet_totals(p_user_id text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path = public
    AS $$
  SELECT jsonb_build_object(
    'total_credited', COALESCE(SUM(amount) FILTER (WHERE type = 'credit' AND NOT starts_with(reference, 'refund_')), 0),
    'total_spent', COALESCE(SUM(amount) FILTER (WHERE type = 'debit'), 0)
                 - COALESCE(SUM(amount) FILTER (WHERE type = 'credit' AND starts_with(reference, 'refund_')), 0)
  )
  FROM transactions
  WHERE user_id = p_user_id AND status = 'success';
$$;
