// Rate limiter units: client IP from the trusted proxy hop (never the forgeable
// left of X-Forwarded-For), IPv6 /64 buckets, route matching, and atomic
// counting under concurrency. Route-level behaviour is in session-refresh.test.ts.
// Run: pnpm test
import assert from 'node:assert/strict'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { afterEach, beforeEach, describe, it } from 'node:test'

const { clientIp, consumeIpRateLimit, findRateLimitRule, ipBucket, resetRateLimits } = await import('#server/utils/rate-limit')

function fakeEvent(path: string, headers: Record<string, string> = {}, remoteAddress = '10.0.0.1') {
  const res = { setHeader: () => {}, getHeader: () => undefined }
  return { path, context: {}, node: { req: { headers, socket: { remoteAddress } }, res } } as any
}

beforeEach(() => {
  resetRateLimits()
  delete process.env.VERCEL
  delete process.env.TRUSTED_PROXY_HOPS
})
afterEach(() => {
  delete process.env.VERCEL
  delete process.env.TRUSTED_PROXY_HOPS
})

describe('clientIp', () => {
  const spoofed = { 'x-forwarded-for': '1.2.3.4, 102.89.5.6' }

  it('no trusted proxy: the socket peer, X-Forwarded-For ignored', () => {
    assert.equal(clientIp(fakeEvent('/api/x', spoofed, '10.0.0.7')), '10.0.0.7')
  })

  it('Vercel: the rightmost entry (Vercel overwrites the header)', () => {
    process.env.VERCEL = '1'
    assert.equal(clientIp(fakeEvent('/api/x', { 'x-forwarded-for': '102.89.5.6' })), '102.89.5.6')
    assert.equal(clientIp(fakeEvent('/api/x', spoofed)), '102.89.5.6', 'a client-sent prefix is ignored')
  })

  it('TRUSTED_PROXY_HOPS=2: the entry two places from the right', () => {
    process.env.TRUSTED_PROXY_HOPS = '2'
    const event = fakeEvent('/api/x', { 'x-forwarded-for': 'forged, 102.89.5.6, 172.16.0.2' })
    assert.equal(clientIp(event), '102.89.5.6')
  })

  it('no header behind a proxy: falls back to the socket peer', () => {
    process.env.VERCEL = '1'
    assert.equal(clientIp(fakeEvent('/api/x', {}, '10.0.0.9')), '10.0.0.9')
  })
})

describe('ipBucket', () => {
  it('IPv4 as is, IPv4-mapped IPv6 as IPv4', () => {
    assert.equal(ipBucket('102.89.5.6'), '102.89.5.6')
    assert.equal(ipBucket('::ffff:102.89.5.6'), '102.89.5.6')
  })

  it('IPv6 by /64, whatever the notation', () => {
    const full = ipBucket('2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd')
    assert.equal(full, '2001:db8:0:1::/64')
    assert.equal(ipBucket('2001:db8:0:1::1'), full)
    assert.equal(ipBucket('2001:DB8::1:0:0:0:9'), ipBucket('2001:db8:0:1::ffff'))
    assert.notEqual(ipBucket('2001:db8:0:2::1'), full)
  })
})

describe('findRateLimitRule', () => {
  it('exact paths, normalised slashes, query ignored', () => {
    assert.equal(findRateLimitRule('/api/auth/refresh')?.path, '/api/auth/refresh')
    assert.equal(findRateLimitRule('/api/auth/refresh/?x=1')?.path, '/api/auth/refresh')
    assert.equal(findRateLimitRule('//api//auth/refresh')?.path, '/api/auth/refresh')
    assert.equal(findRateLimitRule('/api/checkout/subscribe')?.path, '/api/checkout/subscribe')
  })

  it('prefix rules cover every depth (admin refund was previously unlimited)', () => {
    assert.equal(findRateLimitRule('/api/admin/orders/review')?.path, '/api/admin/orders/*')
    assert.equal(findRateLimitRule('/api/admin/orders/123/refund')?.path, '/api/admin/orders/*')
    assert.equal(findRateLimitRule('/api/virtual-account/abc')?.path, '/api/virtual-account/*')
  })

  it('unlisted routes are not limited', () => {
    assert.equal(findRateLimitRule('/api/billers'), undefined)
    assert.equal(findRateLimitRule('/'), undefined)
  })
})

describe('atomic counting', () => {
  it('a concurrent burst gets exactly the limit through', async () => {
    const rule = findRateLimitRule('/api/auth/signup')!
    const burst = []
    for (let i = 0; i < 50; i++)
      burst.push(consumeIpRateLimit(fakeEvent('/api/auth/signup')))
    const results = await Promise.all(burst)
    assert.equal(results.filter(r => r === null).length, rule.ip.max)
    assert.ok(results.filter(Boolean).every(r => r!.retryAfter > 0))
  })
})
