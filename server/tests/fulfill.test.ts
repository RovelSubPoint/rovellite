// Fulfillment orchestrator (server/tasks/fulfill.ts) against fake vendor
// adapters, and the CoralPay vend flow (server/utils/coralpay/vend.ts) against
// a mocked $fetch. Run: pnpm test
import type { VendorAdapter, VendResult } from '#server/utils/fulfillment/types'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

// ── Nuxt/Nitro globals and fast polling ────────────────────────────────────
const g = globalThis as Record<string, any>
g.useRuntimeConfig = () => ({ CORALPAY_USERNAME: 'u', CORALPAY_PASSWORD: 'p', CORALPAY_SANDBOX_BASE_URL: 'https://sandbox.coralpay.test/coralpay-vas/api' })
const realSetTimeout = globalThis.setTimeout
g.setTimeout = (fn: () => void, ms?: number) => realSetTimeout(fn, (ms ?? 0) >= 10_000 ? 0 : ms)

// ── Minimal Supabase fake: one order, records updates and RPCs ─────────────
let order: { status: string }
let updates: Record<string, any>[]
let rpcCalls: { name: string, args: Record<string, any> }[]
let failCompletedWrite: boolean
let failRefund: boolean
let claim: 'ok' | 'taken' | 'write failed' = 'ok'

const supabase = {
  from: () => {
    let patch: Record<string, any> | null = null
    const query = {
      select: () => query,
      eq: () => query,
      is: () => query,
      update: (p: Record<string, any>) => {
        patch = p
        return query
      },
      single: async () => ({ data: order, error: null }),
      then: (resolve: (v: unknown) => void) => {
        if (patch?.status === 'COMPLETED' && failCompletedWrite)
          return resolve({ error: { message: 'write failed' } })
        if (patch?.vendor_request && claim !== 'ok')
          return resolve(claim === 'taken' ? { data: [], error: null } : { data: null, error: { message: 'write failed' } })
        if (patch)
          updates.push(patch)
        resolve({ data: [{ id: 'order-1' }], error: null })
      },
    }
    return query
  },
  rpc: async (name: string, args: Record<string, any>) => {
    if (name === 'credit_order_cashback') // not a refund; see cashback.test.ts
      return { data: { result: 'NONE', amount: 0 }, error: null }
    rpcCalls.push({ name, args })
    if (failRefund)
      return { data: null, error: { message: 'boom' } }
    return { data: { success: true }, error: null }
  },
} as any

const { fulfillOrder } = await import('#server/tasks/fulfill')
const { vendCoralPay } = await import('#server/utils/coralpay/vend')

const PAYLOAD = {
  orderId: 'order-1',
  userId: 'user-1',
  planId: 'plan-1',
  targetIdentifier: '08030000000',
  amount: 100,
  serviceProvider: 'FAKE',
  planName: 'MTN VTU',
}

function adapterReturning(result: VendResult | Error): VendorAdapter & { calls: number } {
  const adapter = {
    calls: 0,
    async vend() {
      adapter.calls++
      if (result instanceof Error)
        throw result
      return result
    },
    async requery(): Promise<VendResult> {
      throw new Error('not used by fulfillOrder')
    },
  }
  return adapter
}

const silence = { warn: console.warn, error: console.error }
beforeEach(() => {
  order = { status: 'PENDING_FULFILLMENT' }
  updates = []
  rpcCalls = []
  failCompletedWrite = false
  failRefund = false
  console.warn = () => {}
  console.error = () => {}
})
process.on('exit', () => Object.assign(console, silence))

describe('claiming an order before it is sent', () => {
  /** Sends only if the request could be saved, like the real adapters */
  const sender = () => {
    const adapter = {
      sent: 0,
      async vend(_: unknown, __: unknown, hooks: any): Promise<VendResult> {
        await hooks.onRequest({ paymentReference: 'ref_order-1' })
        adapter.sent++
        return { status: 'SUCCESS', vendorTxId: 'v1', token: null, raw: null }
      },
      requery: async (): Promise<VendResult> => { throw new Error('not used') },
    }
    return adapter
  }

  it('an order another run already sent is not sent again and not refunded', async () => {
    claim = 'taken'
    const adapter = sender()
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapter })
    claim = 'ok'
    assert.equal(adapter.sent, 0)
    assert.equal(rpcCalls.length, 0)
    assert.equal(updates.length, 0)
  })

  it('if the request cannot be saved, nothing is sent and the customer is refunded', async () => {
    claim = 'write failed'
    const adapter = sender()
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapter })
    claim = 'ok'
    assert.equal(adapter.sent, 0)
    assert.deepEqual(rpcCalls.map(c => c.name), ['reverse_subscription_debit'])
  })

  it('a delivered order is no longer held for review', async () => {
    await fulfillOrder(supabase, PAYLOAD, { FAKE: sender() })
    assert.equal(updates.find(u => u.status === 'COMPLETED')!.financial_status, 'DEBITED')
  })
})

describe('fulfillOrder (orchestrator)', () => {
  it('success → COMPLETED with vendor tx id, token and payload; no refund', async () => {
    const fake = adapterReturning({ status: 'SUCCESS', vendorTxId: 'tx-9', token: 'TK', raw: { vendStatus: 'CONFIRMED' } })
    await fulfillOrder(supabase, PAYLOAD, { FAKE: fake })
    const done = updates.find(u => u.status === 'COMPLETED')!
    assert.equal(done.vendor_tx_id, 'tx-9')
    assert.equal(done.fulfillment_token, 'TK')
    assert.deepEqual(done.vendor_response, { vendStatus: 'CONFIRMED' })
    assert.equal(rpcCalls.length, 0)
  })

  it('pending → reconciliation flag, never a refund', async () => {
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapterReturning({ status: 'PENDING', vendorTxId: null, token: null, raw: null }) })
    assert.match(updates.at(-1)!.error_message, /awaiting reconciliation/)
    assert.equal(rpcCalls.length, 0)
  })

  it('failed (06) → refunded once with the vendor reason (VENDOR_FAILED)', async () => {
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapterReturning({ status: 'FAILED', vendorTxId: null, token: null, raw: null, reason: 'Invalid number' }) })
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0]!.name, 'reverse_subscription_debit')
    assert.equal(rpcCalls[0]!.args.p_amount, 100)
    assert.equal(rpcCalls[0]!.args.p_error_message, '[VENDOR_FAILED] Invalid number')
  })

  it('failed (06) but the refund itself fails → FAILED + REVIEW_REQUIRED, so an admin can refund it', async () => {
    failRefund = true
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapterReturning({ status: 'FAILED', vendorTxId: null, token: null, raw: null, reason: 'Invalid number' }) })
    const held = updates.at(-1)!
    assert.equal(held.status, 'FAILED')
    assert.equal(held.financial_status, 'REVIEW_REQUIRED')
    assert.match(held.error_message, /REFUND_FAILED.*Invalid number/)
  })

  it('review required (25 / unknown) → stays pending, REVIEW_REQUIRED, never refunded', async () => {
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapterReturning({ status: 'REVIEW_REQUIRED', vendorTxId: null, token: null, raw: null, reason: 'code 25' }) })
    assert.equal(rpcCalls.length, 0)
    const held = updates.at(-1)!
    assert.equal(held.status, undefined)
    assert.equal(held.financial_status, 'REVIEW_REQUIRED')
  })

  it('adapter throws before dispatch → refunded (NOT_DISPATCHED)', async () => {
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapterReturning(new Error('missing packageSlug')) })
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0]!.name, 'reverse_subscription_debit')
    assert.equal(rpcCalls[0]!.args.p_amount, 100)
    assert.equal(rpcCalls[0]!.args.p_error_message, '[NOT_DISPATCHED] missing packageSlug')
  })

  it('unknown provider → refunded', async () => {
    await fulfillOrder(supabase, { ...PAYLOAD, serviceProvider: 'NOPE' }, {})
    assert.equal(rpcCalls.length, 1)
    assert.match(rpcCalls[0]!.args.p_error_message, /Unknown service provider/)
  })

  it('order already COMPLETED or FAILED → adapter never called', async () => {
    for (const status of ['COMPLETED', 'FAILED']) {
      order = { status }
      const fake = adapterReturning({ status: 'SUCCESS', vendorTxId: null, token: null, raw: null })
      await fulfillOrder(supabase, PAYLOAD, { FAKE: fake })
      assert.equal(fake.calls, 0, status)
    }
  })

  it('success but the COMPLETED write fails → flagged, never refunded (value was delivered)', async () => {
    failCompletedWrite = true
    await fulfillOrder(supabase, PAYLOAD, { FAKE: adapterReturning({ status: 'SUCCESS', vendorTxId: 'tx-9', token: null, raw: {} }) })
    assert.equal(rpcCalls.length, 0)
    assert.match(updates.at(-1)!.error_message, /awaiting reconciliation/)
  })
})

// ── CoralPay vend flow ─────────────────────────────────────────────────────
describe('vendCoralPay', () => {
  const REF = 'ref_order-1'
  const REQUEST = { paymentReference: REF, customerId: '08030000000', packageSlug: 'mtn_vtu', amount: 100, customerName: 'T', phoneNumber: '08030000000', email: 't@example.com' }
  const vendReply = (code: string, vendStatus: string) => ({
    error: code !== '00' && code !== '09',
    status: 'x',
    message: `code ${code}`,
    responseCode: code,
    responseData: { transactionId: 'tx-1', statusCode: code, vendStatus, paymentReference: REF },
  })

  let replies: unknown[]
  let urls: string[]
  let requests: unknown[]
  let interactions: { stage: string, attempt?: number, error?: string }[]
  const hooks = {
    onRequest: async (r: unknown) => void requests.push(r),
    onVendorResponse: async (i: any) => void interactions.push(i),
  }

  beforeEach(() => {
    replies = []
    urls = []
    requests = []
    interactions = []
    g.$fetch = async (url: string) => {
      urls.push(url)
      const reply = replies.shift() ?? new Error('[GET] timeout')
      if (reply instanceof Error)
        throw reply
      return reply
    }
  })

  it('00 + CONFIRMED on the vend → SUCCESS, no lookups; request saved first', async () => {
    replies = [vendReply('00', 'CONFIRMED')]
    const r = await vendCoralPay(REQUEST, hooks)
    assert.equal(r.status, 'SUCCESS')
    assert.equal(r.vendorTxId, 'tx-1')
    assert.equal(urls.length, 1)
    assert.equal((requests[0] as any).channel, 'WEB')
  })

  it('09 then lookups 09 → 00 → SUCCESS after 2 lookups', async () => {
    replies = [vendReply('09', 'PENDING'), vendReply('09', 'PENDING'), vendReply('00', 'CONFIRMED')]
    const r = await vendCoralPay(REQUEST, hooks)
    assert.equal(r.status, 'SUCCESS')
    assert.equal(urls.filter(u => u.includes('payment-lookup')).length, 2)
    assert.deepEqual(interactions.map(i => i.stage), ['process-payment', 'payment-lookup', 'payment-lookup'])
  })

  it('vend timeout → lookup 06 + FAILED → FAILED', async () => {
    replies = [new Error('[POST] timeout'), vendReply('06', 'FAILED')]
    const r = await vendCoralPay(REQUEST, hooks)
    assert.equal(r.status, 'FAILED')
    assert.match(interactions[0]!.error!, /Outcome unknown/)
  })

  it('96 on the vend, then a lookup 00 + CONFIRMED → SUCCESS (seen on the sandbox: refunding a 96 would pay twice)', async () => {
    replies = [{ error: true, status: 'failed', message: 'Unable to acquire JDBC Connection', responseCode: '96' }, vendReply('00', 'CONFIRMED')]
    assert.equal((await vendCoralPay(REQUEST, hooks)).status, 'SUCCESS')
  })

  it('payment refused outright (06, no vend data) → FAILED immediately with CoralPay\'s reason, no lookups', async () => {
    replies = [{ error: true, status: 'failed', message: 'Invalid Package Amount!', responseCode: '06' }]
    const r = await vendCoralPay(REQUEST, hooks)
    assert.equal(r.status, 'FAILED')
    assert.equal(r.reason, 'Invalid Package Amount!')
    assert.equal(urls.length, 1)
  })

  it('96 on the vend, lookups time out → keeps polling 4 times, then PENDING (rechecked later)', async () => {
    replies = [vendReply('96', 'PENDING')]
    const r = await vendCoralPay(REQUEST, hooks)
    assert.equal(r.status, 'PENDING')
    assert.equal(interactions.at(-1)!.attempt, 4)
  })

  it('25 on the vend, then a lookup 00 + CONFIRMED → SUCCESS (polling continues through review codes)', async () => {
    replies = [vendReply('25', ''), vendReply('25', ''), vendReply('00', 'CONFIRMED')]
    const r = await vendCoralPay(REQUEST, hooks)
    assert.equal(r.status, 'SUCCESS')
    assert.equal(urls.filter(u => u.includes('payment-lookup')).length, 2)
  })

  it('09 on the vend, lookups time out → PENDING (no reply is never review or failure)', async () => {
    replies = [vendReply('09', 'PENDING')]
    const r = await vendCoralPay(REQUEST, hooks)
    assert.equal(r.status, 'PENDING')
    assert.equal(interactions.at(-1)!.attempt, 4)
  })

  it('06 + FAILED on the vend → FAILED immediately', async () => {
    replies = [vendReply('06', 'FAILED')]
    assert.equal((await vendCoralPay(REQUEST, hooks)).status, 'FAILED')
    assert.equal(urls.length, 1)
  })

  it('requeryCoralPay: lookup 25 → REVIEW_REQUIRED; 09 → PENDING; timeout → PENDING', async () => {
    const { requeryCoralPay } = await import('#server/utils/coralpay/vend')
    replies = [{ error: true, status: 'failed', message: 'No transaction found with identity', responseCode: '25' }, vendReply('09', 'PENDING'), new Error('[GET] timeout')]
    const notFound = await requeryCoralPay(REF, hooks)
    assert.equal(notFound.status, 'REVIEW_REQUIRED')
    assert.match(notFound.reason!, /no record.*25/)
    assert.equal((await requeryCoralPay(REF, hooks)).status, 'PENDING')
    assert.equal((await requeryCoralPay(REF, hooks)).status, 'PENDING')
    assert.equal(urls.filter(u => u.includes('process-payment')).length, 0)
  })

  it('invalid payload → throws before dispatch', async () => {
    await assert.rejects(vendCoralPay({ ...REQUEST, amount: 0 }, hooks), { name: 'ZodError' })
    assert.equal(urls.length, 0)
  })

  // ── CoralPay adapter: plan + user → vend request ─────────────────────────
  describe('coralPayAdapter', () => {
    /** Stub answering .from(table).select().eq().single() with one row per table */
    const rowsDb = (rows: Record<string, unknown>) => ({
      from: (table: string) => {
        const q = { select: () => q, eq: () => q, single: async () => ({ data: rows[table] ?? null, error: rows[table] ? null : { message: 'not found' } }) }
        return q
      },
    }) as any
    const ORDER = { orderId: 'order-1', userId: 'user-1', planId: 'plan-1', targetIdentifier: '08030000000', amount: 100 }
    const USER = { phone_number: '+2348012345678', full_name: 'Test User', email: 't@example.com' }

    it('sends the plan packageSlug, the target as customerId and the user contact', async () => {
      const { coralPayAdapter } = await import('#server/utils/fulfillment/providers')
      replies = [vendReply('00', 'CONFIRMED')]
      await coralPayAdapter.vend(rowsDb({ subscription_plans: { metadata: { coralpay: { packageSlug: 'mtn_vtu', packageId: 6 } } }, users: USER }), ORDER, hooks)
      const sent = requests[0] as Record<string, unknown>
      assert.equal(sent.packageSlug, 'mtn_vtu')
      assert.equal('packageId' in sent, false)
      assert.equal(sent.customerId, '08030000000')
      assert.equal(sent.phoneNumber, USER.phone_number)
      assert.equal(sent.email, USER.email)
    })

    it('user without email or name → still vends (fields omitted)', async () => {
      const { coralPayAdapter } = await import('#server/utils/fulfillment/providers')
      replies = [vendReply('00', 'CONFIRMED')]
      const r = await coralPayAdapter.vend(rowsDb({ subscription_plans: { metadata: { coralpay: { packageSlug: 'mtn_vtu' } } }, users: { ...USER, email: '', full_name: '' } }), ORDER, hooks)
      assert.equal(r.status, 'SUCCESS')
      const sent = requests[0] as Record<string, unknown>
      assert.equal('email' in sent, false)
      assert.equal('customerName' in sent, false)
    })

    it('plan with only packageId → sends packageId; neither → throws before dispatch', async () => {
      const { coralPayAdapter } = await import('#server/utils/fulfillment/providers')
      replies = [vendReply('00', 'CONFIRMED')]
      await coralPayAdapter.vend(rowsDb({ subscription_plans: { metadata: { coralpay: { packageId: 6 } } }, users: USER }), ORDER, hooks)
      assert.equal((requests[0] as Record<string, unknown>).packageId, 6)
      await assert.rejects(coralPayAdapter.vend(rowsDb({ subscription_plans: { metadata: {} }, users: USER }), ORDER, hooks), /packageSlug\/packageId/)
      assert.equal(urls.length, 1)
    })

    it('user without phone number → throws before dispatch', async () => {
      const { coralPayAdapter } = await import('#server/utils/fulfillment/providers')
      await assert.rejects(coralPayAdapter.vend(rowsDb({ subscription_plans: { metadata: { coralpay: { packageSlug: 'mtn_vtu' } } }, users: { ...USER, phone_number: '' } }), ORDER, hooks), /phone number/)
      assert.equal(urls.length, 0)
    })
  })
})
