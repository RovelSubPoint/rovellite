import { defineEventHandler, getQuery } from 'h3'
import { paymentLookup } from '#server/utils/coralpay-service'
import { handleUtilityError } from '#server/utils/error-handler'

/**
 * Admin API Endpoint: Look up a CoralPay transaction by reference or transaction id,
 * for reconciling orders left PENDING_FULFILLMENT.
 * Automatically guarded by `server/middleware/admin-guard.ts` (requires admin role).
 *
 * Customers poll GET /api/orders/:id instead (ownership-checked).
 * See docs/security-lockdown-plan.md (#1b).
 */
export default defineEventHandler(async (event) => {
  const adminUid = event.context.user?.uid

  try {
    const query = getQuery(event)
    const paymentReference = query.paymentReference ? String(query.paymentReference) : undefined
    const transactionId = query.transactionId ? String(query.transactionId) : undefined

    // Audit trail: who looked up which vendor transaction
    console.warn(JSON.stringify({
      event: 'admin.coralpay.payment_lookup',
      adminUid,
      paymentReference,
      transactionId,
    }))

    // Delegate to service layer (handles auth + Zod validation)
    return await paymentLookup({ paymentReference, transactionId })
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to look up payment status')
  }
})
