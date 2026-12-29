import assert from 'node:assert/strict'
import {
  classifyProductType,
  getCatalogItemByPublicSlug,
  getCatalogItemByVendorSlug,
  isKeywordAirtime,
  resolveBillerCategory,
  resolveCategory,
  SAFE_SLUG_PATTERN,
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

// Solar providers are listed inside ELECTRIC_DISCOS and split out by keyword
assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug: 'OKRA_SOLAR', name: 'Okra Solar' }), 'solar')
assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug: 'oolu_solar', name: 'Oolu' }), 'solar')
assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug: 'PAS', name: 'PAS Solar' }), 'solar')
assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug: 'IKEDC', name: 'Ikeja Electric' }), 'electricity')
// Solar providers whose name lacks the keyword come from the vendor slug list (any case)
for (const slug of ['LUMOS', 'green_light_planet', 'CLOUD_ENERGY', 'a4t'])
  assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug, name: slug }), 'solar', slug)
// Expected on production only: matched on slug or name, however it is spelled
for (const slug of ['HUSK_POWER', 'AZURI', 'ASOLAR', 'BUYPOWER_GRID', 'BEE_BEE_JUMP', 'BeeBeeJump', '9SOLAR', 'ZOLA_ELECTRIC', 'A1_POWER', 'WAVELENGTH'])
  assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug, name: '' }), 'solar', slug)
assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug: 'BBJ', name: 'Bee Bee Jump' }), 'solar')
for (const slug of ['BUYFIRE', 'ACCESS_POWER', 'EKEDC', 'STAR_METER'])
  assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug, name: slug }), 'electricity', slug)
assert.equal(getCatalogItemByVendorSlug('mtn_postpaid')?.kind, 'telco')
// Solar mini-grid operators sell meter tokens and stay in electricity
for (const slug of ['SABA_ENERGY', 'SOSSAI', 'PRIVIDA', 'PRIVDA_STEAMACO', 'SMARTER_GRID'])
  assert.equal(resolveBillerCategory('ELECTRIC_DISCOS', 'electricity', { slug, name: slug }), 'electricity', slug)
// Only ELECTRIC_DISCOS is split; other groups keep their category
assert.equal(resolveBillerCategory('PAY_TV', 'paytv', { slug: 'SOLAR_TV', name: 'Solar TV' }), 'paytv')
assert.equal(
  classifyProductType('ELECTRIC_DISCOS', 'solar', 'OKRA_SOLAR', { amount: 0, slug: 'okra_solar_payment', name: 'Okra Solar Payment' }),
  'solar',
)

// resolveCategory alias tests
assert.equal(resolveCategory('betting'), 'betting')
assert.equal(resolveCategory('BETTING'), 'betting')
assert.equal(resolveCategory('betting_and_lottery'), 'betting')
assert.equal(resolveCategory('BETTING_AND_LOTTERY'), 'betting')
assert.equal(resolveCategory('electricity'), 'electricity')
assert.equal(resolveCategory('paytv'), 'paytv')
assert.equal(resolveCategory('SOLAR'), 'solar')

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
// Airtime keyword + data marker on a fixed price -> data (must not be deactivated as an "extra" airtime plan)
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'MTN_NIGERIA', { amount: 1000, slug: 'mtn-data-recharge-1gb', name: 'MTN Data Recharge 1GB' }),
  'data',
)
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'AIRTEL_NIGERIA', { amount: 500, slug: 'airtel-topup-bundle', name: 'Airtel Topup Bundle' }),
  'data',
)
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'GLO_NIGERIA', { amount: 2000, slug: 'glo-recharge-2.5gb', name: 'Glo Recharge 2.5 GB' }),
  'data',
)
// Variable amount always airtime, even with a data marker
assert.equal(
  classifyProductType('AIRTIME_AND_DATA', 'airtime_and_data', 'MTN_NIGERIA', { amount: 0, slug: 'mtn-data-topup', name: 'MTN Data Topup' }),
  'airtime',
)

// isKeywordAirtime flags fixed-price keyword airtime only
assert.equal(isKeywordAirtime({ amount: 100, slug: 'glo-topup', name: 'Glo Recharge' }), true)
assert.equal(isKeywordAirtime({ amount: 1000, slug: 'mtn-data-recharge-1gb', name: 'MTN Data Recharge 1GB' }), false)
assert.equal(isKeywordAirtime({ amount: 0, slug: 'mtn-vtup', name: 'MTN Airtime' }), false)
assert.equal(isKeywordAirtime({ amount: 1000, slug: 'mtn-1gb', name: 'MTN 1GB' }), false)

// SAFE_SLUG_PATTERN
for (const ok of ['MTN', 'mtn_nigeria', '9MOBILE_NIGERIA', 'ikeja-electric', 'a'.repeat(64)])
  assert.ok(SAFE_SLUG_PATTERN.test(ok), `should accept ${ok}`)
for (const bad of ['', 'MTN,slug.neq.x', 'a(b)', 'a.b', 'has space', 'a'.repeat(65)])
  assert.ok(!SAFE_SLUG_PATTERN.test(bad), `should reject ${bad}`)

// Select primary airtime plan
const plan1 = { slug: 'mtn-data', name: 'Data bundle' }
const plan2 = { slug: 'mtn-prepaid', name: 'Prepaid Topup' }
const plan3 = { slug: 'mtn-airtime-vtu', name: 'Airtime VTU' }

assert.equal(selectPrimaryAirtimePlan([plan1, plan2, plan3]), plan3)
assert.equal(selectPrimaryAirtimePlan([plan1, plan2]), plan2)
assert.equal(selectPrimaryAirtimePlan([plan1]), plan1)
assert.equal(selectPrimaryAirtimePlan([]), null)
