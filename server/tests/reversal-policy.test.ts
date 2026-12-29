// Reversal policy (server/utils/fulfillment/reversal-policy.ts): the single
// authority on refunds. Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { describe, it } from 'node:test'

const { decideReversal, REVERSIBLE_VENDOR_OUTCOMES } = await import('#server/utils/fulfillment/reversal-policy')

describe('decideReversal (CoralPay support, Dec 2026: 06 is failed and refundable)', () => {
  it('FAILED is the only vendor outcome that may be refunded', () => {
    assert.deepEqual(REVERSIBLE_VENDOR_OUTCOMES, ['FAILED'])
  })

  it('never dispatched → allowed (NOT_DISPATCHED)', () => {
    assert.deepEqual(decideReversal({ dispatched: false }), { allowed: true, basis: 'NOT_DISPATCHED' })
  })

  it('SUCCESS → denied, VENDOR_CONFIRMED_DELIVERY', () => {
    assert.equal((decideReversal({ dispatched: true, outcome: 'SUCCESS' }) as any).code, 'VENDOR_CONFIRMED_DELIVERY')
  })

  it('PENDING (09 / 68 / 96 / 05 / no reply) → denied, REFUND_NOT_SAFE', () => {
    assert.equal((decideReversal({ dispatched: true, outcome: 'PENDING' }) as any).code, 'REFUND_NOT_SAFE')
  })

  it('FAILED (06) → allowed, VENDOR_FAILED', () => {
    assert.deepEqual(decideReversal({ dispatched: true, outcome: 'FAILED' }), { allowed: true, basis: 'VENDOR_FAILED' })
  })

  it('REVIEW_REQUIRED (25 / unknown / conflicting) → denied, REVERSAL_POLICY_UNCONFIRMED', () => {
    assert.equal((decideReversal({ dispatched: true, outcome: 'REVIEW_REQUIRED' }) as any).code, 'REVERSAL_POLICY_UNCONFIRMED')
  })
})
