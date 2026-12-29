// Classifies a CoralPay vend (process-payment) or vend enquiry (payment-lookup)
// reply, per VAS API v1.9.3. Says what the reply means — never whether money
// may be reversed: that is fulfillment/reversal-policy.ts alone.
import type { CoralPayBaseResponse, CoralPayTransactionData } from '#shared/types/coralpay'

/**
 * SUCCESS         00 + CONFIRMED (error: false, our reference)
 * FAILURE         06 + FAILED, or a payment refused outright (06, no vendStatus)
 * PENDING         09 / 68, 96 (system malfunction) and 05 (request not accepted):
 *                 none says how the vend ended, so ask again
 * REVIEW_REQUIRED 25, an unknown code, or indicators that disagree
 */
export type CoralPayClassification = 'SUCCESS' | 'FAILURE' | 'PENDING' | 'REVIEW_REQUIRED'

/** Which call the reply answers: a bare 06 only means "vend refused" on process-payment. */
export type CoralPayStage = 'process-payment' | 'payment-lookup'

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
/** 96 system malfunction; 05 a rejected request (seen on parallel calls with valid credentials) */
const NO_ANSWER_CODES = new Set(['96', '05'])
const NOT_FOUND_CODE = '25'

/** The vended token for billers that return one (`tokenData.stdToken.value`, e.g. Discos). */
export function extractVendToken(data: CoralPayTransactionData | null | undefined): string | undefined {
  const value = data?.tokenData?.stdToken?.value
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Reads `error`, `paymentReference`, the vend code and `vendStatus` together;
 * `paid` and `narration` are never used. Only a reply where every indicator
 * agrees is SUCCESS or FAILURE; anything unclear is never a refund
 * (including 00 without vendStatus, which the doc makes mandatory) is REVIEW_REQUIRED.
 */
export function classifyCoralPayResponse(
  response: CoralPayBaseResponse<CoralPayTransactionData>,
  expectedPaymentReference?: string,
  stage: CoralPayStage = 'payment-lookup',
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

  // CoralPay refuses a payment (e.g. "Invalid Package Amount!") with 06 and no vend data
  const refusedOutright = stage === 'process-payment' && response.error === true && vendStatus === ''
  if (code === '06' && (vendStatus === 'FAILED' || refusedOutright)) {
    return { ...base, classification: 'FAILURE', reason: message || 'Vendor reported the vend failed (06)' }
  }

  if (PENDING_CODES.has(code) && (vendStatus === '' || PENDING_VEND_STATUSES.has(vendStatus))) {
    return { ...base, classification: 'PENDING', reason: message || `Vend in progress (${code})` }
  }

  if (NO_ANSWER_CODES.has(code) && vendStatus !== 'CONFIRMED') {
    return { ...base, classification: 'PENDING', reason: `No final answer from CoralPay (${code}): ${message}` }
  }

  const reason = code === NOT_FOUND_CODE
    ? 'CoralPay has no record of this transaction (25)'
    : `Unresolved vendor response: code ${code || '(none)'}, vendStatus ${vendStatus || '(none)'}, error ${String(response.error)}`
  return { ...base, classification: 'REVIEW_REQUIRED', reason }
}
