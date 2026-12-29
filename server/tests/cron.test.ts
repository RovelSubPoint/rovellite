// The daily jobs only run for Vercel's scheduler, and a bad run is reported as failed.
// Run: pnpm test
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, it } from 'node:test'

const g = globalThis as Record<string, any>
let secret = 'test-secret'
let ran: string[] = []
let task: () => Promise<unknown> = async () => ({ result: 'success' })
g.useRuntimeConfig = () => ({ cronSecret: secret, CORALPAY_USERNAME: 'u', CORALPAY_PASSWORD: 'p', CORALPAY_SANDBOX_BASE_URL: 'https://sandbox.coralpay.test/api' })
g.runTask = (name: string) => {
  ran.push(name)
  return task()
}
console.warn = () => {}
console.error = () => {}

const { default: syncCatalog } = await import('../api/cron/sync-catalog.get.ts')
const { default: reconcileOrders } = await import('../api/cron/reconcile-orders.get.ts')
const { preloadPackages } = await import('#server/utils/coralpay/preload-packages')

async function call(handler: any, authorization?: string) {
  const res = { statusCode: 200 }
  const headers = authorization ? { authorization } : {}
  const body = await handler({ node: { req: { headers }, res }, headers: new Headers(headers as Record<string, string>), context: {} })
  return { status: res.statusCode, body }
}

beforeEach(() => {
  secret = 'test-secret'
  ran = []
  task = async () => ({ result: 'success' })
})

it('runs each job for the scheduler', async () => {
  assert.equal((await call(syncCatalog, 'Bearer test-secret')).status, 200)
  assert.equal((await call(reconcileOrders, 'Bearer test-secret')).status, 200)
  assert.deepEqual(ran, ['sync-coralpay-catalog', 'reconcile-vendor-orders'])
})

it('refuses a missing or wrong secret without running anything', async () => {
  for (const header of [undefined, 'Bearer wrong', 'test-secret', 'Bearer ']) {
    const { status, body } = await call(syncCatalog, header)
    assert.equal(status, 401)
    assert.equal(body.success, false)
  }
  assert.deepEqual(ran, [])
})

it('stays closed when CRON_SECRET is not set', async () => {
  secret = ''
  for (const header of [undefined, 'Bearer ', 'Bearer undefined'])
    assert.equal((await call(reconcileOrders, header)).status, 401)
  assert.deepEqual(ran, [])
})

it('answers 500 when a run fails or ends with errors, without leaking details', async () => {
  task = async () => ({ result: 'partial_success', errors: ['secret detail'] })
  const partial = await call(syncCatalog, 'Bearer test-secret')
  task = async () => {
    throw new Error('secret detail')
  }
  const failed = await call(syncCatalog, 'Bearer test-secret')
  for (const { status, body } of [partial, failed]) {
    assert.equal(status, 500)
    assert.ok(!JSON.stringify(body).includes('secret detail'))
  }
})

it('counts a run skipped because another is going as fine', async () => {
  task = async () => ({ result: 'skipped', reason: 'already running' })
  assert.equal((await call(syncCatalog, 'Bearer test-secret')).status, 200)
})

it('every job in vercel.json has a route, runs daily, and matches nuxt.config.ts', () => {
  const root = new URL('../../', import.meta.url)
  const { crons } = JSON.parse(readFileSync(new URL('vercel.json', root), 'utf8'))
  const nuxtConfig = readFileSync(new URL('nuxt.config.ts', root), 'utf8')
  assert.equal(crons.length, 2)
  for (const { path, schedule } of crons) {
    assert.ok(existsSync(new URL(`server${path}.get.ts`, root)), path)
    // Vercel Hobby rejects anything more frequent than daily
    assert.match(schedule, /^\d+ \d+ \* \* \*$/)
    assert.ok(nuxtConfig.includes(`'${schedule}'`), schedule)
  }
})

it('loads packages at most 4 at a time and survives a failing biller', async () => {
  let active = 0
  let most = 0
  const seen: string[] = []
  g.useStorage = () => ({ getItem: async () => null, setItem: async () => {} })
  g.$fetch = async (url: string) => {
    seen.push(url.split('/').at(-1)!)
    most = Math.max(most, ++active)
    await new Promise(resolve => setTimeout(resolve, 2))
    active--
    if (url.endsWith('S3'))
      throw new Error('down')
    return { error: false, responseCode: '00', responseData: [] }
  }
  const slugs = Array.from({ length: 10 }, (_, i) => `S${i}`)
  await preloadPackages(slugs)
  assert.deepEqual(seen.sort(), slugs)
  assert.equal(most, 4)
})
