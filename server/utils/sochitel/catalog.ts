// Turns Sochitel's operator list into gift cards and eSIM plans with a fixed
// naira price. The catalogue sync and the check before payment share this file,
// so both always work out the same price.
import { z } from 'zod'
import { getOperator, SochitelApiError } from './client'

export type GiftCardSection = 'movies-tv' | 'music' | 'tools' | 'gaming'
export interface GiftCardBrand { slug: string, name: string, section: GiftCardSection }

/**
 * The brands we sell, by Sochitel's brand id (the same id in every country). Their
 * own categories split one brand over several, so the sections are ours. To sell
 * another brand, add it here and run the sync.
 */
export const GIFT_CARD_BRANDS: Readonly<Record<string, GiftCardBrand>> = {
  915: { slug: 'netflix', name: 'Netflix', section: 'movies-tv' },
  754: { slug: 'hulu', name: 'Hulu', section: 'movies-tv' },
  1039: { slug: 'showtime', name: 'Showtime', section: 'movies-tv' },
  1067: { slug: 'spotify', name: 'Spotify', section: 'music' },
  1353: { slug: 'deezer', name: 'Deezer', section: 'music' },
  701: { slug: 'google-play', name: 'Google Play', section: 'tools' },
  418: { slug: 'apple', name: 'Apple', section: 'tools' },
  300: { slug: 'apple', name: 'Apple', section: 'tools' }, // iTunes
  328: { slug: 'playstation', name: 'PlayStation', section: 'gaming' },
  1189: { slug: 'xbox', name: 'Xbox', section: 'gaming' },
  320: { slug: 'nintendo', name: 'Nintendo', section: 'gaming' },
  1213: { slug: 'steam', name: 'Steam', section: 'gaming' },
  1012: { slug: 'roblox', name: 'Roblox', section: 'gaming' },
  616: { slug: 'ea-play', name: 'EA Play', section: 'gaming' },
  1413: { slug: 'riot', name: 'Riot Games', section: 'gaming' },
  981: { slug: 'pubg', name: 'PUBG', section: 'gaming' },
  1255: { slug: 'free-fire', name: 'Free Fire', section: 'gaming' },
  881: { slug: 'mobile-legends', name: 'Mobile Legends', section: 'gaming' },
  1466: { slug: 'candy-crush', name: 'Candy Crush', section: 'gaming' },
}

/** 12.x retail gift cards, 13.x eVouchers */
const GIFT_CARD_CATEGORY = /^1[23](?:\.|$)/
const ESIM_CATEGORY = /^14(?:\.|$)/
const ESIM_SUFFIX = /\s*e-?sim$/i
/** Filed under one country (Global under US, Europe under IT), but valid in many */
const MULTI_COUNTRY_ESIM = /^(?:global|europe)$/i
const ESIM_REGION_NAMES: Record<string, string> = { UK: 'United Kingdom', USA: 'United States', UAE: 'United Arab Emirates' }
const DATA_GB = /(\d+(?:\.\d+)?)\s*GB/i
const DAYS = /(\d+)\s*days?/i
const SPACES = /\s+/g

const idSchema = z.coerce.string().regex(/^\d+$/)
const nameSchema = z.string().transform(name => name.replace(SPACES, ' ').trim()).pipe(z.string().min(1))
const moneySchema = z.object({ operator: z.coerce.number().positive(), user: z.coerce.number().positive() })
const productSchema = z.object({
  id: idSchema,
  name: nameSchema,
  type: z.coerce.string(),
  category: z.coerce.string(),
  amount: z.object({ type: z.enum(['fixed', 'range']), min: moneySchema, max: moneySchema }),
  // `false` (or an empty list) when there are none
  extraParameters: z.union([z.literal(false), z.array(z.unknown()), z.record(z.string(), z.object({ mandatory: z.boolean().optional() }))]).optional(),
})
const operatorSchema = z.object({
  id: idSchema,
  name: nameSchema,
  brandId: z.coerce.string().nullish(),
  country: z.string().nullish(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  products: z.array(z.unknown()),
})

type SochitelProduct = z.infer<typeof productSchema>
type SochitelOperator = z.infer<typeof operatorSchema>

/** Stored as subscription_plans.metadata.sochitel. */
export const sochitelPlanSchema = z.object({
  operatorId: idSchema,
  productId: idSchema,
  /** What we ask Sochitel for, in `currency`: a card's printed value, or an eSIM's price */
  faceValue: z.number().positive(),
  currency: z.string(),
  /** ISO code; null for an eSIM that covers several countries */
  country: z.string().nullable(),
  /** The country's name, or "Europe" / "Global" */
  region: z.string(),
  /** Gift cards only: a slug from GIFT_CARD_BRANDS */
  brand: z.string().nullable(),
  /** eSIMs only */
  dataGb: z.number().nullable(),
  days: z.number().nullable(),
})
export type SochitelPlan = z.infer<typeof sochitelPlanSchema>

export type SochitelProductType = 'giftcard' | 'esim'
export interface SochitelItem { type: SochitelProductType, name: string, costUsd: number, plan: SochitelPlan }
export interface SochitelBiller { id: string, name: string, type: SochitelProductType, items: SochitelItem[] }

export interface NairaPricing { usdNgnRate: number, marginPercent: number }

/** Cost × rate × (1 + margin), rounded up to a whole naira. */
export function nairaPrice(costUsd: number, { usdNgnRate, marginPercent }: NairaPricing): number {
  // toFixed first: 1000.0000000001 must not become 1001
  return Math.ceil(Number((costUsd * usdNgnRate * (1 + marginPercent / 100)).toFixed(4)))
}

const MAX_FACE_VALUES = 8

/**
 * The values offered for a card that takes any amount between min and max:
 * round numbers (1, 2, 2.5, 5 × 10ⁿ), so every card we list has one fixed price.
 */
export function faceValues({ type, min, max }: SochitelProduct['amount']): number[] {
  if (type === 'fixed')
    return min.operator === max.operator ? [min.operator] : []
  const values: number[] = []
  for (let power = 10 ** Math.floor(Math.log10(min.operator)); power <= max.operator; power *= 10) {
    for (const step of [1, 2, 2.5, 5]) {
      const value = Number((step * power).toFixed(2))
      if (value >= min.operator && value <= max.operator && (Number.isInteger(value) || value < 1))
        values.push(value)
    }
  }
  return values.length > 0 ? values.slice(0, MAX_FACE_VALUES) : [min.operator]
}

/** What one card costs us. For a range, the dearer end's rate, so an uneven range never sells below cost. */
function cardCostUsd({ min, max }: SochitelProduct['amount'], faceValue: number): number {
  return faceValue * Math.max(min.user / min.operator, max.user / max.operator)
}

/** Gives a code and asks for nothing but a phone number. */
function isSellable({ type, extraParameters: extras }: SochitelProduct): boolean {
  if (type !== '2')
    return false
  if (!extras)
    return true
  return Array.isArray(extras) ? extras.length === 0 : Object.values(extras).every(extra => extra.mandatory === false)
}

function countryName(code: string | null): string {
  try {
    return (code && new Intl.DisplayNames(['en'], { type: 'region' }).of(code)) || 'Global'
  }
  catch {
    return code!
  }
}

function giftCards(operator: SochitelOperator, brand: GiftCardBrand, products: SochitelProduct[]): SochitelItem[] {
  const country = operator.country || null
  const items = new Map<string, SochitelItem>()
  // Fixed cards first: a card that takes any amount only fills in values not already listed
  const sorted = products.filter(({ category }) => GIFT_CARD_CATEGORY.test(category))
    .sort((a, b) => a.amount.type.localeCompare(b.amount.type))
  for (const product of sorted) {
    const isRange = product.amount.type === 'range'
    for (const faceValue of faceValues(product.amount)) {
      const label = isRange ? `${operator.currency} ${faceValue}` : product.name
      if (isRange && [...items.values()].some(item => item.plan.faceValue === faceValue))
        continue
      items.set(`${product.id}:${faceValue}`, {
        type: 'giftcard',
        name: `${operator.name}: ${label}`,
        costUsd: cardCostUsd(product.amount, faceValue),
        plan: { operatorId: operator.id, productId: product.id, faceValue, currency: operator.currency, country, region: countryName(country), brand: brand.slug, dataGb: null, days: null },
      })
    }
  }
  return [...items.values()]
}

function esims(operator: SochitelOperator, products: SochitelProduct[]): SochitelItem[] {
  const area = operator.name.replace(ESIM_SUFFIX, '')
  const region = ESIM_REGION_NAMES[area] ?? area
  return products
    .filter(({ category, amount }) => ESIM_CATEGORY.test(category) && faceValues(amount).length === 1)
    .map((product) => {
      const dataGb = Number(product.name.match(DATA_GB)?.[1]) || null
      const days = Number(product.name.match(DAYS)?.[1]) || null
      const faceValue = product.amount.min.operator
      return {
        type: 'esim',
        name: `${region} eSIM: ${dataGb && days ? `${dataGb}GB, ${days} days` : product.name}`,
        costUsd: cardCostUsd(product.amount, faceValue),
        plan: { operatorId: operator.id, productId: product.id, faceValue, currency: operator.currency, country: MULTI_COUNTRY_ESIM.test(area) ? null : operator.country || null, region, brand: null, dataGb, days },
      }
    })
}

/** What we sell from one operator (often nothing); null when it isn't readable. Unreadable products are left out. */
export function parseOperator(raw: unknown): SochitelBiller | null {
  const parsed = operatorSchema.safeParse(raw)
  if (!parsed.success)
    return null
  const operator = parsed.data
  const products = operator.products.flatMap((product) => {
    const { data } = productSchema.safeParse(product)
    return data && isSellable(data) ? [data] : []
  })
  const brand = GIFT_CARD_BRANDS[operator.brandId ?? '']
  return brand
    ? { id: operator.id, name: operator.name, type: 'giftcard', items: giftCards(operator, brand, products) }
    : { id: operator.id, name: operator.name, type: 'esim', items: esims(operator, products) }
}

/** The item's current cost from Sochitel, or null when they no longer sell it. */
export async function getLiveCostUsd(plan: SochitelPlan): Promise<number | null> {
  let raw: unknown
  try {
    raw = await getOperator(plan.operatorId)
  }
  catch (error) {
    // 101 invalid operator, 18 not found
    if (error instanceof SochitelApiError && (error.code === 101 || error.code === 18))
      return null
    throw error
  }
  // The docs show a list even for one operator; accept a bare object too
  const operator = (Array.isArray(raw) ? raw : [raw]).map(parseOperator).find(found => found?.id === plan.operatorId)
  if (!operator)
    throw new Error(`Sochitel sent an unreadable operator ${plan.operatorId}`)
  return operator.items.find(item => item.plan.productId === plan.productId && item.plan.faceValue === plan.faceValue && item.plan.currency === plan.currency)?.costUsd ?? null
}
