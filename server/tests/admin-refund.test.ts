// Admin review of stale / held orders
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
  financial_status: string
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
      is: (col: keyof Order) => {
        filters.push(o => (o[col] ?? null) === null)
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
      single: async () => ({ data: orders.find(o => filters.every(f => f(o))) ?? null, error: null }),
      maybeSingle: async () => {
        const hit = orders.find(o => filters.every(f => f(o)))
        return { data: hit ? row(hit) : null, error: null }
      },
      then: (resolve: (v: unknown) => void) => {
        const hits = orders.filter(o => filters.every(f => f(o)))
        if (patch) {
          hits.forEach(o => Object.assign(o, patch))
          return resolve({ data: hits.map(o => ({ id: o.id })), error: null })
        }
        resolve({ data: hits.map(row), error: null })
      },
    }
    return query
  },
  rpc: async (name: string, args: Record<string, any>) => {
    if (name === 'credit_order_cashback') // not a refund; see cashback.test.ts
      return { data: { result: 'NONE', amount: 0 }, error: null }
    rpcCalls.push({ name, args })
    if (rpcFails)
      return { data: null, error: { message: 'boom' } }
    const order = orders.find(o => o.id === args.p_order_id)!
    order.status = 'FAILED'
    order.financial_status = 'REFUNDED'
    order.error_message = args.p_error_message
    return { data: { success: true }, error: null }
  },
} as any

const { adminRefundOrder, listReviewOrders } = await import('#server/utils/fulfillment/admin-refund')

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
    financial_status: 'DEBITED',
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

describe('listReviewOrders', () => {
  it('lists stale PENDING orders and every order held for review, oldest first, with dispatch flag and last vendor answer', async () => {
    orders = [
      order('stale'),
      order('held', { vendor_request: null, vendor_response: null, created_at: HOURS_AGO(4) }),
      order('fresh', { created_at: HOURS_AGO(0.25) }),
      order('done', { status: 'COMPLETED' }),
      order('failed-review', { status: 'FAILED', financial_status: 'REVIEW_REQUIRED', created_at: HOURS_AGO(5) }),
      order('fresh-review', { financial_status: 'REVIEW_REQUIRED', created_at: HOURS_AGO(0.25) }),
      order('refunded', { status: 'FAILED', financial_status: 'REFUNDED' }),
    ]
    const list = await listReviewOrders(supabase)
    assert.deepEqual(list.map(o => o.orderId), ['failed-review', 'held', 'stale', 'fresh-review'])
    const stale = list.find(o => o.orderId === 'stale')!
    assert.equal(stale.dispatched, true)
    assert.equal(stale.lastVendorResponse?.responseCode, '25')
    assert.equal(stale.planName, 'MTN VTU')
    assert.equal(stale.paymentReference, 'ref_stale')
    assert.equal(stale.financialStatus, 'DEBITED')
    assert.equal('vendor_request' in stale, false) // contact details never returned
    assert.equal(list.find(o => o.orderId === 'held')!.dispatched, false)
    assert.deepEqual([list[0]!.status, list[0]!.financialStatus], ['FAILED', 'REVIEW_REQUIRED'])
  })

  it('escalate: 25 → NO_VENDOR_RECORD (even after a later timeout); pending over 24h → PENDING_OVER_24H; else null', async () => {
    const lookup = (responseCode: string | null, error: string | null = null) => ({ stage: 'payment-lookup', responseCode, message: null, error, recordedAt: HOURS_AGO(1) })
    orders = [
      order('no-record', { vendor_response: { ...lookup(null, 'timeout'), replies: [lookup('25'), lookup(null, 'timeout')] } }),
      order('old', { created_at: HOURS_AGO(25), vendor_response: lookup('09') }),
      order('recent', { vendor_response: lookup('09') }),
      order('never-sent', { created_at: HOURS_AGO(30), vendor_request: null, vendor_response: null }),
    ]
    const list = await listReviewOrders(supabase)
    assert.deepEqual(Object.fromEntries(list.map(o => [o.orderId, o.escalate])), { 'no-record': 'NO_VENDOR_RECORD', 'old': 'PENDING_OVER_24H', 'recent': null, 'never-sent': null })
    assert.equal(list.find(o => o.orderId === 'no-record')!.vendorReplies.length, 2)
  })

  it('olderThanMinutes below the minimum age is raised to it', async () => {
    orders = [order('fresh', { created_at: HOURS_AGO(0.5) })]
    assert.equal((await listReviewOrders(supabase, { olderThanMinutes: 1 })).length, 0)
  })
})

describe('adminRefundOrder (reversal policy: NOT_DISPATCHED or VENDOR_FAILED refunds)', () => {
  it('unknown order → 404; completed / refunded → 409; younger than the minimum age → 409', async () => {
    orders = [
      order('done', { status: 'COMPLETED' }),
      order('refunded', { status: 'FAILED', financial_status: 'REFUNDED' }),
      order('fresh', { created_at: HOURS_AGO(0.25) }),
    ]
    const adapters = { CORALPAY: requeryReturning(result('FAILED')) }
    await assert.rejects(adminRefundOrder(supabase, 'missing', ADMIN, adapters), { statusCode: 404 })
    await assert.rejects(adminRefundOrder(supabase, 'done', ADMIN, adapters), { statusCode: 409 })
    await assert.rejects(adminRefundOrder(supabase, 'refunded', ADMIN, adapters), { statusCode: 409, message: /already been refunded/ })
    await assert.rejects(adminRefundOrder(supabase, 'fresh', ADMIN, adapters), { statusCode: 409 })
    assert.equal(rpcCalls.length, 0)
  })

  it('dispatched + vendor 25 → REVERSAL_POLICY_UNCONFIRMED with evidence; held for review; no refund', async () => {
    orders = [order('o1')]
    const adapter = requeryReturning(result('REVIEW_REQUIRED', { reason: 'CoralPay has no record of this transaction (25)' }))
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: adapter })
    assert.equal(r.outcome, 'NOT_REFUNDED')
    assert.equal((r as any).code, 'REVERSAL_POLICY_UNCONFIRMED')
    assert.equal((r as any).evidence.previousVendorResponse.responseCode, '25')
    assert.deepEqual((r as any).evidence.requery, { status: 'REVIEW_REQUIRED', reason: 'CoralPay has no record of this transaction (25)' })
    assert.equal((r as any).financialStatus, 'REVIEW_REQUIRED')
    assert.equal(rpcCalls.length, 0)
    assert.equal(orders[0]!.status, 'PENDING_FULFILLMENT')
    assert.equal(orders[0]!.financial_status, 'REVIEW_REQUIRED')
    assert.equal(adapter.vendCalls, 0)
  })

  it('confirmNoVendorRecord is gone: passing it changes nothing (25 stays unrefundable)', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', { ...ADMIN, confirmNoVendorRecord: true } as any, { CORALPAY: requeryReturning(result('REVIEW_REQUIRED')) })
    assert.equal((r as any).code, 'REVERSAL_POLICY_UNCONFIRMED')
    assert.equal(rpcCalls.length, 0)
  })

  it('dispatched + vendor failed (06) → refunded (VENDOR_FAILED)', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(result('FAILED', { reason: 'Vend failed' })) })
    assert.deepEqual(r, { outcome: 'REFUNDED', orderId: 'o1', amount: 100, basis: 'VENDOR_FAILED' })
    assert.equal(rpcCalls.length, 1)
  })

  it('order already FAILED + REVIEW_REQUIRED → refunded from the stored outcome, no requery', async () => {
    orders = [order('o1', { status: 'FAILED', financial_status: 'REVIEW_REQUIRED', created_at: HOURS_AGO(0.25) })]
    const adapter = requeryReturning(result('SUCCESS'))
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: adapter })
    assert.equal((r as any).basis, 'VENDOR_FAILED')
    assert.equal(adapter.requeried, 0)
    assert.equal(rpcCalls.length, 1)
  })

  it('dispatched + vendor confirms delivery → COMPLETED, VENDOR_CONFIRMED_DELIVERY, never refunded', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(result('SUCCESS', { vendorTxId: 'tx-9' })) })
    assert.equal((r as any).code, 'VENDOR_CONFIRMED_DELIVERY')
    assert.equal(orders[0]!.status, 'COMPLETED')
    assert.equal(rpcCalls.length, 0)
  })

  it('dispatched + vendor still pending (09/68) → REFUND_NOT_SAFE, stays pending', async () => {
    orders = [order('o1')]
    const r = await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(result('PENDING', { reason: 'Vend in progress (09)' })) })
    assert.equal((r as any).code, 'REFUND_NOT_SAFE')
    assert.deepEqual([orders[0]!.status, orders[0]!.financial_status], ['PENDING_FULFILLMENT', 'DEBITED'])
    assert.equal(rpcCalls.length, 0)
  })

  it('requery throws (timeout) or provider has no adapter → REFUND_NOT_SAFE', async () => {
    orders = [order('o1'), order('o2', { provider: 'SOCHITEL' })]
    assert.equal(((await adminRefundOrder(supabase, 'o1', ADMIN, { CORALPAY: requeryReturning(new Error('timeout')) })) as any).code, 'REFUND_NOT_SAFE')
    assert.equal(((await adminRefundOrder(supabase, 'o2', ADMIN, { CORALPAY: requeryReturning(result('SUCCESS')) })) as any).code, 'REFUND_NOT_SAFE')
    assert.equal(rpcCalls.length, 0)
  })

  it('never dispatched (e.g. held for amount mismatch) → refunded without a requery, admin and reason recorded', async () => {
    orders = [order('held', { vendor_request: null })]
    const adapter = requeryReturning(result('PENDING'))
    const r = await adminRefundOrder(supabase, 'held', ADMIN, { CORALPAY: adapter })
    assert.deepEqual(r, { outcome: 'REFUNDED', orderId: 'held', amount: 100, basis: 'NOT_DISPATCHED' })
    assert.equal(adapter.requeried, 0)
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0]!.args.p_amount, 100)
    assert.match(rpcCalls[0]!.args.p_error_message, /Admin refund by admin-1 \[NOT_DISPATCHED\]: Never reached CoralPay/)
  })

  it('refund RPC fails → 500, order held so it can be refunded again', async () => {
    orders = [order('held', { vendor_request: null })]
    rpcFails = true
    await assert.rejects(adminRefundOrder(supabase, 'held', ADMIN, { CORALPAY: requeryReturning(result('PENDING')) }), { statusCode: 500 })
    assert.equal(orders[0]!.status, 'FAILED')
  })
})
