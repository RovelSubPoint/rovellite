// Classifies a CoralPay vend (process-payment) or vend enquiry (payment-lookup)
// reply, per VAS API v1.9.3. Says what the reply means — never whether money
// may be reversed: that is fulfillment/reversal-policy.ts alone.
import type { CoralPayBaseResponse, CoralPayTransactionData } from '#shared/types/coralpay'

/**
 * SUCCESS                 00 + CONFIRMED (error: false, our reference)
 * FAILURE_REVIEW_REQUIRED 06 + FAILED: the vendor says the vend failed
 * PENDING                 09 / 68: requery at intervals (doc)
 * REVIEW_REQUIRED         25, 96, an unknown code, or indicators that disagree
 */
export type CoralPayClassification = 'SUCCESS' | 'FAILURE_REVIEW_REQUIRED' | 'PENDING' | 'REVIEW_REQUIRED'

export interface ClassifiedResponse {
  classification: CoralPayClassification
  /** The vend code: `responseData.statusCode`, else the envelope `responseCode` */
  code: string
  reason: string
  transactionId?: string
  token?: string
}

const PENDING_CODES = new Set(['09', '68'])
const PENDING_VEND_STATUSES = new Set(['PENDING', 'AWAITING_SERVICE_PROVIDER'])
const NOT_FOUND_CODE = '25'

/** The vended token for billers that return one (`tokenData.stdToken.value`, e.g. Discos). */
export function extractVendToken(data: CoralPayTransactionData | null | undefined): string | undefined {
  const value = data?.tokenData?.stdToken?.value
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Reads `error`, `paymentReference`, the vend code and `vendStatus` together;
 * `paid` and `narration` are never used. Only a reply where every indicator
 * agrees is SUCCESS, FAILURE_REVIEW_REQUIRED or PENDING — anything else
 * (including 00 without vendStatus, which the doc makes mandatory) is REVIEW_REQUIRED.
 */
export function classifyCoralPayResponse(
  response: CoralPayBaseResponse<CoralPayTransactionData>,
  expectedPaymentReference?: string,
): ClassifiedResponse {
  const data = response.responseData
  const code = data?.statusCode || response.responseCode || ''
  const vendStatus = typeof data?.vendStatus === 'string' ? data.vendStatus.toUpperCase() : ''
  const base = { code, transactionId: data?.transactionId, token: extractVendToken(data) }
  const message = data?.customerMessage || response.message || ''

  // The doc requires the echoed reference to equal ours; a different one is not our vend
  if (expectedPaymentReference && data?.paymentReference && data.paymentReference !== expectedPaymentReference) {
    return { ...base, classification: 'REVIEW_REQUIRED', reason: `Payment reference mismatch: expected ${expectedPaymentReference}, got ${data.paymentReference}` }
  }

  if (response.error === false && code === '00' && vendStatus === 'CONFIRMED') {
    return { ...base, classification: 'SUCCESS', reason: message || 'Vend confirmed' }
  }

  if (code === '06' && vendStatus === 'FAILED') {
    return { ...base, classification: 'FAILURE_REVIEW_REQUIRED', reason: message || 'Vendor reported the vend failed (06)' }
  }

  if (PENDING_CODES.has(code) && (vendStatus === '' || PENDING_VEND_STATUSES.has(vendStatus))) {
    return { ...base, classification: 'PENDING', reason: message || `Vend in progress (${code})` }
  }

  const reason = code === NOT_FOUND_CODE
    ? 'CoralPay has no record of this transaction (25)'
    : `Unresolved vendor response: code ${code || '(none)'}, vendStatus ${vendStatus || '(none)'}, error ${String(response.error)}`
  return { ...base, classification: 'REVIEW_REQUIRED', reason }
}
