// Order state transitions shared by fulfillment (tasks/fulfill.ts),
// reconciliation (fulfillment/reconcile.ts) and the admin refund. The only place
// a VendResult becomes an order status; whether it may become a refund is
// decided by reversal-policy.ts.
import type { Json } from '~~/types/supabase-schema'
import type { Supabase, VendHooks, VendorInteraction, VendResult } from './types'
import { creditCashback } from './cashback'
import { decideReversal } from './reversal-policy'
import { appendVendorReply, loadVendorReplies } from './vendor-replies'

export const PENDING_RECONCILIATION_MESSAGE = 'Vendor outcome unknown; awaiting reconciliation'

/**
 * Marks a still-pending order COMPLETED with the vendor's success payload.
 * Conditional on PENDING_FULFILLMENT so a settled order is never flipped.
 */
async function markOrderCompleted(supabase: Supabase, orderId: string, result: VendResult): Promise<void> {
  const replies = await loadVendorReplies(supabase, orderId)
  const { data: completed, error: updateError } = await supabase
    .from('orders')
    .update({
      status: 'COMPLETED',
      // Delivered, so no longer held for review (pending orders are never REFUNDED)
      financial_status: 'DEBITED',
      vendor_response: replies.length > 0 ? { ...result.raw, replies } : result.raw,
      vendor_tx_id: result.vendorTxId,
      fulfillment_token: result.token,
      updated_at: new Date().toISOString(),
    })
    .eq('id', orderId)
    .eq('status', 'PENDING_FULFILLMENT')
    .select('id')

  if (updateError) {
    console.error('[fulfillment] Failed to update order to COMPLETED:', updateError.message)
    throw updateError
  }
  // Another check completed it first (fine), or it was refunded and the vendor delivered after all
  if (!completed?.length)
    console.error(JSON.stringify({ level: 'error', event: 'fulfillment.delivered_after_settled', orderId }))
}

/** Leaves the order PENDING_FULFILLMENT, flagged for reconciliation (bumps updated_at). */
export async function flagForReconciliation(supabase: Supabase, orderId: string): Promise<void> {
  const { error: flagError } = await supabase
    .from('orders')
    .update({ error_message: PENDING_RECONCILIATION_MESSAGE, updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('status', 'PENDING_FULFILLMENT')
  if (flagError) {
    console.error('[fulfillment] Failed to flag order for reconciliation:', { orderId, error: flagError.message })
  }
}

/**
 * Holds a dispatched order for manual review without moving money: a vendor
 * failure (FAILED → status FAILED) or an unresolved outcome (REVIEW_REQUIRED →
 * stays PENDING_FULFILLMENT, skipped by reconciliation). financial_status
 * REVIEW_REQUIRED either way; the vendor evidence stays in vendor_response.
 * Conditional on PENDING_FULFILLMENT so a settled order is never flipped.
 */
async function markForReview(supabase: Supabase, orderId: string, result: VendResult, reason: string): Promise<void> {
  const { error } = await supabase
    .from('orders')
    .update({
      ...(result.status === 'FAILED' ? { status: 'FAILED' as const } : {}),
      financial_status: 'REVIEW_REQUIRED',
      error_message: reason,
      updated_at: new Date().toISOString(),
    })
    .eq('id', orderId)
    .eq('status', 'PENDING_FULFILLMENT')
  if (error) {
    console.error('[fulfillment] Failed to mark order for review:', { orderId, error: error.message })
  }
}

/**
 * Closes a pending order that was never sent to the vendor, so it can be refunded. In one
 * step: once this returns true, onRequest can no longer claim the order and send it.
 * Until the refund goes through it is held for an admin (FAILED + REVIEW_REQUIRED).
 */
export async function closeUnsentOrder(supabase: Supabase, orderId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('orders')
    .update({ status: 'FAILED', financial_status: 'REVIEW_REQUIRED', error_message: 'Never sent to the vendor; refund pending', updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('status', 'PENDING_FULFILLMENT')
    .is('vendor_request', null)
    .select('id')
  if (error)
    throw new Error(`Could not close unsent order ${orderId}: ${error.message}`)
  return (data?.length ?? 0) > 0
}

/**
 * Refunds the user atomically via the reverse_subscription_debit RPC: order
 * FAILED + REFUNDED and a CREDIT transaction (refund_<orderId>, UNIQUE). The RPC
 * locks the order, refuses one already refunded or settled, and requires
 * `amount` to equal the order amount, so a refund can never happen twice.
 * Call only after decideReversal() allowed it. Never throws; returns whether it applied.
 */
export async function rollbackOrder(
  supabase: Supabase,
  orderId: string,
  userId: string,
  amount: number,
  errorMessage: string,
): Promise<boolean> {
  try {
    const { data, error: rpcError } = await supabase.rpc(
      'reverse_subscription_debit',
      {
        p_order_id: orderId,
        p_user_id: userId,
        p_amount: amount,
        p_error_message: errorMessage,
      },
    )

    if (rpcError) {
      console.error('[fulfillment/rollback] Rollback RPC failed:', rpcError.message)
      return false
    }

    const result = data as { error?: string } | null
    if (result?.error) {
      console.error('[fulfillment/rollback] Rollback returned error:', result.error)
      return false
    }

    console.warn('[fulfillment/rollback] Rollback completed successfully for order:', orderId)
    return true
  }
  catch (error) {
    console.error('[fulfillment/rollback] Unexpected error during rollback:', error instanceof Error ? error.message : error)
    return false
  }
}

/** The order was already sent to the vendor, or is settled: send nothing, and never refund on this. */
export class OrderNotClaimableError extends Error {
  override name = 'OrderNotClaimableError'
}

/**
 * Persistence hooks for a vendor adapter: the request before dispatch, and
 * every vendor exchange whatever its outcome: the latest at the top level of
 * vendor_response, all of them in its `replies`.
 *
 * onRequest is the claim that makes a purchase go out once: it succeeds only for a pending
 * order with no vendor_request yet. It throws otherwise, because an order sent without that
 * record looks "never sent" and could be refunded after delivery. Failed reply writes are only logged.
 */
export function orderVendHooks(supabase: Supabase, orderId: string): VendHooks {
  return {
    async onRequest(request) {
      const { data: claimed, error } = await supabase
        .from('orders')
        .update({ vendor_request: request })
        .eq('id', orderId)
        .eq('status', 'PENDING_FULFILLMENT')
        .is('vendor_request', null)
        .select('id')
      if (error)
        throw new Error(`Could not save the vendor request: ${error.message}`)
      if (!claimed?.length)
        throw new OrderNotClaimableError(`Order ${orderId} was already sent or settled`)
    },
    async onVendorResponse(interaction: VendorInteraction) {
      const vendorResponse = {
        stage: interaction.stage,
        ...(interaction.attempt !== undefined ? { attempt: interaction.attempt } : {}),
        responseCode: interaction.responseCode ?? null,
        message: interaction.message ?? null,
        responseData: (interaction.responseData ?? null) as Json,
        error: interaction.error ?? null,
        recordedAt: new Date().toISOString(),
      }
      const replies = appendVendorReply(await loadVendorReplies(supabase, orderId), vendorResponse)
      // Only while pending: a late reply must not overwrite a completed order's token
      const { error } = await supabase
        .from('orders')
        .update({ vendor_response: { ...vendorResponse, replies } })
        .eq('id', orderId)
        .eq('status', 'PENDING_FULFILLMENT')
      if (error) {
        console.error('[fulfillment] Failed to record vendor response:', { orderId, stage: interaction.stage, error: error.message })
      }
    },
  }
}

/** What applyVendResult did with the order. REVIEW: held for an admin, no money moved. */
export type AppliedOutcome = 'COMPLETED' | 'PENDING' | 'REFUNDED' | 'REVIEW'

/**
 * Applies a vend result to its order:
 * SUCCESS → COMPLETED, then cashback (a failed write is flagged, never refunded: value was delivered);
 * PENDING → flagged for reconciliation (NEVER reversed);
 * FAILED / REVIEW_REQUIRED → refunded only if reversal-policy allows it (06 does);
 *   otherwise, or if the refund itself fails, held for review
 *   (FAILED / PENDING_FULFILLMENT + REVIEW_REQUIRED).
 */
export async function applyVendResult(
  supabase: Supabase,
  order: { orderId: string, userId: string, amount: number },
  result: VendResult,
): Promise<AppliedOutcome> {
  const { orderId, userId, amount } = order

  if (result.status === 'SUCCESS') {
    try {
      await markOrderCompleted(supabase, orderId, result)
    }
    catch {
      await flagForReconciliation(supabase, orderId)
      return 'PENDING'
    }
    await creditCashback(supabase, orderId)
    return 'COMPLETED'
  }

  if (result.status === 'PENDING') {
    console.warn(`[fulfillment] Outcome unknown for order ${orderId} (${result.reason}). Left as PENDING_FULFILLMENT.`)
    await flagForReconciliation(supabase, orderId)
    return 'PENDING'
  }

  const reason = result.reason || (result.status === 'FAILED' ? 'Vendor rejected the transaction' : 'Vendor outcome unresolved')
  const decision = decideReversal({ dispatched: true, outcome: result.status })
  if (decision.allowed) {
    console.error('[fulfillment] Vendor rejected order; refunding:', { orderId, basis: decision.basis, error: reason })
    if (await rollbackOrder(supabase, orderId, userId, amount, `[${decision.basis}] ${reason}`))
      return 'REFUNDED'
    // Left pending, a later lookup could answer 25 and hide the failure: keep it for the admin refund
    await markForReview(supabase, orderId, result, `Review required (REFUND_FAILED): ${reason}`)
    return 'REVIEW'
  }

  console.warn('[fulfillment] Order held for review; no refund:', { orderId, vendStatus: result.status, policy: decision.code, reason })
  await markForReview(supabase, orderId, result, `Review required (${decision.code}): ${reason}`)
  return 'REVIEW'
}
