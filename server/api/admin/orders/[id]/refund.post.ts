import { defineEventHandler, getValidatedRouterParams, readValidatedBody } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { adminRefundOrder } from '#server/utils/fulfillment/admin-refund'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const paramsSchema = z.object({ id: z.uuid({ error: 'Invalid order id' }) })
const bodySchema = z.object({
  reason: z.string().trim().min(5, { error: 'A reason of at least 5 characters is required' }).max(300),
})

const DENIED_MESSAGES = {
  VENDOR_CONFIRMED_DELIVERY: 'The vendor confirms this order was delivered; it was marked COMPLETED and not refunded.',
  REFUND_NOT_SAFE: 'Not refunded: the vendor outcome is not settled; it may still be delivered.',
  REVERSAL_POLICY_UNCONFIRMED: 'Not refunded: CoralPay has not confirmed in writing that this outcome may be reversed. The order is held for review.',
} as const

/**
 * Admin API Endpoint: request a refund for an order needing review (see
 * `fulfillment/admin-refund.ts`). `fulfillment/reversal-policy.ts` decides; under
 * the current policy an order never sent to the vendor, or that the vendor reports failed (06), is refunded. Every
 * denial is a 409 with a stable code (VENDOR_CONFIRMED_DELIVERY, REFUND_NOT_SAFE,
 * REVERSAL_POLICY_UNCONFIRMED) and the vendor evidence. There is no override.
 * Automatically guarded by `server/middleware/admin-guard.ts` (requires admin role).
 */
export default defineEventHandler(async (event) => {
  const adminUid = event.context.user?.uid ?? 'unknown-admin'
  let orderId: string | undefined

  try {
    ;({ id: orderId } = await getValidatedRouterParams(event, paramsSchema.parse))
    const { reason } = await readValidatedBody(event, bodySchema.parse)

    console.warn(JSON.stringify({ event: 'admin.order_refund.request', adminUid, orderId }))
    const result = await adminRefundOrder(createAdminSupabaseClient(), orderId, { adminUid, reason })
    console.warn(JSON.stringify({ event: 'admin.order_refund.result', adminUid, orderId, outcome: result.outcome, ...(result.outcome === 'REFUNDED' ? { basis: result.basis } : { code: result.code }) }))

    if (result.outcome === 'REFUNDED') {
      return apiResponse.success(result, `Order refunded (₦${result.amount}).`)
    }
    event.node.res.statusCode = 409
    return { ...apiResponse.error(DENIED_MESSAGES[result.code], 409, result.code), data: result }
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
