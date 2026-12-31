// Checkout pricing integrity (docs/vulunability_found.md).
// Runs the real wallet service, checkout routes and fulfillment task against an
// in-memory Supabase fake and a mocked CoralPay. Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

// ── Nuxt/Nitro globals the server code expects ─────────────────────────────
const g = globalThis as Record<string, any>
g.useRuntimeConfig = () => ({ CORALPAY_USERNAME: 'test', CORALPAY_PASSWORD: 'test', CORALPAY_SANDBOX_BASE_URL: 'https://sandbox.coralpay.test/coralpay-vas/api' })
const storage = new Map<string, unknown>()
g.useStorage = () => ({
  getItem: async (k: string) => storage.get(k) ?? null,
  setItem: async (k: string, v: unknown) => void storage.set(k, v),
  hasItem: async (k: string) => storage.has(k),
  removeItem: async (k: string) => void storage.delete(k),
  getKeys: async (p: string) => [...storage.keys()].filter(k => k.startsWith(p)),
})
// Fulfillment polls at 10–80 s; run those waits instantly
const realSetTimeout = globalThis.setTimeout
g.setTimeout = (fn: () => void, ms?: number) => realSetTimeout(fn, (ms ?? 0) >= 10_000 ? 0 : ms)

// ── In-memory Supabase fake ────────────────────────────────────────────────
interface Order { id: string, user_id: string, plan_id: string, idempotency_key: string, target_identifier: string, amount: number, status: string, financial_status: string, error_message: string | null, created_at: string, vendor_request?: unknown, vendor_response?: any }
interface Db {
  wallets: Map<string, number>
  plans: Map<string, { id: string, name: string, price: number, is_active: boolean, metadata: unknown, service_provider: string, product_type?: string, billers?: { category?: string | null, slug?: string | null, vendor_slug?: string, skip_validation?: boolean } }>
  orders: Order[]
  transactions: { user_id: string, type: string, amount: number, reference: string }[]
  rpcCalls: { name: string, args: Record<string, any> }[]
  /** Simulate a misbehaving RPC that records a different amount */
  rpcAmountOverride?: number
  /** Simulate the plan pricing query failing (e.g. network) */
  planQueryError?: { message: string, code?: string }
}
let db: Db

const USER = 'user-1'
const FIXED_PLAN = '11111111-1111-4111-8111-111111111111' // ₦3,500 data bundle
const AIRTIME_PLAN = '22222222-2222-4222-8222-222222222222' // variable
const CHEAP_PLAN = '33333333-3333-4333-8333-333333333333' // ₦100 data bundle
const TELCO_PLAN = '44444444-4444-4444-8444-444444444444' // MTN airtime, biller category telco
const ISP_PLAN = '55555555-5555-4555-8555-555555555555' // Smile data, biller category isp

function freshDb(): Db {
  const fresh: Db = {
    wallets: new Map([[USER, 10_000]]),
    plans: new Map([
      [FIXED_PLAN, { id: FIXED_PLAN, name: 'MTN 5 GB DATA BUNDLE MONTHLY', price: 3500, is_active: true, metadata: { coralpay: { packageSlug: 'mtn-5gb' } }, service_provider: 'CORALPAY' }],
      [AIRTIME_PLAN, { id: AIRTIME_PLAN, name: 'MTN Airtime', price: 0, is_active: true, metadata: { coralpay: { packageSlug: 'mtn-vtup', isVariableAmount: true } }, service_provider: 'CORALPAY' }],
      [CHEAP_PLAN, { id: CHEAP_PLAN, name: 'MTN 100MB', price: 100, is_active: true, metadata: { coralpay: { packageSlug: 'mtn-100mb' } }, service_provider: 'CORALPAY' }],
      [TELCO_PLAN, { id: TELCO_PLAN, name: 'MTN VTU', price: 0, is_active: true, metadata: { coralpay: { packageSlug: 'mtn_vtu' } }, service_provider: 'CORALPAY', billers: { category: 'telco', slug: 'MTN' } }],
      [ISP_PLAN, { id: ISP_PLAN, name: 'Smile Recharge', price: 0, is_active: true, metadata: { coralpay: { packageSlug: 'smile_recharge' } }, service_provider: 'CORALPAY', billers: { category: 'isp', slug: 'SMILE' } }],
    ]),
    orders: [],
    transactions: [],
    rpcCalls: [],
  }
  // As the catalog sync stores them: a CoralPay package id, and a biller that needs no customer check
  for (const [i, plan] of [...fresh.plans.values()].entries()) {
    ;(plan.metadata as any).coralpay.packageId = i + 1
    plan.billers = { vendor_slug: 'VENDOR', skip_validation: true, ...plan.billers }
  }
  return fresh
}

let seq = 0
/** Mirrors the observed process_subscription_debit: charges p_amount when given, else plan.price. */
function debitOne(userId: string, planId: string, key: string, target: string, pAmount: number | undefined) {
  const existing = db.orders.find(o => o.idempotency_key === key)
  const plan = db.plans.get(planId)!
  if (existing)
    return { order_id: existing.id, status: existing.status, amount: existing.amount, already_processed: true, service_provider: plan.service_provider, plan_name: plan.name, idempotency_key: key, target }
  const amount = db.rpcAmountOverride ?? pAmount ?? plan.price
  const balance = db.wallets.get(userId) ?? 0
  if (balance < amount)
    throw new Error('Insufficient balance')
  db.wallets.set(userId, balance - amount)
  const order: Order = { id: `order-${++seq}`, user_id: userId, plan_id: planId, idempotency_key: key, target_identifier: target, amount, status: 'PENDING_FULFILLMENT', financial_status: 'DEBITED', error_message: null, created_at: new Date().toISOString() }
  db.orders.push(order)
  db.transactions.push({ user_id: userId, type: 'DEBIT', amount, reference: order.id })
  return { order_id: order.id, status: order.status, amount, already_processed: false, service_provider: plan.service_provider, plan_name: plan.name, idempotency_key: key, target }
}

class Query {
  private filters: ((row: any) => boolean)[] = []
  private patch: Record<string, unknown> | null = null
  private single_ = false
  private max = Infinity
  constructor(private table: string) {}
  select() { return this }
  eq(col: string, val: unknown) {
    this.filters.push(r => r[col] === val)
    return this
  }

  like(col: string, pattern: string) {
    const prefix = pattern.replace(/%$/, '')
    this.filters.push(r => String(r[col]).startsWith(prefix))
    return this
  }

  is(col: string) {
    this.filters.push(r => (r[col] ?? null) === null)
    return this
  }

  neq(col: string, val: unknown) {
    this.filters.push(r => r[col] !== val)
    return this
  }

  gte(col: string, val: string) {
    this.filters.push(r => String(r[col]) >= val)
    return this
  }

  limit(n: number) {
    this.max = n
    return this
  }

  in(col: string, vals: unknown[]) {
    this.filters.push(r => vals.includes(r[col]))
    return this
  }

  update(patch: Record<string, unknown>) {
    this.patch = patch
    return this
  }

  single() {
    this.single_ = true
    return this
  }

  private rows(): any[] {
    if (this.table === 'subscription_plans')
      return [...db.plans.values()]
    if (this.table === 'orders')
      return db.orders
    if (this.table === 'users')
      return [{ user_id: USER, phone_number: '+2348012345678', full_name: 'Test User', email: 't@example.com' }]
    return []
  }

  then(resolve: (v: unknown) => void) {
    if (this.table === 'subscription_plans' && db.planQueryError && !this.patch)
      return resolve({ data: null, error: db.planQueryError })
    const hits = this.rows().filter(r => this.filters.every(f => f(r))).slice(0, this.max)
    if (this.patch) {
      hits.forEach(r => Object.assign(r, this.patch))
      return resolve({ data: hits, error: null })
    }
    if (this.single_)
      return resolve(hits[0] ? { data: hits[0], error: null } : { data: null, error: { message: 'not found' } })
    resolve({ data: hits, error: null })
  }
}

const fakeSupabase = {
  from: (table: string) => new Query(table),
  rpc: async (name: string, args: Record<string, any>) => {
    db.rpcCalls.push({ name, args })
    try {
      if (name === 'process_subscription_debit')
        return { data: debitOne(args.p_user_id, args.p_plan_id, args.p_idempotency_key, args.p_target, args.p_amount), error: null }
      if (name === 'process_cart_checkout')
        return { data: { orders: args.p_items.map((i: any) => debitOne(args.p_user_id, i.plan_id, i.idempotency_key, i.target, i.amount)) }, error: null }
      if (name === 'reverse_subscription_debit') {
        // Mirrors the RPC's guards: not refunded twice, refundable state, amount = order amount
        const order = db.orders.find(o => o.id === args.p_order_id)!
        if (order.financial_status === 'REFUNDED')
          throw new Error('Order has already been refunded')
        if (!(order.status === 'PENDING_FULFILLMENT' || (order.status === 'FAILED' && order.financial_status === 'REVIEW_REQUIRED')))
          throw new Error(`Order has already been processed (status: ${order.status})`)
        if (args.p_amount !== order.amount)
          throw new Error('Refund amount does not match order amount')
        order.status = 'FAILED'
        order.financial_status = 'REFUNDED'
        db.wallets.set(args.p_user_id, (db.wallets.get(args.p_user_id) ?? 0) + args.p_amount)
        db.transactions.push({ user_id: args.p_user_id, type: 'CREDIT', amount: args.p_amount, reference: order.id })
        return { data: { success: true }, error: null }
      }
    }
    catch (error) {
      return { data: null, error: { message: (error as Error).message } }
    }
    return { data: null, error: { message: `unknown rpc ${name}` } }
  },
}
g.__testSupabase = fakeSupabase

// ── CoralPay mock ──────────────────────────────────────────────────────────
type VendorReply = Record<string, unknown> | 'TIMEOUT'
let vendor: {
  pay: VendorReply[]
  lookup: VendorReply[]
  payBodies: Record<string, any>[]
  /** Answer to the package enquiry; default: the package at our own price */
  livePackage?: VendorReply
  /** Answer to the customer enquiry; default: found */
  customer?: VendorReply
  /** Price and customer enquiries made, in order */
  enquiries: string[]
}
g.$fetch = async (url: string, opts: { body?: Record<string, any> }) => {
  if (url.includes('/packages/')) {
    vendor.enquiries.push('price')
    const id = Number(url.split('/').at(-1))
    const plan = [...db.plans.values()].find(p => (p.metadata as any).coralpay.packageId === id)
    const reply = vendor.livePackage ?? { error: false, responseCode: '00', responseData: { id, slug: (plan?.metadata as any)?.coralpay.packageSlug, amount: plan?.price } }
    if (reply === 'TIMEOUT')
      throw new Error('[GET] timeout')
    return reply
  }
  if (url.includes('customer-lookup')) {
    vendor.enquiries.push('customer')
    const reply = vendor.customer ?? { error: false, responseCode: '00', responseData: { customer: {} } }
    if (reply === 'TIMEOUT')
      throw new Error('[POST] timeout')
    return reply
  }
  const isPay = url.includes('process-payment')
  if (isPay)
    vendor.payBodies.push(opts.body!)
  const reply = (isPay ? vendor.pay : vendor.lookup).shift() ?? 'TIMEOUT'
  if (reply === 'TIMEOUT')
    throw new Error('[POST] timeout')
  return reply
}
const ok = (data: Record<string, unknown> = {}) => ({ error: false, status: 'ok', message: 'ok', responseCode: '00', responseData: { transactionId: 'tx-1', statusCode: '00', vendStatus: 'CONFIRMED', ...data } })

// ── App under test ─────────────────────────────────────────────────────────
const { createApp, toWebHandler } = await import('h3')
const { debitRovelsubUserWallet, mapDebitRpcError } = await import('#server/utils/wallet')
const { resolveCheckoutAmount } = await import('#server/utils/checkout-pricing')
const { resolveCheckoutTarget } = await import('#server/utils/checkout-recipient')
const { detectNgNetworkByPrefix, networkPrefixMismatch, normalizeNgMobile } = await import('#shared/validations/phone')
const { signupSchema } = await import('#shared/validations/auth')
const app = createApp()
app.use((event: any) => {
  event.context.user = { uid: USER }
})
app.use('/api/checkout/subscribe', (await import('#server/api/checkout/subscribe.post')).default)
app.use('/api/checkout', (await import('#server/api/checkout.post')).default)
const handler = toWebHandler(app)

async function post(path: string, body: Record<string, unknown>) {
  const res = await handler(new Request(`http://test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  const json = await res.json() as Record<string, any>
  return { http: res.status, status: json.statusCode ?? res.status, json }
}
const key = () => crypto.randomUUID()
const balance = () => db.wallets.get(USER)!
async function settled(orderId: string) {
  for (let i = 0; i < 200; i++) {
    const o = db.orders.find(x => x.id === orderId)!
    if (o.status !== 'PENDING_FULFILLMENT' || o.error_message)
      return o
    await new Promise(r => realSetTimeout(r, 5))
  }
  return db.orders.find(x => x.id === orderId)!
}

const silence = { warn: console.warn, error: console.error }
beforeEach(() => {
  db = freshDb()
  vendor = { pay: [], lookup: [], payBodies: [], enquiries: [] }
  storage.clear()
  console.warn = () => {}
  console.error = () => {}
})

// ── Tests ──────────────────────────────────────────────────────────────────
describe('resolveCheckoutAmount (pricing rule)', () => {
  const fixed = { name: 'MTN 5GB', price: 3500, isVariableAmount: false }
  const variable = { name: 'MTN Airtime', price: 0, isVariableAmount: true }

  it('fixed: omitted or exact amount → plan price', () => {
    assert.equal(resolveCheckoutAmount(fixed, undefined), 3500)
    assert.equal(resolveCheckoutAmount(fixed, 3500), 3500)
    assert.equal(resolveCheckoutAmount(fixed, 3500.004), 3500) // same to the kobo
  })
  it('fixed: any other amount → 400, never corrected', () => {
    for (const bad of [100, 5000, 3499.99, 3500.01])
      assert.throws(() => resolveCheckoutAmount(fixed, bad), (e: any) => e.statusCode === 400 && /does not match the price/.test(e.message))
  })
  it('variable: customer amount, kobo-rounded; min 50; required', () => {
    assert.equal(resolveCheckoutAmount(variable, 100), 100)
    assert.equal(resolveCheckoutAmount(variable, 100.005), 100.01)
    assert.equal(resolveCheckoutAmount(variable, 50), 50)
    assert.throws(() => resolveCheckoutAmount(variable, 49.99), (e: any) => e.statusCode === 400 && /at least 50/.test(e.message))
    assert.throws(() => resolveCheckoutAmount(variable, undefined), (e: any) => e.statusCode === 400 && /amount is required/.test(e.message))
  })
})

for (const path of ['/api/checkout', '/api/checkout/subscribe']) {
  describe(`POST ${path} — subscription`, () => {
    it('fixed ₦3,500 plan with ₦3,500 → accepted, charged exactly ₦3,500', async () => {
      vendor.pay.push(ok())
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', amount: 3500 })
      assert.equal(r.http, 202)
      assert.equal(r.json.data.amount, 3500)
      assert.equal(balance(), 10_000 - 3500)
      const order = await settled(r.json.data.orderId)
      assert.equal(order.status, 'COMPLETED')
      // debit == order == transaction == CoralPay request
      assert.equal(order.amount, 3500)
      assert.equal(db.transactions.find(t => t.reference === order.id && t.type === 'DEBIT')!.amount, 3500)
      assert.equal(vendor.payBodies[0]!.amount, 3500)
    })

    it('fixed ₦3,500 plan with ₦100 → 400, no order, no debit, no RPC call', async () => {
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', amount: 100 })
      assert.equal(r.status, 400)
      assert.match(r.json.message, /does not match the price/)
      assert.equal(db.orders.length, 0)
      assert.equal(balance(), 10_000)
      assert.equal(db.rpcCalls.length, 0)
    })

    it('fixed ₦3,500 plan with ₦5,000 → 400, no order, no debit', async () => {
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', amount: 5000 })
      assert.equal(r.status, 400)
      assert.equal(db.orders.length, 0)
      assert.equal(balance(), 10_000)
    })

    it('fixed plan, amount omitted → charged the database price', async () => {
      vendor.pay.push(ok())
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
      assert.equal(r.http, 202)
      assert.equal(r.json.data.amount, 3500)
      assert.equal(db.rpcCalls[0]!.args.p_amount, 3500)
      assert.equal(balance(), 6500)
    })

    it('fixed plan below ₦50 is purchasable at its exact price (min applies to variable only)', async () => {
      db.plans.get(CHEAP_PLAN)!.price = 30
      vendor.pay.push(ok())
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: CHEAP_PLAN, targetIdentifier: '08012345678', amount: 30 })
      assert.equal(r.http, 202)
      assert.equal(balance(), 10_000 - 30)
    })

    it('variable airtime ₦100 → accepted for ₦100; debit == order == CoralPay amount', async () => {
      vendor.pay.push(ok())
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678', amount: 100 })
      assert.equal(r.http, 202)
      assert.equal(r.json.data.amount, 100)
      const order = await settled(r.json.data.orderId)
      assert.equal(order.amount, 100)
      assert.equal(balance(), 9900)
      assert.equal(vendor.payBodies[0]!.amount, 100)
    })

    it('variable airtime below minimum (₦49) → 400, no debit', async () => {
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678', amount: 49 })
      assert.equal(r.status, 400)
      assert.match(r.json.message, /at least 50/)
      assert.equal(db.orders.length, 0)
      assert.equal(balance(), 10_000)
    })

    it('variable airtime with no amount → 400 BEFORE any order (no ₦0 order left behind)', async () => {
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678' })
      assert.equal(r.status, 400)
      assert.equal(db.orders.length, 0)
      assert.equal(db.rpcCalls.length, 0)
    })

    it('same key, same request → original order, no second debit or fulfillment', async () => {
      vendor.pay.push(ok())
      const k = key()
      const first = await post(path, { idempotencyKey: k, subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678', amount: 100 })
      await settled(first.json.data.orderId)
      const again = await post(path, { idempotencyKey: k, subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678', amount: 100 })
      assert.equal(again.json.data.alreadyProcessed, true)
      assert.equal(again.json.data.orderId, first.json.data.orderId)
      assert.equal(db.orders.length, 1)
      assert.equal(balance(), 9900)
      assert.equal(vendor.payBodies.length, 1)
    })

    it('same key, different amount → 409, original order unchanged', async () => {
      vendor.pay.push(ok())
      const k = key()
      const first = await post(path, { idempotencyKey: k, subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678', amount: 100 })
      await settled(first.json.data.orderId)
      const r = await post(path, { idempotencyKey: k, subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678', amount: 5000 })
      assert.equal(r.status, 409)
      assert.equal(r.json.error, 'IDEMPOTENCY_CONFLICT')
      assert.equal(db.orders[0]!.amount, 100) // the old code rewrote this to the replayed amount
      assert.equal(balance(), 9900)
    })

    it('same key, different target → 409', async () => {
      vendor.pay.push(ok())
      const k = key()
      const first = await post(path, { idempotencyKey: k, subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08012345678', amount: 100 })
      await settled(first.json.data.orderId)
      const r = await post(path, { idempotencyKey: k, subscriptionPlanId: AIRTIME_PLAN, targetIdentifier: '08099999999', amount: 100 })
      assert.equal(r.status, 409)
    })

    it('retry cannot bypass fixed-price validation (tampered replay → 400 before the RPC)', async () => {
      vendor.pay.push(ok())
      const k = key()
      await post(path, { idempotencyKey: k, subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
      const calls = db.rpcCalls.length
      const r = await post(path, { idempotencyKey: k, subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', amount: 100 })
      assert.equal(r.status, 400)
      assert.equal(db.rpcCalls.length, calls)
    })

    it('coralPay outcome unknown → stays PENDING, flagged, no refund', async () => {
      vendor.pay.push('TIMEOUT') // and every lookup times out
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
      const order = await settled(r.json.data.orderId)
      assert.equal(order.status, 'PENDING_FULFILLMENT')
      assert.equal(order.error_message, 'Vendor outcome unknown; awaiting reconciliation')
      assert.equal(balance(), 6500)
      assert.equal(db.transactions.filter(t => t.type === 'CREDIT').length, 0)
    })

    it('explicit vendor failure (06 + FAILED) → FAILED and refunded once', async () => {
      vendor.pay.push({ error: true, status: 'failed', message: 'failed', responseCode: '06', responseData: { statusCode: '06', vendStatus: 'FAILED' } })
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
      const order = await settled(r.json.data.orderId)
      assert.equal(order.status, 'FAILED')
      assert.equal(order.financial_status, 'REFUNDED')
      assert.equal(balance(), 10_000)
      assert.equal(db.transactions.filter(t => t.type === 'CREDIT').length, 1)
    })

    it('inactive plan → 400 before any debit', async () => {
      db.plans.get(FIXED_PLAN)!.is_active = false
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
      assert.equal(r.status, 400)
      assert.equal(db.rpcCalls.length, 0)
    })
  })
}

describe('pOST /api/checkout — cart', () => {
  const item = (planId: string, amount: number, ref = '08012345678') => ({ productId: planId, productName: 'x', amount, billerId: 'b', customerReference: ref })

  it('tampered fixed-price item (₦100 for ₦3,500) → 400, no debit', async () => {
    const r = await post('/api/checkout', { idempotencyKey: key(), cartItems: [item(FIXED_PLAN, 100)], totalAmount: 100 })
    assert.equal(r.status, 400)
    assert.match(r.json.message, /does not match the price/)
    assert.equal(db.rpcCalls.length, 0)
    assert.equal(balance(), 10_000)
  })

  it('totalAmount must equal the server-priced total', async () => {
    const r = await post('/api/checkout', { idempotencyKey: key(), cartItems: [item(FIXED_PLAN, 3500), item(AIRTIME_PLAN, 200)], totalAmount: 3600 })
    assert.equal(r.status, 400)
    assert.match(r.json.message, /expected ₦3700/)
    assert.equal(db.rpcCalls.length, 0)
  })

  it('valid cart → one debit for the server total; each order and CoralPay request match', async () => {
    vendor.pay.push(ok(), ok())
    const r = await post('/api/checkout', { idempotencyKey: key(), cartItems: [item(FIXED_PLAN, 3500), item(AIRTIME_PLAN, 200)], totalAmount: 3700 })
    assert.equal(r.http, 202)
    assert.equal(r.json.data.totalAmount, 3700)
    assert.equal(balance(), 10_000 - 3700)
    await Promise.all(r.json.data.orders.map((o: any) => settled(o.orderId)))
    assert.deepEqual(db.orders.map(o => o.amount).sort(), [200, 3500])
    assert.deepEqual(vendor.payBodies.map(b => b.amount).sort(), [200, 3500])
  })
  it('identical cart replay → 200 alreadyProcessed, original amounts, no new charge', async () => {
    vendor.pay.push(ok(), ok())
    const k = key()
    const cart = { idempotencyKey: k, cartItems: [item(FIXED_PLAN, 3500), item(AIRTIME_PLAN, 200)], totalAmount: 3700 }
    const first = await post('/api/checkout', cart)
    await Promise.all(first.json.data.orders.map((o: any) => settled(o.orderId)))
    const again = await post('/api/checkout', cart)
    assert.equal(again.http, 200)
    assert.equal(again.json.data.alreadyProcessed, true)
    assert.match(again.json.message, /No new charge/)
    assert.equal(balance(), 10_000 - 3700)
    assert.equal(db.orders.length, 2)
    assert.equal(vendor.payBodies.length, 2)
  })

  it('same key, changed cart amount → 409, nothing processed', async () => {
    vendor.pay.push(ok())
    const k = key()
    const first = await post('/api/checkout', { idempotencyKey: k, cartItems: [item(AIRTIME_PLAN, 200)], totalAmount: 200 })
    await settled(first.json.data.orders[0].orderId)
    const rpcCalls = db.rpcCalls.length
    const r = await post('/api/checkout', { idempotencyKey: k, cartItems: [item(AIRTIME_PLAN, 900)], totalAmount: 900 })
    assert.equal(r.status, 409)
    assert.equal(r.json.error, 'IDEMPOTENCY_CONFLICT')
    assert.match(r.json.message, /changed cart was not processed/)
    assert.equal(db.rpcCalls.length, rpcCalls)
    assert.equal(balance(), 9800)
  })

  it('same key, extra item → 409 (would otherwise debit the new item under the old key)', async () => {
    vendor.pay.push(ok())
    const k = key()
    const first = await post('/api/checkout', { idempotencyKey: k, cartItems: [item(AIRTIME_PLAN, 200)], totalAmount: 200 })
    await settled(first.json.data.orders[0].orderId)
    const r = await post('/api/checkout', { idempotencyKey: k, cartItems: [item(AIRTIME_PLAN, 200), item(FIXED_PLAN, 3500)], totalAmount: 3700 })
    assert.equal(r.status, 409)
    assert.equal(db.orders.length, 1)
    assert.equal(balance(), 9800)
  })
})

describe('mapDebitRpcError (RPC guards from migration 0005)', () => {
  it('maps the RPC pricing and idempotency errors to 400 / 409', () => {
    const cases: [string, number, string][] = [
      ['Amount 100.00 does not match the plan price 3500.00', 400, 'INVALID_AMOUNT'],
      ['Amount is required for a variable-price plan', 400, 'INVALID_AMOUNT'],
      ['Amount is below the minimum of 50.00 NGN', 400, 'INVALID_AMOUNT'],
      ['Idempotency key was already used for a different checkout', 409, 'IDEMPOTENCY_CONFLICT'],
    ]
    for (const [msg, status, code] of cases) {
      const r = mapDebitRpcError(msg) as any
      assert.equal(r.statusCode, status, msg)
      assert.equal(r.error, code, msg)
    }
  })
  it('keeps the existing mappings', () => {
    assert.equal((mapDebitRpcError('Insufficient wallet balance') as any).statusCode, 400)
    assert.equal((mapDebitRpcError('Wallet not found for user') as any).statusCode, 404)
    assert.equal((mapDebitRpcError('Subscription plan is not active') as any).statusCode, 400)
    assert.equal((mapDebitRpcError('something else') as any).statusCode, 500)
  })
})

describe('refusals from the debit function', () => {
  it('a duplicate caught under the wallet lock reads the same as one caught earlier', async () => {
    const { mapDebitRpcError } = await import('#server/utils/wallet')
    const r = mapDebitRpcError('Duplicate pending order: 0f16ad10-4a79-4d20-8561-2aa9a15c0a50')
    assert.deepEqual([r.statusCode, r.error], [409, 'DUPLICATE_PENDING_ORDER'])
    assert.match(r.message, /order 0f16ad10-/)
  })

  it('a plan problem is not reported as a wallet problem', async () => {
    const { mapDebitRpcError } = await import('#server/utils/wallet')
    assert.equal(mapDebitRpcError('Subscription plan not found').message, 'Subscription plan not found')
    assert.equal(mapDebitRpcError('Subscription plan is not active').message, 'Subscription plan is not active')
    assert.equal(mapDebitRpcError('Wallet is not active').message, 'Wallet is not active')
  })
})

describe('staging incident follow-ups', () => {
  const path = '/api/checkout/subscribe'

  it('plan query network failure → 503, original error logged, nothing charged', async () => {
    const logged: string[] = []
    console.error = (...a: unknown[]) => void logged.push(a.join(' '))
    db.planQueryError = { message: 'TypeError: fetch failed', code: '' }
    const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', amount: 3500 })
    assert.equal(r.status, 503)
    assert.match(r.json.message, /Nothing was charged/)
    assert.equal(db.rpcCalls.length, 0)
    assert.equal(balance(), 10_000)
    assert.ok(logged.some(l => l.includes('checkout.plan_pricing_query_failed') && l.includes('fetch failed')))
  })

  it('plan query non-transient failure → 500 (not misreported as retryable)', async () => {
    db.planQueryError = { message: 'column "x" does not exist', code: '42703' }
    const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    assert.equal(r.status, 500)
  })

  it('new key while an identical order is still pending → 409, no second debit', async () => {
    vendor.pay.push('TIMEOUT') // first order's outcome stays unknown
    const first = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', amount: 3500 })
    await settled(first.json.data.orderId)
    const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', amount: 3500 })
    assert.equal(r.status, 409)
    assert.equal(r.json.error, 'DUPLICATE_PENDING_ORDER')
    assert.equal(db.orders.length, 1)
    assert.equal(balance(), 6500)
  })

  it('explicit confirmDuplicate → second purchase allowed', async () => {
    vendor.pay.push('TIMEOUT')
    const first = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    await settled(first.json.data.orderId)
    vendor.pay.push(ok())
    const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678', confirmDuplicate: true })
    assert.equal(r.http, 202)
    assert.equal(db.orders.length, 2)
  })

  it('different target or completed earlier order → not blocked', async () => {
    db.wallets.set(USER, 20_000) // three ₦3,500 purchases
    vendor.pay.push('TIMEOUT', ok())
    const first = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    await settled(first.json.data.orderId)
    const other = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08099999999' })
    assert.equal(other.http, 202, JSON.stringify(other.json))
    db.orders[0]!.status = 'COMPLETED'
    vendor.pay.push(ok())
    const again = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    assert.equal(again.http, 202, JSON.stringify(again.json))
  })

  it('pending order older than the window → not blocked', async () => {
    vendor.pay.push('TIMEOUT')
    const first = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    await settled(first.json.data.orderId)
    db.orders[0]!.created_at = new Date(Date.now() - 11 * 60_000).toISOString()
    vendor.pay.push(ok())
    const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    assert.equal(r.http, 202)
  })

  it('vendor_response is recorded for pending orders (outcome unknown + last lookup)', async () => {
    vendor.pay.push('TIMEOUT')
    const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    const order = await settled(r.json.data.orderId)
    assert.equal(order.status, 'PENDING_FULFILLMENT')
    assert.equal(order.vendor_response.stage, 'payment-lookup')
    assert.equal(order.vendor_response.attempt, 4)
    assert.match(order.vendor_response.error, /timeout/)
  })

  it('vendor_response is recorded for a pending code then failure', async () => {
    vendor.pay.push({ error: false, status: 'pending', message: 'pending', responseCode: '09', responseData: {} })
    vendor.lookup.push({ error: true, status: 'failed', message: 'failed', responseCode: '06', responseData: { statusCode: '06', vendStatus: 'FAILED' } })
    const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: FIXED_PLAN, targetIdentifier: '08012345678' })
    const order = await settled(r.json.data.orderId)
    assert.equal(order.status, 'FAILED')
    assert.equal(order.financial_status, 'REFUNDED')
    assert.equal(order.vendor_response.responseCode, '06')
    assert.equal(order.vendor_response.stage, 'payment-lookup')
    assert.deepEqual(order.vendor_response.replies.map((x: any) => x.responseCode), ['09', '06'])
  })
})

describe('price and customer are checked with CoralPay before charging', () => {
  const pkg = (packageSlug: string, amount: number | null) => ({ error: false, responseCode: '00', responseData: { id: 1, slug: packageSlug, amount } })
  const buy = (planId = FIXED_PLAN, extra: Record<string, unknown> = {}) =>
    post('/api/checkout/subscribe', { idempotencyKey: key(), subscriptionPlanId: planId, targetIdentifier: '08012345678', ...extra })
  function assertNothingCharged(r: { json: Record<string, any> }) {
    assert.match(r.json.message, /Nothing was charged/)
    assert.equal(db.rpcCalls.length, 0)
    assert.equal(db.orders.length, 0)
    assert.equal(balance(), 10_000)
    assert.equal(vendor.payBodies.length, 0)
  }

  it('price changed → 409 with the new price, saved so a retry works', async () => {
    vendor.livePackage = pkg('MTN-5GB', 4000)
    const r = await buy()
    assert.equal(r.status, 409)
    assert.match(r.json.message, /now ₦4,000/)
    assertNothingCharged(r)
    assert.equal(db.plans.get(FIXED_PLAN)!.price, 4000)
    vendor.pay.push(ok())
    assert.equal((await buy()).http, 202)
    assert.equal(balance(), 6000)
  })

  it('CoralPay unreachable, busy (05) or without a price for a priced plan → 503; our price is left alone', async () => {
    for (const reply of ['TIMEOUT', { error: true, responseCode: '05', message: 'Invalid Basic authentication header' }, pkg('mtn-5gb', 0)] as VendorReply[]) {
      vendor.livePackage = reply
      const r = await buy()
      assert.equal(r.status, 503)
      assertNothingCharged(r)
      assert.equal(db.plans.get(FIXED_PLAN)!.price, 3500)
    }
  })

  it('package no longer listed, or its id now belongs to another package → 409', async () => {
    for (const reply of [{ error: true, responseCode: '25', message: 'not found' }, { error: false, responseCode: '00', responseData: [] }] as VendorReply[]) {
      vendor.livePackage = reply
      const r = await buy()
      assert.equal(r.status, 409)
      assert.match(r.json.message, /no longer available/)
      assertNothingCharged(r)
    }
  })

  it('a ticket with no fare (Anambra bus) can\'t be bought at a made-up amount; a toll top-up and airtime can', async () => {
    const plan = db.plans.get(AIRTIME_PLAN)!
    plan.product_type = 'transport'
    const r = await buy(AIRTIME_PLAN, { amount: 100 })
    assert.equal(r.status, 409)
    assertNothingCharged(r)

    plan.billers!.skip_validation = false // needs a card number: a top-up
    assert.equal((await buy(AIRTIME_PLAN, { amount: 100 })).http, 202)
    plan.product_type = 'airtime'
    plan.billers!.skip_validation = true
    assert.equal((await buy(AIRTIME_PLAN, { amount: 100, confirmDuplicate: true })).http, 202)
  })

  it('variable plan that now has a fixed price → only that price is accepted', async () => {
    vendor.livePackage = pkg('mtn-vtup', 500)
    assert.equal((await buy(AIRTIME_PLAN, { amount: 100 })).status, 409)
    assert.equal(db.plans.get(AIRTIME_PLAN)!.price, 0)
    assert.equal((await buy(AIRTIME_PLAN, { amount: 500 })).http, 202)
  })

  it('customer not found → 400; CoralPay could not answer (96, timeout) → 503', async () => {
    db.plans.get(FIXED_PLAN)!.billers!.skip_validation = false
    for (const [reply, status] of [
      [{ error: true, responseCode: '25', message: 'not found' }, 400],
      [{ error: true, responseCode: '96', message: 'malfunction' }, 503],
      ['TIMEOUT', 503],
    ] as [VendorReply, number][]) {
      vendor.customer = reply
      const r = await buy()
      assert.equal(r.status, status)
      assertNothingCharged(r)
    }
    vendor.customer = undefined
    assert.equal((await buy()).http, 202)
  })

  it('a biller that needs no validation is not asked about the customer', async () => {
    await buy()
    assert.deepEqual(vendor.enquiries, ['price'])
  })

  it('replayed key → original order, even while CoralPay is down', async () => {
    vendor.pay.push(ok())
    const idempotencyKey = key()
    const first = await buy(FIXED_PLAN, { idempotencyKey })
    vendor.livePackage = 'TIMEOUT'
    const replay = await buy(FIXED_PLAN, { idempotencyKey })
    assert.equal(replay.json.data.orderId, first.json.data.orderId)
    assert.equal(replay.json.data.alreadyProcessed, true)
    assert.deepEqual(vendor.enquiries, ['price'])
  })

  it('cart: one bad item → nothing in the cart is charged; one price enquiry per plan', async () => {
    db.plans.get(CHEAP_PLAN)!.billers!.skip_validation = false
    vendor.customer = { error: true, responseCode: '25', message: 'not found' }
    const item = (productId: string, amount: number, customerReference: string) => ({ productId, productName: 'x', amount, billerId: 'b', customerReference })
    const r = await post('/api/checkout', { idempotencyKey: key(), totalAmount: 7100, cartItems: [item(FIXED_PLAN, 3500, '08012345678'), item(FIXED_PLAN, 3500, '08012345679'), item(CHEAP_PLAN, 100, '08012345678')] })
    assert.equal(r.status, 400)
    assertNothingCharged(r)
    assert.deepEqual(vendor.enquiries, ['price', 'price', 'customer'])
  })
})

describe('airtime/data recipient (telco plans)', () => {
  it('normalizeNgMobile: every common format → local 0803xxxxxxx', () => {
    for (const raw of ['08031234567', '8031234567', '2348031234567', '+2348031234567', '+234 803 123 4567', '0803-123-4567'])
      assert.equal(normalizeNgMobile(raw), '08031234567', raw)
    for (const raw of ['07011112222', '09122223333', '08112345678'])
      assert.equal(normalizeNgMobile(raw), raw, raw)
  })

  it('normalizeNgMobile: letters, wrong length, landline-like or foreign numbers → null', () => {
    for (const raw of ['abc', '0803123456', '080312345678', '02012345678', '06031234567', '+14155550123', '', '+2340803123456'])
      assert.equal(normalizeNgMobile(raw), null, raw)
  })

  it('signup phone (shared cleanup) still stores +234 E.164', () => {
    const phone = signupSchema.shape.phone
    for (const raw of ['0803 123 4567', '8031234567', '2348031234567', '+2348031234567'])
      assert.equal(phone.parse(raw), '+2348031234567', raw)
    assert.equal(phone.safeParse('12345').success, false)
  })

  it('resolveCheckoutTarget: telco normalised or 400; other categories passed through trimmed', () => {
    assert.equal(resolveCheckoutTarget({ name: 'MTN VTU', billerCategory: 'telco' }, ' +2348031234567 '), '08031234567')
    assert.throws(() => resolveCheckoutTarget({ name: 'MTN VTU', billerCategory: 'telco' }, '123'), (e: any) => e.statusCode === 400 && /not a valid Nigerian mobile number/.test(e.message))
    assert.equal(resolveCheckoutTarget({ name: 'Smile', billerCategory: 'isp' }, ' 1402000123 '), '1402000123')
    assert.equal(resolveCheckoutTarget({ name: 'DSTV', billerCategory: null }, 'SMARTCARD-1'), 'SMARTCARD-1')
  })

  for (const path of ['/api/checkout', '/api/checkout/subscribe']) {
    it(`${path}: bad number on a telco plan → 400, no debit, no vendor call`, async () => {
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: TELCO_PLAN, targetIdentifier: '12345', amount: 100 })
      assert.equal(r.status, 400)
      assert.match(r.json.message, /not a valid Nigerian mobile number/)
      assert.equal(db.rpcCalls.length, 0)
      assert.equal(balance(), 10_000)
    })

    it(`${path}: +234 number → order, response and CoralPay customerId all use 0803…`, async () => {
      vendor.pay.push(ok())
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: TELCO_PLAN, targetIdentifier: '+234 803 123 4567', amount: 100 })
      assert.equal(r.http, 202)
      assert.equal(r.json.data.targetIdentifier, '08031234567')
      const order = await settled(r.json.data.orderId)
      assert.equal(order.target_identifier, '08031234567')
      assert.equal(vendor.payBodies[0]!.customerId, '08031234567')
    })
  }

  it('iSP account id is passed through untouched', async () => {
    vendor.pay.push(ok())
    const r = await post('/api/checkout', { idempotencyKey: key(), subscriptionPlanId: ISP_PLAN, targetIdentifier: '1402000123', amount: 500 })
    assert.equal(r.http, 202)
    const order = await settled(r.json.data.orderId)
    assert.equal(order.target_identifier, '1402000123')
  })

  it('cart: a bad telco number fails the whole cart before the debit', async () => {
    const cartItem = (planId: string, amount: number, ref: string) => ({ productId: planId, productName: 'x', amount, billerId: 'b', customerReference: ref })
    const r = await post('/api/checkout', { idempotencyKey: key(), cartItems: [cartItem(FIXED_PLAN, 3500, '08012345678'), cartItem(TELCO_PLAN, 100, 'nope')], totalAmount: 3600 })
    assert.equal(r.status, 400)
    assert.equal(db.rpcCalls.length, 0)
  })

  it('cart: telco numbers are normalised before the RPC', async () => {
    vendor.pay.push(ok())
    const cartItem = (planId: string, amount: number, ref: string) => ({ productId: planId, productName: 'x', amount, billerId: 'b', customerReference: ref })
    const r = await post('/api/checkout', { idempotencyKey: key(), cartItems: [cartItem(TELCO_PLAN, 100, '2348031234567')], totalAmount: 100 })
    assert.equal(r.http, 202)
    assert.equal(db.rpcCalls[0]!.args.p_items[0].target, '08031234567')
  })
})

describe('network prefix hint (soft warning, never blocks)', () => {
  it('detectNgNetworkByPrefix: known prefixes, any input format; unlisted or invalid → null', () => {
    assert.equal(detectNgNetworkByPrefix('08031234567'), 'MTN')
    assert.equal(detectNgNetworkByPrefix('+234 802 123 4567'), 'AIRTEL')
    assert.equal(detectNgNetworkByPrefix('08051234567'), 'GLO')
    assert.equal(detectNgNetworkByPrefix('2348091234567'), '9MOBILE')
    assert.equal(detectNgNetworkByPrefix('07021234567'), null) // shared range, unlisted
    assert.equal(detectNgNetworkByPrefix('abc'), null)
  })

  it('networkPrefixMismatch: mismatch → warning; match, unknown network or unlisted prefix → null', () => {
    const w = networkPrefixMismatch('08051234567', 'MTN')!
    assert.equal(w.code, 'NETWORK_PREFIX_MISMATCH')
    assert.equal(w.prefixNetwork, 'GLO')
    assert.equal(w.selectedNetwork, 'MTN')
    assert.match(w.message, /Glo number, but MTN was selected/)
    assert.equal(networkPrefixMismatch('08031234567', 'mtn'), null)
    assert.equal(networkPrefixMismatch('08051234567', 'SMILE'), null)
    assert.equal(networkPrefixMismatch('08051234567', null), null)
    assert.equal(networkPrefixMismatch('07021234567', 'MTN'), null)
  })

  for (const path of ['/api/checkout', '/api/checkout/subscribe']) {
    it(`${path}: Glo-prefix number on an MTN plan → accepted (202) with networkWarning`, async () => {
      vendor.pay.push(ok())
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: TELCO_PLAN, targetIdentifier: '08051234567', amount: 100 })
      assert.equal(r.http, 202)
      assert.equal(r.json.data.networkWarning.code, 'NETWORK_PREFIX_MISMATCH')
      assert.equal(r.json.data.networkWarning.prefixNetwork, 'GLO')
      assert.equal((await settled(r.json.data.orderId)).status, 'COMPLETED')
    })

    it(`${path}: matching prefix → networkWarning null`, async () => {
      vendor.pay.push(ok())
      const r = await post(path, { idempotencyKey: key(), subscriptionPlanId: TELCO_PLAN, targetIdentifier: '08031234567', amount: 100 })
      assert.equal(r.json.data.networkWarning, null)
    })
  }

  it('non-telco plan → never a warning', async () => {
    vendor.pay.push(ok())
    const r = await post('/api/checkout', { idempotencyKey: key(), subscriptionPlanId: ISP_PLAN, targetIdentifier: '08051234567', amount: 500 })
    assert.equal(r.json.data.networkWarning, null)
  })

  it('cart: networkWarnings lists only the mismatched items', async () => {
    vendor.pay.push(ok(), ok())
    const cartItem = (planId: string, amount: number, ref: string) => ({ productId: planId, productName: 'x', amount, billerId: 'b', customerReference: ref })
    const r = await post('/api/checkout', { idempotencyKey: key(), cartItems: [cartItem(TELCO_PLAN, 100, '08031234567'), cartItem(TELCO_PLAN, 200, '08051234567')], totalAmount: 300 })
    assert.equal(r.http, 202)
    assert.equal(r.json.data.networkWarnings.length, 1)
    assert.equal(r.json.data.networkWarnings[0].target, '08051234567')
    assert.equal(r.json.data.networkWarnings[0].prefixNetwork, 'GLO')
  })
})

describe('defence in depth', () => {
  it('rPC records a different amount → order held, never fulfilled', async () => {
    db.rpcAmountOverride = 1
    const r = await debitRovelsubUserWallet(fakeSupabase as any, USER, FIXED_PLAN, key(), '08012345678')
    assert.equal(r.success, false)
    assert.equal((r as any).error, 'AMOUNT_MISMATCH')
    assert.match(db.orders[0]!.error_message!, /held for reconciliation/)
    assert.equal(vendor.payBodies.length, 0)
  })
})

process.on('exit', () => Object.assign(console, silence))
