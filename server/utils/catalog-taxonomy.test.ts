import assert from 'node:assert/strict'
import {
  classifyProductType,
  getCatalogItemByPublicSlug,
  getCatalogItemByVendorSlug,
  resolveCategory,
  selectPrimaryAirtimePlan,
} from './catalog-taxonomy.ts'

// Whitelist lookup tests 
assert.equal(getCatalogItemByVendorSlug('MTN_NIGERIA')?.slug, 'MTN')
assert.equal(getCatalogItemByVendorSlug('mtn_nigeria')?.slug, 'MTN')
assert.equal(getCatalogItemByVendorSlug('SMILE')?.slug, 'SMILE')
assert.equal(getCatalogItemByVendorSlug('SWIFT_NETWORKS')?.slug, 'SWIFT')
assert.equal(getCatalogItemByVendorSlug('UNKNOWN_VENDOR'), undefined)

assert.equal(getCatalogItemByPublicSlug('MTN')?.vendorSlug, 'MTN_NIGERIA')
assert.equal(getCatalogItemByPublicSlug('9mobile')?.vendorSlug, '9MOBILE_NIGERIA')

// Non AIRTIME_AND_DATA classification
assert.equal(
  classifyProductType('ELECTRIC_DISCOS', 'electricity', 'IKEDC', { amount: 1000, slug: 'ikedc', name: 'IKEDC' }),
  'electricity',
)
assert.equal(
  classifyProductType('PAY_TV', 'paytv', 'DSTV', { amount: 5000, slug: 'dstv-padi', name: 'DStv Padi' }),
  'paytv',
)
assert.equal(
  classifyProductType('BETTING_AND_LOTTERY', 'betting', 'BET9JA', { amount: 0, slug: 'bet9ja', name: 'Bet9ja' }),
  'betting',
)

// resolveCategory alias tests
assert.equal(resolveCategory('betting'), 'betting')
assert.equal(resolveCategory('BETTING'), 'betting')
assert.equal(resolveCategory('betting_and_lottery'), 'betting')
assert.equal(resolveCategory('BETTING_AND_LOTTERY'), 'betting')
assert.equal(resolveCategory('electricity'), 'electricity')
assert.equal(resolveCategory('paytv'), 'paytv')

// ISP classification (Smile, Spectranet, Swift, IPNX, VDT)
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'SMILE', { amount: 0, slug: 'smile-airtime', name: 'Smile Airtime' }),
  'data', // ISPs are ALWAYS data
)
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'SPECTRANET', { amount: 5000, slug: 'spectranet-10gb', name: '10GB Data' }),
  'data',
)

// Telco classification
// Amount 0 or null -> airtime
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'MTN_NIGERIA', { amount: 0, slug: 'mtn-vtup', name: 'MTN Airtime' }),
  'airtime',
)
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'AIRTEL_NIGERIA', { amount: null, slug: 'airtel-airtime', name: 'Airtel Airtime' }),
  'airtime',
)
// Airtime keywords -> airtime
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'GLO_NIGERIA', { amount: 100, slug: 'glo-topup', name: 'Glo Recharge' }),
  'airtime',
)
// Fixed price data -> data
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'MTN_NIGERIA', { amount: 1000, slug: 'mtn-1gb-data', name: 'MTN 1GB Data 30 Days' }),
  'data',
)

// Select primary airtime plan
const plan1 = { slug: 'mtn-data', name: 'Data bundle' }
const plan2 = { slug: 'mtn-prepaid', name: 'Prepaid Topup' }
const plan3 = { slug: 'mtn-airtime-vtu', name: 'Airtime VTU' }

assert.equal(selectPrimaryAirtimePlan([plan1, plan2, plan3]), plan3)
assert.equal(selectPrimaryAirtimePlan([plan1, plan2]), plan2)
assert.equal(selectPrimaryAirtimePlan([plan1]), plan1)
assert.equal(selectPrimaryAirtimePlan([]), null)
