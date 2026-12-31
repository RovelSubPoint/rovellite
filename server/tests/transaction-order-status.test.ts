// A purchase in the transaction history shows its order's status, not the debit's.
// Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { it } from 'node:test'

(globalThis as Record<string, any>).createError = (await import('h3')).createError
const { getRovelsubUserTransactions } = await import('#server/utils/transaction/get-by-user')
const { getRovelsubTransactionById } = await import('#server/utils/transaction/get-by-id')

type Row = Record<string, any>
const debit = (key: string): Row => ({ id: key, type: 'debit', status: 'success', metadata: { idempotency_key: key } })

function fakeDb(transactions: Row[], orders: Record<string, string>, orderError: unknown = null) {
  return {
    from: (table: string) => {
      const query: Record<string, any> = {
        select: () => query,
        eq: () => query,
        order: () => query,
        limit: async () => ({ data: transactions, error: null }),
        single: async () => ({ data: table === 'wallets' ? { id: 'wallet-1' } : transactions[0], error: null }),
        in: async (_column: string, keys: string[]) => ({
          data: orderError ? null : keys.filter(key => orders[key]).map(key => ({ id: `order-${key}`, idempotency_key: key, status: orders[key] })),
          error: orderError,
        }),
      }
      return query
    },
  } as any
}

it('shows each purchase with the status of its order', async () => {
  const db = fakeDb([debit('a'), debit('b'), debit('c')], { a: 'PENDING_FULFILLMENT', b: 'COMPLETED', c: 'FAILED' })
  const result: any = await getRovelsubUserTransactions(db, 'user-1')
  assert.deepEqual(result.data.map((t: Row) => t.status), ['pending', 'success', 'failed'])
  assert.deepEqual(result.data.map((t: Row) => t.order_id), ['order-a', 'order-b', 'order-c'])

  const one: any = await getRovelsubTransactionById(db, 'a')
  assert.equal(one.data.status, 'pending')
})

it('leaves deposits, refunds and debits without an order as they are', async () => {
  const deposit = { id: 'd', type: 'credit', status: 'success', metadata: { orderNo: 'X' } }
  const refund = { id: 'r', type: 'credit', status: 'success', metadata: { idempotency_key: 'a' } }
  const result: any = await getRovelsubUserTransactions(fakeDb([deposit, refund, debit('gone')], { a: 'FAILED' }), 'user-1')
  assert.deepEqual(result.data.map((t: Row) => t.status), ['success', 'success', 'success'])
  assert.deepEqual(result.data.map((t: Row) => t.order_id), [null, null, null])
})

it('reads the orders of a long history in parts', async () => {
  const keys = Array.from({ length: 120 }, (_, i) => `k${i}`)
  const result: any = await getRovelsubUserTransactions(fakeDb(keys.map(debit), Object.fromEntries(keys.map(k => [k, 'PENDING_FULFILLMENT']))), 'user-1', 200)
  assert.ok(result.data.every((t: Row) => t.status === 'pending'))
})

it('returns an error, never "success", when the orders cannot be read', async () => {
  console.error = () => {}
  const result: any = await getRovelsubUserTransactions(fakeDb([debit('a')], {}, { message: 'down' }), 'user-1')
  assert.equal(result.success, false)
})

it('the admin\'s refund note never reaches the customer', async () => {
  const refund = { id: 'r', type: 'credit', status: 'success', metadata: { order_id: 'o', error_message: 'Admin refund by uid-1 [VENDOR_FAILED]: test' } }
  const result: any = await getRovelsubUserTransactions(fakeDb([refund], {}), 'user-1')
  assert.deepEqual(result.data[0].metadata, { order_id: 'o' })

  const { customerOrderMessage } = await import('#server/utils/fulfillment/customer-message')
  assert.match(customerOrderMessage({ status: 'FAILED', financial_status: 'REFUNDED' })!, /back in your wallet/)
  assert.match(customerOrderMessage({ status: 'FAILED', financial_status: 'REVIEW_REQUIRED' })!, /checking this purchase/)
  assert.equal(customerOrderMessage({ status: 'COMPLETED', financial_status: 'DEBITED' }), null)
})
