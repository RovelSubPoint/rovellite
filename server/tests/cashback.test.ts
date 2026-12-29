// Cashback after delivery, what a plan offers, and which plans can be listed.
// The amounts and the once-only rule are in credit_order_cashback (migration 0010).
// Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { it } from 'node:test'

(globalThis as Record<string, any>).createError = (await import('h3')).createError
const { creditMissedCashback } = await import('#server/utils/fulfillment/cashback')
const { applyVendResult } = await import('#server/utils/fulfillment/order-state')
const { cashbackOffer } = await import('#server/utils/cashback-rules')
const { isUnpricedTicket } = await import('#server/utils/plan-helpers')
const { readCustomerMessage } = await import('#server/utils/coralpay/meter-details')

console.error = () => {}
console.warn = () => {}

const ORDER = { orderId: 'order-1', userId: 'user-1', amount: 1000 }
const SUCCESS = { status: 'SUCCESS', raw: {}, vendorTxId: 'tx', token: null } as any

function fakeDb({ rpc, rows = [], updateError = null }: { rpc: (name: string, args: any) => any, rows?: any[], updateError?: unknown }) {
  const calls: string[] = []
  const query: Record<string, any> = {
    then: (resolve: any) => resolve({ data: rows, error: updateError }),
    maybeSingle: async () => ({ data: null, error: null }),
    single: async () => ({ data: null, error: null }),
  }
  for (const method of ['select', 'update', 'eq', 'is', 'order', 'limit'])
    query[method] = () => query
  return {
    calls,
    from: () => query,
    rpc: async (name: string, args: any) => {
      calls.push(`${name}:${args.p_order_id}`)
      return rpc(name, args)
    },
  } as any
}

const credited = () => ({ data: { result: 'CREDITED', amount: 7 }, error: null })

it('credits cashback once an order is delivered', async () => {
  const db = fakeDb({ rpc: credited })
  assert.equal(await applyVendResult(db, ORDER, SUCCESS), 'COMPLETED')
  assert.deepEqual(db.calls, ['credit_order_cashback:order-1'])
})

it('never asks for cashback on a pending, failed or unsaved order', async () => {
  for (const status of ['PENDING', 'REVIEW_REQUIRED', 'FAILED']) {
    const db = fakeDb({ rpc: () => ({ data: {}, error: null }) })
    await applyVendResult(db, ORDER, { ...SUCCESS, status, reason: 'x' })
    assert.ok(!db.calls.some((call: string) => call.startsWith('credit_order_cashback')), status)
  }
  const db = fakeDb({ rpc: credited, updateError: { message: 'down' } })
  assert.equal(await applyVendResult(db, ORDER, SUCCESS), 'PENDING')
  assert.deepEqual(db.calls, [])
})

it('keeps the order completed when cashback fails', async () => {
  const broken = [() => ({ data: null, error: { message: 'down' } }), () => {
    throw new Error('network')
  }]
  for (const rpc of broken)
    assert.equal(await applyVendResult(fakeDb({ rpc }), ORDER, SUCCESS), 'COMPLETED')
})

it('retries missed cashback and reports what still fails', async () => {
  const rpc = (_name: string, args: any) => args.p_order_id === 'b'
    ? { data: null, error: { message: 'down' } }
    : { data: { result: args.p_order_id === 'a' ? 'CREDITED' : 'NONE', amount: 0 }, error: null }
  const summary = await creditMissedCashback(fakeDb({ rpc, rows: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }))
  assert.deepEqual(summary, { credited: 1, errors: ['Order b: cashback failed'] })
})

it('offers the plan rule first, then the provider rule, then nothing', () => {
  const provider = { plan_slug: null, rate_percent: '0.700', max_amount: '150.00' }
  const plan = { plan_slug: 'international_trips', rate_percent: 0.1, max_amount: 50 }
  assert.deepEqual(cashbackOffer([provider, plan], 'international_trips'), { ratePercent: 0.1, maxAmount: 50 })
  assert.deepEqual(cashbackOffer([provider], 'mtn_vtu'), { ratePercent: 0.7, maxAmount: 150 })
  assert.equal(cashbackOffer([plan], 'domestic_trips'), null)
})

it('treats only a transport ticket without a fare as unpriced', () => {
  assert.equal(isUnpricedTicket({ category: 'transport', price: 0, skipValidation: true }), true)
  assert.equal(isUnpricedTicket({ category: 'transport', price: 0, skipValidation: false }), false) // LCC top-up
  assert.equal(isUnpricedTicket({ category: 'transport', price: 10_250, skipValidation: true }), false)
  assert.equal(isUnpricedTicket({ category: 'data', price: 0, skipValidation: true }), false)
})

it('reads only the customer message from the stored reply', () => {
  assert.equal(readCustomerMessage({ customerMessage: ' Your PIN is 123 ', walletBalance: 5 }), 'Your PIN is 123')
  assert.equal(readCustomerMessage({ walletBalance: 5 }), null)
  assert.equal(readCustomerMessage(null), null)
})
