import type { BillerInsert, SubscriptionPlanInsert } from '~~/types/supabase'
import type { NairaPricing, SochitelBiller, SochitelItem } from '#server/utils/sochitel/catalog'
import { describeError } from '#server/utils/error-handler'
import { invalidateCatalogCache } from '#server/utils/redis-cache'
import { nairaPrice, parseOperator } from '#server/utils/sochitel/catalog'
import { getOperators, getSochitelBalance } from '#server/utils/sochitel/client'
import { nairaPricing, refreshUsdNgnRate } from '#server/utils/sochitel/exchange-rate'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { runExclusive } from '#server/utils/task-lock'
import { generateDeterministicUuid } from '#server/utils/uuid-utils'

type Supabase = ReturnType<typeof createAdminSupabaseClient>

const SYNC_LOCK_KEY = 'lock:sync-sochitel-catalog'
const SYNC_LOCK_TTL_SECONDS = 10 * 60
const WRITE_BATCH = 500
/** Ids go in the URL of an update, so fewer at a time */
const DELIST_BATCH = 100
const KEY_SEPARATORS = /[:.]/g

function toBiller(operator: SochitelBiller): BillerInsert {
  return {
    id: generateDeterministicUuid(`sochitel:operator:${operator.id}`),
    name: operator.name.slice(0, 150),
    slug: `${operator.type}_${operator.id}`,
    vendor_slug: `SOCHITEL_${operator.id}`,
    group_slug: 'SOCHITEL',
    category: operator.type,
    skip_validation: true,
    is_active: true,
    updated_at: new Date().toISOString(),
  }
}

/** The face value is part of the id: if Sochitel changes it, that is a new plan, not a cheaper one on an old order. */
function toPlan({ type, name, costUsd, plan }: SochitelItem, pricing: NairaPricing): SubscriptionPlanInsert {
  const key = `${plan.operatorId}:${plan.productId}:${plan.faceValue}`
  return {
    id: generateDeterministicUuid(`sochitel:product:${key}`),
    name,
    slug: `${type}_${key.replace(KEY_SEPARATORS, '_')}`,
    price: nairaPrice(costUsd, pricing),
    product_type: type,
    service_provider: 'SOCHITEL',
    biller_id: generateDeterministicUuid(`sochitel:operator:${plan.operatorId}`),
    is_active: true,
    metadata: { sochitel: { ...plan } },
    updated_at: new Date().toISOString(),
  }
}

function batches<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))
}

/** Switches off active Sochitel plans that are not in `listed`; returns how many. Problems are added to `errors`. */
async function delistMissing(supabase: Supabase, listed: ReadonlyMap<string, unknown>, errors: string[]): Promise<number> {
  const active: string[] = []
  for (let from = 0; ; from += WRITE_BATCH) {
    const { data, error } = await supabase
      .from('subscription_plans')
      .select('id')
      .eq('service_provider', 'SOCHITEL')
      .eq('is_active', true)
      .order('id')
      .range(from, from + WRITE_BATCH - 1)
    if (error) {
      errors.push(`Failed to read current Sochitel plans: ${error.message}`)
      return 0
    }
    active.push(...data.map(plan => plan.id))
    if (data.length < WRITE_BATCH)
      break
  }

  let delisted = 0
  for (const ids of batches(active.filter(id => !listed.has(id)), DELIST_BATCH)) {
    const { error } = await supabase.from('subscription_plans').update({ is_active: false, updated_at: new Date().toISOString() }).in('id', ids)
    if (error)
      errors.push(`Failed to switch off ${ids.length} Sochitel plans: ${error.message}`)
    else
      delisted += ids.length
  }
  return delisted
}

/**
 * Pulls Sochitel's gift cards and eSIMs into `billers` and `subscription_plans`, priced in
 * naira at the day's dollar rate. Skipped while no margin is set. Plans Sochitel no longer
 * lists are switched off, but only after a complete, non-empty write.
 */
export async function syncSochitelCatalog() {
  if (String(useRuntimeConfig().sochitelMarginPercent ?? '').trim() === '')
    return { result: 'skipped', reason: 'SOCHITEL_MARGIN_PERCENT is not set' }

  const supabase = createAdminSupabaseClient()
  let rateProblem: string | undefined
  try {
    await refreshUsdNgnRate(supabase)
  }
  catch (error) {
    // The last good rate stays in use for a few days
    rateProblem = describeError(error)
    console.error(JSON.stringify({ level: 'error', event: 'sochitel.rate_not_updated', message: rateProblem }))
  }
  const pricing = await nairaPricing(supabase)
  if (!pricing)
    throw new Error(`No usable dollar rate or margin; gift cards and eSIMs are not on sale. ${rateProblem ?? ''}`.trim())

  const { currency } = await getSochitelBalance()
  if (currency !== 'USD')
    throw new Error(`The Sochitel account is in ${currency}, but prices are worked out from USD`)

  const raw = await getOperators()
  if (!Array.isArray(raw))
    throw new Error('Sochitel sent an unreadable operator list')
  const parsed = raw.map(parseOperator)
  const unreadable = parsed.filter(operator => operator === null).length
  const operators = parsed.filter(operator => operator !== null).filter(operator => operator.items.length > 0)
  // Keyed by id: a batch write fails if it touches the same row twice
  const plans = new Map(operators.flatMap(operator => operator.items).map((item) => {
    const plan = toPlan(item, pricing)
    return [plan.id!, plan] as const
  }))
  if (plans.size === 0)
    throw new Error('Sochitel listed nothing we sell; existing ones were left as they are')

  const errors: string[] = []
  for (const batch of batches(operators.map(toBiller), WRITE_BATCH)) {
    const { error } = await supabase.from('billers').upsert(batch, { onConflict: 'id' })
    if (error)
      throw new Error(`Failed to save Sochitel providers: ${error.message}`)
  }
  for (const batch of batches([...plans.values()], WRITE_BATCH)) {
    const { error } = await supabase.from('subscription_plans').upsert(batch, { onConflict: 'id' })
    if (error)
      errors.push(`Failed to save ${batch.length} Sochitel plans: ${error.message}`)
  }

  // Only after a complete write, so a partial list never switches good plans off
  const delisted = errors.length === 0 && unreadable === 0 ? await delistMissing(supabase, plans, errors) : 0

  await invalidateCatalogCache()

  // After the switch-off above: an old rate is no reason to keep products Sochitel dropped
  if (rateProblem)
    errors.push(`Dollar rate not updated: ${rateProblem}`)
  const summary = { usdNgnRate: pricing.usdNgnRate, providers: operators.length, plans: plans.size, delisted, unreadable }
  for (const error of errors)
    console.error(`[sync-sochitel] ${error}`)
  console.warn(JSON.stringify({ event: 'sync_sochitel_catalog', ...summary, errors: errors.length }))
  return { result: errors.length === 0 ? 'success' : 'partial_success', ...summary, errors: errors.length > 0 ? errors : undefined }
}

export default defineTask({
  meta: {
    name: 'sync-sochitel-catalog',
    description: 'Pull gift cards and eSIMs from Sochitel into the database, priced in naira',
  },
  async run() {
    return runExclusive(SYNC_LOCK_KEY, SYNC_LOCK_TTL_SECONDS, syncSochitelCatalog)
  },
})
