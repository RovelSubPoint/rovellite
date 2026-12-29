// Lifetime totals returned with the wallet by GET /api/wallet.
// Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { it } from 'node:test'

(globalThis as Record<string, any>).createError = (await import('h3')).createError
const { getRovelsubUserWallet } = await import('#server/utils/wallet')

function fakeDb(totals: { data: unknown, error: unknown }) {
  const query: Record<string, any> = {
    select: () => query,
    eq: () => query,
    single: async () => ({ data: { id: 'wallet-1', balance: 9_800 }, error: null }),
  }
  return { from: () => query, rpc: async () => totals } as any
}

it('returns the totals next to the balance', async () => {
  const result: any = await getRovelsubUserWallet(fakeDb({ data: { total_credited: 13_000, total_cashback: 7, total_spent: 3_200 }, error: null }), 'user-1')
  assert.deepEqual([result.data.balance, result.data.total_credited, result.data.total_cashback, result.data.total_spent], [9_800, 13_000, 7, 3_200])
})

it('still returns the wallet, with null totals, when they cannot be read', async () => {
  console.error = () => {}
  const result: any = await getRovelsubUserWallet(fakeDb({ data: null, error: { message: 'no such function' } }), 'user-1')
  assert.equal(result.success, true)
  assert.deepEqual([result.data.balance, result.data.total_credited, result.data.total_spent], [9_800, null, null])
})
