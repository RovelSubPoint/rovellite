import type { Json } from '~~/types/supabase-schema'
import type { createAdminSupabaseClient } from '#server/utils/supabase'
import type { CoralPayBaseResponse, CoralPayTransactionData } from '#shared/types/coralpay'
import { z } from 'zod'
import {
  CoralPayOutcomeUnknownError,
  interpretResponse,
  paymentLookup,
  processPayment,
} from '#server/utils/coralpay-service'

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

// Typed shape for CoralPay plan metadata
interface CoralPayPlanMetadata {
  coralpay?: { packageSlug?: string }
  packageSlug?: string
}

// Exponential Backoff Config
/** Delays in milliseconds for polling pending transactions (09/68) */
const POLL_DELAYS_MS = [10_000, 20_000, 40_000, 80_000] as const
const MAX_POLL_ATTEMPTS = POLL_DELAYS_MS.length

/**
 * The only payment-lookup code that proves the transaction failed.
 * During a lookup, 25 means "record not found (yet)" and 96 means the lookup
 * itself errored — neither proves the payment failed, so polling continues.
 */
const DEFINITE_LOOKUP_FAILURE_CODE = '06'

const PENDING_RECONCILIATION_MESSAGE = 'Vendor outcome unknown; awaiting reconciliation'

/** A definite vendor rejection — the only error that may trigger a refund. */
class VendorRejectedError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'VendorRejectedError'
  }
}

/** Reads a string field from vendor JSON without casting to `any`. */
function readString(data: Record<string, Json>, key: string): string | null {
  const value = data[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

// Shared DB Helper

/**
 * Marks an order as COMPLETED and saves vendor response data.
 * Extracted to eliminate duplication across provider handlers.
 */
async function markOrderCompleted(
  supabase: ReturnType<typeof createAdminSupabaseClient>,
  orderId: string,
  vendorResponse: Record<string, Json>,
  extras?: {
    vendor_tx_id?: string | null
    fulfillment_token?: string | null
  },
): Promise<void> {
  const { error: updateError } = await supabase
    .from('orders')
    .update({
      status: 'COMPLETED',
      vendor_response: vendorResponse,
      vendor_tx_id: extras?.vendor_tx_id ?? null,
      fulfillment_token: extras?.fulfillment_token ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', orderId)

  if (updateError) {
    console.error('[fulfillment] Failed to update order to COMPLETED:', updateError.message)
    throw updateError
  }
}

/** The parts of a CoralPay envelope worth keeping on the order. */
function pickVendorFields(response: CoralPayBaseResponse<CoralPayTransactionData>) {
  return { responseCode: response.responseCode, message: response.message, responseData: response.responseData }
}

/**
 * Records the latest vendor interaction on the order, whatever its outcome, so
 * a PENDING or FAILED order shows what CoralPay actually said (or that no
 * answer came back). Best effort: a failed write is logged, never thrown.
 */
async function recordVendorResponse(
  supabase: ReturnType<typeof createAdminSupabaseClient>,
  orderId: string,
  stage: 'process-payment' | 'payment-lookup',
  outcome: { responseCode?: string, message?: string, responseData?: unknown, error?: string },
  attempt?: number,
): Promise<void> {
  const vendorResponse = {
    stage,
    ...(attempt !== undefined ? { attempt } : {}),
    responseCode: outcome.responseCode ?? null,
    message: outcome.message ?? null,
    responseData: (outcome.responseData ?? null) as Json,
    error: outcome.error ?? null,
    recordedAt: new Date().toISOString(),
  }
  const { error } = await supabase
    .from('orders')
    .update({ vendor_response: vendorResponse })
    .eq('id', orderId)
  if (error) {
    console.error('[fulfillment] Failed to record vendor response:', { orderId, stage, error: error.message })
  }
}

/**
 * Polls CoralPay payment-lookup with exponential backoff until the payment settles.
 * - Returns the vendor data on success.
 * - Throws `VendorRejectedError` only on a definite failure (06).
 * - Returns null when polling is exhausted — the caller must leave the order
 *   PENDING_FULFILLMENT for manual reconciliation. Never auto-reverse.
 * Any other error (network, timeout, lookup system error) is transient: keep polling.
 */
async function pollUntilSettled(
  supabase: ReturnType<typeof createAdminSupabaseClient>,
  orderId: string,
): Promise<Record<string, Json> | null> {
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
    const delay = POLL_DELAYS_MS[attempt]!
    await new Promise(resolve => setTimeout(resolve, delay))

    try {
      const lookupResponse = await paymentLookup({ paymentReference: `ref_${orderId}` })
      const lookup = interpretResponse(lookupResponse)
      await recordVendorResponse(supabase, orderId, 'payment-lookup', pickVendorFields(lookupResponse), attempt + 1)

      if (lookup.action === 'COMPLETE') {
        return lookupResponse.responseData as Record<string, Json>
      }

      if (lookup.action === 'FAIL' && lookup.code === DEFINITE_LOOKUP_FAILURE_CODE) {
        throw new VendorRejectedError(
          lookup.customerMessage || lookup.message || `Transaction failed with code: ${lookup.code}`,
          lookup.code,
        )
      }
      // POLL, or a non-definite failure code → try again
    }
    catch (pollError) {
      if (pollError instanceof VendorRejectedError) {
        throw pollError
      }
      // Keep the underlying cause (e.g. "fetch failed", timeout) — the wrapper message alone hides it
      const cause = pollError instanceof Error && pollError.cause instanceof Error ? `: ${pollError.cause.message}` : ''
      const message = `${pollError instanceof Error ? pollError.message : String(pollError)}${cause}`
      await recordVendorResponse(supabase, orderId, 'payment-lookup', { error: message }, attempt + 1)
      console.warn(`[fulfillment] Poll attempt ${attempt + 1} for order ${orderId} failed transiently:`, pollError instanceof Error ? pollError.message : pollError)
    }
  }

  return null
}

// Provider Handlers
/**
 * Handles CoralPay fulfillment:
 * - Fetches plan metadata + user profile
 * - Dispatches payment, interprets ISO 8583 response
 * - Polls with exponential backoff on 09/68
 * - Returns vendorResponse on success, throws on failure, returns null on exhausted poll
 */
async function fulfillCoralPay(
  supabase: ReturnType<typeof createAdminSupabaseClient>,
  payload: FulfillmentPayload,
): Promise<Record<string, Json> | null> {
  const { orderId, userId, planId, targetIdentifier, amount } = payload

  // Fetch Plan Metadata
  const { data: plan, error: planError } = await supabase
    .from('subscription_plans')
    .select('metadata')
    .eq('id', planId)
    .single()

  if (planError || !plan) {
    throw new Error(planError?.message || 'Subscription plan metadata not found')
  }

  const metadata = (plan.metadata || {}) as CoralPayPlanMetadata
  const packageSlug = metadata?.coralpay?.packageSlug || metadata?.packageSlug
  if (!packageSlug) {
    throw new Error(`Plan ${planId} is missing coralpay.packageSlug in metadata`)
  }

  // Fetch User Profile
  const { data: profile, error: profileError } = await supabase
    .from('users')
    .select('phone_number, full_name, email')
    .eq('user_id', userId)
    .single()

  if (profileError || !profile) {
    throw new Error(`User profile not found for userId: ${userId}`)
  }

  if (!profile.phone_number || !profile.email) {
    throw new Error(`User profile for ${userId} is missing required phone or email for vendor dispatch`)
  }

  const paymentPayload = {
    paymentReference: `ref_${orderId}`,
    customerId: targetIdentifier,
    packageSlug,
    channel: 'WEB' as const,
    amount,
    customerName: profile.full_name || 'Unknown Customer',
    phoneNumber: profile.phone_number,
    email: profile.email,
  }

  // Save vendor request to order
  await supabase
    .from('orders')
    .update({ vendor_request: paymentPayload })
    .eq('id', orderId)

  // Dispatch to CoralPay
  let cpResponse: Awaited<ReturnType<typeof processPayment>>
  try {
    cpResponse = await processPayment(paymentPayload)
  }
  catch (error) {
    if (error instanceof CoralPayOutcomeUnknownError) {
      // The request may have reached CoralPay — find out instead of refunding
      console.warn(`[fulfillment] Outcome unknown for order ${orderId}; polling payment-lookup.`)
      const cause = error.cause instanceof Error ? error.cause.message : String(error.cause ?? error.message)
      await recordVendorResponse(supabase, orderId, 'process-payment', { error: `Outcome unknown: ${cause}` })
      return pollUntilSettled(supabase, orderId)
    }
    throw error
  }

  const interpretation = interpretResponse(cpResponse)
  await recordVendorResponse(supabase, orderId, 'process-payment', pickVendorFields(cpResponse))

  if (interpretation.action === 'COMPLETE') {
    return cpResponse.responseData as Record<string, Json>
  }

  if (interpretation.action === 'POLL') {
    // 09/68 pending, or an unknown code
    return pollUntilSettled(supabase, orderId)
  }

  // action === 'FAIL' (codes: 06, 25, 96 on the payment itself)
  throw new VendorRejectedError(
    interpretation.customerMessage
    || interpretation.message
    || `Vendor rejected with code: ${interpretation.code}`,
    interpretation.code,
  )
}

/**
 * Handles Sochitel fulfillment.
 * Not yet implemented — throws to prevent silent fake completions.
 */
async function fulfillSochitel(
  _supabase: ReturnType<typeof createAdminSupabaseClient>,
  _payload: FulfillmentPayload,
): Promise<Record<string, Json>> {
  // TODO: Implement Sochitel client integration
  // vendorResponse = await sochitelClient.purchase({ ... })
  throw new Error('SOCHITEL fulfillment is not yet implemented')
}

// Main Orchestrator

/**
 * Background fulfillment worker that dispatches subscription orders
 * to the appropriate third-party vendor API (CoralPay / Sochitel).
 *
 * On success → marks order COMPLETED with vendor response.
 * On pending (09/68), an unknown code, or an unknown outcome (timeout / network /
 *   HTTP error after dispatch) → polls with exponential backoff. If still unsettled,
 *   leaves order as PENDING_FULFILLMENT with a reconciliation flag (NEVER auto-reverses).
 * On a definite failure (06/25/96 on the payment, 06 on lookup) → rolls back:
 *   marks order FAILED, refunds wallet, logs CREDIT transaction.
 */
export async function fulfillOrder(
  supabase: ReturnType<typeof createAdminSupabaseClient>,
  payload: FulfillmentPayload,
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

  try {
    let vendorResponse: Record<string, Json> | null = null

    if (serviceProvider === 'CORALPAY') {
      vendorResponse = await fulfillCoralPay(supabase, validatedPayload)
    }
    else if (serviceProvider === 'SOCHITEL') {
      vendorResponse = await fulfillSochitel(supabase, validatedPayload)
    }
    else {
      throw new Error(`Unknown service provider: ${serviceProvider}`)
    }

    // null = outcome still unknown after polling → leave as PENDING_FULFILLMENT.
    // Flag it so admins can reconcile via /api/admin/coral-pay/payment-lookup.
    if (vendorResponse === null) {
      console.warn(`[fulfillment] Polling exhausted for order ${orderId}. Left as PENDING_FULFILLMENT.`)
      const { error: flagError } = await supabase
        .from('orders')
        .update({ error_message: PENDING_RECONCILIATION_MESSAGE, updated_at: new Date().toISOString() })
        .eq('id', orderId)
      if (flagError) {
        console.error('[fulfillment] Failed to flag order for reconciliation:', { orderId, error: flagError.message })
      }
      return
    }

    await markOrderCompleted(supabase, orderId, vendorResponse, {
      vendor_tx_id: readString(vendorResponse, 'transactionId'),
      fulfillment_token: readString(vendorResponse, 'token') ?? readString(vendorResponse, 'rechargeToken'),
    })
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[fulfillment] Vendor fulfillment failed:', { orderId, error: message })

    await rollbackOrder(supabase, orderId, userId, amount, message)
  }
}

// Rollback Helper

/**
 * Refunds the user atomically via Supabase RPC on fulfillment failure.
 * Marks order FAILED and logs a CREDIT transaction.
 */
async function rollbackOrder(
  supabase: ReturnType<typeof createAdminSupabaseClient>,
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
