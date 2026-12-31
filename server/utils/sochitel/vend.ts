import type { Json } from '~~/types/supabase-schema'
import type { VendHooks, VendResult, VendStage } from '#server/utils/fulfillment/types'
// Sochitel purchase flow: POST /transaction once, then lookups until it settles.
// The code leaves here only encrypted; it is stripped from everything stored.
import type { SochitelPurchase, SochitelReply } from './client'
import { randomInt } from 'node:crypto'
import { describeError } from '#server/utils/error-handler'
import { isSettled, pendingResult } from '#server/utils/fulfillment/vend-result'
import { sealVoucher, voucherKey } from '#server/utils/voucher-code'
import { getTransaction, postTransaction, sochitelConfig } from './client'
import { classifySochitelReply } from './response-classifier'

// Sochitel asks for at least 30 seconds between checks
const POLL_DELAYS_MS = [30_000, 30_000, 60_000] as const

/**
 * Refusals that clear by themselves: 108 the recipient has a purchase in progress
 * (two cards in one cart share the buyer's number), 109 the operator is congested.
 * Their docs mark both "Transaction created: No", so asking again can't buy twice.
 */
const BUSY_CODES = new Set([108, 109])
const BUSY_RETRIES = 10
/** Slow replies must not stretch this past the function's time limit, or into the 10-minute recheck */
const BUSY_LIMIT_MS = 90_000

/** Posts the purchase, again only after a reply that says nothing was bought. */
async function purchase(request: SochitelPurchase): Promise<SochitelReply> {
  const giveUpAt = Date.now() + BUSY_LIMIT_MS
  const isBusy = ({ body }: SochitelReply) => BUSY_CODES.has(body.sysErr) && !body.response
  let reply = await postTransaction(request)
  for (let retry = 0; isBusy(reply) && retry < BUSY_RETRIES && Date.now() < giveUpAt; retry++) {
    // Spread out, so a cart's cards don't all ask again at the same moment
    await new Promise(resolve => setTimeout(resolve, randomInt(3_000, 7_000)))
    reply = await postTransaction(request)
  }
  return reply
}

/**
 * The order's reference at Sochitel: letters and digits only, at most 30, so the
 * 32-digit order id is written in base 36. Always the same for an order.
 */
export function sochitelReference(orderId: string): string {
  return `RS${BigInt(`0x${orderId.replaceAll('-', '')}`).toString(36).padStart(25, '0')}`
}

/** The transaction without `pin` and `instructions` (which can repeat the code or hold a redeem link). */
function withoutCode(response: unknown): Record<string, Json> | null {
  if (typeof response !== 'object' || response === null || Array.isArray(response))
    return null
  const { pin: _pin, instructions: _instructions, ...rest } = response as Record<string, Json>
  return rest
}

async function toVendResult(reply: SochitelReply, orderId: string, stage: VendStage, hooks: VendHooks, attempt?: number): Promise<VendResult> {
  const { status, code, transactionId, voucher, reason } = classifySochitelReply(reply, sochitelReference(orderId), stage)
  const responseData = withoutCode(reply.body.response)
  await hooks.onVendorResponse({ stage, attempt, responseCode: code, message: reason, responseData })
  return {
    status,
    vendorTxId: transactionId,
    token: voucher && sealVoucher(voucher, orderId),
    raw: status === 'SUCCESS' ? responseData : null,
    reason,
  }
}

/** One lookup. Never buys anything. */
export async function requerySochitel(orderId: string, hooks: VendHooks, attempt?: number): Promise<VendResult> {
  try {
    return await toVendResult(await getTransaction(sochitelReference(orderId)), orderId, 'payment-lookup', hooks, attempt)
  }
  catch (error) {
    const message = describeError(error)
    await hooks.onVendorResponse({ stage: 'payment-lookup', attempt, error: message })
    return pendingResult(message)
  }
}

/** Buys one gift card or eSIM. Throws only before anything is sent. */
export async function vendSochitel(orderId: string, item: Omit<SochitelPurchase, 'reference'>, hooks: VendHooks): Promise<VendResult> {
  // Settings first: a code we couldn't pay for or store safely must not be sent
  sochitelConfig()
  voucherKey()
  const request = { ...item, reference: sochitelReference(orderId) } as SochitelPurchase
  await hooks.onRequest(request)

  // From here a throw would refund a code that may exist, so every error means "not known yet"
  let result: VendResult
  try {
    result = await toVendResult(await purchase(request), orderId, 'process-payment', hooks)
  }
  catch (error) {
    const message = describeError(error)
    await hooks.onVendorResponse({ stage: 'process-payment', error: `Outcome unknown: ${message}` })
    result = pendingResult(message)
  }

  for (const [index, delay] of POLL_DELAYS_MS.entries()) {
    if (isSettled(result))
      return result
    await new Promise(resolve => setTimeout(resolve, delay))
    result = await requerySochitel(orderId, hooks, index + 1)
  }
  return result
}
