// BVN verification: which EaseID replies cost the user one of their two attempts.
// Run: pnpm test
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { beforeEach, describe, it } from 'node:test'

const g = globalThis as Record<string, any>
g.createError = (await import('h3')).createError
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
g.useRuntimeConfig = () => ({
  palmpayAppId: 'test-app-id',
  palmpayPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  easeidBaseUrl: 'https://easeid.test',
})

let reply: Record<string, any>
g.fetch = async () => new Response(JSON.stringify(reply), { status: 200 })

let saved: Record<string, any> | null
const supabase = {
  // Mirrors claim_bvn_check for a single user
  rpc: async () => ({ data: { result: (saved?.attempt_count ?? 0) >= 2 && saved?.status !== 'verified' ? 'MAX_ATTEMPTS' : 'OK', status: saved?.status ?? 'pending', attempts: saved?.attempt_count ?? 0 }, error: null }),
  from: (table: string) => {
    const query = {
      select: () => query,
      eq: () => query,
      update: () => ({ eq: async () => ({ error: null }) }),
      single: async () => ({ data: table === 'users' ? { full_name: 'Ada Obi' } : saved, error: null }),
      upsert: async (row: Record<string, any>) => {
        saved = row
        return { error: null }
      },
    }
    return query
  },
}

const { verifyBvn } = await import('#server/utils/bvn/verify')
async function verify(easeidReply: Record<string, any>) {
  reply = easeidReply
  return await verifyBvn(supabase as any, { userId: 'user-1', bvn: '22123456789' }) as Record<string, any>
}

beforeEach(() => {
  saved = null
  console.warn = () => {}
  console.error = () => {}
})

describe('verifyBvn', () => {
  it('gateway errors are a service error and cost no attempt', async () => {
    for (const [respCode, respMsg] of [
      ['OPEN_GW_000022', 'invalid url router'],
      ['OPEN_GW_000013', 'invalid app auth token'],
      ['OPEN_GW_000001', 'APP_NOT_EXIST'],
      ['OPEN_GW_000023', 'User Balance Not Enough'],
    ] as const) {
      const result = await verify({ data: false, respCode, respMsg })
      assert.equal(result.error, 'SERVICE_UNAVAILABLE', respMsg)
      assert.equal(result.message.includes(respMsg), false, 'internal reason must not reach the customer')
      assert.equal(saved?.status, 'service_error', respMsg)
      assert.equal(saved?.attempt_count, 0, respMsg)
    }
  })

  it('a BVN rejected by the service still costs an attempt', async () => {
    const result = await verify({ respCode: '99120020', respMsg: 'Invalid BVN' })
    assert.equal(result.error, 'BVN_INVALID')
    assert.equal(saved?.attempt_count, 1)
  })

  it('after two failed attempts EaseID is not asked again; a verified user is not asked either', async () => {
    saved = { status: 'bvn_invalid', attempt_count: 2 }
    assert.equal((await verify({ respCode: '00000000', data: { nameMatchRlt: 'Exactly Match' } })).error, 'MAX_ATTEMPTS_EXCEEDED')
    saved = { status: 'verified', attempt_count: 2 }
    assert.equal((await verify({ respCode: '99120020', respMsg: 'Invalid BVN' })).success, true)
    assert.equal(saved?.status, 'verified')
  })

  it('a name mismatch costs an attempt; a match verifies', async () => {
    assert.equal((await verify({ respCode: '00000000', data: { nameMatchRlt: 'No Match' } })).error, 'VERIFICATION_FAILED')
    assert.equal(saved?.attempt_count, 1)
    assert.equal((await verify({ respCode: '00000000', data: { nameMatchRlt: 'Exactly Match' } })).success, true)
    assert.equal(saved?.status, 'verified')
  })
})
