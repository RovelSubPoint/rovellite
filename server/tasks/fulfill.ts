import type { Json } from '~~/types/supabase-schema'
import type { Supabase, VendHooks, VendorAdapter, VendorInteraction, VendResult } from '#server/utils/fulfillment/types'
import { z } from 'zod'
import { VENDOR_ADAPTERS } from '#server/utils/fulfillment/providers'

// Schema & Types
export const fulfillmentPayloadSchema = z.object({
  orderId: z.string().min(1, { error: 'orderId is required' }),
  userId: z.string().min(1, { error: 'userId is required' }),
  planId: z.string().min(1, { error: 'planId is required' }),
  targetIdentifier: z.string().min(1, { error: 'targetIdentifier is required' }),
  amount: z.number().positive({ error: 'amount must be a positive number' }),
  serviceProvider: z.string().min(1, { error: 'serviceProvider is required' }),
  planName: z.string().min(1, { error: 'planName is required' }),
})

export type FulfillmentPayload = z.infer<typeof fulfillmentPayloadSchema>

const PENDING_RECONCILIATION_MESSAGE = 'Vendor outcome unknown; awaiting reconciliation'

// Order Persistence

/** Marks an order as COMPLETED and saves the vendor's success payload. */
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

  if (updateError) {
    console.error('[fulfillment] Failed to update order to COMPLETED:', updateError.message)
    throw updateError
  }
}

/** Leaves the order PENDING_FULFILLMENT, flagged for reconciliation via /api/admin/coral-pay/payment-lookup. */
async function flagForReconciliation(supabase: Supabase, orderId: string): Promise<void> {
  const { error: flagError } = await supabase
    .from('orders')
    .update({ error_message: PENDING_RECONCILIATION_MESSAGE, updated_at: new Date().toISOString() })
    .eq('id', orderId)
  if (flagError) {
    console.error('[fulfillment] Failed to flag order for reconciliation:', { orderId, error: flagError.message })
  }
}

/**
 * Persistence hooks for the vendor adapter: the request before dispatch, and
 * every vendor exchange whatever its outcome, so a PENDING or FAILED order
 * shows what the vendor last said. Best effort: failed writes are logged, never thrown.
 */
function orderVendHooks(supabase: Supabase, orderId: string): VendHooks {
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

// Main Orchestrator

/**
 * Background fulfillment worker: hands a PENDING order to its vendor adapter
 * (CoralPay / Sochitel) and applies the result. Vendor rules live in the adapter.
 *
 * SUCCESS → order COMPLETED with the vendor payload.
 * PENDING → outcome not definitely known: left PENDING_FULFILLMENT with a
 *   reconciliation flag (NEVER auto-reversed — the vendor may still settle).
 * FAILED, or an error before dispatch → rolled back: order FAILED, wallet
 *   refunded, CREDIT transaction logged.
 */
export async function fulfillOrder(
  supabase: Supabase,
  payload: FulfillmentPayload,
  adapters: Readonly<Record<string, VendorAdapter>> = VENDOR_ADAPTERS,
): Promise<void> {
  const validatedPayload = fulfillmentPayloadSchema.parse(payload)
  const { orderId, userId, amount, serviceProvider } = validatedPayload

  // Idempotency Guard
  const { data: existingOrder } = await supabase
    .from('orders')
    .select('status')
    .eq('id', orderId)
    .single()

  if (existingOrder?.status === 'COMPLETED' || existingOrder?.status === 'FAILED') {
    console.warn(`[fulfillment] Order ${orderId} is already ${existingOrder.status}. Skipping.`)
    return
  }

  let result: VendResult
  try {
    const adapter = adapters[serviceProvider]
    if (!adapter) {
      throw new Error(`Unknown service provider: ${serviceProvider}`)
    }
    result = await adapter.vend(supabase, validatedPayload, orderVendHooks(supabase, orderId))
  }
  catch (error) {
    // Thrown before anything reached the vendor — safe to refund
    const message = error instanceof Error ? error.message : String(error)
    console.error('[fulfillment] Vendor fulfillment failed before dispatch:', { orderId, error: message })
    await rollbackOrder(supabase, orderId, userId, amount, message)
    return
  }

  if (result.status === 'SUCCESS') {
    // Value was delivered: a failed status write must never refund — leave it for reconciliation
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

// Rollback Helper

/**
 * Refunds the user atomically via Supabase RPC on fulfillment failure.
 * Marks order FAILED and logs a CREDIT transaction.
 */
async function rollbackOrder(
  supabase: Supabase,
  orderId: string,
  userId: string,
  amount: number,
  errorMessage: string,
): Promise<void> {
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
      return
    }

    const result = data as { error?: string } | null
    if (result?.error) {
      console.error('[fulfillment/rollback] Rollback returned error:', result.error)
      return
    }

    console.warn('[fulfillment/rollback] Rollback completed successfully for order:', orderId)
  }
  catch (error) {
    console.error('[fulfillment/rollback] Unexpected error during rollback:', error instanceof Error ? error.message : error)
  }
}
