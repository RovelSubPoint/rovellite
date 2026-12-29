// Cashback on delivered orders. The amount, the maximum and the "only once" rule
// live in the credit_order_cashback RPC; this file only decides when to call it.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Supabase } from './types'

interface CashbackReply {
  result: 'CREDITED' | 'NONE' | 'ALREADY_DONE' | 'NOT_DELIVERED' | 'WALLET_NOT_ACTIVE'
  amount: number
}

/**
 * Credits an order's cashback. Safe to repeat. Never throws: the order is already
 * delivered, and whatever fails here is retried by creditMissedCashback().
 * Returns the reply, or null when the call failed.
 */
export async function creditCashback(supabase: Supabase, orderId: string): Promise<CashbackReply | null> {
  try {
    // Untyped client: the RPC joins the generated types on the next `pnpm db:types`
    const { data, error } = await (supabase as SupabaseClient).rpc('credit_order_cashback', { p_order_id: orderId })
    if (error)
      throw new Error(error.message)
    return data as CashbackReply
  }
  catch (error) {
    console.error(JSON.stringify({ level: 'error', event: 'cashback.failed', orderId, error: error instanceof Error ? error.message : String(error) }))
    return null
  }
}

/** Retries delivered orders whose cashback was never worked out. Run by the daily reconcile job. */
export async function creditMissedCashback(supabase: Supabase, limit = 100): Promise<{ credited: number, errors: string[] }> {
  const { data: orders, error } = await (supabase as SupabaseClient)
    .from('orders')
    .select('id')
    .eq('status', 'COMPLETED')
    .eq('financial_status', 'DEBITED')
    .is('cashback_amount', null)
    .order('updated_at', { ascending: true })
    .limit(limit)
  if (error)
    return { credited: 0, errors: [`Could not load orders without cashback: ${error.message}`] }

  const summary = { credited: 0, errors: [] as string[] }
  for (const { id } of orders ?? []) {
    const reply = await creditCashback(supabase, id)
    if (!reply)
      summary.errors.push(`Order ${id}: cashback failed`)
    else if (reply.result === 'CREDITED')
      summary.credited++
  }
  return summary
}
