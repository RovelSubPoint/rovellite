// Reversal policy (server/utils/fulfillment/reversal-policy.ts): the single
// authority on refunds. Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { describe, it } from 'node:test'

const { decideReversal, REVERSIBLE_VENDOR_OUTCOMES } = await import('#server/utils/fulfillment/reversal-policy')

describe('decideReversal (CoralPay doc v1.9.3 p.20, pending clarification of 06)', () => {
  it('no vendor outcome is reversible yet', () => {
    assert.deepEqual(REVERSIBLE_VENDOR_OUTCOMES, [])
  })

  it('never dispatched → allowed (NOT_DISPATCHED)', () => {
    assert.deepEqual(decideReversal({ dispatched: false }), { allowed: true, basis: 'NOT_DISPATCHED' })
  })

  it('SUCCESS → denied, VENDOR_CONFIRMED_DELIVERY', () => {
    assert.equal((decideReversal({ dispatched: true, outcome: 'SUCCESS' }) as any).code, 'VENDOR_CONFIRMED_DELIVERY')
  })

  it('PENDING (09 / 68 / no reply) → denied, REFUND_NOT_SAFE', () => {
    assert.equal((decideReversal({ dispatched: true, outcome: 'PENDING' }) as any).code, 'REFUND_NOT_SAFE')
  })

  it('FAILED (06) and REVIEW_REQUIRED (25 / 96 / unknown / conflicting) → denied, REVERSAL_POLICY_UNCONFIRMED', () => {
    for (const outcome of ['FAILED', 'REVIEW_REQUIRED'] as const) {
      const decision = decideReversal({ dispatched: true, outcome })
      assert.equal(decision.allowed, false, outcome)
      assert.equal((decision as any).code, 'REVERSAL_POLICY_UNCONFIRMED', outcome)
    }
  })

  it('once CoralPay clarifies 06: listing FAILED allows it (VENDOR_FAILED); review, pending and success stay denied', () => {
    const clarified = ['FAILED'] as const
    assert.deepEqual(decideReversal({ dispatched: true, outcome: 'FAILED' }, clarified), { allowed: true, basis: 'VENDOR_FAILED' })
    for (const outcome of ['REVIEW_REQUIRED', 'PENDING', 'SUCCESS'] as const)
      assert.equal(decideReversal({ dispatched: true, outcome }, clarified).allowed, false, outcome)
  })
})
