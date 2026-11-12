// Settles orders left PENDING_FULFILLMENT after the in-request polling ran out
// (doc: requery 09/68 "at intervals"). Requery only — a vend is never re-sent.
import type { Supabase, VendorAdapter } from './types'
import { applyVendResult, orderVendHooks } from './order-state'
import { VENDOR_ADAPTERS } from './providers'

export interface ReconcileOptions {
  /**
   * Only orders untouched for this long: comfortably beyond the in-request
   * fulfillment (process-payment + 4 lookups), so the two never race.
   */
  olderThanMinutes?: number
  limit?: number
}

export interface ReconcileSummary {
  checked: number
  completed: number
  refunded: number
  stillPending: number
  errors: string[]
}

/**
 * Requeries each dispatched PENDING_FULFILLMENT order once, oldest first, and
 * applies the result: SUCCESS → COMPLETED, FAILED (definite) → refund,
 * otherwise left pending with updated_at bumped so the next run moves on.
 * Orders never dispatched (no vendor_request, e.g. held for an amount mismatch)
 * are skipped.
 */
export async function reconcilePendingOrders(
  supabase: Supabase,
  { olderThanMinutes = 15, limit = 50 }: ReconcileOptions = {},
  adapters: Readonly<Record<string, VendorAdapter>> = VENDOR_ADAPTERS,
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { checked: 0, completed: 0, refunded: 0, stillPending: 0, errors: [] }
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000).toISOString()

  const { data: orders, error } = await supabase
    .from('orders')
    .select('id, user_id, amount, subscription_plans(service_provider)')
    .eq('status', 'PENDING_FULFILLMENT')
    .not('vendor_request', 'is', null)
    .lt('updated_at', cutoff)
    .order('updated_at', { ascending: true })
    .limit(limit)

  if (error) {
    throw new Error(`Failed to load pending orders: ${error.message}`)
  }

  for (const order of orders ?? []) {
    summary.checked++
    const provider = order.subscription_plans?.service_provider
    const adapter = provider ? adapters[provider] : undefined
    if (!adapter) {
      summary.errors.push(`Order ${order.id}: no adapter for provider ${provider ?? '(none)'}`)
      continue
    }

    try {
      const result = await adapter.requery({ orderId: order.id }, orderVendHooks(supabase, order.id))
      await applyVendResult(supabase, { orderId: order.id, userId: order.user_id, amount: Number(order.amount) }, result)
      if (result.status === 'SUCCESS')
        summary.completed++
      else if (result.status === 'FAILED')
        summary.refunded++
      else
        summary.stillPending++
    }
    catch (requeryError) {
      summary.errors.push(`Order ${order.id}: ${requeryError instanceof Error ? requeryError.message : String(requeryError)}`)
    }
  }

  return summary
}
