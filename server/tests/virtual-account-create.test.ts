// Creating a PalmPay virtual account ("Create Wallet" on the dashboard), through
// the real route, service and PalmPay client, against a fake DB and fake PalmPay.
// Run: pnpm test
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

const USER = 'user-1'
const BVN = '22123456789'

const g = globalThis as Record<string, any>
const h3 = await import('h3')
g.defineEventHandler = h3.defineEventHandler
g.readBody = h3.readBody
g.createError = h3.createError

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
let bvnPrecheck: boolean
g.useRuntimeConfig = () => ({
  bvnPrecheck,
  palmpayAppId: 'test-app-id',
  palmpayBaseUrl: 'https://palmpay.test',
  palmpayPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
})

// ── PalmPay mock ───────────────────────────────────────────────────────────
let palmpayRequests: { url: string, body: Record<string, any> }[]
let palmpayReply: Record<string, any>
g.fetch = async (url: string, init: { body: string }) => {
  palmpayRequests.push({ url, body: JSON.parse(init.body) })
  return new Response(JSON.stringify(palmpayReply), { status: 200 })
}

// ── DB fake: one row per table; insert enforces virtual_accounts NOT NULL ──
const NOT_NULL = ['user_id', 'provider', 'virtual_account_no', 'virtual_account_name', 'status', 'app_id', 'raw_response']
let db: Record<string, Record<string, any> | null>
let bvnInUse: boolean
let claimHeld: boolean
g.__testSupabase = {
  // Mirrors claim_bvn_check (0014_duplicate_and_bvn_guards.sql); the SQL itself is not run here
  rpc: async (_: string, args: Record<string, any>) => {
    const row = db.bvn_verifications
    const reply = (result: string) => ({ data: { result, status: row?.status ?? 'pending', attempts: row?.attempt_count ?? 0 }, error: null })
    if (claimHeld)
      return reply('IN_PROGRESS')
    if (row?.status !== 'verified' && (row?.attempt_count ?? 0) >= args.p_max_attempts)
      return reply('MAX_ATTEMPTS')
    if (bvnInUse)
      return reply('IN_USE')
    claimHeld = true
    if (row?.status !== 'verified')
      db.bvn_verifications = { attempt_count: 0, ...row, status: 'pending', bvn_hash: args.p_bvn_hash }
    return reply('OK')
  },
  from: (table: string) => {
    const read = async () => ({ data: db[table] ?? null, error: null })
    const query = {
      select: () => query,
      eq: () => query,
      update: (row: Record<string, any>) => ({
        eq: async () => {
          if ('claimed_until' in row) {
            claimHeld = false
            return { error: null }
          }
          db[table] = { ...db[table], ...row }
          return { error: null }
        },
      }),
      single: read,
      maybeSingle: read,
      insert: async (row: Record<string, any>) => {
        const missing = NOT_NULL.find(column => row[column] == null)
        if (missing)
          return { error: { code: '23502', message: `null value in column "${missing}"` } }
        db[table] = row
        return { error: null }
      },
    }
    return query
  },
}

const { hashBvn } = await import('#server/utils/bvn/hash')
const app = h3.createApp()
app.use((event: any) => {
  event.context.user = { uid: USER, role: 'user' }
})
app.use((await import('#server/api/virtual-account/create.post')).default)
const handler = h3.toWebHandler(app)

async function create(body: Record<string, unknown>) {
  const res = await handler(new Request('http://test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return await res.json() as Record<string, any>
}

beforeEach(() => {
  bvnPrecheck = true
  bvnInUse = false
  claimHeld = false
  palmpayRequests = []
  // The fields PalmPay documents for this endpoint: no appId
  palmpayReply = {
    respCode: '00000000',
    respMsg: 'success',
    status: true,
    data: { virtualAccountNo: '6600000001', virtualAccountName: 'Ada Obi', status: 'Enabled', identityType: 'personal', licenseNumber: BVN, customerName: 'Ada Obi', email: 'ada@example.com' },
  }
  db = {
    users: { full_name: 'Ada Obi', email: 'ada@example.com' },
    bvn_verifications: { status: 'verified', bvn_hash: hashBvn(BVN) },
    virtual_accounts: null,
  }
  console.warn = () => {}
  console.error = () => {}
})

describe('POST /api/virtual-account/create', () => {
  it('creates and saves the account when the verified BVN is sent', async () => {
    const json = await create({ userId: USER, bvn: BVN })
    assert.equal(json.success, true)
    assert.equal(json.data.virtualAccountNo, '6600000001')
    assert.equal(db.virtual_accounts?.virtual_account_no, '6600000001')
  })

  it('sends PalmPay the BVN with identityType "personal"', async () => {
    await create({ userId: USER, bvn: BVN })
    assert.equal(palmpayRequests.length, 1)
    assert.equal(palmpayRequests[0]!.url, 'https://palmpay.test/api/v2/virtual/account/label/create')
    assert.equal(palmpayRequests[0]!.body.identityType, 'personal')
    assert.equal(palmpayRequests[0]!.body.licenseNumber, BVN)
  })

  it('app_id: our own app id when PalmPay omits it', async () => {
    await create({ userId: USER, bvn: BVN })
    assert.equal(db.virtual_accounts?.app_id, 'test-app-id')
  })

  it('app_id: PalmPay\'s value when it is returned', async () => {
    palmpayReply.data.appId = 'from-palmpay'
    await create({ userId: USER, bvn: BVN })
    assert.equal(db.virtual_accounts?.app_id, 'from-palmpay')
  })

  it('never stores or returns the raw BVN', async () => {
    const json = await create({ userId: USER, bvn: BVN })
    assert.equal(JSON.stringify(db.virtual_accounts).includes(BVN), false)
    assert.equal(JSON.stringify(json).includes(BVN), false)
  })

  it('rejects without calling PalmPay: no BVN, another BVN, unverified BVN, existing account', async () => {
    assert.equal((await create({ userId: USER })).error, 'VALIDATION_ERROR')
    assert.equal((await create({ userId: USER, bvn: '22999999999' })).error, 'BVN_MISMATCH')

    db.bvn_verifications!.status = 'name_mismatch'
    assert.equal((await create({ userId: USER, bvn: BVN })).error, 'BVN_NOT_VERIFIED')

    db.bvn_verifications!.status = 'verified'
    db.virtual_accounts = { virtual_account_no: '6600000001' }
    assert.equal((await create({ userId: USER, bvn: BVN })).error, 'DUPLICATE_ACCOUNT')
    assert.equal(palmpayRequests.length, 0)
  })

  it('a PalmPay rejection is returned and nothing is saved', async () => {
    palmpayReply = { respCode: 'AC100007', respMsg: 'LicenseNumber verification failed' }
    const json = await create({ userId: USER, bvn: BVN })
    assert.equal(json.success, false)
    assert.equal(json.message, 'LicenseNumber verification failed')
    assert.equal(db.virtual_accounts, null)
  })
})

describe('POST /api/virtual-account/create with BVN_PRECHECK=off', () => {
  beforeEach(() => {
    bvnPrecheck = false
    db.bvn_verifications = null
  })

  it('creates the account, and records the BVN as pending, not verified', async () => {
    assert.equal((await create({ userId: USER, bvn: BVN })).success, true)
    assert.equal(palmpayRequests[0]!.body.licenseNumber, BVN)
    assert.equal(db.bvn_verifications?.status, 'pending')
    assert.equal(db.bvn_verifications?.bvn_hash, hashBvn(BVN))
    assert.equal(JSON.stringify(db).includes(BVN), false)
  })

  it('a BVN PalmPay refuses costs an attempt; after two, PalmPay is not called', async () => {
    palmpayReply = { respCode: 'AC100007', respMsg: 'LicenseNumber verification failed' }
    assert.equal((await create({ userId: USER, bvn: BVN })).error, 'BVN_INVALID')
    assert.equal(db.bvn_verifications?.attempt_count, 1)
    await create({ userId: USER, bvn: BVN })
    assert.equal((await create({ userId: USER, bvn: BVN })).error, 'MAX_ATTEMPTS_EXCEEDED')
    assert.equal(palmpayRequests.length, 2)
    assert.equal(db.virtual_accounts, null)
  })

  it('a PalmPay service error costs no attempt', async () => {
    palmpayReply = { respCode: 'OPEN_GW_000023', respMsg: 'User Balance Not Enough' }
    assert.equal((await create({ userId: USER, bvn: BVN })).success, false)
    assert.equal(db.bvn_verifications?.attempt_count, 0)
  })

  it('a BVN linked to another user\'s account is refused without calling PalmPay', async () => {
    bvnInUse = true
    assert.equal((await create({ userId: USER, bvn: BVN })).error, 'BVN_IN_USE')
    assert.equal(palmpayRequests.length, 0)
  })

  it('two requests at once open one account', async () => {
    const replies = await Promise.all([create({ userId: USER, bvn: BVN }), create({ userId: USER, bvn: BVN })])
    assert.deepEqual(replies.map(r => r.error ?? 'created').sort(), ['BVN_CHECK_IN_PROGRESS', 'created'])
    assert.equal(palmpayRequests.length, 1)
    assert.equal(claimHeld, false, 'released afterwards')
  })

  it('a user who did verify must still use that BVN', async () => {
    db.bvn_verifications = { status: 'verified', bvn_hash: hashBvn(BVN) }
    assert.equal((await create({ userId: USER, bvn: '22999999999' })).error, 'BVN_MISMATCH')
  })
})
