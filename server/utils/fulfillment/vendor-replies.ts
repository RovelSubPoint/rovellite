// History of every vendor reply for an order, kept as `replies` inside
// orders.vendor_response. The top level of that JSON stays what it always was:
// the last reply, or the success payload once the order completes.
import type { Json } from '~~/types/supabase-schema'
import type { Supabase } from './types'

/** Oldest first. The first reply (to the payment itself) is always kept; then the most recent ones. */
export const MAX_VENDOR_REPLIES = 50

export type StoredReply = Record<string, Json | undefined>

function isObject(json: Json | null | undefined): json is Record<string, Json | undefined> {
  return typeof json === 'object' && json !== null && !Array.isArray(json)
}

/** The saved replies. An order from before the history existed yields its one stored reply. */
export function readVendorReplies(vendorResponse: Json | null | undefined): StoredReply[] {
  if (!isObject(vendorResponse))
    return []
  if (Array.isArray(vendorResponse.replies))
    return vendorResponse.replies.filter(isObject)
  return typeof vendorResponse.stage === 'string' ? [vendorResponse] : []
}

export function appendVendorReply(replies: StoredReply[], reply: StoredReply): StoredReply[] {
  const all = [...replies, reply]
  return all.length <= MAX_VENDOR_REPLIES ? all : [all[0]!, ...all.slice(1 - MAX_VENDOR_REPLIES)]
}

/** The order's saved replies; [] when they can't be read, so a failed read never blocks an order. */
export async function loadVendorReplies(supabase: Supabase, orderId: string): Promise<StoredReply[]> {
  const { data, error } = await supabase.from('orders').select('vendor_response').eq('id', orderId).single()
  if (error) {
    console.error('[fulfillment] Failed to read saved vendor replies:', { orderId, error: error.message })
    return []
  }
  return readVendorReplies(data?.vendor_response)
}
