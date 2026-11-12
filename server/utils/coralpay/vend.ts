// CoralPay vend flow (VAS API v1.9.3): process-payment, then payment-lookup
// requeries until the vend settles. Knows CoralPay, not orders: results come
// back as a VendResult and every exchange is reported through hooks.
import type { Json } from '~~/types/supabase-schema'
import type { VendHooks, VendResult } from '#server/utils/fulfillment/types'
import type { CoralPayBaseResponse, CoralPayProcessPaymentPayload, CoralPayTransactionData } from '#shared/types/coralpay'
import {
  CoralPayOutcomeUnknownError,
  interpretResponse,
  paymentLookup,
  processPayment,
} from '#server/utils/coralpay-service'

/** Delays in milliseconds between payment-lookup requeries (doc: requery 09/68 at intervals) */
const POLL_DELAYS_MS = [10_000, 20_000, 40_000, 80_000] as const

export type CoralPayVendRequest = Omit<CoralPayProcessPaymentPayload, 'channel'>

/** The parts of a CoralPay envelope worth keeping on the order. */
function pickVendorFields(response: CoralPayBaseResponse<CoralPayTransactionData>) {
  return { responseCode: response.responseCode, message: response.message, responseData: response.responseData }
}

/** The error message plus its cause (e.g. "fetch failed", timeout) — the wrapper alone hides it. */
function describeError(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
  return `${error instanceof Error ? error.message : String(error)}${cause}`
}

/** COMPLETE → SUCCESS, FAIL → FAILED, POLL → null (not settled yet). */
function settle(
  response: CoralPayBaseResponse<CoralPayTransactionData>,
  paymentReference: string,
): VendResult | null {
  const outcome = interpretResponse(response, paymentReference)
  if (outcome.action === 'COMPLETE') {
    return {
      status: 'SUCCESS',
      vendorTxId: outcome.transactionId ?? null,
      token: outcome.token ?? null,
      raw: response.responseData as Record<string, Json>,
    }
  }
  if (outcome.action === 'FAIL') {
    return {
      status: 'FAILED',
      vendorTxId: outcome.transactionId ?? null,
      token: null,
      raw: null,
      reason: outcome.customerMessage || outcome.message || `Vendor rejected with code: ${outcome.code}`,
    }
  }
  return null
}

/**
 * Requeries payment-lookup with exponential backoff until the vend settles.
 * Network errors and unsettled codes keep polling; exhausted → PENDING
 * (never a refund: the vendor may still settle).
 */
async function pollUntilSettled(paymentReference: string, hooks: VendHooks): Promise<VendResult> {
  for (const [index, delay] of POLL_DELAYS_MS.entries()) {
    const attempt = index + 1
    await new Promise(resolve => setTimeout(resolve, delay))

    try {
      const response = await paymentLookup({ paymentReference })
      await hooks.onVendorResponse({ stage: 'payment-lookup', attempt, ...pickVendorFields(response) })
      const result = settle(response, paymentReference)
      if (result)
        return result
    }
    catch (error) {
      await hooks.onVendorResponse({ stage: 'payment-lookup', attempt, error: describeError(error) })
      console.warn(`[coralpay/vend] Lookup attempt ${attempt} for ${paymentReference} failed transiently:`, error instanceof Error ? error.message : error)
    }
  }

  return { status: 'PENDING', vendorTxId: null, token: null, raw: null, reason: 'Polling exhausted' }
}

/**
 * Vends value with CoralPay and returns the settled outcome.
 * Throws only before dispatch (invalid payload, missing credentials).
 */
export async function vendCoralPay(request: CoralPayVendRequest, hooks: VendHooks): Promise<VendResult> {
  const payload = { ...request, channel: 'WEB' as const }
  await hooks.onRequest(payload)

  let response: CoralPayBaseResponse<CoralPayTransactionData>
  try {
    response = await processPayment(payload)
  }
  catch (error) {
    if (!(error instanceof CoralPayOutcomeUnknownError))
      throw error
    // The request may have reached CoralPay — find out instead of refunding
    console.warn(`[coralpay/vend] Outcome unknown for ${payload.paymentReference}; polling payment-lookup.`)
    const cause = error.cause instanceof Error ? error.cause.message : String(error.cause ?? error.message)
    await hooks.onVendorResponse({ stage: 'process-payment', error: `Outcome unknown: ${cause}` })
    return pollUntilSettled(payload.paymentReference, hooks)
  }

  await hooks.onVendorResponse({ stage: 'process-payment', ...pickVendorFields(response) })
  return settle(response, payload.paymentReference) ?? pollUntilSettled(payload.paymentReference, hooks)
}
