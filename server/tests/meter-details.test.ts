// A completed electricity order returns everything the customer needs to load the meter.
// Run: pnpm test
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- vitest is not a dependency; `pnpm test` runs node:test
import { it } from 'node:test'

const { readMeterDetails } = await import('#server/utils/coralpay/meter-details')
const { default: getOrder } = await import('#server/api/orders/[id].get')

// As CoralPay's sandbox answered an IKEDC prepaid vend
const REPLY = {
  walletBalance: 9725550,
  customer: { customerName: 'Private Person' },
  tokenData: {
    stdToken: { amount: '1023.26', units: '16.3', unitsType: 'Kwh', value: '53268833131286689562' },
    resetToken: '53268833131286689563',
    configureToken: '53268833131286689561',
    kct1: '53268833131286689563',
    kct2: '53268833131286689561',
  },
}
const DETAILS = { units: '16.3', unitsType: 'Kwh', kct1: '53268833131286689563', kct2: '53268833131286689561' }
const ORDER_ID = '4a947718-403e-4cee-8a34-ad1b7b78848f'

async function fetchOrder(order: Record<string, unknown>) {
  const query: Record<string, any> = {
    select: () => query,
    eq: () => query,
    single: async () => ({ data: { id: ORDER_ID, user_id: 'user-1', amount: 1000, subscription_plans: null, ...order }, error: null }),
  }
  ;(globalThis as Record<string, any>).__testSupabase = { from: () => query }
  return await getOrder({ context: { user: { uid: 'user-1' }, params: { id: ORDER_ID } } } as any) as any
}

it('returns the main token, units and both key change tokens', async () => {
  const { data } = await fetchOrder({ status: 'COMPLETED', fulfillment_token: '53268833131286689562', vendor_response: REPLY })
  assert.equal(data.fulfillmentToken, '53268833131286689562')
  assert.deepEqual(data.meterDetails, DETAILS)
})

it('never exposes the rest of the CoralPay reply', async () => {
  const body = JSON.stringify(await fetchOrder({ status: 'COMPLETED', vendor_response: REPLY }))
  for (const secret of ['walletBalance', '9725550', 'Private Person', 'vendor_response'])
    assert.ok(!body.includes(secret), secret)
})

it('returns null while the order is not completed', async () => {
  assert.equal((await fetchOrder({ status: 'PENDING_FULFILLMENT', vendor_response: REPLY })).data.meterDetails, null)
})

it('falls back to the older token names, and leaves out what is missing', () => {
  assert.deepEqual(readMeterDetails({ tokenData: { resetToken: '1', configureToken: '2' } }), { units: null, unitsType: null, kct1: '1', kct2: '2' })
  assert.deepEqual(readMeterDetails({ tokenData: { stdToken: { units: 12.5 }, kct1: '', kct2: null } }), { units: '12.5', unitsType: null, kct1: null, kct2: null })
})

it('is null for airtime, data and unexpected replies', () => {
  for (const reply of [null, 'x', [], {}, { tokenData: null }, { tokenData: 'x' }, { tokenData: {} }, { tokenData: { stdToken: null } }])
    assert.equal(readMeterDetails(reply as any), null)
})
