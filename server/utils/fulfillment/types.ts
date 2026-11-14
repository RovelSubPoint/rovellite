// Contract between the fulfillment orchestrator (business: orders, refunds) and
// vendor adapters (CoralPay, Sochitel). Adapters never touch orders or wallets;
// the orchestrator never sees vendor codes or payloads beyond what is stored.
import type { Json } from '~~/types/supabase-schema'
import type { createAdminSupabaseClient } from '#server/utils/supabase'

export type Supabase = ReturnType<typeof createAdminSupabaseClient>

/** What the vendor definitely said. Only FAILED may be refunded. */
export type VendStatus = 'SUCCESS' | 'PENDING' | 'FAILED'

export interface VendResult {
  status: VendStatus
  vendorTxId: string | null
  token: string | null
  /** Vendor payload stored as orders.vendor_response on success */
  raw: Record<string, Json> | null
  /** Why the vend failed or is still pending */
  reason?: string
  /**
   * PENDING only: the vendor reported it has no record of the transaction
   * (CoralPay 25). Never refunded automatically — only an admin refund acts on it.
   */
  noVendorRecord?: boolean
}

/** One vendor exchange (reply or transport error), stored as orders.vendor_response */
export interface VendorInteraction {
  stage: 'process-payment' | 'payment-lookup'
  attempt?: number
  responseCode?: string
  message?: string
  responseData?: unknown
  error?: string
}

/** Persistence callbacks supplied by the orchestrator; best effort, never throw. */
export interface VendHooks {
  /** The exact request about to be sent (orders.vendor_request) */
  onRequest: (request: Record<string, Json>) => Promise<void>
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
