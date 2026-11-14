import { defineEventHandler, getValidatedRouterParams, readValidatedBody } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { adminRefundOrder } from '#server/utils/fulfillment/admin-refund'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const paramsSchema = z.object({ id: z.uuid({ error: 'Invalid order id' }) })
const bodySchema = z.object({
  reason: z.string().trim().min(5, { error: 'A reason of at least 5 characters is required' }).max(300),
  // Second step for a vendor "Not found" (25): only set after reviewing the evidence the first call returned
  confirmNoVendorRecord: z.boolean().optional(),
})

/**
 * Admin API Endpoint: refund a stale PENDING_FULFILLMENT order after a final
 * vendor requery (see `fulfillment/admin-refund.ts` for the rules). Refunds when
 * nothing was dispatched or the vendor definitely failed. A vendor "Not found"
 * (25) first returns 409 NEEDS_CONFIRMATION with the evidence; repeating with
 * `confirmNoVendorRecord: true` refunds. A confirmed delivery completes the order.
 * Automatically guarded by `server/middleware/admin-guard.ts` (requires admin role).
 */
export default defineEventHandler(async (event) => {
  const adminUid = event.context.user?.uid ?? 'unknown-admin'
  let orderId: string | undefined

  try {
    ;({ id: orderId } = await getValidatedRouterParams(event, paramsSchema.parse))
    const { reason, confirmNoVendorRecord } = await readValidatedBody(event, bodySchema.parse)

    console.warn(JSON.stringify({ event: 'admin.order_refund.request', adminUid, orderId }))
    const result = await adminRefundOrder(createAdminSupabaseClient(), orderId, { adminUid, reason, confirmNoVendorRecord })
    console.warn(JSON.stringify({ event: 'admin.order_refund.result', adminUid, ...result }))

    if (result.outcome === 'REFUNDED') {
      return apiResponse.success(result, `Order refunded (₦${result.amount}).`)
    }
    if (result.outcome === 'COMPLETED') {
      event.node.res.statusCode = 409
      return apiResponse.error('The vendor confirms this order was delivered; it was marked COMPLETED and not refunded.', 409, 'VENDOR_CONFIRMED_DELIVERY')
    }
    if (result.outcome === 'NEEDS_CONFIRMATION') {
      event.node.res.statusCode = 409
      return {
        ...apiResponse.error('CoralPay reports no record of this transaction (25). Review the evidence; repeat with "confirmNoVendorRecord": true to refund.', 409, 'NEEDS_CONFIRMATION'),
        data: result,
      }
    }
    event.node.res.statusCode = 409
    return apiResponse.error(`Not refunded: ${result.reason}`, 409, 'REFUND_NOT_SAFE')
  }
  catch (error) {
    console.warn(JSON.stringify({
      event: 'admin.order_refund.error',
      adminUid,
      orderId,
      message: error instanceof Error ? error.message : String(error),
    }))
    return handleUtilityError(error, 'Failed to refund order')
  }
})
