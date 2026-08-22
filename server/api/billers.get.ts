import type { BillerRow } from '#shared/types/coralpay'
import { createError, defineEventHandler, getQuery } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { CACHE_TTL, cacheKeys, getOrSet } from '#server/utils/redis-cache'
import { createAdminSupabaseClient } from '#server/utils/supabase'

// Query Schema for /api/billers
const billersQuerySchema = z.object({
  category: z.string().trim().optional(),
  is_active: z.preprocess(
    val => val === 'true' || val === true ? true : val === 'false' || val === false ? false : undefined,
    z.boolean().optional(),
  ),
})

type BillersQuery = z.infer<typeof billersQuerySchema>

/**
 * Fetches billers from the DB-first `billers` table.
 */
async function fetchBillers(
  adminSupabase: ReturnType<typeof createAdminSupabaseClient>,
  query: BillersQuery,
): Promise<BillerRow[]> {
  let queryBuilder = adminSupabase
    .from('billers')
    .select('id, name, slug, group_slug, category, skip_validation, handle_with_product_code, is_restricted, is_active, coralpay_biller_id, created_at, updated_at')

  const activeFilter = query.is_active ?? true
  queryBuilder = queryBuilder.eq('is_active', activeFilter)

  if (query.category) {
    const categoryLower = query.category.toLowerCase()
    queryBuilder = queryBuilder.ilike('category', categoryLower)
  }

  const { data: billers, error: fetchError } = await queryBuilder.order('name', { ascending: true })

  if (fetchError) {
    console.error('[billers] DB Error fetching billers:', fetchError.message)
    throw createError({ statusCode: 500, message: 'Failed to retrieve billers catalog' })
  }

  return (billers ?? []) as BillerRow[]
}

export default defineEventHandler(async (event) => {
  try {
    const rawQuery = getQuery(event)
    const query = billersQuerySchema.parse(rawQuery)

    const cacheKey = cacheKeys.billers(
      `cat=${query.category || 'all'}:active=${query.is_active ?? true}`,
    )

    const billers = await getOrSet<BillerRow[]>(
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
