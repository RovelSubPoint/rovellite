// Sochitel gift cards and eSIMs against a local server that checks every signature the way
// their docs describe. Nothing here reaches Sochitel. Run: pnpm test
import type { AddressInfo } from 'node:net'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { createServer } from 'node:http'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { after, beforeEach, describe, it } from 'node:test'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const g = globalThis as Record<string, any>
const realSetTimeout = globalThis.setTimeout
// Our waits become instant. fetch's own timers pass extra arguments and are left alone
g.setTimeout = (fn: () => void, ms?: number, ...args: []) => realSetTimeout(fn, args.length === 0 && (ms ?? 0) >= 3_000 ? 0 : ms, ...args)
g.useStorage = () => ({ getKeys: async () => [], removeItem: async () => {}, getItem: async () => null, setItem: async () => {} })
g.defineTask = (task: unknown) => task
const logged: string[] = []
console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(' '))
console.error = console.warn

// ── Fake Sochitel ──────────────────────────────────────────────────────────
interface Reply { http?: number, body?: unknown, drop?: boolean }
let requests: { method: string, path: string, body: any }[]
let badSignatures: string[]
let purchase: Reply
let busyReplies: Reply[]
let lookups: Reply[]
let balance: { balance: string, currency: string }
let operators: any[]

const server = createServer((req, res) => {
  let body = ''
  req.on('data', chunk => body += chunk)
  req.on('end', () => {
    const { date, nonce, digest, host, authorization = '' } = req.headers as Record<string, string>
    const signature = authorization.match(/^Signature keyId="42", algorithm="rsa-sha256", headers="\(request-target\) host date nonce digest", signature="([^"]+)"$/)?.[1] ?? ''
    const signed = `(request-target): ${req.method!.toLowerCase()} ${req.url}\nhost: ${host}\ndate: ${date}\nnonce: ${nonce}\ndigest: ${digest}`
    const valid = verify('sha256', Buffer.from(signed), publicKey, Buffer.from(signature, 'base64'))
      && digest === `SHA-256=${createHash('sha256').update(body).digest('base64')}`
      && /^[1-7]\d{17}$/.test(nonce!) && /^\w{3}, \d{2} \w{3} \d{4} [\d:]{8} \+0000$/.test(date!)
    if (!valid)
      badSignatures.push(`${req.method} ${req.url}`)

    const path = req.url!.replace('/api', '')
    requests.push({ method: req.method!, path, body: body ? JSON.parse(body) : null })
    const ok = (response: unknown): Reply => ({ body: { sysErr: 0, sysId: '1', response } })
    const reply = req.method === 'POST'
      ? busyReplies.shift() ?? purchase
      : path === '/balance'
        ? ok(balance)
        : path.startsWith('/transaction/user/')
          ? lookups.shift() ?? { http: 404, body: { sysErr: 18 } }
          : ok(path === '/operators' ? operators : operators.filter(o => path === `/operators/${o.id}`))
    if (reply.drop)
      return req.socket.destroy()
    res.writeHead(reply.http ?? 200, { 'Content-Type': 'application/json' })
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
  })
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
after(() => void server.close())

// Dollar rate services, answered here. The other tests set a rate by hand
let rates: { main: number | null, check: number | null, date: string }
const realFetch = globalThis.fetch
g.fetch = async (url: string | URL, init?: RequestInit) => {
  const { hostname } = new URL(url)
  if (hostname === '127.0.0.1')
    return realFetch(url, init)
  const isMain = hostname === 'api.frankfurter.dev'
  const rate = isMain ? rates.main : rates.check
  if (rate === null)
    return new Response('down', { status: 503 })
  return Response.json(isMain ? [{ date: rates.date, base: 'USD', quote: 'NGN', rate }] : { date: rates.date, usd: { ngn: rate } })
}

const config: Record<string, string> = {}
g.useRuntimeConfig = () => config

const { classifySochitelReply } = await import('#server/utils/sochitel/response-classifier')
const { faceValues, nairaPrice, parseOperator } = await import('#server/utils/sochitel/catalog')
const { nairaPricing, refreshUsdNgnRate } = await import('#server/utils/sochitel/exchange-rate')
const { readEsimDetails } = await import('#server/utils/sochitel/esim-details')
const { getEsimRegions, getGiftCardBrands, summarizeBrand } = await import('#server/utils/sochitel/storefront')
const { sochitelReference } = await import('#server/utils/sochitel/vend')
const { sochitelAdapter } = await import('#server/utils/fulfillment/providers')
const { orderVendHooks } = await import('#server/utils/fulfillment/order-state')
const { assertVendorAccepts } = await import('#server/utils/checkout-vendor-check')
const { openVoucher, sealVoucher } = await import('#server/utils/voucher-code')
const { fulfillOrder } = await import('#server/tasks/fulfill')
const { syncSochitelCatalog } = await import('#server/tasks/sync-sochitel-catalog')

const ORDER = 'c97992f2-ab23-42d7-9a9c-90d581c3d199'
const REF = sochitelReference(ORDER)
const CODE = 'SECRET-CODE-1234'
const CARD = { operatorId: '1005', productId: '14644', faceValue: 10, currency: 'USD', country: 'US', region: 'United States', brand: 'xbox', dataGb: null, days: null }
const LPA = 'LPA:1$smdp-1.example.com$ABCDE-FG1HI'
const ESIM_TEXT = `Scan the QR Code at https://qr.example.com/x or complete details for your eSIM. Android: ${LPA} - iPhone: SM-DP+ Address: smdp-1.example.com , Activation Code: ABCDE-FG1HI , ICCID: 8948010034232324221`

function product(over: Record<string, unknown> = {}, min = ['10.00', '9.50'], max = min) {
  return {
    id: '14644',
    name: '10 USD Gift Card',
    type: '2',
    category: '13.0',
    amount: { type: min === max ? 'fixed' : 'range', min: { operator: min[0], user: min[1] }, max: { operator: max[0], user: max[1] } },
    extraParameters: false,
    ...over,
  }
}
const operator = (products: unknown[], id = '1005') => ({ id, name: 'USA  Xbox Live', brandId: '1189', country: 'US', currency: 'USD', products })
const esimOperator = (name = 'Nigeria eSim', country = 'NG', planName = '1GB Data (7 Days)') => ({ id: '2662', name, brandId: '1356', country, currency: 'USD', products: [product({ id: '18083', name: planName, category: '14.0' }, ['4.75', '4.75'])] })
function transaction(status: string | number, over: Record<string, unknown> = {}) {
  return { id: 987, reference: REF, status, pin: false, instructions: '', ...over }
}
const delivered = () => transaction(0, { pin: { number: CODE, serial: 'S1', instructions: `Redeem at https://x.test/${CODE}` }, instructions: '' })

// ── Fake database: one order, plus every write ─────────────────────────────
let order: Record<string, any>
let writes: { table: string, op: string, value: any }[]
let refunds: any[]
let activePlans: string[]
let savedPlans: any[] | null
let savedRate: { rate: string, confirmed_at: string } | null
const supabase = {
  from(table: string) {
    let write: { table: string, op: string, value: any } | null = null
    const query: any = {
      select: () => query,
      eq: () => query,
      is: () => query,
      order: () => query,
      range: () => query,
      limit: () => query,
      maybeSingle: async () => ({ data: savedRate, error: null }),
      insert: (value: any) => {
        write = { table, op: 'insert', value }
        return query
      },
      in: (_: string, ids: string[]) => {
        if (write)
          write.value = { ...write.value, ids }
        return query
      },
      update: (value: any) => {
        write = { table, op: 'update', value }
        return query
      },
      upsert: (value: any) => {
        write = { table, op: 'upsert', value }
        return query
      },
      single: async () => ({ data: table === 'orders' ? order : { metadata: { sochitel: CARD } }, error: null }),
      then: (resolve: (v: unknown) => void) => {
        if (write) {
          writes.push(write)
          if (table === 'orders')
            Object.assign(order, write.value)
        }
        resolve({ data: write ? [{ id: ORDER }] : savedPlans ?? activePlans.map(id => ({ id })), error: null })
      },
    }
    return query
  },
  rpc: async (name: string, args: any) => {
    if (name === 'reverse_subscription_debit')
      refunds.push(args)
    return { data: name === 'credit_order_cashback' ? { result: 'NONE', amount: 0 } : {}, error: null }
  },
} as any
g.__testSupabase = supabase

const buy = () => sochitelAdapter.vend(supabase, { orderId: ORDER, userId: 'u1', planId: 'p1', targetIdentifier: '08031234567', amount: 17100 }, orderVendHooks(supabase, ORDER))
const posts = () => requests.filter(r => r.method === 'POST')

beforeEach(() => {
  Object.assign(config, {
    sochitelBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    sochitelUserId: '42',
    sochitelPrivateKeyBase64: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'),
    sochitelUsdNgnRate: '1500',
    sochitelMarginPercent: '20',
    voucherEncryptionKey: Buffer.alloc(32, 7).toString('base64'),
  })
  requests = []
  badSignatures = []
  logged.length = 0
  purchase = { body: { sysErr: 0, response: delivered() } }
  busyReplies = []
  lookups = []
  balance = { balance: '10000.00', currency: 'USD' }
  operators = [operator([product()])]
  order = { status: 'PENDING_FULFILLMENT', vendor_response: null }
  writes = []
  refunds = []
  activePlans = []
  savedPlans = null
  savedRate = null
  rates = { main: 1500, check: 1490, date: new Date().toISOString().slice(0, 10) }
})

describe('buying a card', () => {
  it('sends one correctly signed purchase and keeps the code encrypted only', async () => {
    const result = await buy()
    assert.deepEqual(badSignatures, [])
    assert.deepEqual(posts().map(r => r.body), [{ operator: '1005', product: '14644', recipient: '2348031234567', amount: '10', currency: 'USD', reference: REF }])
    assert.equal(result.status, 'SUCCESS')
    assert.equal(result.vendorTxId, '987')
    assert.deepEqual(openVoucher(result.token, ORDER), { code: CODE, serial: 'S1', instructions: `Redeem at https://x.test/${CODE}` })
    assert.ok(!JSON.stringify([result, writes, logged]).includes(CODE), 'the plain code was stored or logged')
  })

  it('completes the order through the normal fulfilment', async () => {
    await fulfillOrder(supabase, { orderId: ORDER, userId: 'u1', planId: 'p1', targetIdentifier: '08031234567', amount: 17100, serviceProvider: 'SOCHITEL', planName: 'Amazon' })
    assert.equal(order.status, 'COMPLETED')
    assert.equal(openVoucher(order.fulfillment_token, ORDER)?.code, CODE)
    assert.ok(!JSON.stringify(order).includes(CODE))
    assert.equal(refunds.length, 0)
  })

  it('after a lost connection asks about the purchase and never buys twice', async () => {
    purchase = { drop: true }
    lookups = [{ http: 404, body: { sysErr: 18 } }, { body: { sysErr: 0, response: transaction(46) } }, { body: { sysErr: 0, response: delivered() } }]
    const result = await buy()
    assert.equal(result.status, 'SUCCESS')
    assert.equal(posts().length, 1)
    assert.deepEqual(badSignatures, [])
  })

  it('an unreadable reply is "not known", and no record at Sochitel is held, not refunded', async () => {
    purchase = { http: 502, body: '<html>bad gateway</html>' }
    await fulfillOrder(supabase, { orderId: ORDER, userId: 'u1', planId: 'p1', targetIdentifier: '08031234567', amount: 17100, serviceProvider: 'SOCHITEL', planName: 'Amazon' })
    assert.equal(order.financial_status, 'REVIEW_REQUIRED')
    assert.equal(refunds.length, 0)
    assert.equal(posts().length, 1)
  })

  it('refunds when Sochitel says nothing was bought', async () => {
    purchase = { http: 403, body: { sysErr: 110 } }
    await fulfillOrder(supabase, { orderId: ORDER, userId: 'u1', planId: 'p1', targetIdentifier: '08031234567', amount: 17100, serviceProvider: 'SOCHITEL', planName: 'Amazon' })
    assert.equal(refunds.length, 1)
    assert.equal(refunds[0].p_amount, 17100)
  })

  it('asks again while the buyer has another purchase in progress, without buying twice', async () => {
    busyReplies = [{ http: 403, body: { sysErr: 108 } }, { http: 503, body: { sysErr: 109 } }]
    const result = await buy()
    assert.equal(result.status, 'SUCCESS')
    assert.equal(posts().length, 3)
    assert.ok(posts().every(post => post.body.reference === REF))
  })

  it('stops asking after a while and refunds: nothing was bought', async () => {
    purchase = { http: 403, body: { sysErr: 108 } }
    assert.equal((await buy()).status, 'FAILED')
    assert.equal(posts().length, 11)
  })

  it('delivers an eSIM, whose code is only in the text', async () => {
    purchase = { http: 201, body: { sysErr: 0, response: transaction(0, { pin: { number: 'See instructions', instructions: ESIM_TEXT } }) } }
    const result = await buy()
    assert.equal(result.status, 'SUCCESS')
    assert.ok(!JSON.stringify([result, writes, logged]).includes('ABCDE-FG1HI'), 'the plain code was stored or logged')
    const details = readEsimDetails(openVoucher(result.token, ORDER)!.instructions)!
    assert.deepEqual({ ...details, qrCode: '' }, { qrCode: '', lpaCode: LPA, smdpAddress: 'smdp-1.example.com', activationCode: 'ABCDE-FG1HI', iccid: '8948010034232324221' })
    assert.match(Buffer.from(details.qrCode.replace('data:image/svg+xml;base64,', ''), 'base64').toString(), /^<svg/)
  })

  it('buys nothing when the code could not be stored or a setting is missing', async () => {
    config.voucherEncryptionKey = ''
    await assert.rejects(buy, /VOUCHER_ENCRYPTION_KEY/)
    config.voucherEncryptionKey = Buffer.alloc(32).toString('base64')
    config.sochitelUserId = ''
    await assert.rejects(buy, /SOCHITEL_USER_ID/)
    assert.equal(requests.length, 0)
  })
})

describe('what a reply means', () => {
  const classify = (http: number, body: any, stage: 'process-payment' | 'payment-lookup' = 'process-payment') =>
    classifySochitelReply({ httpStatus: http, body }, REF, stage).status

  it('errors without a transaction', () => {
    for (const code of [3, 9, 10, 17, 101, 102, 105, 106, 107, 108, 109, 110, 111])
      assert.equal(classify(400, { sysErr: code }), 'FAILED', `error ${code}`)
    assert.equal(classify(503, { sysErr: 16 }), 'FAILED')
    assert.equal(classify(500, { sysErr: 16 }), 'PENDING')
    assert.equal(classify(400, { sysErr: 104, sysMsg: 'Duplicate reference' }), 'PENDING')
    for (const [http, code] of [[202, 1], [500, 1], [500, 999]])
      assert.equal(classify(http!, { sysErr: code }), 'PENDING', `error ${code}`)
  })

  it('a failed lookup says nothing about the purchase', () => {
    for (const code of [3, 9, 10, 17, 110, 999])
      assert.equal(classify(400, { sysErr: code }, 'payment-lookup'), 'PENDING', `error ${code}`)
    assert.equal(classify(404, { sysErr: 18 }, 'payment-lookup'), 'REVIEW_REQUIRED')
  })

  it('transaction statuses', () => {
    const status = (value: string, over = {}) => classify(value === '0' ? 200 : 500, { sysErr: value === '0' ? 0 : 16, response: transaction(value, over) })
    for (const value of ['9', '46'])
      assert.equal(status(value), 'PENDING')
    for (const value of ['3', '13', '39', '68', '70'])
      assert.equal(status(value), 'FAILED', value)
    for (const value of ['1', '14', '15', '27', '41', '48', '50', '59', '71', '12345'])
      assert.equal(status(value), 'REVIEW_REQUIRED', value)
    assert.equal(status('0'), 'REVIEW_REQUIRED', 'success without a code')
    assert.equal(status('70', { pin: { number: CODE } }), 'REVIEW_REQUIRED', 'failure with a code')
    assert.equal(status('70', { reference: 'other' }), 'REVIEW_REQUIRED', 'another purchase')
  })
})

describe('price and check before payment', () => {
  const line = (amount: number) => ({ plan: { id: 'p1', name: '10 USD Gift Card', price: amount, isVariableAmount: false, serviceProvider: 'SOCHITEL', productType: 'giftcard', sochitel: CARD } as any, target: '08031234567', amount })
  const refusal = (status: number, text: RegExp) => (error: any) => error.statusCode === status && text.test(error.message) && /Nothing was charged/.test(error.message)

  it('rounds up to a whole naira and needs a rate and a margin', async () => {
    assert.equal(nairaPrice(9.5, { usdNgnRate: 1500, marginPercent: 20 }), 17100)
    assert.equal(nairaPrice(0.333, { usdNgnRate: 1500, marginPercent: 0 }), 500)
    for (const [rate, margin] of [['', '20'], ['1500', ''], ['0', '20'], ['abc', '20'], ['1500', '-5']]) {
      Object.assign(config, { sochitelUsdNgnRate: rate, sochitelMarginPercent: margin })
      assert.equal(await nairaPricing(supabase), null)
    }
    config.sochitelUsdNgnRate = '1500'
    config.sochitelMarginPercent = '0'
    assert.deepEqual(await nairaPricing(supabase), { usdNgnRate: 1500, marginPercent: 0 })
  })

  it('accepts the right price without buying anything', async () => {
    await assertVendorAccepts(supabase, [line(17100)])
    assert.equal(posts().length, 0)
  })

  it('refuses a changed price and saves the new one', async () => {
    await assert.rejects(assertVendorAccepts(supabase, [line(15000)]), refusal(409, /17,100/))
    assert.equal(writes[0]?.value.price, 17100)
  })

  it('refuses a card no longer sold, a low balance, another currency or no rate', async () => {
    balance.balance = '18.99' // two cards cost 19.00
    await assert.rejects(assertVendorAccepts(supabase, [line(17100), line(17100)]), refusal(503, /could not confirm/))
    balance = { balance: '10000', currency: 'EUR' }
    await assert.rejects(assertVendorAccepts(supabase, [line(17100)]), refusal(503, /could not confirm/))
    operators = [operator([])]
    await assert.rejects(assertVendorAccepts(supabase, [line(17100)]), refusal(409, /no longer available/))
    config.sochitelUsdNgnRate = ''
    await assert.rejects(assertVendorAccepts(supabase, [line(17100)]), refusal(503, /could not confirm/))
  })
})

describe('dollar rate', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString()
  const saved = () => writes.filter(w => w.table === 'usd_ngn_rates').map(w => w.value.rate)
  beforeEach(() => {
    config.sochitelUsdNgnRate = ''
  })

  it('is saved when both sources agree', async () => {
    assert.equal(await refreshUsdNgnRate(supabase), 1500)
    assert.deepEqual(saved(), [1500])
  })

  it('is not saved when the sources disagree, one is down, or the rate is old', async () => {
    rates.check = 1400
    await assert.rejects(refreshUsdNgnRate(supabase), /disagree/)
    rates.check = null
    await assert.rejects(refreshUsdNgnRate(supabase), /Currency API/)
    rates = { main: null, check: 1500, date: rates.date }
    await assert.rejects(refreshUsdNgnRate(supabase), /Frankfurter/)
    rates = { main: 1500, check: 1500, date: daysAgo(8).slice(0, 10) }
    await assert.rejects(refreshUsdNgnRate(supabase), /too old/)
    assert.deepEqual(saved(), [])
  })

  it('a move of more than 10% needs a person to confirm it', async () => {
    savedRate = { rate: '1300.0000', confirmed_at: daysAgo(1) }
    await assert.rejects(refreshUsdNgnRate(supabase), /moved from 1300 to 1500/)
    assert.deepEqual(saved(), [])
    config.sochitelUsdNgnRate = '1490'
    await refreshUsdNgnRate(supabase)
    assert.deepEqual(saved(), [1500])
  })

  it('a saved rate is used for three days; one set by hand always wins', async () => {
    savedRate = { rate: '1400.0000', confirmed_at: daysAgo(2.9) }
    assert.deepEqual(await nairaPricing(supabase), { usdNgnRate: 1400, marginPercent: 20 })
    savedRate.confirmed_at = daysAgo(3.1)
    assert.equal(await nairaPricing(supabase), null)
    config.sochitelUsdNgnRate = '1450'
    assert.equal((await nairaPricing(supabase))?.usdNgnRate, 1450)
    config.sochitelUsdNgnRate = 'abc'
    assert.equal(await nairaPricing(supabase), null)
  })

  it('without a recent rate nothing is listed and the sync fails loudly', async () => {
    savedPlans = [{ id: 'a', name: 'a', price: 100, metadata: { sochitel: CARD } }]
    assert.deepEqual(await getGiftCardBrands(supabase), [])
    rates.main = null
    await assert.rejects(syncSochitelCatalog(), /not on sale.*Frankfurter/)
  })

  it('the sync keeps the last good rate and reports the problem', async () => {
    savedRate = { rate: '1500', confirmed_at: daysAgo(1) }
    rates.main = null
    const summary = await syncSochitelCatalog()
    assert.equal(summary.result, 'partial_success')
    assert.equal(writes.find(w => w.table === 'subscription_plans')!.value[0].price, 17100)
  })
})

describe('catalogue', () => {
  it('offers round values for a card that takes any amount, at the dearer rate', () => {
    const range = product({ id: '2', name: 'Any amount' }, ['10', '10'], ['500', '510'])
    assert.deepEqual(faceValues({ type: 'range', min: { operator: 10, user: 10 }, max: { operator: 500, user: 510 } }), [10, 20, 25, 50, 100, 200, 250, 500])
    assert.equal(parseOperator(operator([range]))?.items[0]?.costUsd, 10.2)
    // A fixed card of the same value wins
    const items = parseOperator(operator([range, product()]))!.items
    assert.deepEqual(items.filter(item => item.plan.faceValue === 10).map(item => item.plan.productId), ['14644'])
  })

  it('lists only cards that give a code and need no extra details', () => {
    const names = parseOperator(operator([
      product(),
      product({ id: '2', category: '12.0', name: 'Retail' }),
      product({ category: '1.0' }),
      product({ category: '14.0' }),
      product({ type: '1' }),
      product({ extraParameters: { email: { name: 'Email', mandatory: true } } }),
      { broken: true },
    ]))?.items.map(item => item.name)
    assert.deepEqual(names, ['USA Xbox Live: 10 USD Gift Card', 'USA Xbox Live: Retail'])
    assert.deepEqual(parseOperator({ ...operator([product()]), brandId: '9999' })?.items, [], 'a brand we do not sell')
  })

  it('saves cards in naira and switches off the ones no longer listed', async () => {
    activePlans = ['old-plan']
    const summary = await syncSochitelCatalog()
    assert.equal(summary.result, 'success')
    const plan = writes.find(w => w.table === 'subscription_plans' && w.op === 'upsert')!.value[0]
    assert.equal(plan.price, 17100)
    assert.equal(plan.product_type, 'giftcard')
    assert.deepEqual(plan.metadata, { sochitel: CARD })
    assert.deepEqual(writes.find(w => w.op === 'update')?.value.ids, ['old-plan'])
  })

  it('names eSIM plans by country, data and days', () => {
    const [plan] = parseOperator(esimOperator())!.items
    assert.equal(plan!.type, 'esim')
    assert.equal(plan!.name, 'Nigeria eSIM: 1GB, 7 days')
    assert.deepEqual([plan!.plan.dataGb, plan!.plan.days, plan!.plan.country], [1, 7, 'NG'])
    // Sochitel files these under one country
    const [europe] = parseOperator(esimOperator('Europe eSim', 'IT', 'Unlimited'))!.items
    assert.deepEqual([europe!.name, europe!.plan.country, europe!.plan.dataGb], ['Europe eSIM: Unlimited', null, null])
    assert.equal(parseOperator(esimOperator('UK eSim', 'GB'))!.items[0]!.plan.region, 'United Kingdom')
  })

  it('groups what the pages show, cheapest first, without vendor details', async () => {
    const row = (id: string, price: number, over = {}) => ({ id, name: id, price, metadata: { sochitel: { ...CARD, ...over } } })
    savedPlans = [row('b', 300), row('a', 100), row('c', 200, { country: 'ZA', region: 'South Africa' }), row('unpriced', 0), { id: 'broken', name: 'x', price: 5, metadata: {} }]
    const brands = await getGiftCardBrands(supabase)
    assert.deepEqual(brands.map(brand => brand.slug), ['xbox'])
    assert.deepEqual(brands[0]!.regions.map(region => [region.name, region.cards.map(card => card.planId)]), [['South Africa', ['c']], ['United States', ['a', 'b']]])
    assert.equal(summarizeBrand(brands[0]!).fromPrice, 100)
    assert.ok(!JSON.stringify(brands).includes('14644'))

    savedPlans = [row('p2', 200, { region: 'Nigeria', country: 'NG', brand: null, dataGb: 2, days: 15 }), row('p1', 100, { region: 'Nigeria', country: 'NG', brand: null, dataGb: 1, days: 7 })]
    assert.deepEqual(await getEsimRegions(supabase), [{ code: 'NG', name: 'Nigeria', plans: [{ planId: 'p1', name: 'p1', dataGb: 1, days: 7, price: 100 }, { planId: 'p2', name: 'p2', dataGb: 2, days: 15, price: 200 }] }])
  })

  it('leaves every product alone with no margin, an empty list or an unreadable brand', async () => {
    activePlans = ['old-plan']
    operators = [operator([product()]), { nonsense: true }]
    await syncSochitelCatalog()
    assert.ok(!writes.some(w => w.op === 'update'))
    writes = []
    operators = []
    await assert.rejects(syncSochitelCatalog, /nothing we sell/)
    config.sochitelMarginPercent = ''
    assert.equal((await syncSochitelCatalog()).result, 'skipped')
    assert.deepEqual(writes.filter(w => w.table !== 'usd_ngn_rates'), [])
  })
})

it('an eSIM text without an LPA code gives no QR code', () => {
  assert.equal(readEsimDetails('Contact support'), null)
  assert.equal(readEsimDetails(null), null)
})

it('a saved code opens only for its own order and key', () => {
  const sealed = sealVoucher({ code: CODE, serial: null, instructions: null }, ORDER)
  assert.equal(openVoucher(sealed, ORDER)?.code, CODE)
  assert.equal(openVoucher(sealed, 'another-order'), null)
  assert.equal(openVoucher('1234', ORDER), null)
  config.voucherEncryptionKey = Buffer.alloc(32, 8).toString('base64')
  assert.equal(openVoucher(sealed, ORDER), null)
})

it('the reference fits Sochitel\'s limit and differs per order', () => {
  assert.match(REF, /^[a-z0-9]{1,30}$/i)
  assert.match(sochitelReference('ffffffff-ffff-ffff-ffff-ffffffffffff'), /^[a-z0-9]{27}$/i)
  assert.notEqual(REF, sochitelReference('c97992f2-ab23-42d7-9a9c-90d581c3d198'))
})
