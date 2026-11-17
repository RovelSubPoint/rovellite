// Reversal policy, end to end (see CLAUDE.md "Reversal policy"): CoralPay reply
// classification, admin review list, reconciliation, admin refund route and
// wallet ledger — end to end through the real routes, admin guard, services,
// CoralPay adapter and transport, against a fake DB whose refund RPC mirrors
// reverse_subscription_debit (refunded / status / amount guards, wallet credit,
// unique reference). Under the current policy no CoralPay reply authorizes a
// refund; only an order never sent to the vendor is refunded.
// Vendor fixtures come from the VAS API v1.9.3 doc or real sandbox replies.
// Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

// ── Nuxt/Nitro globals ─────────────────────────────────────────────────────
const g = globalThis as Record<string, any>
g.useRuntimeConfig = () => ({ CORALPAY_USERNAME: 'u', CORALPAY_PASSWORD: 'p', CORALPAY_SANDBOX_BASE_URL: 'https://sandbox.coralpay.test/coralpay-vas/api' })
const storage = new Map<string, unknown>()
g.useStorage = () => ({
  getItem: async (k: string) => storage.get(k) ?? null,
  setItem: async (k: string, v: unknown) => void storage.set(k, v),
  hasItem: async (k: string) => storage.has(k),
  removeItem: async (k: string) => void storage.delete(k),
  getKeys: async (p: string) => [...storage.keys()].filter(k => k.startsWith(p)),
})

// ── CoralPay mock: one queued reply (or Error to throw) per call ──────────
let vendorReplies: unknown[]
let vendorUrls: string[]
g.$fetch = async (url: string) => {
  vendorUrls.push(url)
  const reply = vendorReplies.shift() ?? new Error('[GET] timeout')
  if (reply instanceof Error)
    throw reply
  return reply
}
/** What ofetch throws on a non-2xx reply */
function httpError(statusCode: number, data: unknown) {
  return Object.assign(new Error(`[GET] "https://sandbox.coralpay.test/x": ${statusCode}`), { name: 'FetchError', statusCode, data })
}

// ── Vendor fixtures ────────────────────────────────────────────────────────
/** Doc p.19–20 vend transaction enquiry success, with our reference */
function docSuccess(ref: string) {
  return {
    error: false,
    status: 'success',
    message: 'Successfully fetched the transaction details',
    responseCode: '00',
    responseData: { billerName: 'MTN', paid: false, paymentReference: ref, transactionId: '231117000301_77', vendStatus: 'CONFIRMED', narration: 'Vending Successful', statusCode: '00', amount: 100, date: '2024-11-07 15:53:17.105' },
  }
}
/** Real sandbox reply stored on staging COMPLETED orders (2026-11-06) */
function sandboxConfirmedProcessing(ref: string) {
  return {
    error: false,
    status: 'success',
    message: 'Successfully processed the vend request',
    responseCode: '00',
    responseData: { paid: false, amount: 100, narration: 'Vend transaction is currently being processed', statusCode: '00', vendStatus: 'CONFIRMED', packageName: 'MTN VTU', transactionId: '1793963942151559_87', walletBalance: 1000, convenienceFee: 0, customerMessage: 'ok', paymentReference: ref },
  }
}
/** Explicit failed vend (sample from the audit brief) */
function failedVend(ref: string) {
  return {
    error: true,
    status: 'failed',
    message: 'Vend failed',
    responseCode: '06',
    responseData: { paymentReference: ref, vendStatus: 'FAILED', statusCode: '06', narration: 'Vend Error: 9MOBILE NIGERIA Invalid productType provided' },
  }
}
function pendingVend(ref: string, code: '09' | '68') {
  return {
    error: false,
    status: 'pending',
    message: 'pending',
    responseCode: code,
    responseData: { paymentReference: ref, vendStatus: code === '68' ? 'AWAITING_SERVICE_PROVIDER' : 'PENDING', statusCode: code },
  }
}
/** Exact sandbox lookup body for a reference CoralPay never received (2026-11-13) */
const SANDBOX_25 = { error: true, status: 'failed', message: 'No transaction found with identity', responseCode: '25' }

// ── Fake DB ────────────────────────────────────────────────────────────────
interface Order {
  id: string
  user_id: string
  plan_id: string
  amount: number
  target_identifier: string
  idempotency_key: string
  status: string
  financial_status: string
  created_at: string
  updated_at: string
  error_message: string | null
  vendor_request: unknown
  vendor_response: any
  vendor_tx_id?: string | null
  fulfillment_token?: string | null
}
interface Tx { user_id: string, type: string, amount: number, reference: string, metadata: Record<string, unknown> }
let orders: Order[]
let wallets: Map<string, number>
let transactions: Tx[]
let rpcCalls: number
let writes: number

const USER = 'user-1'
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

/** Mirrors process_subscription_debit's ledger effect: debit + order */
function debitOrder(id: string, extra: Partial<Order> = {}): Order {
  const order: Order = {
    id,
    user_id: USER,
    plan_id: 'plan-mtn-vtu',
    amount: 100,
    target_identifier: '08031234567',
    idempotency_key: `key-${id}`,
    status: 'PENDING_FULFILLMENT',
    financial_status: 'DEBITED',
    created_at: ago(180),
    updated_at: ago(120),
    error_message: 'Vendor outcome unknown; awaiting reconciliation',
    vendor_request: { paymentReference: `ref_${id}`, packageSlug: 'mtn_vtu', phoneNumber: '+2348000000000', email: 'buyer@example.com' },
    vendor_response: null,
    ...extra,
  }
  wallets.set(USER, wallets.get(USER)! - order.amount)
  transactions.push({ user_id: USER, type: 'debit', amount: order.amount, reference: `checkout_${order.idempotency_key}`, metadata: { order_id: id } })
  orders.push(order)
  return order
}

// Session user for the request under test; also backs the fake users table below
let currentUser: { uid: string, role: string } | null

const supabase = {
  from: (table: string) => {
    const filters: ((o: Order) => boolean)[] = []
    let patch: Record<string, any> | null = null
    let sortKey: keyof Order | null = null
    let max = Infinity
    // users: the session user's own row, so admin-guard's DB role check sees the same role as the claim
    const rows = () => table === 'orders'
      ? orders
      : table === 'users' && currentUser
        ? [{ user_id: currentUser.uid, role: currentUser.role, status: 'active' } as unknown as Order]
        : []
    const view = (o: Order) => ({ ...o, subscription_plans: { name: 'MTN VTU', service_provider: 'CORALPAY' } })
    const query = {
      select: () => query,
      eq: (col: keyof Order, val: unknown) => {
        filters.push(o => o[col] === val)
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
      order: (col: keyof Order) => {
        sortKey = col
        return query
      },
      limit: (n: number) => {
        max = n
        return query
      },
      update: (p: Record<string, any>) => {
        patch = p
        return query
      },
      maybeSingle: async () => {
        const hit = rows().find(o => filters.every(f => f(o)))
        return { data: hit ? view(hit) : null, error: null }
      },
      then: (resolve: (v: unknown) => void) => {
        let hits = rows().filter(o => filters.every(f => f(o)))
        if (patch) {
          writes++
          hits.forEach(o => Object.assign(o, patch))
          return resolve({ error: null })
        }
        if (sortKey)
          hits = [...hits].sort((a, b) => String(a[sortKey!]).localeCompare(String(b[sortKey!])))
        resolve({ data: hits.slice(0, max).map(view), error: null })
      },
    }
    return query
  },
  /** Mirrors reverse_subscription_debit (0005_order_financial_status.sql) */
  rpc: async (name: string, args: Record<string, any>) => {
    rpcCalls++
    if (name !== 'reverse_subscription_debit')
      return { data: null, error: { message: `unexpected rpc ${name}` } }
    const order = orders.find(o => o.id === args.p_order_id && o.user_id === args.p_user_id)
    if (!order)
      return { data: null, error: { message: `Order not found for order_id: ${args.p_order_id}` } }
    if (order.financial_status === 'REFUNDED')
      return { data: null, error: { message: 'Order has already been refunded' } }
    if (!(order.status === 'PENDING_FULFILLMENT' || (order.status === 'FAILED' && order.financial_status === 'REVIEW_REQUIRED')))
      return { data: null, error: { message: `Order has already been processed (status: ${order.status})` } }
    if (args.p_amount !== order.amount)
      return { data: null, error: { message: `Refund amount ${args.p_amount} does not match order amount ${order.amount}` } }
    const reference = `refund_${order.id}`
    if (transactions.some(t => t.reference === reference))
      return { data: null, error: { message: 'duplicate key value violates unique constraint "transactions_reference_key"' } }
    wallets.set(order.user_id, wallets.get(order.user_id)! + order.amount)
    transactions.push({ user_id: order.user_id, type: 'credit', amount: order.amount, reference, metadata: { order_id: order.id, original_amount: order.amount, error_message: args.p_error_message } })
    order.status = 'FAILED'
    order.financial_status = 'REFUNDED'
    order.error_message = args.p_error_message
    return { data: { success: true }, error: null }
  },
}
g.__testSupabase = supabase

// ── App under test: admin guard + admin order routes ───────────────────────
const { createApp, createRouter, toWebHandler } = await import('h3')
const { classifyCoralPayResponse } = await import('#server/utils/coralpay/response-classifier')
const { requeryCoralPay } = await import('#server/utils/coralpay/vend')
const { reconcilePendingOrders } = await import('#server/utils/fulfillment/reconcile')
const { rollbackOrder } = await import('#server/utils/fulfillment/order-state')

let logs: string[]
const app = createApp()
app.use((event: any) => {
  event.context.user = currentUser ?? undefined
})
app.use((await import('#server/middleware/admin-guard')).default)
const router = createRouter()
router.get('/api/admin/orders/review', (await import('#server/api/admin/orders/review.get')).default)
router.post('/api/admin/orders/:id/refund', (await import('#server/api/admin/orders/[id]/refund.post')).default)
app.use(router.handler)
const handler = toWebHandler(app)

async function call(method: 'GET' | 'POST', path: string, body?: unknown) {
  const res = await handler(new Request(`http://test${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))
  const json = await res.json() as Record<string, any>
  return { http: res.status, status: json.statusCode ?? res.status, json }
}
/** `reason: null` sends a body without a reason */
function refund(id: string, reason: string | null = 'CoralPay confirmed terminal vend failure') {
  return call('POST', `/api/admin/orders/${id}/refund`, reason === null ? {} : { reason })
}
const balance = () => wallets.get(USER)!
const credits = (id: string) => transactions.filter(t => t.reference === `refund_${id}`)
const sentVend = () => vendorUrls.some(u => u.includes('process-payment'))

// UUIDs: the refund route validates the id
const O1 = '11111111-1111-4111-8111-111111111111'
const O2 = '22222222-2222-4222-8222-222222222222'
const O3 = '33333333-3333-4333-8333-333333333333'

beforeEach(() => {
  orders = []
  wallets = new Map([[USER, 10_000]])
  transactions = []
  rpcCalls = 0
  writes = 0
  vendorReplies = []
  vendorUrls = []
  storage.clear()
  currentUser = { uid: 'admin-1', role: 'admin' }
  logs = []
  console.warn = (line: unknown) => void logs.push(String(line))
  console.error = () => {}
})

// ── Reply classification (doc fixtures + real sandbox replies) ────────────
describe('CoralPay reply classification', () => {
  const REF = `ref_${O1}`
  const classify = (reply: unknown, ref = REF) => classifyCoralPayResponse(reply as any, ref).classification
  const hooks = { onRequest: async () => {}, onVendorResponse: async () => {} }

  it('sandbox 00 + CONFIRMED + "currently being processed" → SUCCESS (doc: CONFIRMED = successful; narration ignored)', () => {
    assert.equal(classify(sandboxConfirmedProcessing(REF)), 'SUCCESS')
  })

  it('doc success sample (same reference) → SUCCESS; echoing another reference → REVIEW_REQUIRED', () => {
    assert.equal(classify(docSuccess(REF)), 'SUCCESS')
    assert.equal(classify(docSuccess('ref_other')), 'REVIEW_REQUIRED')
  })

  it('06 + FAILED (Invalid productType) → FAILURE_REVIEW_REQUIRED; requery → FAILED', async () => {
    assert.equal(classify(failedVend(REF)), 'FAILURE_REVIEW_REQUIRED')
    vendorReplies = [failedVend(REF)]
    assert.equal((await requeryCoralPay(REF, hooks)).status, 'FAILED')
  })

  it('68 (AWAITING_SERVICE_PROVIDER) and 09 → PENDING', async () => {
    vendorReplies = [pendingVend(REF, '68'), pendingVend(REF, '09')]
    assert.equal((await requeryCoralPay(REF, hooks)).status, 'PENDING')
    assert.equal((await requeryCoralPay(REF, hooks)).status, 'PENDING')
  })

  it('code 25 envelope (sandbox "No transaction found with identity", HTTP 404) → REVIEW_REQUIRED', async () => {
    assert.equal(classify(SANDBOX_25), 'REVIEW_REQUIRED')
    vendorReplies = [httpError(404, SANDBOX_25)]
    assert.equal((await requeryCoralPay(REF, hooks)).status, 'REVIEW_REQUIRED')
  })

  it('timeout, HTTP 404 without an envelope, HTTP 500 → PENDING: no reply is never review or "no record"', async () => {
    vendorReplies = [new Error('[GET] timeout'), httpError(404, ''), httpError(500, '<html>')]
    for (let i = 0; i < 3; i++)
      assert.equal((await requeryCoralPay(REF, hooks)).status, 'PENDING')
  })

  it('00 without vendStatus → REVIEW_REQUIRED, never SUCCESS (00 alone is not proof)', () => {
    assert.equal(classify({ error: false, status: 'success', message: 'ok', responseCode: '00', responseData: { paymentReference: REF } }), 'REVIEW_REQUIRED')
  })
})

// ── Admin review list ──────────────────────────────────────────────────────
describe('GET /api/admin/orders/review', () => {
  it('non-admin and anonymous callers are rejected (403 in body)', async () => {
    currentUser = { uid: 'user-1', role: 'user' }
    assert.equal((await call('GET', '/api/admin/orders/review')).status, 403)
    currentUser = null
    assert.equal((await call('GET', '/api/admin/orders/review')).status, 403)
  })

  it('stale PENDING orders and every order held for review, oldest first, limit respected; recent / completed / refunded excluded', async () => {
    debitOrder(O1, { created_at: ago(300) })
    debitOrder(O2, { created_at: ago(120) })
    debitOrder(O3, { created_at: ago(200), status: 'FAILED', financial_status: 'REVIEW_REQUIRED' })
    debitOrder('recent', { created_at: ago(10) })
    debitOrder('done', { status: 'COMPLETED' })
    debitOrder('refunded', { status: 'FAILED', financial_status: 'REFUNDED' })
    const all = await call('GET', '/api/admin/orders/review?olderThanMinutes=60&limit=50')
    assert.deepEqual(all.json.data.orders.map((o: any) => o.orderId), [O1, O3, O2])
    assert.deepEqual(all.json.data.orders.map((o: any) => o.financialStatus), ['DEBITED', 'REVIEW_REQUIRED', 'DEBITED'])
    const limited = await call('GET', '/api/admin/orders/review?limit=2')
    assert.deepEqual(limited.json.data.orders.map((o: any) => o.orderId), [O1, O3])
  })

  it('carries reference, amount, target, provider, statuses, dispatch flag and last vendor answer; no vendor request (contact details)', async () => {
    debitOrder(O1, { vendor_response: { stage: 'payment-lookup', responseCode: '25', message: 'No transaction found with identity', error: null, recordedAt: ago(100) } })
    const [o] = (await call('GET', '/api/admin/orders/review')).json.data.orders
    assert.equal(o.paymentReference, `ref_${O1}`)
    assert.equal(o.amount, 100)
    assert.equal(o.targetIdentifier, '08031234567')
    assert.equal(o.serviceProvider, 'CORALPAY')
    assert.equal(o.status, 'PENDING_FULFILLMENT')
    assert.equal(o.dispatched, true)
    assert.equal(o.lastVendorResponse.responseCode, '25')
    assert.equal(JSON.stringify(o).includes('buyer@example.com'), false)
    assert.equal('vendor_request' in o, false)
  })

  it('read-only: no vendor call, no DB write, no RPC, wallet unchanged', async () => {
    debitOrder(O1)
    const before = balance()
    await call('GET', '/api/admin/orders/review')
    assert.equal(vendorUrls.length, 0)
    assert.equal(writes, 0)
    assert.equal(rpcCalls, 0)
    assert.equal(balance(), before)
  })
})

// ── Reconciliation (real CoralPay adapter) ─────────────────────────────────
describe('reconciliation decisions', () => {
  it('never dispatched → not touched by reconciliation (admin refund only)', async () => {
    debitOrder(O1, { vendor_request: null })
    const s = await reconcilePendingOrders(supabase as any)
    assert.equal(s.checked, 0)
    assert.equal(vendorUrls.length, 0)
  })

  it('06 + FAILED → order FAILED, held for review, failure evidence kept; no credit, balance unchanged', async () => {
    debitOrder(O1)
    vendorReplies = [failedVend(`ref_${O1}`)]
    const s = await reconcilePendingOrders(supabase as any)
    assert.equal(s.failedForReview, 1)
    assert.deepEqual([orders[0]!.status, orders[0]!.financial_status], ['FAILED', 'REVIEW_REQUIRED'])
    assert.equal(orders[0]!.vendor_response.responseCode, '06')
    assert.equal(rpcCalls, 0)
    assert.equal(credits(O1).length, 0)
    assert.equal(balance(), 9_900)
  })

  it('00 + CONFIRMED (doc sample) → COMPLETED, no refund, debit stands', async () => {
    debitOrder(O1)
    vendorReplies = [docSuccess(`ref_${O1}`)]
    const s = await reconcilePendingOrders(supabase as any)
    assert.equal(s.completed, 1)
    assert.equal(orders[0]!.status, 'COMPLETED')
    assert.equal(orders[0]!.vendor_tx_id, '231117000301_77')
    assert.equal(balance(), 9_900)
    assert.equal(credits(O1).length, 0)
  })

  for (const [label, reply] of [
    ['processing (09)', () => pendingVend(`ref_${O1}`, '09')],
    ['awaiting service provider (68)', () => pendingVend(`ref_${O1}`, '68')],
    ['lookup timeout', () => new Error('[GET] timeout')],
    ['HTTP 404 without envelope', () => httpError(404, '')],
    ['HTTP 500', () => httpError(500, '<html>')],
  ] as const) {
    it(`${label} → still PENDING (requeried next run), no refund, no completion`, async () => {
      debitOrder(O1)
      vendorReplies = [reply()]
      const s = await reconcilePendingOrders(supabase as any)
      assert.equal(s.stillPending, 1)
      assert.deepEqual([orders[0]!.status, orders[0]!.financial_status], ['PENDING_FULFILLMENT', 'DEBITED'])
      assert.equal(balance(), 9_900)
      assert.equal(credits(O1).length, 0)
    })
  }

  for (const [label, reply] of [
    ['code 25 (no record)', () => httpError(404, SANDBOX_25)],
    ['code 96', () => ({ error: true, status: 'failed', message: 'System malfunction', responseCode: '96', responseData: { paymentReference: `ref_${O1}`, statusCode: '96' } })],
    ['unknown code 77', () => ({ error: true, status: 'x', message: 'x', responseCode: '77' })],
    ['conflicting 00 + FAILED', () => ({ ...docSuccess(`ref_${O1}`), responseData: { ...docSuccess(`ref_${O1}`).responseData, vendStatus: 'FAILED' } })],
  ] as const) {
    it(`${label} → held for review (stays PENDING_FULFILLMENT), not requeried again, no refund`, async () => {
      debitOrder(O1)
      vendorReplies = [reply(), docSuccess(`ref_${O1}`)]
      const s = await reconcilePendingOrders(supabase as any)
      assert.equal(s.review, 1)
      assert.deepEqual([orders[0]!.status, orders[0]!.financial_status], ['PENDING_FULFILLMENT', 'REVIEW_REQUIRED'])
      assert.equal((await reconcilePendingOrders(supabase as any)).checked, 0)
      assert.equal(rpcCalls, 0)
      assert.equal(balance(), 9_900)
    })
  }

  it('repeated reconciliation → no credit ever; settled / held orders are not requeried', async () => {
    debitOrder(O1)
    vendorReplies = [failedVend(`ref_${O1}`), failedVend(`ref_${O1}`)]
    await reconcilePendingOrders(supabase as any)
    const second = await reconcilePendingOrders(supabase as any)
    assert.equal(second.checked, 0)
    assert.equal(credits(O1).length, 0)
    assert.equal(balance(), 9_900)
  })

  it('already COMPLETED / FAILED orders are never selected', async () => {
    debitOrder(O1, { status: 'COMPLETED' })
    debitOrder(O2, { status: 'FAILED', financial_status: 'REFUNDED' })
    assert.equal((await reconcilePendingOrders(supabase as any)).checked, 0)
  })

  it('never re-sends a vend (lookups only)', async () => {
    debitOrder(O1)
    debitOrder(O2)
    vendorReplies = [pendingVend(`ref_${O1}`, '09'), failedVend(`ref_${O2}`)]
    await reconcilePendingOrders(supabase as any)
    assert.equal(sentVend(), false)
    assert.ok(vendorUrls.every(u => u.includes('/transactions/payment-lookup/?paymentReference=ref_')))
  })
})

// ── Admin refund route and wallet ledger ───────────────────────────────────
describe('POST /api/admin/orders/:id/refund', () => {
  it('non-admin → 403 in body, nothing refunded', async () => {
    debitOrder(O1)
    currentUser = { uid: 'user-1', role: 'user' }
    assert.equal((await refund(O1)).status, 403)
    assert.equal(rpcCalls, 0)
  })

  it('missing or too-short reason → 400', async () => {
    debitOrder(O1)
    assert.equal((await refund(O1, null)).status, 400)
    assert.equal((await refund(O1, 'no')).status, 400)
    assert.equal(rpcCalls, 0)
  })

  it('nonexistent order → 404; invalid id → 400', async () => {
    assert.equal((await refund(O3)).status, 404)
    assert.equal((await refund('not-a-uuid')).status, 400)
  })

  it('recent, completed, already refunded → 409, no credit', async () => {
    debitOrder(O1, { created_at: ago(10) })
    debitOrder(O2, { status: 'COMPLETED' })
    debitOrder(O3, { status: 'FAILED', financial_status: 'REFUNDED' })
    for (const id of [O1, O2, O3])
      assert.equal((await refund(id)).status, 409, id)
    assert.equal(rpcCalls, 0)
    assert.equal(transactions.filter(t => t.type === 'credit').length, 0)
  })

  it('uncertain outcome (09 / 68 / timeout / bare 404) → 409 REFUND_NOT_SAFE, no credit', async () => {
    for (const reply of [pendingVend(`ref_${O1}`, '09'), pendingVend(`ref_${O1}`, '68'), new Error('[GET] timeout'), httpError(404, '')]) {
      orders = []
      wallets.set(USER, 10_000)
      transactions = []
      debitOrder(O1)
      vendorReplies = [reply]
      const r = await refund(O1)
      assert.equal(r.http, 409)
      assert.equal(r.json.error, 'REFUND_NOT_SAFE')
      assert.equal(credits(O1).length, 0)
      assert.equal(balance(), 9_900)
    }
  })

  it('confirmed delivery on the final requery → 409 VENDOR_CONFIRMED_DELIVERY, order COMPLETED, no credit', async () => {
    debitOrder(O1)
    vendorReplies = [docSuccess(`ref_${O1}`)]
    const r = await refund(O1)
    assert.equal(r.json.error, 'VENDOR_CONFIRMED_DELIVERY')
    assert.equal(orders[0]!.status, 'COMPLETED')
    assert.equal(balance(), 9_900)
  })

  it('06 + FAILED → 409 REVERSAL_POLICY_UNCONFIRMED with evidence; FAILED + REVIEW_REQUIRED; repeat still blocked; no credit, no vend', async () => {
    debitOrder(O1, { vendor_response: { stage: 'process-payment', responseCode: '06', message: 'Vend failed', error: null, recordedAt: ago(100) } })
    vendorReplies = [failedVend(`ref_${O1}`)]

    const r = await refund(O1)
    assert.equal(r.http, 409)
    assert.equal(r.json.error, 'REVERSAL_POLICY_UNCONFIRMED')
    assert.equal(r.json.data.evidence.previousVendorResponse.responseCode, '06')
    assert.equal(r.json.data.evidence.requery.status, 'FAILED')
    assert.deepEqual([orders[0]!.status, orders[0]!.financial_status], ['FAILED', 'REVIEW_REQUIRED'])
    assert.ok(logs.some(l => l.includes('"event":"admin.order_refund.result"') && l.includes('"adminUid":"admin-1"') && l.includes('REVERSAL_POLICY_UNCONFIRMED')))

    // Repeat: no requery (stored outcome), still blocked
    const again = await refund(O1)
    assert.equal(again.json.error, 'REVERSAL_POLICY_UNCONFIRMED')
    assert.equal(vendorUrls.length, 1)

    assert.equal(rpcCalls, 0)
    assert.equal(credits(O1).length, 0)
    assert.equal(balance(), 9_900)
    assert.equal(sentVend(), false)
  })

  it('code 25 → 409 REVERSAL_POLICY_UNCONFIRMED, even with confirmNoVendorRecord; held for review; no credit', async () => {
    debitOrder(O1, { vendor_response: { stage: 'payment-lookup', responseCode: null, message: null, error: 'Outcome unknown: fetch failed', recordedAt: ago(100) } })
    vendorReplies = [httpError(404, SANDBOX_25), httpError(404, SANDBOX_25)]

    const first = await refund(O1)
    assert.equal(first.http, 409)
    assert.equal(first.json.error, 'REVERSAL_POLICY_UNCONFIRMED')
    assert.equal(first.json.data.evidence.previousVendorResponse.error, 'Outcome unknown: fetch failed')
    assert.equal(first.json.data.financialStatus, 'REVIEW_REQUIRED')

    const forced = await call('POST', `/api/admin/orders/${O1}/refund`, { reason: 'Never reached CoralPay (placeholder URL)', confirmNoVendorRecord: true })
    assert.equal(forced.http, 409)
    assert.equal(forced.json.error, 'REVERSAL_POLICY_UNCONFIRMED')

    assert.equal(rpcCalls, 0)
    assert.equal(credits(O1).length, 0)
    assert.equal(balance(), 9_900)
    assert.equal(sentVend(), false)
  })

  for (const [label, reply] of [
    ['code 96', () => ({ error: true, status: 'failed', message: 'System malfunction', responseCode: '96' })],
    ['unknown code', () => ({ error: true, status: 'x', message: 'x', responseCode: '77' })],
    ['conflicting 06 + CONFIRMED', () => ({ ...failedVend(`ref_${O1}`), responseData: { ...failedVend(`ref_${O1}`).responseData, vendStatus: 'CONFIRMED' } })],
  ] as const) {
    it(`${label} → 409 REVERSAL_POLICY_UNCONFIRMED, no credit`, async () => {
      debitOrder(O1)
      vendorReplies = [reply()]
      const r = await refund(O1)
      assert.equal(r.json.error, 'REVERSAL_POLICY_UNCONFIRMED')
      assert.equal(rpcCalls, 0)
      assert.equal(balance(), 9_900)
    })
  }

  it('never dispatched → refunded once: exact amount, admin + reason recorded, no vendor call; repeat → 409', async () => {
    debitOrder(O1, { vendor_request: null })
    const r = await refund(O1)
    assert.equal(r.status, 200)
    assert.equal(r.json.data.basis, 'NOT_DISPATCHED')
    assert.equal(vendorUrls.length, 0)
    assert.equal(balance(), 10_000)
    const [credit] = credits(O1)
    assert.equal(credit!.amount, 100)
    assert.equal(transactions.find(t => t.reference === `checkout_key-${O1}`)!.amount, 100)
    assert.match(String(credit!.metadata.error_message), /Admin refund by admin-1 \[NOT_DISPATCHED\]: CoralPay confirmed terminal vend failure/)
    assert.deepEqual([orders[0]!.status, orders[0]!.financial_status], ['FAILED', 'REFUNDED'])

    assert.equal((await refund(O1)).status, 409)
    assert.equal(credits(O1).length, 1)
    assert.equal(balance(), 10_000)
  })

  it('concurrent double refund → exactly one credit (RPC guards + unique refund reference)', async () => {
    debitOrder(O1, { vendor_request: null })
    const results = await Promise.all([refund(O1), refund(O1)])
    assert.equal(results.filter(r => r.status === 200).length, 1)
    assert.equal(credits(O1).length, 1)
    assert.equal(balance(), 10_000)
  })

  it('refund RPC refuses an amount that differs from the order amount; no credit', async () => {
    debitOrder(O1, { vendor_request: null })
    assert.equal(await rollbackOrder(supabase as any, O1, USER, 500, 'wrong amount'), false)
    assert.equal(credits(O1).length, 0)
    assert.equal(balance(), 9_900)
    assert.equal(orders[0]!.status, 'PENDING_FULFILLMENT')
  })
})
