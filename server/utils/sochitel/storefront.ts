import type { createAdminSupabaseClient } from '#server/utils/supabase'
// What the gift card and eSIM pages show, read from the synced plans.
import type { GiftCardBrand, SochitelPlan, SochitelProductType } from './catalog'
import { safePrice } from '#server/utils/plan-helpers'
import { CACHE_TTL, cacheKeys, getOrSet } from '#server/utils/redis-cache'
import { GIFT_CARD_BRANDS, sochitelPlanSchema } from './catalog'
import { nairaPricing } from './exchange-rate'

type Supabase = ReturnType<typeof createAdminSupabaseClient>

const PAGE_SIZE = 1000 // Supabase returns at most this many rows

interface Region { code: string | null, name: string }
export interface GiftCardOption { planId: string, name: string, faceValue: number, currency: string, price: number }
export interface GiftCardBrandDetails extends GiftCardBrand { regions: (Region & { cards: GiftCardOption[] })[] }
export interface GiftCardBrandSummary extends GiftCardBrand { regions: Region[], fromPrice: number }
export interface EsimOption { planId: string, name: string, dataGb: number | null, days: number | null, price: number }
export interface EsimRegion extends Region { plans: EsimOption[] }

interface Item { planId: string, name: string, price: number, plan: SochitelPlan }

async function loadItems(supabase: Supabase, productType: SochitelProductType): Promise<Item[]> {
  // Checkout would refuse all of them
  if (!await nairaPricing(supabase))
    return []
  const items: Item[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('subscription_plans')
      .select('id, name, price, metadata')
      .eq('service_provider', 'SOCHITEL')
      .eq('product_type', productType)
      .eq('is_active', true)
      .order('id')
      .range(from, from + PAGE_SIZE - 1)
    if (error)
      throw new Error(`Failed to load ${productType} plans: ${error.message}`)
    for (const row of data) {
      const { data: plan } = sochitelPlanSchema.safeParse((row.metadata as { sochitel?: unknown } | null)?.sochitel)
      const price = safePrice(row.price)
      if (plan && price > 0)
        items.push({ planId: row.id, name: row.name, price, plan })
    }
    if (data.length < PAGE_SIZE)
      return items.sort((a, b) => a.price - b.price)
  }
}

/** Groups by region, in name order; the items keep their price order. */
function byRegion(items: Item[]): (Region & { items: Item[] })[] {
  const regions = new Map<string, Region & { items: Item[] }>()
  for (const item of items) {
    const { region, country } = item.plan
    const group = regions.get(region) ?? { code: country, name: region, items: [] }
    group.items.push(item)
    regions.set(region, group)
  }
  return [...regions.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function withCards(brand: GiftCardBrand, items: Item[]): GiftCardBrandDetails {
  const regions = byRegion(items.filter(item => item.plan.brand === brand.slug))
  return {
    ...brand,
    regions: regions.map(region => ({
      code: region.code,
      name: region.name,
      cards: region.items.map(({ planId, name, price, plan }) => ({ planId, name, faceValue: plan.faceValue, currency: plan.currency, price })),
    })),
  }
}

/** Every brand on sale, with its cards per country. The key's prefix is cleared by the sync and by a price change. */
export function getGiftCardBrands(supabase: Supabase): Promise<GiftCardBrandDetails[]> {
  return getOrSet(cacheKeys.subscriptionPlans('gift-cards'), async () => {
    const items = await loadItems(supabase, 'giftcard')
    // By slug: one brand can have two Sochitel ids (Apple and iTunes)
    const brands = new Map(Object.values(GIFT_CARD_BRANDS).map(brand => [brand.slug, brand]))
    return Array.from(brands.values(), brand => withCards(brand, items)).filter(brand => brand.regions.length > 0)
  }, CACHE_TTL.SUBSCRIPTION_PLANS)
}

export function summarizeBrand({ regions, ...brand }: GiftCardBrandDetails): GiftCardBrandSummary {
  return {
    ...brand,
    regions: regions.map(({ code, name }) => ({ code, name })),
    fromPrice: Math.min(...regions.flatMap(region => region.cards.map(card => card.price))),
  }
}

export function getEsimRegions(supabase: Supabase): Promise<EsimRegion[]> {
  return getOrSet(cacheKeys.subscriptionPlans('esims'), async () =>
    byRegion(await loadItems(supabase, 'esim')).map(({ code, name, items }) => ({
      code,
      name,
      plans: items.map(({ planId, name: planName, price, plan }) => ({ planId, name: planName, dataGb: plan.dataGb, days: plan.days, price })),
    })), CACHE_TTL.SUBSCRIPTION_PLANS)
}
