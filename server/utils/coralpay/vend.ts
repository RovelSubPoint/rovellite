// CoralPay vend flow (VAS API v1.9.3): process-payment, then payment-lookup
// requeries until the vend settles. Knows CoralPay, not orders: results come
// back as a VendResult and every exchange is reported through hooks.
import type { Json } from '~~/types/supabase-schema'
import type { VendHooks, VendResult } from '#server/utils/fulfillment/types'
import type { CoralPayBaseResponse, CoralPayProcessPaymentPayload, CoralPayTransactionData } from '#shared/types/coralpay'
import type { CoralPayStage } from './response-classifier'
import { CoralPayOutcomeUnknownError, paymentLookup, processPayment } from '#server/utils/coralpay-service'
import { classifyCoralPayResponse } from './response-classifier'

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

/** A CoralPay reply as a VendResult. Whether FAILED is refundable is not decided here. */
function toVendResult(response: CoralPayBaseResponse<CoralPayTransactionData>, paymentReference: string, stage: CoralPayStage): VendResult {
  const { classification, transactionId, token, reason } = classifyCoralPayResponse(response, paymentReference, stage)
  switch (classification) {
    case 'SUCCESS':
      return { status: 'SUCCESS', vendorTxId: transactionId ?? null, token: token ?? null, raw: response.responseData as Record<string, Json> }
    case 'FAILURE':
      return { status: 'FAILED', vendorTxId: transactionId ?? null, token: null, raw: null, reason }
    case 'PENDING':
      return { status: 'PENDING', vendorTxId: null, token: null, raw: null, reason }
    default:
      return { status: 'REVIEW_REQUIRED', vendorTxId: transactionId ?? null, token: null, raw: null, reason }
  }
}

function isSettled(result: VendResult): boolean {
  return result.status === 'SUCCESS' || result.status === 'FAILED'
}

function pending(reason: string): VendResult {
  return { status: 'PENDING', vendorTxId: null, token: null, raw: null, reason }
}

/** One lookup; `replied` is false when CoralPay never answered (transport error). */
async function lookupOnce(paymentReference: string, hooks: VendHooks, attempt?: number): Promise<{ result: VendResult, replied: boolean }> {
  try {
    const response = await paymentLookup({ paymentReference })
    await hooks.onVendorResponse({ stage: 'payment-lookup', attempt, ...pickVendorFields(response) })
    return { result: toVendResult(response, paymentReference, 'payment-lookup'), replied: true }
  }
  catch (error) {
    await hooks.onVendorResponse({ stage: 'payment-lookup', attempt, error: describeError(error) })
    console.warn(`[coralpay/vend] Lookup${attempt ? ` attempt ${attempt}` : ''} for ${paymentReference} failed transiently:`, error instanceof Error ? error.message : error)
    // No reply is never evidence that CoralPay has no record of the vend
    return { result: pending('Lookup failed transiently'), replied: false }
  }
}

/**
 * One vend transaction enquiry (payment-lookup). Never re-sends the payment.
 * No final answer (09 / 68 / 96 / 05 / network error) → PENDING; 25 / unknown / conflicting → REVIEW_REQUIRED.
 */
export async function requeryCoralPay(paymentReference: string, hooks: VendHooks, attempt?: number): Promise<VendResult> {
  return (await lookupOnce(paymentReference, hooks, attempt)).result
}

/**
 * Requeries with exponential backoff until the vend settles (SUCCESS / FAILED).
 * 25 keeps polling too: a lookup can't move money, and the vend may still
 * settle. Exhausted → the last CoralPay reply decides REVIEW_REQUIRED vs PENDING.
 */
async function pollUntilSettled(paymentReference: string, hooks: VendHooks, lastReply: VendResult | null): Promise<VendResult> {
  for (const [index, delay] of POLL_DELAYS_MS.entries()) {
    await new Promise(resolve => setTimeout(resolve, delay))
    const { result, replied } = await lookupOnce(paymentReference, hooks, index + 1)
    if (isSettled(result))
      return result
    if (replied)
      lastReply = result
  }

  return lastReply?.status === 'REVIEW_REQUIRED'
    ? { ...lastReply, reason: `Polling exhausted: ${lastReply.reason}` }
    : pending('Polling exhausted')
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
    return pollUntilSettled(payload.paymentReference, hooks, null)
  }

  await hooks.onVendorResponse({ stage: 'process-payment', ...pickVendorFields(response) })
  const result = toVendResult(response, payload.paymentReference, 'process-payment')
  return isSettled(result) ? result : pollUntilSettled(payload.paymentReference, hooks, result)
}
