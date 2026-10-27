import { createError, defineEventHandler, getQuery } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { resolveBillerLogo } from '#server/utils/biller-logos'
import { resolveCategory } from '#server/utils/catalog-taxonomy'
import { handleUtilityError } from '#server/utils/error-handler'
import { CACHE_TTL, cacheKeys, getOrSet } from '#server/utils/redis-cache'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const billersQuerySchema = z.object({
  category: z.string().trim().optional(),
  is_active: z.preprocess(
    val => val === 'true' || val === true ? true : val === 'false' || val === false ? false : undefined,
    z.boolean().optional(),
  ),
})

type BillersQuery = z.infer<typeof billersQuerySchema>

export interface ClientBiller {
  id: string
  name: string
  slug: string
  category: string
  skipValidation: boolean
  image: string
}

const TELCO_SORT_ORDER: Record<string, number> = {
  'MTN': 1,
  'AIRTEL': 2,
  'GLO': 3,
  '9MOBILE': 4,
}

async function fetchBillers(
  adminSupabase: ReturnType<typeof createAdminSupabaseClient>,
  query: BillersQuery,
): Promise<ClientBiller[]> {
  const activeFilter = query.is_active ?? true

  if (!query.category) {
    const { data: billers, error } = await adminSupabase
      .from('billers')
      .select('id, name, slug, category, skip_validation')
      .eq('is_active', activeFilter)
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

  const categoryLower = resolveCategory(query.category)

  if (categoryLower === 'airtime' || categoryLower === 'data') {
    // Active billers that have at least one active plan with product_type matching requested category
    const { data: planRows, error: planError } = await adminSupabase
      .from('subscription_plans')
      .select('biller_id')
      .eq('is_active', activeFilter)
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
      .eq('is_active', activeFilter)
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

  // Categories like electricity, paytv, betting
  const { data: billers, error } = await adminSupabase
    .from('billers')
    .select('id, name, slug, category, skip_validation')
    .eq('is_active', activeFilter)
    .ilike('category', categoryLower)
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

export default defineEventHandler(async (event) => {
  try {
    const rawQuery = getQuery(event)
    const query = billersQuerySchema.parse(rawQuery)

    const cacheKey = cacheKeys.billers(
      `cat=${query.category || 'all'}:active=${query.is_active ?? true}`,
    )

    const billers = await getOrSet<ClientBiller[]>(
      cacheKey,
      async () => {
        const adminSupabase = createAdminSupabaseClient()
        return await fetchBillers(adminSupabase, query)
      },
      CACHE_TTL.BILLERS,
    )

    return apiResponse.success(billers, 'Billers retrieved successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to fetch billers')
  }
})
