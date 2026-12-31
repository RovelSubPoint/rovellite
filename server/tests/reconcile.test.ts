// Reconciliation of vendor orders left PENDING_FULFILLMENT
// (server/utils/fulfillment/reconcile.ts) against a fake requery adapter, and
// the shared task lock (server/utils/task-lock.ts). Run: pnpm test
import type { VendorAdapter, VendResult } from '#server/utils/fulfillment/types'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

// ── Nuxt/Nitro globals ─────────────────────────────────────────────────────
const g = globalThis as Record<string, any>
const storage = new Map<string, unknown>()
g.useStorage = () => ({
  getItem: async (k: string) => storage.get(k) ?? null,
  setItem: async (k: string, v: unknown) => void storage.set(k, v),
  hasItem: async (k: string) => storage.has(k),
  removeItem: async (k: string) => void storage.delete(k),
  getKeys: async (p: string) => [...storage.keys()].filter(k => k.startsWith(p)),
})

// ── Supabase fake: orders table with the filters reconcile uses ────────────
interface Order { id: string, user_id: string, amount: number, status: string, financial_status: string, vendor_request: unknown, updated_at: string, provider: string, error_message?: string, vendor_response?: any }
let orders: Order[]
let rpcCalls: { name: string, args: Record<string, any> }[]
const OLD = new Date(Date.now() - 60 * 60_000).toISOString()
const FRESH = new Date().toISOString()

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
      not: (col: keyof Order) => {
        filters.push(o => o[col] !== null)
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
      then: (resolve: (v: unknown) => void) => {
        const hits = orders.filter(o => filters.every(f => f(o)))
        if (patch) {
          hits.forEach(o => Object.assign(o, patch))
          return resolve({ data: hits.map(o => ({ id: o.id })), error: null })
        }
        resolve({ data: hits.map(o => ({ ...o, subscription_plans: { service_provider: o.provider } })), error: null })
      },
    }
    return query
  },
  rpc: async (name: string, args: Record<string, any>) => {
    if (name === 'credit_order_cashback') // not a refund; see cashback.test.ts
      return { data: { result: 'NONE', amount: 0 }, error: null }
    rpcCalls.push({ name, args })
    const order = orders.find(o => o.id === args.p_order_id)!
    order.status = 'FAILED'
    order.financial_status = 'REFUNDED'
    return { data: { success: true }, error: null }
  },
} as any

const { isRecheckDue, recheckCustomerOrders } = await import('#server/utils/fulfillment/recheck')
const { reconcilePendingOrders } = await import('#server/utils/fulfillment/reconcile')
const { applyVendResult, orderVendHooks } = await import('#server/utils/fulfillment/order-state')
const { appendVendorReply, MAX_VENDOR_REPLIES, readVendorReplies } = await import('#server/utils/fulfillment/vendor-replies')
const { runExclusive } = await import('#server/utils/task-lock')

/** Adapter whose requery answers per order id; vend must never be called. */
function requeryAdapter(results: Record<string, VendResult>) {
  const adapter: VendorAdapter & { vendCalls: number, requeried: string[] } = {
    vendCalls: 0,
    requeried: [],
    async vend() {
      adapter.vendCalls++
      throw new Error('reconcile must never re-send a vend')
    },
    async requery({ orderId }) {
      adapter.requeried.push(orderId)
      return results[orderId]!
    },
  }
  return adapter
}

function result(status: VendResult['status'], extra: Partial<VendResult> = {}): VendResult {
  return { status, vendorTxId: null, token: null, raw: null, ...extra }
}

function order(id: string, extra: Partial<Order> = {}): Order {
  return { id, user_id: 'user-1', amount: 100, status: 'PENDING_FULFILLMENT', financial_status: 'DEBITED', vendor_request: { packageSlug: 'mtn_vtu' }, updated_at: OLD, provider: 'CORALPAY', ...extra }
}

beforeEach(() => {
  orders = []
  rpcCalls = []
  storage.clear()
  console.warn = () => {}
  console.error = () => {}
})

describe('reconcilePendingOrders', () => {
  it('requery SUCCESS → COMPLETED with the vendor tx id', async () => {
    orders = [order('o1')]
    const adapter = requeryAdapter({ o1: result('SUCCESS', { vendorTxId: 'tx-1', raw: { vendStatus: 'CONFIRMED' } }) })
    const summary = await reconcilePendingOrders(supabase, {}, { CORALPAY: adapter })
    assert.equal(orders[0]!.status, 'COMPLETED')
    assert.equal((orders[0] as any).vendor_tx_id, 'tx-1')
    assert.equal(summary.completed, 1)
    assert.equal(adapter.vendCalls, 0)
  })

  it('requery FAILED (06) → FAILED + REFUNDED through the refund RPC', async () => {
    orders = [order('o1')]
    const summary = await reconcilePendingOrders(supabase, {}, { CORALPAY: requeryAdapter({ o1: result('FAILED', { reason: 'Vend failed' }) }) })
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0]!.args.p_error_message, '[VENDOR_FAILED] Vend failed')
    assert.deepEqual([orders[0]!.status, orders[0]!.financial_status], ['FAILED', 'REFUNDED'])
    assert.deepEqual([summary.refunded, summary.failedForReview], [1, 0])
  })

  it('requery REVIEW_REQUIRED (25 / unknown) → held for review, stays pending, no refund', async () => {
    orders = [order('o1')]
    const summary = await reconcilePendingOrders(supabase, {}, { CORALPAY: requeryAdapter({ o1: result('REVIEW_REQUIRED', { reason: 'CoralPay has no record of this transaction (25)' }) }) })
    assert.equal(rpcCalls.length, 0)
    assert.equal(orders[0]!.status, 'PENDING_FULFILLMENT')
    assert.equal(orders[0]!.financial_status, 'REVIEW_REQUIRED')
    assert.equal(summary.review, 1)
  })

  it('orders held for review are not requeried again', async () => {
    orders = [order('held', { financial_status: 'REVIEW_REQUIRED' })]
    const adapter = requeryAdapter({})
    const summary = await reconcilePendingOrders(supabase, {}, { CORALPAY: adapter })
    assert.equal(summary.checked, 0)
    assert.deepEqual(adapter.requeried, [])
  })

  it('requery PENDING (09 / 68 / 96 / lookup error) → untouched, updated_at bumped, no refund', async () => {
    orders = [order('o1')]
    const summary = await reconcilePendingOrders(supabase, {}, { CORALPAY: requeryAdapter({ o1: result('PENDING') }) })
    assert.equal(orders[0]!.status, 'PENDING_FULFILLMENT')
    assert.notEqual(orders[0]!.updated_at, OLD)
    assert.equal(rpcCalls.length, 0)
    assert.equal(summary.stillPending, 1)
  })

  it('skips orders held for an amount mismatch, recently updated, or already settled', async () => {
    orders = [
      order('mismatch', { vendor_request: null, error_message: 'Debited amount does not match' }),
      order('fresh-unsent', { vendor_request: null, updated_at: FRESH }),
      order('in-flight', { updated_at: FRESH }),
      order('done', { status: 'COMPLETED' }),
    ]
    const adapter = requeryAdapter({})
    const summary = await reconcilePendingOrders(supabase, {}, { CORALPAY: adapter })
    assert.equal(summary.checked, 0)
    assert.deepEqual(adapter.requeried, [])
  })

  it('an order charged but never sent is refunded once, without asking the vendor', async () => {
    orders = [order('unsent', { vendor_request: null })]
    const adapter = requeryAdapter({})
    const runs = await Promise.all([reconcilePendingOrders(supabase, {}, { CORALPAY: adapter }), reconcilePendingOrders(supabase, {}, { CORALPAY: adapter })])
    assert.equal(runs[0].refunded + runs[1].refunded, 1)
    assert.deepEqual(rpcCalls.map(c => c.args.p_order_id), ['unsent'])
    assert.equal(orders[0]!.financial_status, 'REFUNDED')
    assert.deepEqual(adapter.requeried, [])
  })

  it('a requery that throws or an unknown provider is reported, others still settle', async () => {
    orders = [order('o1', { provider: 'SOCHITEL' }), order('o2')]
    const adapter = requeryAdapter({ o2: result('SUCCESS') })
    const summary = await reconcilePendingOrders(supabase, {}, { CORALPAY: adapter })
    assert.equal(summary.errors.length, 1)
    assert.match(summary.errors[0]!, /o1/)
    assert.equal(orders[1]!.status, 'COMPLETED')
  })
})

describe('claiming and rechecks', () => {
  it('two runs at once ask the vendor about an order only once', async () => {
    orders = [order('o1')]
    const adapter = requeryAdapter({ o1: result('PENDING') })
    const runs = await Promise.all([reconcilePendingOrders(supabase, {}, { CORALPAY: adapter }), reconcilePendingOrders(supabase, {}, { CORALPAY: adapter })])
    assert.deepEqual(adapter.requeried, ['o1'])
    assert.equal(runs[0]!.checked + runs[1]!.checked, 1)
  })

  it('opening the app rechecks only that customer\'s orders, and not again within 10 minutes', async () => {
    orders = [order('mine'), order('theirs', { user_id: 'user-2' })]
    const adapter = requeryAdapter({ mine: result('PENDING'), theirs: result('SUCCESS') })
    assert.equal((await recheckCustomerOrders(supabase, 'user-1', { CORALPAY: adapter }))!.stillPending, 1)
    assert.equal((await recheckCustomerOrders(supabase, 'user-1', { CORALPAY: adapter }))!.checked, 0)
    assert.deepEqual(adapter.requeried, ['mine'])
    assert.equal(orders[1]!.status, 'PENDING_FULFILLMENT')
  })

  it('a recheck that fails never throws', async () => {
    const broken = {
      from: () => {
        throw new Error('db down')
      },
    } as any
    assert.equal(await recheckCustomerOrders(broken, 'user-1'), null)
  })

  it('isRecheckDue: only pending, not under review, and older than 10 minutes', () => {
    assert.equal(isRecheckDue(order('o')), true)
    assert.equal(isRecheckDue(order('o', { updated_at: FRESH })), false)
    assert.equal(isRecheckDue(order('o', { status: 'COMPLETED' })), false)
    assert.equal(isRecheckDue(order('o', { financial_status: 'REVIEW_REQUIRED' })), false)
  })
})

describe('saved vendor replies', () => {
  it('every reply is kept, the last one stays at the top level, and completing keeps the history', async () => {
    orders = [order('o1')]
    const hooks = orderVendHooks(supabase, 'o1')
    await hooks.onVendorResponse({ stage: 'process-payment', responseCode: '96', message: 'JDBC' })
    await hooks.onVendorResponse({ stage: 'payment-lookup', attempt: 1, error: 'timeout' })
    await hooks.onVendorResponse({ stage: 'payment-lookup', attempt: 2, responseCode: '00' })
    assert.equal(orders[0]!.vendor_response.responseCode, '00')
    await applyVendResult(supabase, { orderId: 'o1', userId: 'user-1', amount: 100 }, result('SUCCESS', { raw: { tokenData: { stdToken: { units: '5' } } } }))
    const saved = orders[0]!.vendor_response
    assert.deepEqual(saved.replies.map((r: any) => r.responseCode ?? r.error), ['96', 'timeout', '00'])
    assert.equal(saved.tokenData.stdToken.units, '5')
  })

  it('a late reply never overwrites a completed order (its token lives there)', async () => {
    orders = [order('o1', { status: 'COMPLETED', vendor_response: { tokenData: {} } })]
    await orderVendHooks(supabase, 'o1').onVendorResponse({ stage: 'payment-lookup', responseCode: '05' })
    assert.deepEqual(orders[0]!.vendor_response, { tokenData: {} })
  })

  it('an order from before the history keeps its old reply; long histories keep the first and the newest', () => {
    const old = { stage: 'process-payment', responseCode: '09' }
    assert.deepEqual(readVendorReplies(old), [old])
    assert.deepEqual(readVendorReplies(null), [])
    let replies: any[] = []
    for (let i = 0; i < MAX_VENDOR_REPLIES + 5; i++)
      replies = appendVendorReply(replies, { attempt: i })
    assert.equal(replies.length, MAX_VENDOR_REPLIES)
    assert.equal(replies[0].attempt, 0)
    assert.equal(replies.at(-1).attempt, MAX_VENDOR_REPLIES + 4)
  })
})

describe('runExclusive (task lock)', () => {
  it('an overlapping run is skipped; the lock is released afterwards', async () => {
    let release!: () => void
    const gate = new Promise<string>((r) => {
      release = () => r('done')
    })
    const first = runExclusive('lock:test', 60, () => gate)
    assert.deepEqual(await runExclusive('lock:test', 60, async () => 'second'), { result: 'skipped', reason: 'already running' })
    release()
    assert.equal(await first, 'done')
    assert.equal(await runExclusive('lock:test', 60, async () => 'third'), 'third')
  })
})
