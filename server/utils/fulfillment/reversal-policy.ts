// The single authority on whether an order's debit may be reversed. Fulfillment,
// reconciliation and the admin refund all ask here; none of them decide from
// vendor codes themselves.
//
// CoralPay VAS API v1.9.3 (p.20) lists 00, 68, 09, 06, 25 and 96 as codes on
// which funds SHOULD NOT be reversed, and CoralPay has not yet clarified 06 /
// FAILED in writing. Until it does, no vendor outcome authorizes a refund: only
// an order that never reached the vendor may be refunded.
import type { VendStatus } from './types'

/**
 * Vendor outcomes that authorize a refund. EMPTY until CoralPay confirms in
 * writing that 06 / FAILED is final and reversible; then add 'FAILED' here
 * (and flip its test). FAILED orders under review become refundable with no migration.
 */
export const REVERSIBLE_VENDOR_OUTCOMES: readonly VendStatus[] = []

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
 * FAILED / REVIEW_REQUIRED, unless listed above → denied, REVERSAL_POLICY_UNCONFIRMED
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
        : { allowed: false, code: 'REVERSAL_POLICY_UNCONFIRMED', reason: 'CoralPay has not confirmed in writing that this outcome may be reversed (VAS API v1.9.3 p.20)' }
  }
}
