import type { ProductType } from '#server/utils/catalog-taxonomy'
import type { ClientBiller } from '#shared/types/client-biller'
import { createError, defineEventHandler, getQuery } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { resolveBillerLogo } from '#server/utils/biller-logos'
import { isValidProductType, resolveCategory } from '#server/utils/catalog-taxonomy'
import { handleUtilityError } from '#server/utils/error-handler'
import { isUnpricedTicket, safePrice } from '#server/utils/plan-helpers'
import { CACHE_TTL, cacheKeys, getOrSet } from '#server/utils/redis-cache'

import { createAdminSupabaseClient } from '#server/utils/supabase'

// Public route: always serves the active sell list. There is deliberately no
// `is_active` parameter, so inactive billers are never listable.
const billersQuerySchema = z.object({
  category: z.string().trim().max(64).optional(),
})

export type { ClientBiller }

const TELCO_SORT_ORDER: Record<string, number> = {
  'MTN': 1,
  'AIRTEL': 2,
  'GLO': 3,
  '9MOBILE': 4,
}

/**
 * Lists active billers. `categoryLower` is the canonical category from
 * `resolveCategory`, already checked against VALID_PRODUCT_TYPES;
 * undefined lists every active biller.
 */
async function fetchBillers(
  adminSupabase: ReturnType<typeof createAdminSupabaseClient>,
  categoryLower: ProductType | undefined,
): Promise<ClientBiller[]> {
  if (!categoryLower) {
    const { data: billers, error } = await adminSupabase
      .from('billers')
      .select('id, name, slug, category, skip_validation')
      .eq('is_active', true)
      .neq('group_slug', 'SOCHITEL') // one row per country; see /api/gift-cards and /api/esims
      .order('name', { ascending: true })

    if (error) {
      console.error('[billers] DB Error fetching billers:', error.message)
      throw createError({ statusCode: 500, message: 'Failed to retrieve billers catalog' })
    }

    return (billers ?? []).map(b => ({
      id: b.id,
      name: b.name,
      slug: b.slug,
      category: b.category,
      skipValidation: b.skip_validation ?? false,
      image: resolveBillerLogo(b.slug, b.category),
    }))
  }

  if (categoryLower === 'airtime' || categoryLower === 'data') {
    // Active billers that have at least one active plan with product_type matching requested category
    const { data: planRows, error: planError } = await adminSupabase
      .from('subscription_plans')
      .select('biller_id')
      .eq('is_active', true)
      .eq('product_type', categoryLower)

    if (planError) {
      console.error('[billers] DB Error fetching plans for category:', planError.message)
      throw createError({ statusCode: 500, message: 'Failed to retrieve billers catalog' })
    }

    const billerIds = Array.from(new Set(planRows?.map(p => p.biller_id).filter((id): id is string => Boolean(id))))

    if (billerIds.length === 0) {
      return []
    }

    const { data: billers, error: billerError } = await adminSupabase
      .from('billers')
      .select('id, name, slug, skip_validation')
      .eq('is_active', true)
      .in('id', billerIds)

    if (billerError) {
      console.error('[billers] DB Error fetching billers:', billerError.message)
      throw createError({ statusCode: 500, message: 'Failed to retrieve billers catalog' })
    }

    const sortedBillers = (billers ?? []).sort((a, b) => {
      const orderA = TELCO_SORT_ORDER[a.slug.toUpperCase()] ?? 99
      const orderB = TELCO_SORT_ORDER[b.slug.toUpperCase()] ?? 99
      if (orderA !== orderB) {
        return orderA - orderB
      }
      return a.name.localeCompare(b.name)
    })

    return sortedBillers.map(b => ({
      id: b.id,
      name: b.name,
      slug: b.slug,
      category: categoryLower,
      skipValidation: b.skip_validation ?? false,
      image: resolveBillerLogo(b.slug, categoryLower),
    }))
  }

  // Categories like electricity, solar, paytv, betting. Only providers with something
  // to buy: no active plan, or only tickets without a fare, would open an empty page.
  const { data: billers, error } = await adminSupabase
    .from('billers')
    .select('id, name, slug, category, skip_validation, subscription_plans!inner(price)')
    .eq('is_active', true)
    .eq('subscription_plans.is_active', true)
    .eq('category', categoryLower)
    .order('name', { ascending: true })

  if (error) {
    console.error('[billers] DB Error fetching billers:', error.message)
    throw createError({ statusCode: 500, message: 'Failed to retrieve billers catalog' })
  }

  const sellable = (billers ?? []).filter(b => b.subscription_plans.some(plan =>
    !isUnpricedTicket({ category: b.category, price: safePrice(plan.price), skipValidation: b.skip_validation }),
  ))

  return sellable.map(b => ({
    id: b.id,
    name: b.name,
    slug: b.slug,
    category: b.category,
    skipValidation: b.skip_validation ?? false,
    image: resolveBillerLogo(b.slug, b.category),
  }))
}

export default defineEventHandler(async (event) => {
  try {
    const rawQuery = getQuery(event)
    const query = billersQuerySchema.parse(rawQuery)

    let category: ProductType | undefined
    if (query.category) {
      const resolved = resolveCategory(query.category)
      // Unknown category: empty list, and never cached, so arbitrary values
      // can't create unbounded cache keys
      if (!isValidProductType(resolved)) {
        return apiResponse.success([], 'Billers retrieved successfully')
      }
      category = resolved
    }

    const billers = await getOrSet<ClientBiller[]>(
      cacheKeys.billers(`cat=${category ?? 'all'}:active=true`),
      async () => {
        const adminSupabase = createAdminSupabaseClient()
        return await fetchBillers(adminSupabase, category)
      },
      CACHE_TTL.BILLERS,
    )

    return apiResponse.success(billers, 'Billers retrieved successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to fetch billers')
  }
})
