// Admin handling of orders stuck PENDING_FULFILLMENT that reconciliation can't
// settle — typically CoralPay answering 25 ("Not found"). The doc says never
// reverse on 25, and the code alone doesn't prove the vend never landed, so a
// refund on 25 takes two explicit admin steps; every refund is gated by a final
// vendor requery.
import type { Json } from '~~/types/supabase-schema'
import type { Supabase, VendorAdapter } from './types'
import { createError } from 'h3'
import { applyVendResult, orderVendHooks, rollbackOrder } from './order-state'
import { coralPayReference, VENDOR_ADAPTERS } from './providers'

/**
 * An order must be pending at least this long before it is listed or can be
 * refunded: well beyond in-request fulfillment and a reconcile run.
 */
export const STALE_PENDING_MIN_AGE_MINUTES = 60

const ORDER_COLUMNS = 'id, user_id, amount, target_identifier, status, created_at, updated_at, error_message, vendor_request, vendor_response, subscription_plans(name, service_provider)'

/** Reads a string field from stored vendor JSON without casting to `any`. */
function field(json: Json | null, key: string): string | null {
  if (!json || typeof json !== 'object' || Array.isArray(json))
    return null
  const value = json[key]
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null
}

export interface VendorResponseSummary {
  stage: string | null
  responseCode: string | null
  message: string | null
  error: string | null
  recordedAt: string | null
}

/** What the vendor last said, from orders.vendor_response (no request payload: it holds contact details). */
function summarizeVendorResponse(json: Json | null): VendorResponseSummary | null {
  if (!json)
    return null
  return {
    stage: field(json, 'stage'),
    responseCode: field(json, 'responseCode'),
    message: field(json, 'message'),
    error: field(json, 'error'),
    recordedAt: field(json, 'recordedAt'),
  }
}

function cutoffIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString()
}

export interface StalePendingOrder {
  orderId: string
  userId: string
  amount: number
  targetIdentifier: string
  planName: string | null
  serviceProvider: string | null
  /** The reference the order is vended and looked up under (null for an unknown provider) */
  paymentReference: string | null
  createdAt: string
  updatedAt: string
  errorMessage: string | null
  /** false → never sent to the vendor (e.g. held for an amount mismatch): refund needs no requery */
  dispatched: boolean
  lastVendorResponse: VendorResponseSummary | null
}

/** Orders still PENDING_FULFILLMENT and older than `olderThanMinutes`, oldest first. */
export async function listStalePendingOrders(
  supabase: Supabase,
  { olderThanMinutes = STALE_PENDING_MIN_AGE_MINUTES, limit = 50 }: { olderThanMinutes?: number, limit?: number } = {},
): Promise<StalePendingOrder[]> {
  const { data, error } = await supabase
    .from('orders')
    .select(ORDER_COLUMNS)
    .eq('status', 'PENDING_FULFILLMENT')
    .lt('created_at', cutoffIso(Math.max(olderThanMinutes, STALE_PENDING_MIN_AGE_MINUTES)))
    .order('created_at', { ascending: true })
    .limit(limit)

  if (error) {
    throw createError({ statusCode: 500, message: `Failed to load stale pending orders: ${error.message}` })
  }

  return (data ?? []).map(order => ({
    orderId: order.id,
    userId: order.user_id,
    amount: Number(order.amount),
    targetIdentifier: order.target_identifier,
    planName: order.subscription_plans?.name ?? null,
    serviceProvider: order.subscription_plans?.service_provider ?? null,
    paymentReference: order.subscription_plans?.service_provider === 'CORALPAY' ? coralPayReference(order.id) : null,
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    errorMessage: order.error_message,
    dispatched: order.vendor_request !== null,
    lastVendorResponse: summarizeVendorResponse(order.vendor_response),
  }))
}

export type RefundBasis = 'NOT_DISPATCHED' | 'VENDOR_FAILED' | 'NO_VENDOR_RECORD_CONFIRMED'

export type AdminRefundResult
  = | { outcome: 'REFUNDED', orderId: string, amount: number, basis: RefundBasis }
    | { outcome: 'COMPLETED', orderId: string }
    | { outcome: 'NOT_REFUNDED', orderId: string, reason: string }
    | {
      outcome: 'NEEDS_CONFIRMATION'
      orderId: string
      /** Shown to the admin before they confirm a refund on 25 */
      evidence: { previousVendorResponse: VendorResponseSummary | null, requery: string }
    }

/**
 * Refunds a stale pending order on an admin's decision:
 * - never dispatched                         → refund (nothing reached the vendor)
 * - dispatched → final requery, then:
 *     SUCCESS                                → order COMPLETED, NOT refunded (value was delivered)
 *     FAILED (06 / FAILED)                   → refund
 *     25 ("Not found")                       → NEEDS_CONFIRMATION with the evidence; refunded only
 *                                              when the admin repeats with confirmNoVendorRecord
 *                                              (the requery is redone, and must still say 25)
 *     still pending, or requery failed       → NOT refunded (it may still settle)
 * 404 unknown order; 409 not pending or younger than STALE_PENDING_MIN_AGE_MINUTES.
 */
export async function adminRefundOrder(
  supabase: Supabase,
  orderId: string,
  { adminUid, reason, confirmNoVendorRecord = false }: { adminUid: string, reason: string, confirmNoVendorRecord?: boolean },
  adapters: Readonly<Record<string, VendorAdapter>> = VENDOR_ADAPTERS,
): Promise<AdminRefundResult> {
  const { data: order, error } = await supabase
    .from('orders')
    .select(ORDER_COLUMNS)
    .eq('id', orderId)
    .maybeSingle()

  if (error) {
    throw createError({ statusCode: 500, message: `Failed to load order: ${error.message}` })
  }
  if (!order) {
    throw createError({ statusCode: 404, message: 'Order not found' })
  }
  if (order.status !== 'PENDING_FULFILLMENT') {
    throw createError({ statusCode: 409, message: `Order is already ${order.status}; nothing to refund` })
  }
  if (order.created_at > cutoffIso(STALE_PENDING_MIN_AGE_MINUTES)) {
    throw createError({ statusCode: 409, message: `Order is younger than ${STALE_PENDING_MIN_AGE_MINUTES} minutes; let fulfillment and reconciliation finish first` })
  }

  const amount = Number(order.amount)
  const refund = async (basis: RefundBasis): Promise<AdminRefundResult> => {
    const refunded = await rollbackOrder(supabase, order.id, order.user_id, amount, `Admin refund by ${adminUid} [${basis}]: ${reason}`)
    if (!refunded) {
      throw createError({ statusCode: 500, message: 'Refund failed; the order was left unchanged. Check the server logs.' })
    }
    return { outcome: 'REFUNDED', orderId: order.id, amount, basis }
  }

  if (order.vendor_request === null) {
    return refund('NOT_DISPATCHED')
  }

  const provider = order.subscription_plans?.service_provider
  const adapter = provider ? adapters[provider] : undefined
  if (!adapter) {
    return { outcome: 'NOT_REFUNDED', orderId: order.id, reason: `No vendor adapter for provider ${provider ?? '(none)'}` }
  }

  let result
  try {
    result = await adapter.requery({ orderId: order.id }, orderVendHooks(supabase, order.id))
  }
  catch (requeryError) {
    return { outcome: 'NOT_REFUNDED', orderId: order.id, reason: `Could not confirm with the vendor: ${requeryError instanceof Error ? requeryError.message : String(requeryError)}` }
  }

  if (result.status === 'SUCCESS') {
    await applyVendResult(supabase, { orderId: order.id, userId: order.user_id, amount }, result)
    return { outcome: 'COMPLETED', orderId: order.id }
  }
  if (result.status === 'FAILED') {
    return refund('VENDOR_FAILED')
  }
  if (result.noVendorRecord) {
    if (confirmNoVendorRecord)
      return refund('NO_VENDOR_RECORD_CONFIRMED')
    return {
      outcome: 'NEEDS_CONFIRMATION',
      orderId: order.id,
      evidence: {
        previousVendorResponse: summarizeVendorResponse(order.vendor_response),
        requery: result.reason ?? 'Vendor has no record of this transaction',
      },
    }
  }
  return { outcome: 'NOT_REFUNDED', orderId: order.id, reason: `Vendor outcome still pending (${result.reason ?? 'unsettled'}); it may still settle` }
}
