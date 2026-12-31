// Admin review of orders reconciliation can't settle: stale PENDING_FULFILLMENT
// orders and orders held for review (financial_status REVIEW_REQUIRED, e.g.
// CoralPay 25). Every refund decision is reversal-policy.ts's: an order that never
// reached the vendor, or that the vendor reports failed (06), is refunded.
import type { Json } from '~~/types/supabase-schema'
import type { RefundBasis, ReversalDeniedCode } from './reversal-policy'
import type { Supabase, VendorAdapter } from './types'
import { createError } from 'h3'
import { applyVendResult, closeUnsentOrder, orderVendHooks, rollbackOrder } from './order-state'
import { VENDOR_ADAPTERS, vendorReference } from './providers'
import { decideReversal } from './reversal-policy'
import { readVendorReplies } from './vendor-replies'

/**
 * A pending order must be at least this old before it is listed or can be
 * refunded: well beyond in-request fulfillment and a reconcile run.
 */
export const STALE_PENDING_MIN_AGE_MINUTES = 60

/** CoralPay: a transaction with no final status after 24 hours should be sent to them. */
export const ESCALATE_AFTER_MINUTES = 24 * 60

const ORDER_COLUMNS = 'id, user_id, amount, target_identifier, status, financial_status, created_at, updated_at, error_message, vendor_request, vendor_response, subscription_plans(name, service_provider)'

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

/**
 * Why an admin should send this order's paymentReference to the vendor:
 * NO_VENDOR_RECORD (CoralPay 25, Sochitel error 18; they check it before any refund) or PENDING_OVER_24H.
 */
export type EscalationReason = 'NO_VENDOR_RECORD' | 'PENDING_OVER_24H'

function escalationReason(order: { status: string, created_at: string, vendor_request: Json | null }, replies: VendorResponseSummary[]): EscalationReason | null {
  if (order.status !== 'PENDING_FULFILLMENT' || order.vendor_request === null)
    return null
  // A later timeout doesn't change what CoralPay last answered
  const lastCode = replies.findLast(reply => reply.responseCode !== null)?.responseCode
  if (lastCode === '25' || lastCode === 'E18') // CoralPay, Sochitel
    return 'NO_VENDOR_RECORD'
  return Date.parse(order.created_at) < Date.parse(cutoffIso(ESCALATE_AFTER_MINUTES)) ? 'PENDING_OVER_24H' : null
}

function cutoffIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString()
}

export interface ReviewOrder {
  orderId: string
  userId: string
  amount: number
  targetIdentifier: string
  planName: string | null
  serviceProvider: string | null
  /** The reference the order is vended and looked up under (null for an unknown provider) */
  paymentReference: string | null
  status: string
  financialStatus: string
  createdAt: string
  updatedAt: string
  errorMessage: string | null
  /** false → never sent to the vendor (e.g. held for an amount mismatch): refundable without a requery */
  dispatched: boolean
  lastVendorResponse: VendorResponseSummary | null
  /** Every saved vendor answer, oldest first */
  vendorReplies: VendorResponseSummary[]
  /** Set when paymentReference should be sent to the vendor */
  escalate: EscalationReason | null
}

/**
 * Orders needing an admin, oldest first: PENDING_FULFILLMENT older than
 * `olderThanMinutes` (min STALE_PENDING_MIN_AGE_MINUTES), plus every order held
 * for review (financial_status REVIEW_REQUIRED, including FAILED ones).
 */
export async function listReviewOrders(
  supabase: Supabase,
  { olderThanMinutes = STALE_PENDING_MIN_AGE_MINUTES, limit = 50 }: { olderThanMinutes?: number, limit?: number } = {},
): Promise<ReviewOrder[]> {
  const [stale, review] = await Promise.all([
    supabase
      .from('orders')
      .select(ORDER_COLUMNS)
      .eq('status', 'PENDING_FULFILLMENT')
      .lt('created_at', cutoffIso(Math.max(olderThanMinutes, STALE_PENDING_MIN_AGE_MINUTES)))
      .order('created_at', { ascending: true })
      .limit(limit),
    supabase
      .from('orders')
      .select(ORDER_COLUMNS)
      .eq('financial_status', 'REVIEW_REQUIRED')
      .order('created_at', { ascending: true })
      .limit(limit),
  ])

  const error = stale.error ?? review.error
  if (error) {
    throw createError({ statusCode: 500, message: `Failed to load orders for review: ${error.message}` })
  }

  const byId = new Map([...(stale.data ?? []), ...(review.data ?? [])].map(order => [order.id, order]))
  return [...byId.values()]
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(0, limit)
    .map((order) => {
      const vendorReplies = readVendorReplies(order.vendor_response).flatMap(reply => summarizeVendorResponse(reply as Json) ?? [])
      return {
        orderId: order.id,
        userId: order.user_id,
        amount: Number(order.amount),
        targetIdentifier: order.target_identifier,
        planName: order.subscription_plans?.name ?? null,
        serviceProvider: order.subscription_plans?.service_provider ?? null,
        paymentReference: vendorReference(order.subscription_plans?.service_provider, order.id),
        status: order.status,
        financialStatus: order.financial_status,
        createdAt: order.created_at,
        updatedAt: order.updated_at,
        errorMessage: order.error_message,
        dispatched: order.vendor_request !== null,
        lastVendorResponse: summarizeVendorResponse(order.vendor_response),
        vendorReplies,
        escalate: escalationReason(order, vendorReplies),
      }
    })
}

export interface RefundEvidence {
  previousVendorResponse: VendorResponseSummary | null
  /** The final requery's result, when one was made */
  requery: { status: string, reason: string | null } | null
}

export type AdminRefundResult
  = | { outcome: 'REFUNDED', orderId: string, amount: number, basis: RefundBasis }
    | {
      outcome: 'NOT_REFUNDED'
      orderId: string
      code: ReversalDeniedCode
      reason: string
      status: string
      financialStatus: string
      evidence: RefundEvidence
    }

/**
 * Refunds an order on an admin's request, if reversal-policy allows it:
 * - already REFUNDED / COMPLETED, or pending < 60 min → 409
 * - never dispatched                → refund (NOT_DISPATCHED)
 * - FAILED, held for review         → policy decides from the stored outcome (no requery)
 * - dispatched, PENDING_FULFILLMENT → one final requery (never a vend), recorded
 *                                     on the order, then the policy decides
 * 06 → refund (VENDOR_FAILED). Denied: SUCCESS → VENDOR_CONFIRMED_DELIVERY
 * (order COMPLETED), PENDING / requery failure → REFUND_NOT_SAFE,
 * 25 / unknown → REVERSAL_POLICY_UNCONFIRMED. No override.
 */
export async function adminRefundOrder(
  supabase: Supabase,
  orderId: string,
  { adminUid, reason }: { adminUid: string, reason: string },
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
  if (order.financial_status === 'REFUNDED') {
    throw createError({ statusCode: 409, message: 'Order has already been refunded' })
  }
  if (order.status === 'COMPLETED') {
    throw createError({ statusCode: 409, message: 'Order is already COMPLETED; nothing to refund' })
  }
  const heldFailure = order.status === 'FAILED' && order.financial_status === 'REVIEW_REQUIRED'
  if (order.status !== 'PENDING_FULFILLMENT' && !heldFailure) {
    throw createError({ statusCode: 409, message: `Order is ${order.status}; nothing to refund` })
  }
  if (order.status === 'PENDING_FULFILLMENT' && order.created_at > cutoffIso(STALE_PENDING_MIN_AGE_MINUTES)) {
    throw createError({ statusCode: 409, message: `Order is younger than ${STALE_PENDING_MIN_AGE_MINUTES} minutes; let fulfillment and reconciliation finish first` })
  }

  const amount = Number(order.amount)
  const previousVendorResponse = summarizeVendorResponse(order.vendor_response)
  const refund = async (basis: RefundBasis): Promise<AdminRefundResult> => {
    const refunded = await rollbackOrder(supabase, order.id, order.user_id, amount, `Admin refund by ${adminUid} [${basis}]: ${reason}`)
    if (!refunded) {
      throw createError({ statusCode: 500, message: 'Refund failed and no money moved; the order can be refunded again. Check the server logs.' })
    }
    return { outcome: 'REFUNDED', orderId: order.id, amount, basis }
  }
  const denied = (code: ReversalDeniedCode, why: string, state: { status: string, financialStatus: string }, requery: RefundEvidence['requery']): AdminRefundResult =>
    ({ outcome: 'NOT_REFUNDED', orderId: order.id, code, reason: why, ...state, evidence: { previousVendorResponse, requery } })

  if (order.vendor_request === null) {
    const decision = decideReversal({ dispatched: false })
    if (decision.allowed) {
      if (!heldFailure && !await closeUnsentOrder(supabase, order.id))
        throw createError({ statusCode: 409, message: 'The order was sent or settled just now; load it again' })
      return refund(decision.basis)
    }
  }

  if (heldFailure) {
    const decision = decideReversal({ dispatched: true, outcome: 'FAILED' })
    return decision.allowed
      ? refund(decision.basis)
      : denied(decision.code, decision.reason, { status: order.status, financialStatus: order.financial_status }, null)
  }

  const provider = order.subscription_plans?.service_provider
  const adapter = provider ? adapters[provider] : undefined
  if (!adapter) {
    return denied('REFUND_NOT_SAFE', `No vendor adapter for provider ${provider ?? '(none)'}`, { status: order.status, financialStatus: order.financial_status }, null)
  }

  let result
  try {
    result = await adapter.requery({ orderId: order.id }, orderVendHooks(supabase, order.id))
  }
  catch (requeryError) {
    const why = `Could not confirm with the vendor: ${requeryError instanceof Error ? requeryError.message : String(requeryError)}`
    return denied('REFUND_NOT_SAFE', why, { status: order.status, financialStatus: order.financial_status }, null)
  }

  const requery = { status: result.status, reason: result.reason ?? null }
  const decision = decideReversal({ dispatched: true, outcome: result.status })
  if (decision.allowed)
    return refund(decision.basis)

  // Record what the vendor said (COMPLETED / held for review / reconciliation flag); never a refund here
  await applyVendResult(supabase, { orderId: order.id, userId: order.user_id, amount }, result)
  const state = result.status === 'SUCCESS'
    ? { status: 'COMPLETED', financialStatus: 'DEBITED' }
    : result.status === 'FAILED'
      ? { status: 'FAILED', financialStatus: 'REVIEW_REQUIRED' }
      : { status: 'PENDING_FULFILLMENT', financialStatus: result.status === 'REVIEW_REQUIRED' ? 'REVIEW_REQUIRED' : order.financial_status }
  return denied(decision.code, decision.reason, state, requery)
}
