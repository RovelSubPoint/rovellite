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

/** What ofetch throws on a non-2xx reply: the message embeds the URL, the parsed body is `data`. */
function httpError(statusCode: number, data: unknown) {
  return Object.assign(new Error(`[GET] "https://sandbox.coralpay.test/coralpay-vas/api/x": ${statusCode}`), { name: 'FetchError', statusCode, data })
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
  paymentLookup,
  processPayment,
} = await import('#server/utils/coralpay-service')
const { classifyCoralPayResponse, extractVendToken } = await import('#server/utils/coralpay/response-classifier')

const SANDBOX_URL = 'https://sandbox.coralpay.test/coralpay-vas/api'
const PRODUCTION_URL = 'https://vas.coralpay.test/coralpay-vas/api'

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
  config = { CORALPAY_USERNAME: 'u', CORALPAY_PASSWORD: 'p', CORALPAY_SANDBOX_BASE_URL: SANDBOX_URL, CORALPAY_BASE_URL: PRODUCTION_URL }
  storage.clear()
  replies = []
  calls = []
})

describe('classifyCoralPayResponse (VAS API v1.9.3)', () => {
  const REF = 'ref_order-1'
  /** A vend reply with vendStatus + statusCode, as the doc and sandbox return it */
  const vend = (code: string, vendStatus: string, extra: Record<string, unknown> = {}) =>
    ({ ...reply(code, { statusCode: code, vendStatus, paymentReference: REF, ...extra }), error: code !== '00' && code !== '09' && code !== '68' }) as any
  const classify = (response: unknown, ref: string | undefined = REF) => classifyCoralPayResponse(response as any, ref).classification

  it('00 + CONFIRMED + error false + same reference → SUCCESS, carries transactionId', () => {
    const r = classifyCoralPayResponse(vend('00', 'CONFIRMED'), REF)
    assert.equal(r.classification, 'SUCCESS')
    assert.equal(r.transactionId, 'tx-1')
  })

  it('06 + FAILED → FAILURE', () => {
    assert.equal(classify(vend('06', 'FAILED')), 'FAILURE')
  })

  it('a payment refused outright (real sandbox reply: 06, no vend data) → FAILURE, but only as the answer to the payment', () => {
    const refused = { error: true, status: 'failed', message: 'Invalid Package Amount!', responseCode: '06' } as any
    const onPayment = classifyCoralPayResponse(refused, REF, 'process-payment')
    assert.equal(onPayment.classification, 'FAILURE')
    assert.equal(onPayment.reason, 'Invalid Package Amount!')
    assert.equal(classifyCoralPayResponse(refused, REF, 'payment-lookup').classification, 'REVIEW_REQUIRED')
    assert.equal(classifyCoralPayResponse({ ...refused, error: false }, REF, 'process-payment').classification, 'REVIEW_REQUIRED')
  })

  it('09 / 68 with PENDING, AWAITING_SERVICE_PROVIDER or no vendStatus → PENDING', () => {
    for (const code of ['09', '68']) {
      for (const status of ['PENDING', 'AWAITING_SERVICE_PROVIDER'])
        assert.equal(classify(vend(code, status)), 'PENDING', `${code}/${status}`)
      assert.equal(classify(reply(code)), 'PENDING', code)
    }
  })

  it('96 and 05 → PENDING: neither says how the vend ended (a sandbox 96 became 00 CONFIRMED)', () => {
    for (const code of ['96', '05']) {
      assert.equal(classify(reply(code)), 'PENDING', code)
      assert.equal(classifyCoralPayResponse(reply(code) as any, REF, 'process-payment').classification, 'PENDING', code)
    }
    assert.equal(classify(vend('96', 'PENDING')), 'PENDING')
    assert.equal(classify(vend('96', 'CONFIRMED')), 'REVIEW_REQUIRED', '96 + CONFIRMED conflict')
  })

  it('25 → REVIEW_REQUIRED', () => {
    assert.equal(classify(reply('25')), 'REVIEW_REQUIRED')
    assert.match(classifyCoralPayResponse(reply('25') as any, REF).reason, /no record.*25/)
  })

  it('unknown or missing code → REVIEW_REQUIRED', () => {
    assert.equal(classify(reply('77')), 'REVIEW_REQUIRED')
    assert.equal(classify({ ...reply(''), responseData: {} }), 'REVIEW_REQUIRED')
  })

  it('conflicting indicators → REVIEW_REQUIRED', () => {
    assert.equal(classify(vend('00', 'FAILED')), 'REVIEW_REQUIRED', '00 + FAILED')
    assert.equal(classify(vend('06', 'CONFIRMED')), 'REVIEW_REQUIRED', '06 + CONFIRMED')
    assert.equal(classify(vend('00', 'PENDING')), 'REVIEW_REQUIRED', '00 + PENDING')
    assert.equal(classify(vend('09', 'CONFIRMED')), 'REVIEW_REQUIRED', '09 + CONFIRMED')
    assert.equal(classify(vend('09', 'FAILED')), 'REVIEW_REQUIRED', '09 + FAILED')
    assert.equal(classify({ ...vend('00', 'CONFIRMED'), error: true }), 'REVIEW_REQUIRED', 'error true')
    assert.equal(classify(reply('06')), 'REVIEW_REQUIRED', '06 without vendStatus')
  })

  it('00 without vendStatus → REVIEW_REQUIRED: 00 alone is never proof of delivery (vendStatus is mandatory)', () => {
    assert.equal(classify({ ...reply('00'), error: false }), 'REVIEW_REQUIRED')
  })

  it('a different paymentReference → REVIEW_REQUIRED, even when CONFIRMED', () => {
    const r = classifyCoralPayResponse(vend('00', 'CONFIRMED', { paymentReference: 'ref_other' }), REF)
    assert.equal(r.classification, 'REVIEW_REQUIRED')
    assert.match(r.reason, /mismatch/)
  })

  it('paid and narration are ignored', () => {
    assert.equal(classify(vend('00', 'CONFIRMED', { paid: false, narration: 'Vend transaction failed' })), 'SUCCESS')
    assert.equal(classify(vend('06', 'FAILED', { paid: true, narration: 'Successful' })), 'FAILURE')
  })

  it('the vend code is responseData.statusCode, falling back to the envelope responseCode', () => {
    assert.equal(classify({ ...reply('00'), error: false, responseData: { statusCode: '09', vendStatus: 'PENDING', paymentReference: REF } }), 'PENDING')
    assert.equal(classify({ ...reply(''), error: false, responseData: { statusCode: '00', vendStatus: 'CONFIRMED' } }), 'SUCCESS')
  })

  it('token comes from tokenData.stdToken.value (doc IKEDC sample)', () => {
    const r = classifyCoralPayResponse(vend('00', 'CONFIRMED', { tokenData: { stdToken: { value: '53268833131286689562', units: '16.3' } } }), REF)
    assert.equal(r.token, '53268833131286689562')
    assert.equal(extractVendToken({ tokenData: {} } as any), undefined)
  })
})

describe('processPayment', () => {
  it('sends payments one at a time: CoralPay rejects parallel calls', async () => {
    const mocked = g.$fetch
    let active = 0
    let most = 0
    let failed = false
    g.$fetch = async () => {
      most = Math.max(most, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      if (!failed) {
        failed = true
        throw new Error('timeout') // a failed call must not block the next ones
      }
      return { error: false, status: 'success', message: '', responseCode: '09', responseData: {} }
    }
    const results = await Promise.allSettled([1, 2, 3].map(n => processPayment({ ...PAYMENT, paymentReference: `ref_${n}` })))
    g.$fetch = mocked
    assert.equal(most, 1)
    assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled'])
  })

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

  it('vendor HTTP error carrying an envelope → returned for classification (06 + FAILED)', async () => {
    replies = [httpError(400, { error: true, status: 'failed', message: 'Vend failed', responseCode: '06', responseData: { statusCode: '06', vendStatus: 'FAILED', paymentReference: 'ref_order-1' } })]
    const res = await processPayment(PAYMENT)
    assert.equal(classifyCoralPayResponse(res, 'ref_order-1').classification, 'FAILURE')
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

  it('paymentReference over 100 characters → validation error, nothing sent', async () => {
    await assert.rejects(processPayment({ ...PAYMENT, paymentReference: 'r'.repeat(101) }), { name: 'ZodError' })
    assert.equal(calls.length, 0)
  })

  it('packageId alone is valid; neither packageSlug nor packageId → validation error', async () => {
    const { packageSlug: _slug, ...withoutSlug } = PAYMENT
    replies = [reply('00')]
    await processPayment({ ...withoutSlug, packageId: 6 })
    assert.equal(calls[0]!.opts.body.packageId, 6)
    await assert.rejects(processPayment(withoutSlug), { name: 'ZodError' })
    assert.equal(calls.length, 1)
  })

  it('customerName and email are optional (doc) and not sent when absent', async () => {
    const { customerName: _name, email: _email, ...minimal } = PAYMENT
    replies = [reply('00')]
    await processPayment(minimal)
    assert.equal('customerName' in calls[0]!.opts.body, false)
    assert.equal('email' in calls[0]!.opts.body, false)
  })

  it('channel accepts every doc channel, defaults to WEB, rejects others', async () => {
    replies = [reply('00'), reply('00')]
    await processPayment({ ...PAYMENT, channel: 'BANK_TRANSFER' })
    const { channel: _channel, ...noChannel } = PAYMENT
    await processPayment(noChannel)
    assert.equal(calls[0]!.opts.body.channel, 'BANK_TRANSFER')
    assert.equal(calls[1]!.opts.body.channel, 'WEB')
    await assert.rejects(processPayment({ ...PAYMENT, channel: 'FAX' as any }), { name: 'ZodError' })
  })

  it('is never cached: two calls → two vendor requests', async () => {
    replies = [reply('00'), reply('00')]
    await processPayment(PAYMENT)
    await processPayment(PAYMENT)
    assert.equal(calls.length, 2)
  })
})

describe('base URL selection (CORALPAY_ENV)', () => {
  it('cORALPAY_ENV unset → sandbox URL, even when CORALPAY_BASE_URL is set', async () => {
    replies = [reply('00')]
    await processPayment(PAYMENT)
    assert.equal(calls[0]!.url, `${SANDBOX_URL}/transactions/process-payment`)
  })

  it('cORALPAY_ENV=sandbox → sandbox URL; production → production URL (case-insensitive)', async () => {
    replies = [reply('00'), reply('00')]
    config = { ...config, CORALPAY_ENV: 'sandbox' }
    await processPayment(PAYMENT)
    config = { ...config, CORALPAY_ENV: 'Production' }
    await processPayment(PAYMENT)
    assert.equal(calls[0]!.url, `${SANDBOX_URL}/transactions/process-payment`)
    assert.equal(calls[1]!.url, `${PRODUCTION_URL}/transactions/process-payment`)
  })

  it('trailing slashes are trimmed for both URLs', async () => {
    replies = [reply('00'), reply('00')]
    config = { ...config, CORALPAY_SANDBOX_BASE_URL: `${SANDBOX_URL}//`, CORALPAY_BASE_URL: `${PRODUCTION_URL}/` }
    await paymentLookup({ paymentReference: 'ref_order-1' })
    config = { ...config, CORALPAY_ENV: 'production' }
    await paymentLookup({ paymentReference: 'ref_order-1' })
    assert.equal(calls[0]!.url, `${SANDBOX_URL}/transactions/payment-lookup/?paymentReference=ref_order-1`)
    assert.equal(calls[1]!.url, `${PRODUCTION_URL}/transactions/payment-lookup/?paymentReference=ref_order-1`)
  })

  it('production with CORALPAY_BASE_URL missing → 500, never falls back to sandbox, nothing sent', async () => {
    config = { ...config, CORALPAY_ENV: 'production', CORALPAY_BASE_URL: '' }
    await assert.rejects(processPayment(PAYMENT), (e: any) =>
      !(e instanceof CoralPayOutcomeUnknownError) && e.statusCode === 500 && /CORALPAY_BASE_URL/.test(e.message))
    assert.equal(calls.length, 0)
  })

  it('sandbox with CORALPAY_SANDBOX_BASE_URL missing → 500, nothing sent', async () => {
    const { CORALPAY_SANDBOX_BASE_URL: _sandbox, ...withoutSandbox } = config
    config = withoutSandbox
    await assert.rejects(processPayment(PAYMENT), (e: any) => e.statusCode === 500 && /CORALPAY_SANDBOX_BASE_URL/.test(e.message))
    assert.equal(calls.length, 0)
  })

  it('unknown CORALPAY_ENV → 500, nothing sent', async () => {
    config = { ...config, CORALPAY_ENV: 'staging' }
    await assert.rejects(processPayment(PAYMENT), (e: any) => e.statusCode === 500 && /Invalid CORALPAY_ENV/.test(e.message))
    assert.equal(calls.length, 0)
  })
})

describe('paymentLookup', () => {
  it('queries by paymentReference, uncached', async () => {
    replies = [reply('09'), reply('00')]
    assert.equal((await paymentLookup({ paymentReference: 'ref_order-1' })).responseCode, '09')
    assert.equal((await paymentLookup({ paymentReference: 'ref_order-1' })).responseCode, '00')
    assert.match(calls[0]!.url, /\/transactions\/payment-lookup\/\?paymentReference=ref_order-1$/)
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

  it('hTTP 404 carrying a CoralPay envelope (25 not found) → returned as the response, classified REVIEW_REQUIRED', async () => {
    replies = [httpError(404, { error: true, status: 'failed', message: 'Transaction not found', responseCode: '25', responseData: null })]
    const res = await paymentLookup({ paymentReference: 'ref_order-1' })
    assert.equal(res.responseCode, '25')
    assert.equal(classifyCoralPayResponse(res, 'ref_order-1').classification, 'REVIEW_REQUIRED')
  })

  it('hTTP 404 without an envelope → 404 "no record", vendor URL not leaked', async () => {
    replies = [httpError(404, '')]
    await assert.rejects(paymentLookup({ paymentReference: 'ref_order-1' }), (e: any) =>
      e.statusCode === 404 && /no record/.test(e.message) && !e.message.includes('coralpay.test'))
  })

  it('hTTP 500 without an envelope → 502, vendor URL not leaked', async () => {
    replies = [httpError(500, '<html>oops</html>')]
    await assert.rejects(paymentLookup({ paymentReference: 'ref_order-1' }), (e: any) =>
      e.statusCode === 502 && !e.message.includes('coralpay.test'))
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
