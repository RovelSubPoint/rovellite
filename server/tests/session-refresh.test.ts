// Session refresh (POST /api/auth/refresh) and the per-request account check in
// 01.auth-refresh: success, expired / revoked tokens, suspended and deleted
// accounts, role changes, the 7-day absolute limit, database outages and the
// rate-limit entry. Real route and middleware code; Firebase and Supabase are fakes.
// Run: pnpm test
import assert from 'node:assert/strict'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

const DAY = 24 * 60 * 60
const nowSec = () => Math.floor(Date.now() / 1000)

// ── Fake Firebase Auth ─────────────────────────────────────────────────────
interface Claims { uid: string, sub: string, email_verified: boolean, auth_time: number, role?: string }
interface Issued extends Claims { issued: number, expiresAtMs: number }

let clock: number
let idTokens: Map<string, Issued>
let sessions: Map<string, Issued>
let revokedAt: Map<string, number>
let minted: { idToken: string, expiresIn: number }[]
let claimsSet: { uid: string, claims: Record<string, unknown> }[]
let revokeCalls: string[]
let firebaseDown: boolean

const isRevoked = (t: Issued) => (revokedAt.get(t.uid) ?? -1) > t.issued
const fail = (code: string) => Object.assign(new Error(code), { code })

;(globalThis as { __testFirebaseAuth?: unknown }).__testFirebaseAuth = {
  verifyIdToken: async (token: string, checkRevoked: boolean) => {
    if (firebaseDown)
      throw fail('app/network-error')
    const t = idTokens.get(token)
    if (!t)
      throw fail('auth/argument-error')
    if (t.expiresAtMs < Date.now())
      throw fail('auth/id-token-expired')
    if (checkRevoked && isRevoked(t))
      throw fail('auth/id-token-revoked')
    return { ...t }
  },
  verifySessionCookie: async (cookie: string, checkRevoked: boolean) => {
    if (firebaseDown)
      throw fail('app/network-error')
    const s = sessions.get(cookie)
    if (!s)
      throw fail('auth/argument-error')
    if (s.expiresAtMs < Date.now())
      throw fail('auth/session-cookie-expired')
    if (checkRevoked && isRevoked(s))
      throw fail('auth/session-cookie-revoked')
    return { ...s }
  },
  createSessionCookie: async (idToken: string, { expiresIn }: { expiresIn: number }) => {
    const t = idTokens.get(idToken)!
    const cookie = `session-${++clock}`
    // A session cookie carries the ID token's claims, including the original auth_time
    sessions.set(cookie, { ...t, issued: clock, expiresAtMs: Date.now() + expiresIn })
    minted.push({ idToken, expiresIn })
    return cookie
  },
  setCustomUserClaims: async (uid: string, claims: Record<string, unknown>) => {
    claimsSet.push({ uid, claims })
  },
  revokeRefreshTokens: async (uid: string) => {
    revokeCalls.push(uid)
    revokedAt.set(uid, ++clock)
  },
}

/** An ID token as the client SDK would hold it. `signedInAgo`: seconds since the password sign-in. */
function idToken(opts: { uid?: string, role?: string, signedInAgo?: number, verified?: boolean, expired?: boolean } = {}) {
  const token = `idtoken-${++clock}`
  const uid = opts.uid ?? 'user-1'
  idTokens.set(token, {
    uid,
    sub: uid, // Firebase always sets sub = uid
    email_verified: opts.verified ?? true,
    auth_time: nowSec() - (opts.signedInAgo ?? 3600),
    role: 'role' in opts ? opts.role : 'user',
    issued: clock,
    expiresAtMs: Date.now() + (opts.expired ? -1000 : 3_600_000),
  })
  return token
}

// ── Fake Supabase: the users table (role, status) ──────────────────────────
let users: Map<string, { role: string, status: string }>
let lookupFails: boolean

;(globalThis as { __testSupabase?: unknown }).__testSupabase = {
  from: () => {
    let uid: string | undefined
    const query = {
      select: () => query,
      eq: (_col: string, val: string) => {
        uid = val
        return query
      },
      maybeSingle: async () => lookupFails
        ? { data: null, error: { message: 'connection reset' } }
        : { data: users.get(uid!) ?? null, error: null },
    }
    return query
  },
}

// ── App under test (mirrors plugins/api-status.ts for real HTTP statuses) ──
const { createApp, createRouter, defineEventHandler, setResponseStatus, toWebHandler } = await import('h3')
const { errorStatusFromBody } = await import('#server/utils/api-response')
const { requireUserId } = await import('#server/utils/auth-verifier')
const { refreshedSessionLifetimeMs, absoluteSessionExpiry } = await import('#server/utils/session')
const { resetRateLimits } = await import('#server/utils/rate-limit')

const app = createApp({
  onBeforeResponse: (event, response) => {
    const status = errorStatusFromBody(response.body)
    if (status)
      setResponseStatus(event, status)
  },
})
app.use((await import('#server/middleware/00.rate-limit')).default)
app.use((await import('#server/middleware/01.auth-refresh')).default)
app.use((await import('#server/middleware/admin-guard')).default)
const router = createRouter()
router.post('/api/auth/refresh', (await import('#server/api/auth/refresh.post')).default)
router.post('/api/auth/logout', (await import('#server/api/auth/logout.post')).default)
// A protected route: who does the server think I am, with which role?
router.get('/api/me', defineEventHandler(async event => ({ uid: await requireUserId(event), role: event.context.user?.role })))
router.get('/api/admin/ping', defineEventHandler(() => ({ ok: true })))
// A public route (catalog): must keep working whatever the session state
router.get('/api/public', defineEventHandler(() => ({ ok: true })))
// Rate-limited protected route (same bucket rules as the real /api/checkout)
router.post('/api/checkout', defineEventHandler(async event => ({ uid: await requireUserId(event) })))
app.use(router)
const handler = toWebHandler(app)

async function call(method: string, path: string, opts: { bearer?: string, cookie?: string, ip?: string } = {}) {
  const headers: Record<string, string> = {}
  if (opts.ip)
    headers['x-forwarded-for'] = opts.ip
  if (opts.bearer)
    headers.authorization = `Bearer ${opts.bearer}`
  if (opts.cookie)
    headers.cookie = `__session=${opts.cookie}`
  const res = await handler(new Request(`http://test${path}`, { method, headers }))
  const setCookie = res.headers.get('set-cookie') ?? ''
  const issued = /__session=([^;]*)/.exec(setCookie)?.[1]
  return {
    status: res.status,
    body: await res.json() as Record<string, any>,
    setCookie,
    cookie: issued || undefined, // undefined when cleared
    cleared: /__session=;/.test(setCookie) && /Max-Age=0/i.test(setCookie),
    retryAfter: res.headers.get('retry-after'),
  }
}
const refresh = (bearer?: string, cookie?: string, ip?: string) => call('POST', '/api/auth/refresh', { bearer, cookie, ip })

const silence = { warn: console.warn, error: console.error }

beforeEach(() => {
  clock = 0
  idTokens = new Map()
  sessions = new Map()
  revokedAt = new Map()
  minted = []
  claimsSet = []
  revokeCalls = []
  users = new Map([['user-1', { role: 'user', status: 'active' }], ['admin-1', { role: 'admin', status: 'active' }]])
  lookupFails = false
  firebaseDown = false
  resetRateLimits()
  console.warn = () => {}
  console.error = () => {}
})
process.on('exit', () => Object.assign(console, silence))

describe('successful refresh', () => {
  it('mints a 30-minute httpOnly session cookie that authenticates the next request', async () => {
    const res = await refresh(idToken())
    assert.equal(res.status, 200)
    assert.equal(res.body.data.role, 'user')
    assert.ok(res.cookie, 'a new session cookie is set')
    assert.match(res.setCookie, /HttpOnly/i)
    assert.match(res.setCookie, /SameSite=Lax/i)
    assert.match(res.setCookie, /Max-Age=1800/)
    assert.equal(minted[0]!.expiresIn, 30 * 60 * 1000)

    const me = await call('GET', '/api/me', { cookie: res.cookie })
    assert.equal(me.status, 200)
    assert.equal(me.body.uid, 'user-1')
  })

  it('reports when the session and the 7-day window end', async () => {
    const token = idToken({ signedInAgo: 2 * DAY })
    const authTime = idTokens.get(token)!.auth_time
    const res = await refresh(token)
    assert.equal(res.body.data.absoluteExpiresAt, new Date((authTime + 7 * DAY) * 1000).toISOString())
    const expiresIn = Date.parse(res.body.data.expiresAt) - Date.now()
    assert.ok(expiresIn > 29 * 60_000 && expiresIn <= 30 * 60_000)
  })
})

describe('7-day absolute limit', () => {
  it('refreshing never moves the window: it stays 7 days from the original sign-in', async () => {
    const original = idToken({ signedInAgo: 3 * DAY })
    const first = await refresh(original)
    // Later the SDK hands over a renewed ID token: same sign-in, same auth_time
    const renewed = idToken({ signedInAgo: 3 * DAY })
    idTokens.get(renewed)!.auth_time = idTokens.get(original)!.auth_time
    const second = await refresh(renewed, first.cookie)
    assert.equal(second.status, 200)
    assert.equal(second.body.data.absoluteExpiresAt, first.body.data.absoluteExpiresAt)
  })

  it('shortens the last cookie so it ends with the window', async () => {
    await refresh(idToken({ signedInAgo: 7 * DAY - 10 * 60 })) // 10 minutes left
    const ttl = minted[0]!.expiresIn
    assert.ok(ttl <= 10 * 60 * 1000 && ttl > 9 * 60 * 1000, `got ${ttl}`)
  })

  it('never mints under Firebase\'s 5-minute minimum', async () => {
    await refresh(idToken({ signedInAgo: 7 * DAY - 60 })) // 1 minute left
    assert.equal(minted[0]!.expiresIn, 5 * 60 * 1000)
  })

  it('refuses after 7 days: 401 SESSION_EXPIRED, cookie cleared, nothing minted', async () => {
    const res = await refresh(idToken({ signedInAgo: 7 * DAY + 1 }), 'old-cookie')
    assert.equal(res.status, 401)
    assert.equal(res.body.error, 'SESSION_EXPIRED')
    assert.ok(res.cleared)
    assert.equal(minted.length, 0)
  })

  it('unit: lifetime is 30 min, clamped to the window, 0 after it or without auth_time', () => {
    const now = 1_800_000_000_000
    const authNow = now / 1000
    assert.equal(refreshedSessionLifetimeMs(authNow - DAY, now), 30 * 60 * 1000)
    assert.equal(refreshedSessionLifetimeMs(authNow - 7 * DAY + 600, now), 600 * 1000)
    assert.equal(refreshedSessionLifetimeMs(authNow - 7 * DAY, now), 0)
    assert.equal(refreshedSessionLifetimeMs(undefined, now), 0)
    assert.equal(absoluteSessionExpiry(authNow), now + 7 * DAY * 1000)
  })
})

describe('rejected credentials', () => {
  it('expired ID token: 401 REAUTH_REQUIRED and the cookie is cleared', async () => {
    const res = await refresh(idToken({ expired: true }), 'old-cookie')
    assert.equal(res.status, 401)
    assert.equal(res.body.error, 'REAUTH_REQUIRED')
    assert.ok(res.cleared)
    assert.equal(minted.length, 0)
  })

  it('no Bearer token or a forged one: 401 and the cookie is cleared', async () => {
    for (const bearer of [undefined, 'forged-token']) {
      const res = await refresh(bearer, 'old-cookie')
      assert.equal(res.status, 401)
      assert.ok(res.cleared)
    }
  })

  it('unverified email: 403, nothing minted', async () => {
    const res = await refresh(idToken({ verified: false }))
    assert.equal(res.status, 403)
    assert.equal(res.body.error, 'EMAIL_NOT_VERIFIED')
    assert.equal(minted.length, 0)
  })

  it('after logout (tokens revoked) neither the ID token nor the old cookie works', async () => {
    const token = idToken()
    const { cookie } = await refresh(token)

    const out = await call('POST', '/api/auth/logout', { cookie })
    assert.equal(out.status, 200)
    assert.ok(out.cleared)

    assert.equal((await refresh(token)).status, 401, 'revoked ID token refused')
    assert.equal((await call('GET', '/api/me', { cookie })).status, 401, 'revoked session cookie refused')
  })

  it('password change / role change revoke the same way: a cookie minted before is refused', async () => {
    const { cookie } = await refresh(idToken())
    // update-role.post.ts and Firebase's password change both revoke refresh tokens
    await (globalThis as any).__testFirebaseAuth.revokeRefreshTokens('user-1')
    const me = await call('GET', '/api/me', { cookie })
    assert.equal(me.status, 401)
    assert.ok(me.cleared)
  })
})

describe('account status', () => {
  it('suspended account: 403 ACCOUNT_SUSPENDED, cookie cleared, every device revoked', async () => {
    users.set('user-1', { role: 'user', status: 'suspended' })
    const res = await refresh(idToken(), 'old-cookie')
    assert.equal(res.status, 403)
    assert.equal(res.body.error, 'ACCOUNT_SUSPENDED')
    assert.ok(res.cleared)
    assert.deepEqual(revokeCalls, ['user-1'])
    assert.equal(minted.length, 0)
  })

  it('suspension mid-session: the existing cookie stops working on the next request', async () => {
    const { cookie } = await refresh(idToken())
    users.set('user-1', { role: 'user', status: 'blocked' })
    const me = await call('GET', '/api/me', { cookie })
    assert.equal(me.status, 401)
    assert.ok(me.cleared)
  })

  it('deleted profile: 401 REAUTH_REQUIRED', async () => {
    users.delete('user-1')
    const res = await refresh(idToken())
    assert.equal(res.status, 401)
    assert.equal(res.body.error, 'REAUTH_REQUIRED')
  })

  it('Bearer callers are held to the same rule', async () => {
    users.set('user-1', { role: 'user', status: 'suspended' })
    assert.equal((await call('GET', '/api/me', { bearer: idToken() })).status, 403)
    users.set('user-1', { role: 'user', status: 'active' })
    assert.equal((await call('GET', '/api/me', { bearer: idToken() })).status, 200)
  })
})

describe('role changes', () => {
  it('stale role claim (demoted admin): 409, claim synced to the DB role, no cookie from the stale token', async () => {
    users.set('admin-1', { role: 'user', status: 'active' }) // demoted in the database
    const res = await refresh(idToken({ uid: 'admin-1', role: 'admin' }), 'old-admin-cookie')
    assert.equal(res.status, 409)
    assert.equal(res.body.error, 'CLAIMS_REFRESH_REQUIRED')
    assert.ok(res.cleared)
    assert.equal(minted.length, 0)
    assert.deepEqual(claimsSet, [{ uid: 'admin-1', claims: { role: 'user' } }])

    // The client force-refreshes its ID token (now carrying role "user") and retries
    const retry = await refresh(idToken({ uid: 'admin-1', role: 'user' }))
    assert.equal(retry.status, 200)
    assert.equal(retry.body.data.role, 'user')
  })

  it('demotion mid-session: the old admin cookie loses admin access on the next request', async () => {
    const { cookie } = await refresh(idToken({ uid: 'admin-1', role: 'admin' }))
    assert.equal((await call('GET', '/api/admin/ping', { cookie })).status, 200)

    users.set('admin-1', { role: 'user', status: 'active' })
    assert.equal((await call('GET', '/api/admin/ping', { cookie })).status, 403)
    // Ownership checks see the database role, not the cookie's claim
    assert.equal((await call('GET', '/api/me', { cookie })).body.role, 'user')
  })

  it('a token without any role claim is synced once, then refreshes normally', async () => {
    const res = await refresh(idToken({ role: undefined }))
    assert.equal(res.status, 409)
    assert.equal((await refresh(idToken({ role: 'user' }))).status, 200)
  })
})

describe('database outage', () => {
  it('refresh answers 503 and keeps the current cookie', async () => {
    lookupFails = true
    const res = await refresh(idToken(), 'current-cookie')
    assert.equal(res.status, 503)
    assert.equal(res.cleared, false)
    assert.equal(minted.length, 0)
  })

  it('a session request answers 503 (fail closed) without logging the user out', async () => {
    const { cookie } = await refresh(idToken())
    lookupFails = true
    const me = await call('GET', '/api/me', { cookie })
    assert.equal(me.status, 503)
    assert.equal(me.cleared, false)
  })
})

describe('Firebase unavailable', () => {
  it('refresh answers 503 and keeps the cookie (not REAUTH_REQUIRED, which signs the user out)', async () => {
    firebaseDown = true
    const res = await refresh(idToken(), 'current-cookie')
    assert.equal(res.status, 503)
    assert.equal(res.cleared, false)
    assert.equal(minted.length, 0)
  })

  it('a session request answers 503 and keeps the cookie; public routes still work', async () => {
    const { cookie } = await refresh(idToken())
    firebaseDown = true
    const me = await call('GET', '/api/me', { cookie })
    assert.equal(me.status, 503)
    assert.equal(me.cleared, false)
    const pub = await call('GET', '/api/public', { cookie })
    assert.equal(pub.status, 200)
    assert.equal(pub.cleared, false)
  })

  it('admin routes answer 503, not 403', async () => {
    const { cookie } = await refresh(idToken({ uid: 'admin-1', role: 'admin' }))
    firebaseDown = true
    assert.equal((await call('GET', '/api/admin/ping', { cookie })).status, 503)
  })

  it('a Bearer caller gets 503, not 401', async () => {
    const token = idToken()
    firebaseDown = true
    assert.equal((await call('GET', '/api/me', { bearer: token })).status, 503)
  })

  it('a database outage leaves public routes working', async () => {
    const { cookie } = await refresh(idToken())
    lookupFails = true
    assert.equal((await call('GET', '/api/public', { cookie })).status, 200)
  })
})

describe('cookie attributes', () => {
  it('set: HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age and Expires 30 minutes ahead', async () => {
    const { setCookie } = await refresh(idToken())
    for (const attr of [/HttpOnly/i, /Secure/i, /SameSite=Lax/i, /Path=\//, /Max-Age=1800/])
      assert.match(setCookie, attr)
    const expires = Date.parse(/Expires=([^;]+)/i.exec(setCookie)![1]!)
    assert.ok(Math.abs(expires - (Date.now() + 1_800_000)) < 5000, 'Expires matches Max-Age')
  })

  it('clear: same name, path and flags as when set, already expired', async () => {
    const { setCookie } = await refresh(undefined, 'old-cookie')
    for (const attr of [/__session=;/, /HttpOnly/i, /Secure/i, /SameSite=Lax/i, /Path=\//, /Max-Age=0/, /Expires=Thu, 01 Jan 1970/])
      assert.match(setCookie, attr)
  })
})

describe('cross-user safety', () => {
  it('a cookie of user A cannot be extended with a Bearer token of user B: the new session is B\'s', async () => {
    users.set('user-2', { role: 'user', status: 'active' })
    const a = await refresh(idToken({ uid: 'user-1', signedInAgo: 6 * DAY }))
    const tokenB = idToken({ uid: 'user-2', signedInAgo: 60 })
    const res = await refresh(tokenB, a.cookie)
    assert.equal(res.status, 200)
    assert.equal(minted.at(-1)!.idToken, tokenB, 'minted from B\'s own token only')
    assert.equal((await call('GET', '/api/me', { cookie: res.cookie })).body.uid, 'user-2')
    // B's window, not A's: A's 7-day deadline was not carried over or extended
    assert.notEqual(res.body.data.absoluteExpiresAt, a.body.data.absoluteExpiresAt)
  })

  it('admin-guard cannot be bypassed with path variants', async () => {
    const { cookie } = await refresh(idToken())
    for (const path of ['/api/admin/ping', '/api/admin/ping?x=1', '/api/admin/ping/', '/api//admin/ping', '/api/ADMIN/ping', '/api/%61dmin/ping']) {
      const res = await call('GET', path, { cookie })
      assert.notEqual(res.status, 200, `${path} must not reach the admin handler`)
    }
  })
})

describe('rate limiting', () => {
  // Every client here shares one IP, as customers behind a carrier NAT do
  const withVercel = async (fn: () => Promise<void>) => {
    process.env.VERCEL = '1'
    try {
      await fn()
    }
    finally {
      delete process.env.VERCEL
    }
  }

  it('refresh: 10 per user per minute, then 429 RATE_LIMITED with Retry-After, cookie kept', async () => {
    for (let i = 0; i < 10; i++)
      assert.equal((await refresh(idToken())).status, 200, `refresh ${i + 1}`)
    const res = await refresh(idToken(), 'current-cookie')
    assert.equal(res.status, 429)
    assert.equal(res.body.error, 'RATE_LIMITED')
    assert.ok(Number(res.retryAfter) > 0 && Number(res.retryAfter) <= 60)
    assert.equal(res.cleared, false, 'a 429 is not a sign-out')
  })

  it('users sharing one IP have separate quotas', async () => {
    await withVercel(async () => {
      users.set('user-2', { role: 'user', status: 'active' })
      for (let i = 0; i < 10; i++)
        await refresh(idToken({ uid: 'user-1' }), undefined, '102.89.1.1')
      assert.equal((await refresh(idToken({ uid: 'user-1' }), undefined, '102.89.1.1')).status, 429)
      assert.equal((await refresh(idToken({ uid: 'user-2' }), undefined, '102.89.1.1')).status, 200, 'neighbour not blocked')
    })
  })

  it('a limit on one route never blocks another (no IP-wide ban)', async () => {
    const { cookie } = await refresh(idToken())
    for (let i = 0; i < 12; i++)
      await refresh(idToken())
    assert.equal((await refresh(idToken())).status, 429)
    assert.equal((await call('POST', '/api/checkout', { cookie })).status, 200)
    assert.equal((await call('GET', '/api/public', { cookie })).status, 200)
  })

  it('the per-user limit applies to cookie sessions and Bearer callers alike', async () => {
    const { cookie } = await refresh(idToken())
    for (let i = 0; i < 20; i++)
      assert.equal((await call('POST', '/api/checkout', i % 2 ? { cookie } : { bearer: idToken() })).status, 200)
    assert.equal((await call('POST', '/api/checkout', { cookie })).status, 429)
    assert.equal((await call('POST', '/api/checkout', { bearer: idToken() })).status, 429)
  })

  it('a forged or rejected token does not spend the user\'s quota', async () => {
    for (let i = 0; i < 15; i++)
      await refresh('forged-token')
    assert.equal((await refresh(idToken())).status, 200)
  })

  it('the per-IP limit still stops a flood from one address', async () => {
    await withVercel(async () => {
      for (let i = 0; i < 300; i++)
        await call('POST', '/api/auth/refresh', { ip: '41.58.0.9' })
      const res = await call('POST', '/api/auth/refresh', { ip: '41.58.0.9', bearer: idToken() })
      assert.equal(res.status, 429)
      assert.equal(minted.length, 0, 'refused before any Firebase work')
      assert.equal((await refresh(idToken(), undefined, '41.58.0.10')).status, 200, 'other addresses unaffected')
    })
  })

  it('a trailing or doubled slash shares the route\'s bucket', async () => {
    await withVercel(async () => {
      for (let i = 0; i < 100; i++) {
        for (const path of ['/api/auth/refresh', '/api/auth/refresh/', '//api/auth/refresh'])
          await call('POST', path, { ip: '41.58.0.11' })
      }
      assert.equal((await call('POST', '/api/auth/refresh', { ip: '41.58.0.11' })).status, 429)
    })
  })
})
