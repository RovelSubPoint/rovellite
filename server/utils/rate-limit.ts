import type { H3Event } from 'h3'
import process from 'node:process'
import { createError, getRequestHeader, setResponseHeader } from 'h3'
import Redis from 'ioredis'

/**
 * Rate limiting in two tiers, each its own bucket per route — never a ban
 * across routes:
 *
 * - `ip`   — before any work, by client IP. Generous: Nigerian mobile networks put
 *            many customers behind one carrier-grade NAT address.
 * - `user` — strict, by the *verified* Firebase uid, once the caller is known
 *            (session cookie in 01.auth-refresh, Bearer in requireUserId / login /
 *            verify / refresh). Never keyed by an unverified claim, so nobody can
 *            spend another user's quota.
 *
 * Counters are a fixed window, incremented atomically (Redis INCR + PEXPIRE in
 * one script; a plain Map in memory without REDIS_URL — per instance, dev only).
 * When over the limit the request is refused until the window ends. A limiter
 * failure lets the request through (logged): limits protect capacity, while
 * money routes enforce ownership, idempotency and atomic RPCs on their own.
 */

interface Limit { max: number, windowSec: number }
export interface RateLimitRule {
  /** Exact pathname, or a prefix ending in `/*` (any depth below it). */
  path: string
  ip: Limit
  user?: Limit
}

const MIN = 60
export const RATE_LIMIT_RULES: RateLimitRule[] = [
  // Passwords are checked by Firebase in the browser; these routes exchange an ID token
  { path: '/api/auth/login', ip: { max: 60, windowSec: MIN }, user: { max: 5, windowSec: MIN } },
  { path: '/api/auth/verify', ip: { max: 60, windowSec: MIN }, user: { max: 5, windowSec: MIN } },
  { path: '/api/auth/refresh', ip: { max: 300, windowSec: MIN }, user: { max: 10, windowSec: MIN } },
  { path: '/api/auth/logout', ip: { max: 60, windowSec: MIN } },
  // Anonymous: IP is the only key
  { path: '/api/auth/signup', ip: { max: 10, windowSec: MIN } },
  { path: '/api/auth/forgot-password', ip: { max: 10, windowSec: MIN } },
  // Server-side password re-verification: slow window against guessing on a stolen session
  { path: '/api/user/change-password', ip: { max: 30, windowSec: MIN }, user: { max: 5, windowSec: 15 * MIN } },
  { path: '/api/user/delete-account', ip: { max: 20, windowSec: MIN }, user: { max: 3, windowSec: 15 * MIN } },
  { path: '/api/user/avatar', ip: { max: 60, windowSec: MIN }, user: { max: 10, windowSec: MIN } },
  { path: '/api/bvn/verify', ip: { max: 20, windowSec: MIN }, user: { max: 3, windowSec: MIN } },
  { path: '/api/checkout', ip: { max: 120, windowSec: MIN }, user: { max: 20, windowSec: MIN } },
  { path: '/api/checkout/subscribe', ip: { max: 120, windowSec: MIN }, user: { max: 20, windowSec: MIN } },
  { path: '/api/virtual-account/*', ip: { max: 60, windowSec: MIN }, user: { max: 20, windowSec: MIN } },
  { path: '/api/customer-enquiry', ip: { max: 60, windowSec: MIN }, user: { max: 10, windowSec: MIN } },
  // PalmPay's servers (few IPs); requests are RSA-signed, this only absorbs floods
  { path: '/api/webhook/palmpay', ip: { max: 300, windowSec: MIN } },
  // Admin: few people, the per-admin cap is what matters
  { path: '/api/admin/coral-pay/process-payment', ip: { max: 30, windowSec: MIN }, user: { max: 5, windowSec: MIN } },
  { path: '/api/admin/coral-pay/payment-lookup', ip: { max: 60, windowSec: MIN }, user: { max: 20, windowSec: MIN } },
  { path: '/api/admin/virtual-account/query-one', ip: { max: 60, windowSec: MIN }, user: { max: 20, windowSec: MIN } },
  { path: '/api/admin/reconcile-orders', ip: { max: 30, windowSec: MIN }, user: { max: 5, windowSec: MIN } },
  { path: '/api/admin/update-role', ip: { max: 30, windowSec: MIN }, user: { max: 5, windowSec: MIN } },
  { path: '/api/admin/orders/*', ip: { max: 60, windowSec: MIN }, user: { max: 10, windowSec: MIN } },
]

const RATE_LIMITED_MESSAGE = 'Too many requests. Please wait a moment and try again.'
const DUPLICATE_SLASHES = /\/{2,}/g
const TRAILING_SLASHES = /\/+$/
const IPV4_MAPPED_PREFIX = /^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i
const LEADING_ZEROS = /^0+(?=.)/

/** Pathname without query, duplicate or trailing slashes, so `/api/x/` and `//api/x` share `/api/x`'s bucket. */
function normalizePath(path: string): string {
  const pathname = (path.split('?')[0] ?? '').replace(DUPLICATE_SLASHES, '/')
  return pathname.length > 1 ? pathname.replace(TRAILING_SLASHES, '') : pathname
}

export function findRateLimitRule(path: string): RateLimitRule | undefined {
  const pathname = normalizePath(path)
  return RATE_LIMIT_RULES.find(rule => rule.path === pathname)
    ?? RATE_LIMIT_RULES.find(rule => rule.path.endsWith('/*') && pathname.startsWith(rule.path.slice(0, -1)))
}

// ── Client IP ──────────────────────────────────────────────────────────────

/**
 * Proxies in front of the app that append to X-Forwarded-For. The client IP is
 * the entry that many places from the right: entries further left are whatever
 * the client sent and can be forged. Vercel overwrites the header with the
 * client IP (1 entry); elsewhere set TRUSTED_PROXY_HOPS, default 0 = the socket peer.
 */
function trustedProxyHops(): number {
  if (process.env.VERCEL)
    return 1
  const hops = Number(process.env.TRUSTED_PROXY_HOPS ?? 0)
  return Number.isInteger(hops) && hops > 0 ? hops : 0
}

/** IPv6 clients get a whole /64, so they are keyed by that prefix; IPv4-mapped IPv6 as IPv4. */
export function ipBucket(ip: string): string {
  const address = ip.trim().replace(IPV4_MAPPED_PREFIX, '')
  if (!address.includes(':'))
    return address
  const [head = '', tail = ''] = address.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups: string[] = address.includes('::')
    ? [...left, ...Array.from<string>({ length: 8 - left.length - right.length }).fill('0'), ...right]
    : left
  return `${groups.slice(0, 4).map(g => (g || '0').toLowerCase().replace(LEADING_ZEROS, '')).join(':')}::/64`
}

export function clientIp(event: H3Event): string {
  const hops = trustedProxyHops()
  if (hops > 0) {
    const forwarded = (getRequestHeader(event, 'x-forwarded-for') ?? '').split(',').map(s => s.trim()).filter(Boolean)
    const ip = forwarded[Math.max(forwarded.length - hops, 0)]
    if (ip)
      return ip
  }
  return event.node.req.socket?.remoteAddress ?? 'unknown'
}

// ── Counter store ──────────────────────────────────────────────────────────

interface Hit { count: number, resetInMs: number }

// INCR and the expiry in one atomic step: concurrent requests can never both read the same count
const INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }`

type LimiterRedis = Redis & { rateLimitIncrement: (key: string, windowMs: number) => Promise<[number, number]> }
let redis: LimiterRedis | undefined

function redisClient(): LimiterRedis | undefined {
  if (!process.env.REDIS_URL)
    return undefined
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, commandTimeout: 1000 }) as LimiterRedis
    redis.defineCommand('rateLimitIncrement', { numberOfKeys: 1, lua: INCREMENT_SCRIPT })
    redis.on('error', (error) => {
      console.error(JSON.stringify({ level: 'error', service: 'rate-limit', event: 'redis_error', error: error.message }))
    })
  }
  return redis
}

// In memory: read-modify-write without an await in between, so atomic per process
const memory = new Map<string, { count: number, resetAt: number }>()

function memoryIncrement(key: string, windowMs: number, now = Date.now()): Hit {
  if (memory.size > 10_000) {
    for (const [k, v] of memory) {
      if (v.resetAt <= now)
        memory.delete(k)
    }
  }
  const entry = memory.get(key)
  if (!entry || entry.resetAt <= now) {
    memory.set(key, { count: 1, resetAt: now + windowMs })
    return { count: 1, resetInMs: windowMs }
  }
  entry.count++
  return { count: entry.count, resetInMs: entry.resetAt - now }
}

/** Test hook: forget every in-memory counter. */
export function resetRateLimits() {
  memory.clear()
}

async function increment(key: string, windowMs: number): Promise<Hit | null> {
  const client = redisClient()
  if (!client)
    return memoryIncrement(key, windowMs)
  try {
    const [count, resetInMs] = await client.rateLimitIncrement(key, windowMs)
    return { count, resetInMs }
  }
  catch (error: any) {
    // Fail open: an unreachable limiter must not take the API down
    console.error(JSON.stringify({ level: 'error', service: 'rate-limit', event: 'increment_failed', error: error?.message }))
    return null
  }
}

// ── Enforcement ────────────────────────────────────────────────────────────

/**
 * Counts one request against `limit` for `subject`. Returns null when allowed;
 * otherwise sets Retry-After and returns the 429 envelope to send.
 */
async function consume(event: H3Event, rule: RateLimitRule, tier: 'ip' | 'user', subject: string, limit: Limit) {
  const hit = await increment(`rl:${rule.path}:${tier}:${subject}`, limit.windowSec * 1000)
  if (!hit || hit.count <= limit.max)
    return null

  const retryAfter = Math.max(1, Math.ceil(hit.resetInMs / 1000))
  setResponseHeader(event, 'Retry-After', retryAfter)
  console.warn(JSON.stringify({ level: 'warn', service: 'rate-limit', event: 'limited', route: rule.path, tier, retryAfter }))
  return { message: RATE_LIMITED_MESSAGE, retryAfter }
}

/** IP tier, run first by 00.rate-limit. Null when allowed, else the refusal. */
export function consumeIpRateLimit(event: H3Event) {
  const rule = findRateLimitRule(event.path)
  if (!rule)
    return Promise.resolve(null)
  return consume(event, rule, 'ip', ipBucket(clientIp(event)), rule.ip)
}

/**
 * User tier, once per request, for a verified uid. Null when allowed (or the
 * route has no user limit), else the refusal.
 */
export async function consumeUserRateLimit(event: H3Event, uid: string) {
  if (event.context.userRateLimited)
    return null
  const rule = findRateLimitRule(event.path)
  if (!rule?.user)
    return null
  event.context.userRateLimited = true
  return consume(event, rule, 'user', uid, rule.user)
}

/** Same as consumeUserRateLimit, but throws a 429 H3 error for use inside route handlers. */
export async function enforceUserRateLimit(event: H3Event, uid: string) {
  const refusal = await consumeUserRateLimit(event, uid)
  if (refusal)
    throw createError({ statusCode: 429, statusMessage: refusal.message, data: { retryAfter: refusal.retryAfter } })
}
