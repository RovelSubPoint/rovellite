export interface CatalogItem {
  vendorSlug: string
  slug: string
  name: string
  kind: 'telco' | 'isp'
}

export type ProductType = 'airtime' | 'data' | 'electricity' | 'solar' | 'paytv' | 'betting' | 'education' | 'transport' | 'giftcard' | 'esim'

export const VALID_PRODUCT_TYPES: readonly ProductType[] = [
  'airtime',
  'data',
  'electricity',
  'solar',
  'paytv',
  'betting',
  'education',
  'transport',
  // Sochitel; the rest come from CoralPay
  'giftcard',
  'esim',
] as const

/**
 * Shape every biller slug and vendor slug must have before it is used in a
 * PostgREST filter string, a cache key or a vendor URL path. Blocks filter
 * injection (`,` `(` `)` `.`) and unbounded keys.
 */
export const SAFE_SLUG_PATTERN = /^[\w-]{1,64}$/

// Extracted to module level — visible, testable, easy to extend
const AIRTIME_KEYWORDS = ['airtime', 'prepaid', 'topup', 'recharge'] as const

// Non-airtime group slugs that pass through directly
const PASSTHROUGH_CATEGORIES = new Set<ProductType>(['electricity', 'solar', 'paytv', 'betting', 'education', 'transport'])

/**
 * CoralPay has no solar biller group: solar providers (okra_solar, oolu_solar,
 * pas_solar, …) are listed inside ELECTRIC_DISCOS. They are split out by
 * keyword on the biller's slug or name, plus the vendor slugs below for
 * providers whose name doesn't say "solar". Solar mini-grid operators (Saba
 * Energy, Sossai, Privida, …) sell meter tokens and stay in electricity.
 */
const SOLAR_KEYWORDS = [
  'solar',
  // Not in CoralPay's sandbox list; expected on production under some spelling of these names
  'huskpower',
  'azuri',
  'buypowergrid',
  'beebeejump',
  'zolaelectric',
  'a1power',
  'wavelength',
] as const

const SEPARATORS = /[^a-z0-9]/g

const SOLAR_VENDOR_SLUGS = new Set([
  'LUMOS',
  'GREEN_LIGHT_PLANET', // Sun King
  'CLOUD_ENERGY',
  'A4T',
])

/**
 * Maps client-facing category names to their canonical DB `ProductType`.
 * Centralises aliasing so vendor names like 'betting_and_lottery' never leak
 * into the public API surface.
 */
const CATEGORY_ALIASES: Record<string, ProductType> = {
  betting_and_lottery: 'betting',
  gift_card: 'giftcard',
  gift_cards: 'giftcard',
  giftcards: 'giftcard',
}

/**
 * Resolves a raw category string (from query params, DB rows, or vendor feeds)
 * to its canonical `ProductType`.  Returns the input lowercased when no alias
 * exists, so callers can pass the result straight to `isValidProductType()`.
 */
export function resolveCategory(raw: string): string {
  const lower = raw.toLowerCase()
  return CATEGORY_ALIASES[lower] ?? lower
}

export const CATALOG: readonly CatalogItem[] = [
  { vendorSlug: 'MTN_NIGERIA', slug: 'MTN', name: 'MTN', kind: 'telco' },
  { vendorSlug: 'AIRTEL_NIGERIA', slug: 'AIRTEL', name: 'Airtel', kind: 'telco' },
  { vendorSlug: 'GLO_NIGERIA', slug: 'GLO', name: 'Glo', kind: 'telco' },
  { vendorSlug: '9MOBILE_NIGERIA', slug: '9MOBILE', name: '9mobile', kind: 'telco' },
  // Not in CoralPay's sandbox list; the slug is our best guess until they confirm it
  { vendorSlug: 'MTN_POSTPAID', slug: 'MTN_POSTPAID', name: 'MTN Postpaid', kind: 'telco' },
  { vendorSlug: 'SMILE', slug: 'SMILE', name: 'Smile', kind: 'isp' },
  { vendorSlug: 'SPECTRANET', slug: 'SPECTRANET', name: 'Spectranet', kind: 'isp' },
  { vendorSlug: 'SWIFT_NETWORKS', slug: 'SWIFT', name: 'Swift', kind: 'isp' },
  { vendorSlug: 'IPNX', slug: 'IPNX', name: 'IPNX', kind: 'isp' },
  { vendorSlug: 'VDT', slug: 'VDT', name: 'VDT', kind: 'isp' },
] as const

/**
 * Validates that a string is a known ProductType at runtime.
 * Replaces the unsafe `as ProductType` cast.
 */
export function isValidProductType(value: string): value is ProductType {
  return VALID_PRODUCT_TYPES.includes(value as ProductType)
}

/** Finds a catalog item by vendor slug (case-insensitive). */
export function getCatalogItemByVendorSlug(vendorSlug: string): CatalogItem | undefined {
  const normalized = vendorSlug.toUpperCase()
  return CATALOG.find(item => item.vendorSlug.toUpperCase() === normalized)
}

/** Finds a catalog item by public slug (case-insensitive). */
export function getCatalogItemByPublicSlug(slug: string): CatalogItem | undefined {
  const normalized = slug.toUpperCase()
  return CATALOG.find(item => item.slug.toUpperCase() === normalized)
}

/** Returns true if the package text contains any airtime keyword. */
function hasAirtimeKeyword(slug: string | null | undefined, name: string | null | undefined): boolean {
  const text = `${slug ?? ''} ${name ?? ''}`.toLowerCase()
  return AIRTIME_KEYWORDS.some(keyword => text.includes(keyword))
}

/**
 * Signs a package is a data bundle even when its name also says
 * "recharge"/"topup" (e.g. "MTN Data Recharge 1GB"): a volume, "data" or "bundle".
 */
const DATA_MARKER = /\d+(?:\.\d+)?\s?[gmt]b\b|\bdata\b|\bbundle\b/i

interface PackageInfo { amount?: number | null, slug?: string | null, name?: string | null }

/**
 * True when a FIXED-price telco package is classified as airtime only because
 * its name has an airtime keyword and no data marker. The sync logs these so a
 * misclassified bundle is visible rather than silently deactivated.
 */
export function isKeywordAirtime(pkg: PackageInfo): boolean {
  if ((pkg.amount ?? 0) === 0)
    return false
  return hasAirtimeKeyword(pkg.slug, pkg.name)
    && !DATA_MARKER.test(`${pkg.slug ?? ''} ${pkg.name ?? ''}`)
}

/** Classifies a telco package as airtime or data based on amount + keywords. */
function classifyTelcoPackage(pkg: PackageInfo): 'airtime' | 'data' {
  const amount = pkg.amount ?? 0
  if (amount === 0)
    return 'airtime'
  return isKeywordAirtime(pkg) ? 'airtime' : 'data'
}

/**
 * Resolves the local category of a non-AIRTIME_AND_DATA biller. Same as the
 * group's category, except solar providers in ELECTRIC_DISCOS, which become
 * 'solar'. Used for `billers.category` and as the group category when
 * classifying the biller's packages, so both stay in step.
 */
export function resolveBillerCategory(
  groupSlug: string,
  groupCategory: string,
  biller: { slug?: string | null, name?: string | null },
): string {
  if (groupSlug !== 'ELECTRIC_DISCOS')
    return groupCategory

  if (SOLAR_VENDOR_SLUGS.has((biller.slug ?? '').toUpperCase()))
    return 'solar'

  // Compared without spaces and underscores: BEE_BEE_JUMP and "BeeBee Jump" are one provider
  const names = [biller.slug, biller.name].map(name => (name ?? '').toLowerCase().replace(SEPARATORS, ''))
  return SOLAR_KEYWORDS.some(keyword => names.some(name => name.includes(keyword))) ? 'solar' : groupCategory
}

/**
 * Classifies a package's product_type given its group context, vendor slug, and package details.
 * Throws for unrecognised non-AIRTIME_AND_DATA categories to prevent silent bad data.
 */
export function classifyProductType(
  groupSlug: string,
  groupCategory: string,
  vendorSlug: string,
  pkg: { amount?: number | null, slug?: string | null, name?: string | null },
): ProductType {
  if (groupSlug !== 'AIRTIME_AND_DATA') {
    if (isValidProductType(groupCategory) && PASSTHROUGH_CATEGORIES.has(groupCategory as ProductType)) {
      return groupCategory as ProductType
    }
    // Fail loudly in dev; in prod you might log + return a safe default instead
    throw new Error(`Unrecognised non-airtime groupCategory: "${groupCategory}"`)
  }

  const catalogItem = getCatalogItemByVendorSlug(vendorSlug)
  return catalogItem?.kind === 'isp' ? 'data' : classifyTelcoPackage(pkg)
}

/**
 * Selects the primary airtime plan from a list.
 * Priority: contains 'airtime' → contains 'prepaid' → first item.
 */
export function selectPrimaryAirtimePlan<T extends { slug?: string | null, name?: string | null }>(
  airtimePlans: T[],
): T | null {
  if (airtimePlans.length === 0)
    return null
  if (airtimePlans.length === 1)
    return airtimePlans[0] ?? null

  const matches = (p: T, keyword: string) =>
    `${p.slug ?? ''} ${p.name ?? ''}`.toLowerCase().includes(keyword)

  return (
    airtimePlans.find(p => matches(p, 'airtime'))
    ?? airtimePlans.find(p => matches(p, 'prepaid'))
    ?? airtimePlans[0]
    ?? null
  )
}
