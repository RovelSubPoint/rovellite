// PalmPay deposit credit (processVirtualAccountCredit): a duplicate delivery,
// sequential or concurrent, never credits twice and is answered as success;
// a real failure is non-2xx so PalmPay retries. The RPC (wallet lock + UNIQUE
// transactions.reference) is the atomic part; here it is a fake.
// Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

const { processVirtualAccountCredit } = await import('#server/utils/virtual-account/process-credit')
const { errorStatusFromBody } = await import('#server/utils/api-response')

let existingTx: { id: string } | null
let rpcError: { code?: string, message: string } | null
let rpcCalls: number

const supabase = {
  from: (table: string) => {
    const query = {
      select: () => query,
      eq: () => query,
      maybeSingle: async () => ({
        data: table === 'virtual_accounts' ? { user_id: 'user-1', status: 'active' } : existingTx,
        error: null,
      }),
      single: async () => ({ data: { id: 'wallet-1', status: 'active' }, error: null }),
    }
    return query
  },
  rpc: async () => {
    rpcCalls++
    return { error: rpcError }
  },
} as any

function credit() {
  return processVirtualAccountCredit(supabase, {
    virtualAccountNo: '1234567890',
    amount: 5000,
    reference: 'palmpay-ref-1',
    description: 'deposit',
    metadata: {},
  })
}

const silence = { warn: console.warn, error: console.error }
beforeEach(() => {
  existingTx = null
  rpcError = null
  rpcCalls = 0
  console.warn = () => {}
  console.error = () => {}
})
process.on('exit', () => Object.assign(console, silence))

describe('webhook credit', () => {
  it('credits once through the RPC', async () => {
    assert.deepEqual(await credit(), { success: true, message: 'Webhook processed successfully' })
    assert.equal(rpcCalls, 1)
  })

  it('a redelivered webhook is a success without calling the RPC again', async () => {
    existingTx = { id: 'tx-1' }
    const result = await credit()
    assert.equal(result.success, true)
    assert.equal(rpcCalls, 0)
  })

  it('a concurrent duplicate refused by the RPC is a success, not a 500', async () => {
    rpcError = { code: 'P0001', message: 'Duplicate transaction reference: palmpay-ref-1' }
    assert.equal((await credit()).success, true)
    rpcError = { code: '23505', message: 'duplicate key value violates unique constraint "transactions_reference_key"' }
    assert.equal((await credit()).success, true)
  })

  it('a failed credit is a 500 with no detail, so PalmPay retries', async () => {
    rpcError = { code: 'P0001', message: 'Wallet is not active. Current status: frozen' }
    const result = await credit()
    assert.equal(result.success, false)
    assert.equal(result.statusCode, 500)
    assert.equal(result.message, 'Failed to process wallet credit')
    assert.equal(errorStatusFromBody({ success: false, statusCode: result.statusCode }), 500)
  })
})
