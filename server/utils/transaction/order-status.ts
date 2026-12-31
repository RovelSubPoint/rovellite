import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database, Json } from '../../../types/supabase-schema'

interface TransactionLike {
  type: string
  status: string
  metadata: Json | null
}

const STATUS_BY_ORDER = {
  PENDING_FULFILLMENT: 'pending',
  COMPLETED: 'success',
  FAILED: 'failed',
} as const

const KEYS_PER_QUERY = 50 // the keys travel in the URL

function orderKey({ type, metadata }: TransactionLike): string | null {
  if (type !== 'debit' || !metadata || typeof metadata !== 'object' || Array.isArray(metadata))
    return null
  return typeof metadata.idempotency_key === 'string' ? metadata.idempotency_key : null
}

/** A refund's metadata holds the admin's note (who, vendor codes): not for the customer. */
function withoutInternalNote(metadata: Json | null): Json | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
    return metadata
  const { error_message: _note, ...rest } = metadata
  return rest
}

/**
 * Shows a purchase with its order's id (to open the receipt) and status. The stored status only says the
 * wallet was debited, so a purchase still waiting for the vendor would read "success".
 * Display only: the ledger row keeps its own status. Throws when orders cannot be
 * read, rather than let a caller show an undelivered purchase as successful.
 */
export async function withOrderStatus<T extends TransactionLike>(supabase: SupabaseClient<Database>, transactions: T[]): Promise<(T & { order_id: string | null })[]> {
  const keys = transactions.map(orderKey).filter(key => key !== null)
  const chunks = Array.from({ length: Math.ceil(keys.length / KEYS_PER_QUERY) }, (_, i) => keys.slice(i * KEYS_PER_QUERY, (i + 1) * KEYS_PER_QUERY))

  const results = await Promise.all(chunks.map(chunk =>
    supabase.from('orders').select('id, idempotency_key, status').in('idempotency_key', chunk),
  ))

  const orders = new Map<string, { id: string, status: string }>()
  for (const { data, error } of results) {
    if (error)
      throw new Error(`Failed to read order statuses: ${error.message}`)
    for (const order of data)
      orders.set(order.idempotency_key, { id: order.id, status: STATUS_BY_ORDER[order.status] })
  }

  return transactions.map((transaction) => {
    const order = orders.get(orderKey(transaction) ?? '')
    return { ...transaction, metadata: withoutInternalNote(transaction.metadata), status: order?.status ?? transaction.status, order_id: order?.id ?? null }
  })
}
