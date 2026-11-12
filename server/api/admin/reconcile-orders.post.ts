import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'

/**
 * Admin API Endpoint: requery and settle vendor orders left PENDING_FULFILLMENT
 * (runs the reconcile-vendor-orders task now). Requery only — never re-sends a vend.
 * Automatically guarded by `server/middleware/admin-guard.ts` (requires admin role).
 */
export default defineEventHandler(async (event) => {
  const adminUid = event.context.user?.uid

  try {
    console.warn(JSON.stringify({ event: 'admin.reconcile_orders.request', adminUid }))

    const { result } = await runTask('reconcile-vendor-orders')

    console.warn(JSON.stringify({ event: 'admin.reconcile_orders.result', adminUid, result }))
    return apiResponse.success(result, 'Pending vendor orders reconciled.')
  }
  catch (error) {
    console.warn(JSON.stringify({
      event: 'admin.reconcile_orders.error',
      adminUid,
      message: error instanceof Error ? error.message : String(error),
    }))
    return handleUtilityError(error, 'Failed to reconcile pending vendor orders')
  }
})
