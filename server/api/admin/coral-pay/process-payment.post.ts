import { defineEventHandler, readValidatedBody } from 'h3'
import { processPayment } from '#server/utils/coralpay-service'
import { handleUtilityError } from '#server/utils/error-handler'
import { coralPayProcessPaymentPayloadSchema } from '#shared/validations/coralpay.schema'

/**
 * Admin API Endpoint: Dispatch a CoralPay payment directly, for manual reconciliation.
 * Automatically guarded by `server/middleware/admin-guard.ts` (requires admin role).
 *
 * ⚠️ This does NOT debit any wallet or create an order — the merchant's CoralPay
 * balance pays. Customer purchases must go through POST /api/checkout.
 * See docs/security-lockdown-plan.md (#1).
 */
export default defineEventHandler(async (event) => {
  const adminUid = event.context.user?.uid
  let paymentReference: string | undefined

  try {
    const payload = await readValidatedBody(event, coralPayProcessPaymentPayloadSchema.parse)
    paymentReference = payload.paymentReference

    // Audit trail: who dispatched what. No customer PII (phone, email, name) is logged.
    console.warn(JSON.stringify({
      event: 'admin.coralpay.process_payment.request',
      adminUid,
      paymentReference,
      packageSlug: payload.packageSlug,
      amount: payload.amount,
    }))

    const response = await processPayment(payload)

    console.warn(JSON.stringify({
      event: 'admin.coralpay.process_payment.result',
      adminUid,
      paymentReference,
      responseCode: response.responseCode,
      error: response.error,
    }))

    return response
  }
  catch (error) {
    console.warn(JSON.stringify({
      event: 'admin.coralpay.process_payment.error',
      adminUid,
      paymentReference,
      message: error instanceof Error ? error.message : String(error),
    }))
    return handleUtilityError(error, 'Failed to process payment via CoralPay')
  }
})
