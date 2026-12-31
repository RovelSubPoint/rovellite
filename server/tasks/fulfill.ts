import type { Supabase, VendorAdapter, VendResult } from '#server/utils/fulfillment/types'
import { z } from 'zod'
import { applyVendResult, OrderNotClaimableError, orderVendHooks, rollbackOrder } from '#server/utils/fulfillment/order-state'
import { VENDOR_ADAPTERS } from '#server/utils/fulfillment/providers'
import { decideReversal } from '#server/utils/fulfillment/reversal-policy'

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

// Main Orchestrator

/**
 * Background fulfillment worker: hands a PENDING order to its vendor adapter
 * (CoralPay / Sochitel) and applies the result. Vendor rules live in the adapter;
 * order transitions in `fulfillment/order-state.ts`.
 *
 * SUCCESS → order COMPLETED with the vendor payload.
 * PENDING → outcome not definitely known: left PENDING_FULFILLMENT with a
 *   reconciliation flag (NEVER auto-reversed — the vendor may still settle).
 * FAILED / REVIEW_REQUIRED → held for review; refunded only if reversal-policy allows.
 * An error before dispatch → refunded (NOT_DISPATCHED): order FAILED + REFUNDED,
 *   CREDIT transaction logged.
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
    // Another run owns this order: its outcome is that run's to apply
    if (error instanceof OrderNotClaimableError) {
      console.warn(`[fulfillment] ${error.message}. Skipping.`)
      return
    }
    // Thrown before anything reached the vendor — the policy allows a refund
    const message = error instanceof Error ? error.message : String(error)
    console.error('[fulfillment] Vendor fulfillment failed before dispatch:', { orderId, error: message })
    const decision = decideReversal({ dispatched: false })
    if (decision.allowed)
      await rollbackOrder(supabase, orderId, userId, amount, `[${decision.basis}] ${message}`)
    return
  }

  await applyVendResult(supabase, { orderId, userId, amount }, result)
}
