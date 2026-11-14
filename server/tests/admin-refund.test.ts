// Admin handling of stale PENDING_FULFILLMENT orders
// (server/utils/fulfillment/admin-refund.ts) against a fake requery adapter.
// Run: pnpm test
import type { VendorAdapter, VendResult } from '#server/utils/fulfillment/types'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

// ── Supabase fake: orders with the filters the service uses ────────────────
interface Order {
  id: string
  user_id: string
  amount: number
  target_identifier: string
  status: string
  created_at: string
  updated_at: string
  error_message: string | null
  vendor_request: unknown
  vendor_response: unknown
  provider: string
  vendor_tx_id?: string | null
}
let orders: Order[]
let rpcCalls: { name: string, args: Record<string, any> }[]
let rpcFails: boolean
const HOURS_AGO = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

function row(o: Order) {
  return { ...o, subscription_plans: { name: 'MTN VTU', service_provider: o.provider } }
}

const supabase = {
  from: () => {
    const filters: ((o: Order) => boolean)[] = []
    let patch: Record<string, any> | null = null
    const query = {
      select: () => query,
      eq: (col: keyof Order, val: unknown) => {
        filters.push(o => o[col] === val)
        return query
      },
      lt: (col: keyof Order, val: string) => {
        filters.push(o => String(o[col]) < val)
        return query
      },
      order: () => query,
      limit: () => query,
      update: (p: Record<string, any>) => {
        patch = p
        return query
      },
      maybeSingle: async () => {
        const hit = orders.find(o => filters.every(f => f(o)))
        return { data: hit ? row(hit) : null, error: null }
      },
      then: (resolve: (v: unknown) => void) => {
        const hits = orders.filter(o => filters.every(f => f(o)))
        if (patch) {
          hits.forEach(o => Object.assign(o, patch))
          return resolve({ error: null })
        }
        resolve({ data: hits.map(row), error: null })
      },
    }
    return query
  },
  rpc: async (name: string, args: Record<string, any>) => {
    rpcCalls.push({ name, args })
    if (rpcFails)
      return { data: null, error: { message: 'boom' } }
    const order = orders.find(o => o.id === args.p_order_id)!
    order.status = 'FAILED'
    order.error_message = args.p_error_message
    return { data: { success: true }, error: null }
  },
} as any

const { adminRefundOrder, listStalePendingOrders } = await import('#server/utils/fulfillment/admin-refund')

function requeryReturning(result: VendResult | Error) {
  const adapter: VendorAdapter & { requeried: number, vendCalls: number } = {
    requeried: 0,
    vendCalls: 0,
    async vend() {
      adapter.vendCalls++
      throw new Error('an admin refund must never re-send a vend')
    },
    async requery() {
      adapter.requeried++
      if (result instanceof Error)
        throw result
      return result
    },
  }
  return adapter
}

function result(status: VendResult['status'], extra: Partial<VendResult> = {}): VendResult {
  return { status, vendorTxId: null, token: null, raw: null, ...extra }
}

function order(id: string, extra: Partial<Order> = {}): Order {
  return {
    id,
    user_id: 'user-1',
    amount: 100,
    target_identifier: '08031234567',
    status: 'PENDING_FULFILLMENT',
    created_at: HOURS_AGO(3),
    updated_at: HOURS_AGO(2),
    error_message: 'Vendor outcome unknown; awaiting reconciliation',
    vendor_request: { packageSlug: 'mtn_vtu', phoneNumber: '+2348000000000' },
    vendor_response: { stage: 'payment-lookup', responseCode: '25', message: 'No transaction found', error: null, recordedAt: HOURS_AGO(2) },
    provider: 'CORALPAY',
    ...extra,
  }
}

const ADMIN = { adminUid: 'admin-1', reason: 'Never reached CoralPay (placeholder URL)' }

beforeEach(() => {
  orders = []
  rpcCalls = []
  rpcFails = false
  console.warn = () => {}
  console.error = () => {}
})

describe('listStalePendingOrders', () => {
  it('lists only PENDING orders older than the minimum age, with dispatch flag and last vendor answer', async () => {
    orders = [
      order('stale'),
      order('held', { vendor_request: null, vendor_response: null }),
      order('fresh', { created_at: HOURS_AGO(0.25) }),
      order('done', { status: 'COMPLETED' }),
    ]
    const list = await listStalePendingOrders(supabase)
    assert.deepEqual(list.map(o => o.orderId).sort(), ['held', 'stale'])
    const stale = list.find(o => o.orderId === 'stale')!
    assert.equal(stale.dispatched, true)
    assert.equal(stale.lastVendorResponse?.responseCode, '25')
    assert.equal(stale.planName, 'MTN VTU')
    assert.equal('vendor_request' in stale, false) // contact details never returned
    assert.equal(list.find(o => o.orderId === 'held')!.dispatched, false)
  })

  it('olderThanMinutes below the minimum age is raised to it', async () => {
    orders = [order('fresh', { created_at: HOURS_AGO(0.5) })]
    assert.equal((await listStalePendingOrders(supabase, { olderThanMinutes: 1 })).length, 0)
  })
})

describe('adminRefundOrder', () => {
  it('unknown order → 404; not pending → 409; younger than the minimum age → 409', async () => {
    orders = [order('done', { status: 'COMPLETED' }), order('fresh', { created_at: HOURS_AGO(0.25) })]
    const adapters = { CORALPAY: requeryReturning(result('PENDING', { noVendorRecord: true })) }
    await assert.rejects(adminRefundOrder(supabase, 'missing', ADMIN, adapters), { statusCode: 404 })
    await assert.rejects(adminRefundOrder(supabase, 'done', ADMIN, adapters), { statusCode: 409 })
    await assert.rejects(adminRefundOrder(supabase, 'fresh', ADMIN, adapters), { statusCode: 409 })
    assert.equal(rpcCalls.length, 0)
  })

  it('dispatched + vendor 25: first call → NEEDS_CONFIRMATION with evidence, no refund', async () => {
    orders = [order('o1')]
    const adapter = requeryReturning(result('PENDING', { noVendorRecord: true, reason: 'CoralPay has no record of this transaction (25)' }))
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: adapter })
    assert.equal(r.outcome, 'NEEDS_CONFIRMATION')
    assert.equal((r as any).evidence.previousVendorResponse.responseCode, '25')
    assert.match((r as any).evidence.requery, /\(25\)/)
    assert.equal(rpcCalls.length, 0)
    assert.equal(orders[0]!.status, 'PENDING_FULFILLMENT')
  })

  it('dispatched + vendor 25 + confirmNoVendorRecord → requeried again, refunded once, reason and admin recorded', async () => {
    orders = [order('o1')]
    const adapter = requeryReturning(result('PENDING', { noVendorRecord: true }))
    const r = await adminRefundOrder(supabase, 'o1', { ...ADMIN, confirmNoVendorRecord: true }, { CORALPAY: adapter })
    assert.deepEqual(r, { outcome: 'REFUNDED', orderId: 'o1', amount: 100, basis: 'NO_VENDOR_RECORD_CONFIRMED' })
    assert.equal(adapter.requeried, 1)
    assert.equal(adapter.vendCalls, 0)
    assert.equal(rpcCalls.length, 1)
    assert.match(rpcCalls[0]!.args.p_error_message, /Admin refund by admin-1 \[NO_VENDOR_RECORD_CONFIRMED\]: Never reached CoralPay/)
  })

  it('confirmNoVendorRecord never overrides a pending (09) requery', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', { ...ADMIN, confirmNoVendorRecord: true }, { CORALPAY: requeryReturning(result('PENDING')) })
    assert.equal(r.outcome, 'NOT_REFUNDED')
    assert.equal(rpcCalls.length, 0)
  })

  it('dispatched + vendor confirms delivery → COMPLETED, never refunded', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(result('SUCCESS', { vendorTxId: 'tx-9' })) })
    assert.equal(r.outcome, 'COMPLETED')
    assert.equal(orders[0]!.status, 'COMPLETED')
    assert.equal(rpcCalls.length, 0)
  })

  it('dispatched + vendor definitely failed (06) → refunded', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(result('FAILED', { reason: 'Vend failed' })) })
    assert.equal(r.outcome, 'REFUNDED')
    assert.equal((r as any).basis, 'VENDOR_FAILED')
  })

  it('dispatched + vendor still pending (09/68) → NOT refunded', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(result('PENDING', { reason: 'Vend not settled yet' })) })
    assert.equal(r.outcome, 'NOT_REFUNDED')
    assert.equal(orders[0]!.status, 'PENDING_FULFILLMENT')
    assert.equal(rpcCalls.length, 0)
  })

  it('requery throws or provider has no adapter → NOT refunded', async () => {
    orders = [order('o1'), order('o2', { provider: 'SOCHITEL' })]
    assert.equal((await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(new Error('timeout')) })).outcome, 'NOT_REFUNDED')
    assert.equal((await adminRefundOrder(supabase, 'o2', ADMIN, { CORALPAY: requeryReturning(result('SUCCESS')) })).outcome, 'NOT_REFUNDED')
    assert.equal(rpcCalls.length, 0)
  })

  it('never dispatched (e.g. held for amount mismatch) → refunded without a requery', async () => {
    orders = [order('held', { vendor_request: null })]
    const adapter = requeryReturning(result('PENDING'))
    const r = await adminRefundOrder(supabase, 'held', ADMIN, { CORALPAY: adapter })
    assert.equal((r as any).basis, 'NOT_DISPATCHED')
    assert.equal(adapter.requeried, 0)
  })

  it('refund RPC fails → 500, order left pending', async () => {
    orders = [order('o1')]
    rpcFails = true
    await assert.rejects(adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(result('FAILED', { reason: 'Vend failed' })) }), { statusCode: 500 })
    assert.equal(orders[0]!.status, 'PENDING_FULFILLMENT')
  })
})
