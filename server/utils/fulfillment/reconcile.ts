// Settles orders left PENDING_FULFILLMENT after the in-request polling ran out
// (doc: requery 09/68 "at intervals"). Requery only — a vend is never re-sent.
import type { Supabase, VendorAdapter } from './types'
import { describeError } from '#server/utils/error-handler'
import { applyVendResult, closeUnsentOrder, orderVendHooks, rollbackOrder } from './order-state'
import { VENDOR_ADAPTERS } from './providers'
import { decideReversal } from './reversal-policy'

/**
 * CoralPay advises requerying every 10 minutes. Also longer than the in-request
 * fulfillment (process-payment + 4 lookups), so the two never race.
 */
export const RECHECK_INTERVAL_MINUTES = 10

export interface ReconcileOptions {
  /** Only orders untouched for this long */
  olderThanMinutes?: number
  /** Only this customer's orders */
  userId?: string
  limit?: number
}

export interface ReconcileSummary {
  checked: number
  completed: number
  /** Vendor reported failure (06), or the order was never sent: customer refunded */
  refunded: number
  /** Vendor reported failure but the refund did not go through: held for an admin */
  failedForReview: number
  /** Unresolved (25 / unknown / conflicting): held for review, no longer requeried */
  review: number
  stillPending: number
  errors: string[]
}

/**
 * Requeries each dispatched PENDING_FULFILLMENT order once, oldest first, and
 * applies the result through applyVendResult (refunds only if reversal-policy
 * allows): SUCCESS → COMPLETED; FAILED → refunded; REVIEW_REQUIRED → held for
 * review; PENDING → checked again next time. Each order is claimed first by
 * bumping updated_at, so overlapping runs never ask about the same order. Orders charged but
 * never sent are refunded first (refundUnsentOrders). Skipped: orders held for an amount
 * mismatch or for review (financial_status REVIEW_REQUIRED) — those are an admin decision.
 */
export async function reconcilePendingOrders(
  supabase: Supabase,
  { olderThanMinutes = RECHECK_INTERVAL_MINUTES, limit = 50, userId }: ReconcileOptions = {},
  adapters: Readonly<Record<string, VendorAdapter>> = VENDOR_ADAPTERS,
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { checked: 0, completed: 0, refunded: 0, failedForReview: 0, review: 0, stillPending: 0, errors: [] }
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000).toISOString()

  let query = supabase
    .from('orders')
    .select('id, user_id, amount, subscription_plans(service_provider)')
    .eq('status', 'PENDING_FULFILLMENT')
    .eq('financial_status', 'DEBITED')
    .not('vendor_request', 'is', null)
    .lt('updated_at', cutoff)
  if (userId)
    query = query.eq('user_id', userId)
  const { data: orders, error } = await query
    .order('updated_at', { ascending: true })
    .limit(limit)

  if (error) {
    throw new Error(`Failed to load pending orders: ${error.message}`)
  }

  for (const order of orders ?? []) {
    const { data: claimed, error: claimError } = await supabase
      .from('orders')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', order.id)
      .eq('status', 'PENDING_FULFILLMENT')
      .lt('updated_at', cutoff)
      .select('id')
    if (claimError) {
      summary.errors.push(`Order ${order.id}: could not claim: ${claimError.message}`)
      continue
    }
    if (!claimed?.length)
      continue // another run is checking it, or it just settled

    summary.checked++
    const provider = order.subscription_plans?.service_provider
    const adapter = provider ? adapters[provider] : undefined
    if (!adapter) {
      summary.errors.push(`Order ${order.id}: no adapter for provider ${provider ?? '(none)'}`)
      continue
    }

    try {
      const result = await adapter.requery({ orderId: order.id }, orderVendHooks(supabase, order.id))
      const applied = await applyVendResult(supabase, { orderId: order.id, userId: order.user_id, amount: Number(order.amount) }, result)
      if (applied === 'COMPLETED')
        summary.completed++
      else if (applied === 'REFUNDED')
        summary.refunded++
      else if (applied === 'REVIEW')
        summary[result.status === 'FAILED' ? 'failedForReview' : 'review']++
      else
        summary.stillPending++
    }
    catch (requeryError) {
      summary.errors.push(`Order ${order.id}: ${requeryError instanceof Error ? requeryError.message : String(requeryError)}`)
    }
  }

  await refundUnsentOrders(supabase, { cutoff, limit, userId }, summary)
  return summary
}

/**
 * Refunds orders whose server stopped between the debit and the vendor request. Not sent
 * late: the customer may have bought elsewhere by now. An order held for an amount mismatch
 * has an error_message, so it is left for an admin.
 */
async function refundUnsentOrders(supabase: Supabase, { cutoff, limit, userId }: { cutoff: string, limit: number, userId?: string }, summary: ReconcileSummary): Promise<void> {
  const decision = decideReversal({ dispatched: false })
  if (!decision.allowed)
    return

  let query = supabase
    .from('orders')
    .select('id, user_id, amount')
    .eq('status', 'PENDING_FULFILLMENT')
    .eq('financial_status', 'DEBITED')
    .is('vendor_request', null)
    .is('error_message', null)
    .lt('updated_at', cutoff)
  if (userId)
    query = query.eq('user_id', userId)
  const { data: orders, error } = await query
    .order('updated_at', { ascending: true })
    .limit(limit)
  if (error) {
    summary.errors.push(`Failed to load unsent orders: ${error.message}`)
    return
  }

  for (const order of orders ?? []) {
    try {
      if (!await closeUnsentOrder(supabase, order.id))
        continue // it was just sent, or another run closed it
      summary.checked++
      const refunded = await rollbackOrder(supabase, order.id, order.user_id, Number(order.amount), `[${decision.basis}] Never sent to the vendor`)
      summary[refunded ? 'refunded' : 'failedForReview']++
    }
    catch (closeError) {
      summary.errors.push(describeError(closeError))
    }
  }
}
