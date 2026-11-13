// Order state transitions shared by fulfillment (tasks/fulfill.ts) and
// reconciliation (fulfillment/reconcile.ts). The only place a VendResult
// becomes an order status or a refund.
import type { Json } from '~~/types/supabase-schema'
import type { Supabase, VendHooks, VendorInteraction, VendResult } from './types'

export const PENDING_RECONCILIATION_MESSAGE = 'Vendor outcome unknown; awaiting reconciliation'

/**
 * Marks a still-pending order COMPLETED with the vendor's success payload.
 * Conditional on PENDING_FULFILLMENT so a settled order is never flipped.
 */
async function markOrderCompleted(supabase: Supabase, orderId: string, result: VendResult): Promise<void> {
  const { error: updateError } = await supabase
    .from('orders')
    .update({
      status: 'COMPLETED',
      vendor_response: result.raw,
      vendor_tx_id: result.vendorTxId,
      fulfillment_token: result.token,
      updated_at: new Date().toISOString(),
    })
    .eq('id', orderId)
    .eq('status', 'PENDING_FULFILLMENT')

  if (updateError) {
    console.error('[fulfillment] Failed to update order to COMPLETED:', updateError.message)
    throw updateError
  }
}

/** Leaves the order PENDING_FULFILLMENT, flagged for reconciliation (bumps updated_at). */
export async function flagForReconciliation(supabase: Supabase, orderId: string): Promise<void> {
  const { error: flagError } = await supabase
    .from('orders')
    .update({ error_message: PENDING_RECONCILIATION_MESSAGE, updated_at: new Date().toISOString() })
    .eq('id', orderId)
  if (flagError) {
    console.error('[fulfillment] Failed to flag order for reconciliation:', { orderId, error: flagError.message })
  }
}

/**
 * Refunds the user atomically via Supabase RPC on fulfillment failure.
 * Marks order FAILED and logs a CREDIT transaction. The RPC refuses an order
 * that is no longer PENDING_FULFILLMENT, so a refund can never happen twice.
 * Never throws; returns whether the refund was applied.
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

/**
 * Persistence hooks for a vendor adapter: the request before dispatch, and
 * every vendor exchange whatever its outcome, so a PENDING or FAILED order
 * shows what the vendor last said. Best effort: failed writes are logged, never thrown.
 */
export function orderVendHooks(supabase: Supabase, orderId: string): VendHooks {
  return {
    async onRequest(request) {
      const { error } = await supabase.from('orders').update({ vendor_request: request }).eq('id', orderId)
      if (error) {
        console.error('[fulfillment] Failed to save vendor request:', { orderId, error: error.message })
      }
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
      const { error } = await supabase.from('orders').update({ vendor_response: vendorResponse }).eq('id', orderId)
      if (error) {
        console.error('[fulfillment] Failed to record vendor response:', { orderId, stage: interaction.stage, error: error.message })
      }
    },
  }
}

/**
 * Applies a settled-or-not vend result to its order:
 * SUCCESS → COMPLETED (a failed write is flagged, never refunded: value was delivered);
 * PENDING → flagged for reconciliation (NEVER auto-reversed);
 * FAILED  → refunded.
 */
export async function applyVendResult(
  supabase: Supabase,
  order: { orderId: string, userId: string, amount: number },
  result: VendResult,
): Promise<void> {
  const { orderId, userId, amount } = order

  if (result.status === 'SUCCESS') {
    try {
      await markOrderCompleted(supabase, orderId, result)
    }
    catch {
      await flagForReconciliation(supabase, orderId)
    }
    return
  }

  if (result.status === 'PENDING') {
    console.warn(`[fulfillment] Outcome unknown for order ${orderId} (${result.reason}). Left as PENDING_FULFILLMENT.`)
    await flagForReconciliation(supabase, orderId)
    return
  }

  const reason = result.reason || 'Vendor rejected the transaction'
  console.error('[fulfillment] Vendor rejected order:', { orderId, error: reason })
  await rollbackOrder(supabase, orderId, userId, amount, reason)
}
