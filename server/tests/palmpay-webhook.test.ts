// PalmPay deposit webhook, through the real route, signature check, schema and
// credit service, against a fake DB whose RPC refuses a reused reference.
// Contract: docs.palmpay.com "Pay In Order Notification".
// Run: pnpm test
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

const g = globalThis as Record<string, any>
const h3 = await import('h3')
g.defineEventHandler = h3.defineEventHandler
g.readBody = h3.readBody
g.setResponseStatus = h3.setResponseStatus

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
g.useRuntimeConfig = () => ({ palmpayPublicKey: publicKey.export({ type: 'spki', format: 'pem' }) })

// ── DB fake ────────────────────────────────────────────────────────────────
let balance: number
let transactions: { reference: string, amount: number, metadata: Record<string, any> }[]
let lookupFails: boolean
let hideExisting: boolean
g.__testSupabase = {
  from: (table: string) => {
    let match: (t: typeof transactions[number]) => boolean = () => true
    const query = {
      select: () => query,
      eq: (column: string, value: string) => {
        if (column === 'reference')
          match = t => t.reference === value
        if (column === 'metadata->>orderNo')
          match = t => t.metadata.orderNo === value
        return query
      },
      limit: async () => lookupFails
        ? { data: null, error: { message: 'timeout' } }
        : { data: hideExisting ? [] : transactions.filter(match), error: null },
      maybeSingle: async () => ({ data: { id: 'va-1', user_id: 'user-1', status: 'Enabled' }, error: null }),
      single: async () => ({ data: table === 'wallets' ? { id: 'wallet-1', balance, status: 'active' } : null, error: null }),
    }
    return query
  },
  rpc: async (_name: string, args: Record<string, any>) => {
    if (transactions.some(t => t.reference === args.p_reference))
      return { error: { code: 'P0001', message: `Duplicate transaction reference: ${args.p_reference}` } }
    balance += args.p_amount
    transactions.push({ reference: args.p_reference, amount: args.p_amount, metadata: args.p_metadata })
    return { error: null }
  },
}

const { generatePalmPaySignature } = await import('#server/utils/palmpay/sign')
const app = h3.createApp()
app.use((await import('#server/api/webhook/palmpay.post')).default)
const handler = h3.toWebHandler(app)

/** Sends a signed notification for a NGN 100 deposit (10,000 kobo) */
async function notify(overrides: Record<string, unknown> = {}, sign?: string) {
  const body: Record<string, unknown> = {
    orderNo: 'ORDER-1',
    orderStatus: 1,
    createdTime: 1,
    updateTime: 1,
    currency: 'NGN',
    orderAmount: 10_000,
    payerAccountNo: '0123456789',
    payerAccountName: 'Ada Obi',
    payerBankName: 'Test Bank',
    virtualAccountNo: '6600000001',
    ...overrides,
  }
  const res = await handler(new Request('http://test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, sign: sign ?? encodeURIComponent(generatePalmPaySignature(body, privatePem)) }),
  }))
  return { status: res.status, text: await res.text() }
}
const ACK = { status: 200, text: 'success' }

beforeEach(() => {
  balance = 0
  transactions = []
  lookupFails = false
  hideExisting = false
  console.warn = () => {}
  console.error = () => {}
})

describe('POST /api/webhook/palmpay', () => {
  it('credits kobo as naira and answers with the plain text "success"', async () => {
    assert.deepEqual(await notify(), ACK)
    assert.equal(balance, 100)
    assert.equal(transactions[0]!.reference, 'ORDER-1')
  })

  it('keeps the kobo part, and accepts numbers sent as strings', async () => {
    assert.deepEqual(await notify({ orderAmount: '10050', orderStatus: '1' }), ACK)
    assert.equal(balance, 100.5)
  })

  it('two deposits with the same payer reference are both credited', async () => {
    await notify({ orderNo: 'ORDER-1', reference: 'rent' })
    await notify({ orderNo: 'ORDER-2', reference: 'rent' })
    assert.equal(balance, 200)
  })

  it('a resent notification is acknowledged and credited once', async () => {
    await notify()
    assert.deepEqual(await notify(), ACK)
    assert.equal(balance, 100)
  })

  it('two copies at the same time: the database refuses the second, which is still acknowledged', async () => {
    await notify()
    hideExisting = true
    assert.deepEqual(await notify(), ACK)
    assert.equal(balance, 100)
  })

  it('an order credited by the old code under the payer reference is not credited again', async () => {
    transactions = [{ reference: 'rent', amount: 10_000, metadata: { orderNo: 'ORDER-1' } }]
    assert.deepEqual(await notify({ reference: 'rent' }), ACK)
    assert.equal(balance, 0)
  })

  it('only a successful order is credited: failed is acknowledged, the rest are retried', async () => {
    assert.deepEqual(await notify({ orderStatus: 2 }), ACK)
    for (const orderStatus of [0, 3])
      assert.equal((await notify({ orderStatus })).status, 409)
    assert.equal((await notify({ orderStatus: undefined })).status, 400)
    assert.equal(balance, 0)
  })

  it('rejects a bad signature, a missing orderNo and bad amounts with a real error status', async () => {
    assert.equal((await notify({}, 'bm90LXZhbGlk')).status, 401)
    assert.equal((await notify({ orderNo: '' })).status, 400)
    for (const orderAmount of [0, -100, 10.5, 'abc'])
      assert.equal((await notify({ orderAmount })).status, 400)
    assert.equal(balance, 0)
  })

  it('if the duplicate check fails, nothing is credited and PalmPay retries', async () => {
    lookupFails = true
    assert.equal((await notify()).status, 500)
    assert.equal(balance, 0)
  })
})
