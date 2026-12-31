// Small VendResult helpers shared by every vendor's vend flow.
import type { VendResult } from './types'

/** True once the vendor gave a final answer: stop polling. */
export function isSettled(result: VendResult): boolean {
  return result.status === 'SUCCESS' || result.status === 'FAILED'
}

/** The outcome isn't known yet; never a reason to refund. */
export function pendingResult(reason: string): VendResult {
  return { status: 'PENDING', vendorTxId: null, token: null, raw: null, reason }
}
