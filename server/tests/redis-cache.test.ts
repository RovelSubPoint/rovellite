// Cache expiry without Redis. Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it, mock } from 'node:test'

// Like Nitro's in-memory driver: it ignores `ttl`
const store = new Map<string, unknown>()
;(globalThis as Record<string, any>).useStorage = () => ({
  getItem: async (key: string) => store.get(key) ?? null,
  setItem: async (key: string, value: unknown) => void store.set(key, value),
  removeItem: async (key: string) => void store.delete(key),
  getKeys: async (prefix: string) => [...store.keys()].filter(key => key.startsWith(prefix)),
})

const { cacheKeys, getOrSet, invalidateCatalogCache } = await import('#server/utils/redis-cache')

describe('cache', () => {
  beforeEach(() => store.clear())

  it('expires on time even when the storage never does', async (t) => {
    t.after(() => mock.timers.reset())
    mock.timers.enable({ apis: ['Date'], now: 0 })
    let calls = 0
    const read = () => getOrSet('k', async () => ++calls, 60)
    assert.equal(await read(), 1)
    mock.timers.setTime(59_000)
    assert.equal(await read(), 1)
    mock.timers.setTime(61_000)
    assert.equal(await read(), 2)
  })

  it('an entry saved in the old format is fetched again', async () => {
    store.set('k', ['old'])
    assert.equal(await getOrSet('k', async () => 'new', 60), 'new')
  })

  it('a price change also clears checked carts, but not customer lookups', async () => {
    const lookup = cacheKeys.customerLookup('dstv', '1')
    for (const key of [cacheKeys.billers('all'), cacheKeys.subscriptionPlans('esims'), cacheKeys.cartValidation('p', 't'), lookup])
      await getOrSet(key, async () => 1, 60)
    await invalidateCatalogCache()
    assert.deepEqual([...store.keys()], [lookup])
  })
})
