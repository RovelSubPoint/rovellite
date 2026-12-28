// Checking PalmPay for deposits when no webhook can reach us (PALMPAY_DEPOSIT_POLLING),
// through the real PalmPay client and credit service, against a fake DB and fake PalmPay.
// Run: pnpm test
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it, mock } from 'node:test'

const VA = '6600000001'
const g = globalThis as Record<string, any>
g.createError = (await import('h3')).createError

let polling: boolean
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
g.useRuntimeConfig = () => ({
  palmpayDepositPolling: polling,
  palmpayAppId: 'test-app-id',
  palmpayBaseUrl: 'https://palmpay.test',
  palmpayPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
})

let requests: { url: string, body: Record<string, any> }[]
let reply: () => Response
g.fetch = async (url: string, init: { body: string }) => {
  requests.push({ url, body: JSON.parse(init.body) })
  return reply()
}

let balance: number
let references: string[]
let hasAccount: boolean
const supabase = {
  from: (table: string) => {
    let reference: string | undefined
    const query = {
      select: () => query,
      eq: (column: string, value: string) => {
        if (column === 'reference' || column === 'metadata->>orderNo')
          reference = value
        return query
      },
      limit: async () => ({ data: references.filter(r => r === reference), error: null }),
      maybeSingle: async () => ({ data: hasAccount ? { user_id: 'user-1', virtual_account_no: VA, status: 'Enabled' } : null, error: null }),
      single: async () => ({ data: table === 'wallets' ? { id: 'wallet-1', balance, status: 'active' } : null, error: null }),
    }
    return query
  },
  rpc: async (_name: string, args: Record<string, any>) => {
    balance += args.p_amount
    references.push(args.p_reference)
    return { error: null }
  },
} as any

const { checkDeposits } = await import('#server/utils/virtual-account/check-deposits')

/** An order as PalmPay lists it: unused fields are null */
function order(overrides: Record<string, unknown> = {}) {
  return { orderNo: 'ORDER-1', orderStatus: 1, orderAmount: 1_300_000, currency: 'NGN', virtualAccountNo: VA, payerAccountName: 'Ada Obi', payerBankName: 'Test Bank', accountReference: null, appId: null, ...overrides }
}
function listed(...list: unknown[]) {
  reply = () => Response.json({ respCode: '00000000', respMsg: 'success', data: { totalCount: list.length, list } })
}

mock.timers.enable({ apis: ['Date'], now: Date.now() })
const nextInterval = () => mock.timers.tick(10_000)

beforeEach(() => {
  nextInterval()
  polling = true
  requests = []
  balance = 0
  references = []
  hasAccount = true
  listed(order())
  console.warn = () => {}
  console.error = () => {}
})

describe('checkDeposits', () => {
  it('credits a deposit found at PalmPay, in naira, asking only about this account', async () => {
    await checkDeposits(supabase, 'user-1')
    assert.equal(balance, 13_000)
    assert.deepEqual(references, ['ORDER-1'])
    assert.equal(requests[0]!.url, 'https://palmpay.test/api/v2/virtual/order/pageList')
    assert.equal(requests[0]!.body.accountNo, VA)
  })

  it('never credits the same deposit twice', async () => {
    await checkDeposits(supabase, 'user-1')
    nextInterval()
    await checkDeposits(supabase, 'user-1')
    assert.equal(requests.length, 2)
    assert.equal(balance, 13_000)
  })

  it('asks PalmPay at most once per interval', async () => {
    await checkDeposits(supabase, 'user-1')
    await checkDeposits(supabase, 'user-1')
    assert.equal(requests.length, 1)
  })

  it('skips unfinished orders, other accounts and invalid rows, and still credits the rest', async () => {
    listed(order({ orderNo: 'A', orderStatus: 3 }), order({ orderNo: 'B', virtualAccountNo: '6600000002' }), order({ orderNo: 'C', orderAmount: null }), order({ orderNo: 'D', orderAmount: 5_000 }))
    await checkDeposits(supabase, 'user-1')
    assert.deepEqual(references, ['D'])
    assert.equal(balance, 50)
  })

  it('does not call PalmPay when the setting is off or the user has no account', async () => {
    polling = false
    await checkDeposits(supabase, 'user-1')
    polling = true
    hasAccount = false
    await checkDeposits(supabase, 'user-1')
    assert.equal(requests.length, 0)
  })

  it('a PalmPay failure credits nothing and does not throw', async () => {
    for (const failure of [() => Response.json({ respCode: 'OPEN_GW_000008', respMsg: 'sign error' }), () => Response.json({}, { status: 500 })]) {
      nextInterval()
      reply = failure
      await checkDeposits(supabase, 'user-1')
    }
    assert.equal(requests.length, 2)
    assert.equal(balance, 0)
  })
})
