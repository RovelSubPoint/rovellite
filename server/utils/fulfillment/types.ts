// Contract between the fulfillment orchestrator (business: orders, refunds) and
// vendor adapters (CoralPay, Sochitel). Adapters never touch orders or wallets;
// the orchestrator never sees vendor codes or payloads beyond what is stored.
import type { Json } from '~~/types/supabase-schema'
import type { createAdminSupabaseClient } from '#server/utils/supabase'

export type Supabase = ReturnType<typeof createAdminSupabaseClient>

/**
 * What the vendor said:
 * SUCCESS         delivered
 * FAILED          the vendor definitively reported failure (CoralPay 06)
 * PENDING         no final answer yet (CoralPay 09 / 68 / 96 / 05, transport error): requery
 * REVIEW_REQUIRED unresolved (CoralPay 25 / unknown / conflicting): manual review
 * Whether any of these permits a refund is decided by reversal-policy.ts only.
 */
export type VendStatus = 'SUCCESS' | 'PENDING' | 'FAILED' | 'REVIEW_REQUIRED'

/** Which vendor call an answer belongs to: the purchase itself, or a later status check */
export type VendStage = 'process-payment' | 'payment-lookup'

export interface VendResult {
  status: VendStatus
  vendorTxId: string | null
  token: string | null
  /** Vendor payload stored as orders.vendor_response on success */
  raw: Record<string, Json> | null
  /** Why the vend failed, is pending or needs review */
  reason?: string
}

/** One vendor exchange (reply or transport error), stored as orders.vendor_response */
export interface VendorInteraction {
  stage: VendStage
  attempt?: number
  responseCode?: string
  message?: string
  responseData?: unknown
  error?: string
}

/** Persistence callbacks supplied by the orchestrator. */
export interface VendHooks {
  /**
   * Saves the exact request about to be sent (orders.vendor_request) and claims the
   * order for it. Throws when it can't: the adapter must then send nothing.
   */
  onRequest: (request: Record<string, Json>) => Promise<void>
  /** Best effort, never throws */
  onVendorResponse: (interaction: VendorInteraction) => Promise<void>
}

export interface VendOrder {
  orderId: string
  userId: string
  planId: string
  targetIdentifier: string
  amount: number
}

/**
 * A vendor integration. Throws only before anything is sent (bad plan data,
 * missing credentials) — the orchestrator refunds those. Once a request may
 * have reached the vendor it must return a VendResult instead.
 */
export interface VendorAdapter {
  vend: (supabase: Supabase, order: VendOrder, hooks: VendHooks) => Promise<VendResult>
  /** One status enquiry for an already-dispatched order. Never re-sends the vend. */
  requery: (order: Pick<VendOrder, 'orderId'>, hooks: VendHooks) => Promise<VendResult>
}
