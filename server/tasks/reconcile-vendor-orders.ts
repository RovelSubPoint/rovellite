import { creditMissedCashback } from '#server/utils/fulfillment/cashback'
import { reconcilePendingOrders } from '#server/utils/fulfillment/reconcile'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { runExclusive } from '#server/utils/task-lock'

/** Stops a scheduled run and a manual admin run from overlapping. */
const RECONCILE_LOCK_KEY = 'lock:reconcile-vendor-orders'
const RECONCILE_LOCK_TTL_SECONDS = 10 * 60

/**
 * Background Task: requeries vendor orders left PENDING_FULFILLMENT and settles
 * them (complete, or refund on a definite failure). Never re-sends a vend.
 * Then credits any cashback that failed when its order was delivered.
 * Scheduled in nuxt.config.ts; an admin can run it via POST /api/admin/reconcile-orders.
 */
export default defineTask({
  meta: {
    name: 'reconcile-vendor-orders',
    description: 'Requery and settle vendor orders left PENDING_FULFILLMENT',
  },
  async run() {
    return runExclusive(RECONCILE_LOCK_KEY, RECONCILE_LOCK_TTL_SECONDS, async () => {
      const supabase = createAdminSupabaseClient()
      const orders = await reconcilePendingOrders(supabase)
      const cashback = await creditMissedCashback(supabase)
      const summary = { ...orders, cashbackCredited: cashback.credited, errors: [...orders.errors, ...cashback.errors] }
      console.warn(JSON.stringify({ event: 'reconcile_vendor_orders', ...summary, errors: summary.errors.length }))
      return { result: summary.errors.length === 0 ? 'success' : 'partial_success', ...summary }
    })
  },
})
