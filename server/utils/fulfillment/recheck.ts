// Rechecks a customer's own pending orders when they open the app. The daily
// reconcile job is the backup (Vercel Hobby only allows daily crons).
import type { H3Event } from 'h3'
import type { ReconcileSummary } from './reconcile'
import type { Supabase, VendorAdapter } from './types'
import { runInBackground } from '#server/utils/run-in-background'
import { runExclusive } from '#server/utils/task-lock'
import { VENDOR_ADAPTERS } from './providers'
import { RECHECK_INTERVAL_MINUTES, reconcilePendingOrders } from './reconcile'

/** Its own lock: a customer's recheck must never make the daily job skip its run. */
const RECHECK_LOCK_KEY = 'lock:recheck-customer-orders'
const RECHECK_LOCK_TTL_SECONDS = 3 * 60
/** Few per visit: CoralPay rejects bursts, so the rest wait for the next visit or the daily job. */
const MAX_ORDERS_PER_RECHECK = 3

/**
 * Asks the vendor once about each of the user's pending orders not checked in
 * the last RECHECK_INTERVAL_MINUTES. One customer at a time; never throws.
 */
export async function recheckCustomerOrders(
  supabase: Supabase,
  userId: string,
  adapters: Readonly<Record<string, VendorAdapter>> = VENDOR_ADAPTERS,
): Promise<ReconcileSummary | null> {
  try {
    const summary = await runExclusive(RECHECK_LOCK_KEY, RECHECK_LOCK_TTL_SECONDS, () =>
      reconcilePendingOrders(supabase, { userId, limit: MAX_ORDERS_PER_RECHECK }, adapters))
    if ('result' in summary)
      return null
    if (summary.checked > 0)
      console.warn(JSON.stringify({ event: 'recheck_customer_orders', ...summary }))
    return summary
  }
  catch (error) {
    console.error('[fulfillment] Recheck of customer orders failed:', error instanceof Error ? error.message : error)
    return null
  }
}

/** True when an order is due a recheck, so polling one order costs nothing extra. */
export function isRecheckDue(order: { status: string, financial_status: string, updated_at: string }): boolean {
  return order.status === 'PENDING_FULFILLMENT'
    && order.financial_status === 'DEBITED'
    && Date.parse(order.updated_at) < Date.now() - RECHECK_INTERVAL_MINUTES * 60_000
}

/** Starts the recheck without delaying the response; the next request shows the result. */
export function recheckInBackground(event: H3Event, supabase: Supabase, userId: string): void {
  runInBackground(event, 'order_recheck', recheckCustomerOrders(supabase, userId))
}
