import type { SubscriptionPlanResponse, SubscriptionPlanRow } from '#server/utils/plan-helpers'
import { createError, defineEventHandler, getQuery } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { loadCashbackRules } from '#server/utils/cashback-rules'
import { SAFE_SLUG_PATTERN, VALID_PRODUCT_TYPES } from '#server/utils/catalog-taxonomy'
import { handleUtilityError } from '#server/utils/error-handler'
import { extractBillerInfo, isUnpricedTicket, safePrice, transformPlan } from '#server/utils/plan-helpers'
import { CACHE_TTL, cacheKeys, getOrSet } from '#server/utils/redis-cache'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const subscriptionPlansQuerySchema = z.object({
  // Public slug (e.g. MTN) or biller UUID. The pattern blocks PostgREST filter
  // injection in the `.or()` below and keeps cache keys bounded.
  biller: z
    .string({ error: 'biller query parameter is required' })
    .trim()
    .min(1, { error: 'biller query parameter is required' })
    .regex(SAFE_SLUG_PATTERN, { error: 'biller must be a biller slug or id' }),
  // Single source of truth — must stay in step with the product_type CHECK constraint
  productType: z.enum(VALID_PRODUCT_TYPES).optional(),
  service_provider: z.enum(['CORALPAY', 'SOCHITEL']).optional(),
})

type PlansQuery = z.infer<typeof subscriptionPlansQuerySchema>

async function fetchPlans(
  adminSupabase: ReturnType<typeof createAdminSupabaseClient>,
  query: PlansQuery,
): Promise<SubscriptionPlanRow[]> {
  const isUuid = z.uuid().safeParse(query.biller).success

  // Resolve Biller
  let billerQuery = adminSupabase
    .from('billers')
    .select('id, group_slug, category, slug, vendor_slug')

  if (isUuid) {
    billerQuery = billerQuery.eq('id', query.biller)
  }
  else {
    const bLower = query.biller.toLowerCase()
    const bUpper = query.biller.toUpperCase()
    billerQuery = billerQuery.or(`slug.eq.${bLower},slug.eq.${bUpper},vendor_slug.eq.${bUpper}`)
  }

  const { data: biller } = await billerQuery.maybeSingle()

  // Validate productType requirement for AIRTIME_AND_DATA group billers
  if (biller && biller.group_slug === 'AIRTIME_AND_DATA' && !query.productType) {
    throw createError({
      statusCode: 400,
      message: 'productType is required',
    })
  }

  // Fetch Plans
  const selectClause = 'id, name, slug, price, product_type, service_provider, is_active, metadata, biller_id, billers(slug, category, group_slug, skip_validation)'

  let queryBuilder = adminSupabase
    .from('subscription_plans')
    .select(selectClause)
    .eq('is_active', true)

  if (biller) {
    queryBuilder = queryBuilder.eq('biller_id', biller.id)
  }
  else if (isUuid) {
    queryBuilder = queryBuilder.eq('biller_id', query.biller)
  }
  else {
    // Unknown biller slug -> return empty list
    return []
  }

  if (query.productType) {
    queryBuilder = queryBuilder.eq('product_type', query.productType.toLowerCase())
  }

  if (query.service_provider) {
    queryBuilder = queryBuilder.eq('service_provider', query.service_provider)
  }

  const { data: plans, error: fetchError } = await queryBuilder.order('name', { ascending: true })

  if (fetchError) {
    console.error('[subscription-plans] DB Error fetching plans:', fetchError.message)
    throw createError({ statusCode: 500, message: 'Failed to retrieve subscription plans' })
  }

  return (plans ?? []) as SubscriptionPlanRow[]
}

export default defineEventHandler(async (event) => {
  try {
    const rawQuery = getQuery(event)
    const query = subscriptionPlansQuerySchema.parse(rawQuery)

    const cacheKey = cacheKeys.subscriptionPlans(
      `biller=${query.biller.toLowerCase()}:pt=${query.productType || 'none'}:sp=${query.service_provider || 'all'}`,
    )

    const plans = await getOrSet<SubscriptionPlanResponse[]>(
      cacheKey,
      async () => {
        const adminSupabase = createAdminSupabaseClient()
        const rows = await fetchPlans(adminSupabase, query)
        const sellable = rows.filter(row => !isUnpricedTicket({
          category: row.product_type,
          price: safePrice(row.price),
          skipValidation: extractBillerInfo(row.billers)?.skip_validation,
        }))
        const billerSlug = extractBillerInfo(rows[0]?.billers ?? null)?.slug
        const rules = billerSlug ? await loadCashbackRules(adminSupabase, billerSlug) : []
        return sellable.map(row => transformPlan(row, rules))
      },
      CACHE_TTL.SUBSCRIPTION_PLANS,
    )

    return apiResponse.success(plans, 'Subscription plans retrieved successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to fetch subscription plans')
  }
})
