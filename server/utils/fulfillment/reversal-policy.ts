// The single authority on whether an order's debit may be reversed. Fulfillment,
// reconciliation and the admin refund all ask here; none of them decide from
// vendor codes themselves.
//
// CoralPay support confirmed in writing (Dec 2026) that 06 is a failed transaction
// and should be refunded. That replaces VAS API v1.9.3 p.20 for 06 only: 00, 09,
// 68, 25 and 96 are still never refunded (a 96 has been seen to become 00 seconds
// later; for 25 CoralPay wants the payment reference before any refund).
//
// Sochitel: FAILED means their docs say no transaction was created, or that it
// ended in a final failure. Codes their docs leave open are REVIEW_REQUIRED
// (sochitel/response-classifier.ts).
import type { VendStatus } from './types'

/** Vendor outcomes that authorize a refund. Never add one the vendor has not confirmed in writing. */
export const REVERSIBLE_VENDOR_OUTCOMES: readonly VendStatus[] = ['FAILED']

export type RefundBasis = 'NOT_DISPATCHED' | 'VENDOR_FAILED'

export type ReversalDeniedCode = 'VENDOR_CONFIRMED_DELIVERY' | 'REFUND_NOT_SAFE' | 'REVERSAL_POLICY_UNCONFIRMED'

export type ReversalDecision
  = | { allowed: true, basis: RefundBasis }
    | { allowed: false, code: ReversalDeniedCode, reason: string }

export type ReversalInput
  = | { dispatched: false }
    | { dispatched: true, outcome: VendStatus }

/**
 * not dispatched (nothing reached the vendor)   → allowed, NOT_DISPATCHED
 * SUCCESS                                       → denied, VENDOR_CONFIRMED_DELIVERY
 * PENDING (may still settle)                    → denied, REFUND_NOT_SAFE
 * FAILED (06)                                   → allowed, VENDOR_FAILED
 * REVIEW_REQUIRED (25 / unknown / conflicting)  → denied, REVERSAL_POLICY_UNCONFIRMED
 * There is no override.
 */
export function decideReversal(
  input: ReversalInput,
  reversibleOutcomes: readonly VendStatus[] = REVERSIBLE_VENDOR_OUTCOMES,
): ReversalDecision {
  if (!input.dispatched)
    return { allowed: true, basis: 'NOT_DISPATCHED' }

  switch (input.outcome) {
    case 'SUCCESS':
      return { allowed: false, code: 'VENDOR_CONFIRMED_DELIVERY', reason: 'The vendor confirmed delivery; the value was received' }
    case 'PENDING':
      return { allowed: false, code: 'REFUND_NOT_SAFE', reason: 'The vendor outcome is still pending; it may still settle' }
    default:
      return reversibleOutcomes.includes(input.outcome)
        ? { allowed: true, basis: 'VENDOR_FAILED' }
        : { allowed: false, code: 'REVERSAL_POLICY_UNCONFIRMED', reason: 'The vendor has not confirmed in writing that this outcome may be reversed' }
  }
}
