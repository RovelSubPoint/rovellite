// Auth hardening: session-or-Bearer helper, DB-backed admin check, the
// recent-sign-in rule, the client profile serializer and the HTTP status of
// error envelopes. Firebase is never reached: every case resolves before it.
// Run: pnpm test
import type { Profile } from '~~/types/supabase'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

// ── Supabase fake: one users row looked up by user_id ──────────────────────
let usersRow: { role: string, status: string } | null
let lookupFails: boolean

;(globalThis as { __testSupabase?: unknown }).__testSupabase = {
  from: () => ({
    select: () => ({
      eq: () => ({
        maybeSingle: async () => lookupFails
          ? { data: null, error: { message: 'connection reset' } }
          : { data: usersRow, error: null },
      }),
    }),
  }),
}

const { createApp, toWebHandler } = await import('h3')
const { requireAdmin, requireUserId } = await import('#server/utils/auth-verifier')
const { isRecentSignIn } = await import('#server/utils/session')
const { toClientProfile, CLIENT_PROFILE_COLUMNS } = await import('#server/utils/profile')
const { errorStatusFromBody } = await import('#server/utils/api-response')

/** Runs `check` inside a real H3 request; returns the HTTP status and body it produced. */
async function run(
  check: (event: any) => Promise<string>,
  opts: { sessionUid?: string, headers?: Record<string, string> } = {},
) {
  const app = createApp()
  app.use(async (event: any) => {
    if (opts.sessionUid)
      event.context.user = { uid: opts.sessionUid }
    return { uid: await check(event) }
  })
  const res = await toWebHandler(app)(new Request('http://test/api/x', { headers: opts.headers }))
  return { status: res.status, body: await res.json() as Record<string, any> }
}

const silence = { warn: console.warn, error: console.error }
function quiet() {
  console.warn = () => {}
  console.error = () => {}
}
function loud() {
  console.warn = silence.warn
  console.error = silence.error
}

describe('requireUserId', () => {
  it('returns the session cookie uid without touching the Bearer header', async () => {
    const { status, body } = await run(requireUserId, { sessionUid: 'user-1' })
    assert.equal(status, 200)
    assert.equal(body.uid, 'user-1')
  })

  it('401 when there is neither a session nor a Bearer token', async () => {
    const { status } = await run(requireUserId)
    assert.equal(status, 401)
  })

  it('401 for a malformed Authorization header', async () => {
    const { status } = await run(requireUserId, { headers: { authorization: 'Basic abc' } })
    assert.equal(status, 401)
  })
})

describe('requireAdmin', () => {
  beforeEach(() => {
    usersRow = { role: 'admin', status: 'active' }
    lookupFails = false
  })

  it('allows an active admin in the database', async () => {
    const { status, body } = await run(requireAdmin, { sessionUid: 'admin-1' })
    assert.equal(status, 200)
    assert.equal(body.uid, 'admin-1')
  })

  it('403 when the database says user, whatever the cookie claims', async () => {
    usersRow = { role: 'user', status: 'active' }
    const { status } = await run(requireAdmin, { sessionUid: 'demoted-1' })
    assert.equal(status, 403)
  })

  it('403 for a suspended admin', async () => {
    usersRow = { role: 'admin', status: 'suspended' }
    const { status } = await run(requireAdmin, { sessionUid: 'admin-1' })
    assert.equal(status, 403)
  })

  it('403 without a session and for an unknown user', async () => {
    assert.equal((await run(requireAdmin)).status, 403)
    usersRow = null
    assert.equal((await run(requireAdmin, { sessionUid: 'ghost' })).status, 403)
  })

  it('503 (not a silent allow) when the role lookup fails', async () => {
    lookupFails = true
    quiet()
    try {
      assert.equal((await run(requireAdmin, { sessionUid: 'admin-1' })).status, 503)
    }
    finally {
      loud()
    }
  })
})

describe('isRecentSignIn', () => {
  const now = 1_800_000_000_000
  it('accepts a sign-in up to 5 minutes old', () => {
    assert.equal(isRecentSignIn(now / 1000 - 60, now), true)
    assert.equal(isRecentSignIn(now / 1000 - 300, now), true)
  })
  it('rejects older sign-ins and a missing auth_time', () => {
    assert.equal(isRecentSignIn(now / 1000 - 301, now), false)
    assert.equal(isRecentSignIn(undefined, now), false)
  })
})

describe('toClientProfile', () => {
  const row: Profile = {
    user_id: 'u1',
    email: 'ada@example.com',
    full_name: 'ada lovelace',
    avatar_url: null,
    phone_number: '+2348031234567',
    bio: null,
    location: 'Nigeria',
    role: 'user',
    verified: true,
    referred_by: null,
    status: 'active',
    invite_code: 'ADA123',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }

  it('keeps every key, with empty values as null (never undefined)', () => {
    const profile = toClientProfile(row)
    assert.deepEqual(Object.keys(profile).sort(), Object.keys(row).sort())
    assert.equal(profile.bio, null)
    assert.equal(profile.avatar_url, null)
    assert.ok('bio' in JSON.parse(JSON.stringify(profile)), 'bio survives JSON serialisation')
  })

  it('drops columns that are not on the client list', () => {
    const profile = toClientProfile({ ...row, secret_column: 'x' } as Profile)
    assert.equal('secret_column' in profile, false)
  })

  it('selects exactly the keys it serialises', () => {
    const selected = CLIENT_PROFILE_COLUMNS.split(',').map(c => c.trim()).sort()
    assert.deepEqual(selected, Object.keys(toClientProfile(row)).sort())
  })
})

describe('errorStatusFromBody', () => {
  it('uses the envelope statusCode for 4xx/5xx errors', () => {
    assert.equal(errorStatusFromBody({ success: false, statusCode: 403 }), 403)
    assert.equal(errorStatusFromBody({ success: false, statusCode: 500 }), 500)
  })
  it('leaves success, non-envelope and odd codes alone', () => {
    assert.equal(errorStatusFromBody({ success: true, statusCode: 403 }), undefined)
    assert.equal(errorStatusFromBody({ success: false, statusCode: 201 }), undefined)
    assert.equal(errorStatusFromBody({ success: false }), undefined)
    assert.equal(errorStatusFromBody(null), undefined)
    assert.equal(errorStatusFromBody('ok'), undefined)
  })
})
