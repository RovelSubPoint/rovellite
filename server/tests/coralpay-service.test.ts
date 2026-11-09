// CoralPay service layer (server/utils/coralpay-service.ts) against a mocked
// $fetch: response-code interpretation, outcome-unknown wrapping, payload
// validation and the "never cache a vendor error" rules. Run: pnpm test
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

// ── Nuxt/Nitro globals the service expects ─────────────────────────────────
const g = globalThis as Record<string, any>
let config: Record<string, string> = {}
g.useRuntimeConfig = () => config
const storage = new Map<string, unknown>()
g.useStorage = () => ({
  getItem: async (k: string) => storage.get(k) ?? null,
  setItem: async (k: string, v: unknown) => void storage.set(k, v),
  hasItem: async (k: string) => storage.has(k),
  removeItem: async (k: string) => void storage.delete(k),
  getKeys: async (p: string) => [...storage.keys()].filter(k => k.startsWith(p)),
})

// ── $fetch mock: queue a reply (or an Error to throw) per call ─────────────
let replies: unknown[]
let calls: { url: string, opts: Record<string, any> }[]
g.$fetch = async (url: string, opts: Record<string, any>) => {
  calls.push({ url, opts })
  const reply = replies.shift()
  if (reply instanceof Error)
    throw reply
  return reply
}

function reply(responseCode: string, extra: Record<string, unknown> = {}) {
  return {
    error: responseCode !== '00' && responseCode !== '09' && responseCode !== '68',
    status: 'x',
    message: `code ${responseCode}`,
    responseCode,
    responseData: { transactionId: 'tx-1', ...extra },
  }
}

const {
  CoralPayOutcomeUnknownError,
  customerLookup,
  getPackagesByBillerSlug,
  interpretResponse,
  paymentLookup,
  processPayment,
} = await import('#server/utils/coralpay-service')

const PAYMENT = {
  paymentReference: 'ref_order-1',
  customerId: '08030000000',
  packageSlug: 'mtn-vtup',
  channel: 'WEB' as const,
  amount: 100,
  customerName: 'Test User',
  phoneNumber: '08030000000',
  email: 'test@example.com',
}

beforeEach(() => {
  config = { CORALPAY_USERNAME: 'u', CORALPAY_PASSWORD: 'p' }
  storage.clear()
  replies = []
  calls = []
})

describe('interpretResponse (ISO 8583)', () => {
  it('00 with error=false → COMPLETE, carries transactionId and token', () => {
    const r = interpretResponse(reply('00', { token: 'TOKEN-123' }) as any)
    assert.equal(r.action, 'COMPLETE')
    assert.equal(r.transactionId, 'tx-1')
    assert.equal(r.token, 'TOKEN-123')
  })

  it('rechargeToken is used when token is absent', () => {
    assert.equal(interpretResponse(reply('00', { rechargeToken: 'RT-9' }) as any).token, 'RT-9')
  })

  it('00 but error=true is not treated as success', () => {
    const r = interpretResponse({ ...reply('00'), error: true } as any)
    assert.notEqual(r.action, 'COMPLETE')
  })

  it('09 and 68 → POLL', () => {
    for (const code of ['09', '68'])
      assert.equal(interpretResponse(reply(code) as any).action, 'POLL', code)
  })

  it('06, 25, 96 → FAIL', () => {
    for (const code of ['06', '25', '96'])
      assert.equal(interpretResponse(reply(code) as any).action, 'FAIL', code)
  })

  it('unknown or missing code → POLL (never refund on an unknown outcome)', () => {
    assert.equal(interpretResponse(reply('77') as any).action, 'POLL')
    assert.equal(interpretResponse({ ...reply(''), responseData: {} } as any).action, 'POLL')
  })

  it('falls back to responseData.statusCode when responseCode is empty', () => {
    const r = interpretResponse({ ...reply(''), error: false, responseData: { statusCode: '00' } } as any)
    assert.equal(r.action, 'COMPLETE')
  })
})

describe('processPayment', () => {
  it('sends a Basic-auth POST to /transactions/process-payment', async () => {
    replies = [reply('00')]
    const res = await processPayment(PAYMENT)
    assert.equal(res.responseCode, '00')
    assert.equal(calls.length, 1)
    assert.match(calls[0]!.url, /\/transactions\/process-payment$/)
    assert.equal(calls[0]!.opts.method, 'POST')
    assert.equal(calls[0]!.opts.headers.Authorization, `Basic ${Buffer.from('u:p').toString('base64')}`)
    assert.equal(calls[0]!.opts.body.amount, 100)
  })

  it('timeout / network error → CoralPayOutcomeUnknownError with the reference', async () => {
    replies = [new Error('[POST] timeout')]
    await assert.rejects(processPayment(PAYMENT), (e: any) =>
      e instanceof CoralPayOutcomeUnknownError && e.paymentReference === 'ref_order-1')
  })

  it('vendor HTTP error (statusCode) → also outcome unknown', async () => {
    replies = [Object.assign(new Error('Bad Gateway'), { statusCode: 502 })]
    await assert.rejects(processPayment(PAYMENT), CoralPayOutcomeUnknownError)
  })

  it('invalid payload → validation error, nothing sent', async () => {
    await assert.rejects(processPayment({ ...PAYMENT, amount: 0 }), (e: any) =>
      !(e instanceof CoralPayOutcomeUnknownError) && e.name === 'ZodError')
    await assert.rejects(processPayment({ ...PAYMENT, email: 'not-an-email' }), { name: 'ZodError' })
    assert.equal(calls.length, 0)
  })

  it('missing credentials → 500 before dispatch (safe to refund), nothing sent', async () => {
    config = {}
    await assert.rejects(processPayment(PAYMENT), (e: any) =>
      !(e instanceof CoralPayOutcomeUnknownError) && e.statusCode === 500)
    assert.equal(calls.length, 0)
  })

  it('is never cached: two calls → two vendor requests', async () => {
    replies = [reply('00'), reply('00')]
    await processPayment(PAYMENT)
    await processPayment(PAYMENT)
    assert.equal(calls.length, 2)
  })
})

describe('paymentLookup', () => {
  it('queries by paymentReference, uncached', async () => {
    replies = [reply('09'), reply('00')]
    assert.equal((await paymentLookup({ paymentReference: 'ref_order-1' })).responseCode, '09')
    assert.equal((await paymentLookup({ paymentReference: 'ref_order-1' })).responseCode, '00')
    assert.match(calls[0]!.url, /\/transactions\/payment-lookup\?paymentReference=ref_order-1$/)
    assert.equal(calls.length, 2)
  })

  it('requires paymentReference or transactionId', async () => {
    await assert.rejects(paymentLookup({}), { name: 'ZodError' })
    assert.equal(calls.length, 0)
  })

  it('network failure → 502 "temporarily unavailable"', async () => {
    replies = [new Error('fetch failed')]
    await assert.rejects(paymentLookup({ transactionId: 'tx-1' }), { statusCode: 502 })
  })
})

describe('customerLookup caching', () => {
  const LOOKUP = { billerSlug: 'IKEDC_PREPAID', customerId: '1234567890', productName: 'prepaid' }

  it('a successful lookup is cached (second call makes no request)', async () => {
    replies = [reply('00')]
    await customerLookup(LOOKUP)
    const second = await customerLookup(LOOKUP)
    assert.equal(second.responseCode, '00')
    assert.equal(calls.length, 1)
  })

  it('a vendor error response is returned but never cached', async () => {
    replies = [{ ...reply('96'), error: true }, reply('00')]
    assert.equal((await customerLookup(LOOKUP)).error, true)
    assert.equal((await customerLookup(LOOKUP)).responseCode, '00')
    assert.equal(calls.length, 2)
  })

  it('different productName → separate cache entry', async () => {
    replies = [reply('00'), reply('00')]
    await customerLookup(LOOKUP)
    await customerLookup({ ...LOOKUP, productName: 'postpaid' })
    assert.equal(calls.length, 2)
  })
})

describe('getPackagesByBillerSlug', () => {
  it('vendor error → throws 502 and caches nothing (sync never sees "no packages")', async () => {
    replies = [{ error: true, status: 'x', message: 'down', responseCode: '96', responseData: [] }]
    await assert.rejects(getPackagesByBillerSlug('MTN_NIGERIA'), { statusCode: 502 })
    assert.equal(storage.size, 0)
  })

  it('success → packages returned and cached', async () => {
    replies = [{ error: false, status: 'ok', message: 'ok', responseCode: '00', responseData: [{ slug: 'mtn-1gb' }] }]
    assert.equal((await getPackagesByBillerSlug('MTN_NIGERIA')).length, 1)
    assert.equal((await getPackagesByBillerSlug('MTN_NIGERIA')).length, 1)
    assert.equal(calls.length, 1)
  })
})
