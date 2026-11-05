import type { BillerInsert, SubscriptionPlanInsert } from '~~/types/supabase'
import type { CoralPayPackage } from '#shared/types/coralpay'
import { z } from 'zod'
import {
  classifyProductType,
  getCatalogItemByVendorSlug,
  isKeywordAirtime,
  SAFE_SLUG_PATTERN,
  selectPrimaryAirtimePlan,
} from '#server/utils/catalog-taxonomy'
import { getBillersByGroupId, getPackagesByBillerSlug } from '#server/utils/coralpay-service'
import { acquireLock, invalidateCacheByPrefix, releaseLock } from '#server/utils/redis-cache'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { generateDeterministicUuid } from '#server/utils/uuid-utils'

type Supabase = ReturnType<typeof createAdminSupabaseClient>

// Zod Validation for Catalog Groups Configuration
const groupConfigSchema = z.object({
  id: z.number().int().positive({ error: 'Group ID must be a positive integer' }),
  slug: z.string().min(1, { error: 'Group slug is required' }),
  category: z.string().min(1, { error: 'Category is required' }),
})

const groupsToSyncConfigSchema = z.array(groupConfigSchema)

// Target Biller Groups to Sync
const GROUPS_TO_SYNC = [
  { id: 1, slug: 'ELECTRIC_DISCOS', category: 'electricity' },
  { id: 2, slug: 'PAY_TV', category: 'paytv' },
  { id: 3, slug: 'AIRTIME_AND_DATA', category: 'airtime_and_data' },
  { id: 7, slug: 'BETTING_AND_LOTTERY', category: 'betting' },
  { id: 5, slug: 'TRANSPORT_AND_TOLL', category: 'transport' },
  { id: 13, slug: 'EDUCATION', category: 'education' },
]

/** Stops the nightly run and a manual admin run from overlapping. */
const SYNC_LOCK_KEY = 'lock:sync-coralpay-catalog'
const SYNC_LOCK_TTL_SECONDS = 15 * 60

/**
 * In-process guard: atomic within one server instance (the common case of the
 * cron and an admin click landing on the same process). The storage lock
 * covers other instances, best-effort.
 */
let syncInProgress = false

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface BillerSyncContext {
  billerId: string
  /** CoralPay's numeric biller id, stored in plan metadata */
  coralpayBillerId: number
  vendorSlug: string
  groupSlug: string
  groupCategory: string
  /** Set for AIRTIME_AND_DATA billers; drives the "one active airtime plan" rule */
  kind?: 'telco' | 'isp'
  /** Name used in logs */
  label: string
}

/**
 * Fetches a biller's packages, upserts them as plans in one batch, then
 * deactivates plans CoralPay no longer lists.
 *
 * Deactivation only runs when the fetch succeeded, returned at least one
 * package, and every plan was written — so a vendor outage or partial write
 * can never wipe a biller's catalog. Returns the number of plans written.
 */
async function syncBillerPlans(
  supabase: Supabase,
  ctx: BillerSyncContext,
  errors: string[],
): Promise<number> {
  const record = (msg: string) => {
    console.error(`[sync-coralpay] ${msg}`)
    errors.push(msg)
  }

  let packages: CoralPayPackage[]
  try {
    packages = await getPackagesByBillerSlug(ctx.vendorSlug)
  }
  catch (error) {
    record(`Error fetching packages for biller "${ctx.label}": ${errorMessage(error)}`)
    return 0
  }

  if (!packages || packages.length === 0) {
    console.warn(`[sync-coralpay] No packages found for biller "${ctx.label}"; leaving existing plans untouched`)
    return 0
  }

  const lowerVendorSlug = ctx.vendorSlug.toLowerCase()
  // Keyed by plan id: two packages whose slugs differ only in case map to one
  // id, and a batch upsert fails if it touches the same row twice. Last wins,
  // matching the previous one-at-a-time behaviour.
  const payloads = new Map<string, SubscriptionPlanInsert>()
  const airtimePlans: { id: string, slug: string, name: string }[] = []
  let complete = true

  for (const pkg of packages) {
    const packageSlug = pkg.slug.toLowerCase()
    const amount = pkg.amount ?? 0

    let productType: string
    try {
      productType = classifyProductType(ctx.groupSlug, ctx.groupCategory, ctx.vendorSlug, pkg)
    }
    catch (error) {
      record(`Cannot classify package "${packageSlug}" of "${ctx.label}": ${errorMessage(error)}`)
      complete = false
      continue
    }

    if (ctx.kind === 'telco' && isKeywordAirtime(pkg)) {
      console.warn(`[sync-coralpay] Fixed-price package "${packageSlug}" (${amount}) of "${ctx.label}" classified as airtime by keyword; check it is not a data bundle`)
    }

    // Plan ID is strictly derived from the vendor slug namespace — never change this
    const planId = generateDeterministicUuid(`coralpay:package:${lowerVendorSlug}:${packageSlug}`)

    payloads.set(planId, {
      id: planId,
      name: pkg.name,
      slug: packageSlug,
      price: amount,
      product_type: productType,
      service_provider: 'CORALPAY',
      biller_id: ctx.billerId,
      is_active: true,
      metadata: {
        coralpay: {
          packageId: pkg.id,
          packageSlug,
          billerSlug: ctx.vendorSlug,
          billerId: ctx.coralpayBillerId,
          isVariableAmount: amount === 0,
        },
      },
      updated_at: new Date().toISOString(),
    })

    if (productType === 'airtime') {
      airtimePlans.push({ id: planId, slug: packageSlug, name: pkg.name })
    }
  }

  if (payloads.size === 0) {
    return 0
  }

  const { error: upsertError } = await supabase
    .from('subscription_plans')
    .upsert([...payloads.values()], { onConflict: 'id' })

  if (upsertError) {
    record(`Failed to upsert ${payloads.size} plans for biller "${ctx.label}": ${upsertError.message}`)
    return 0
  }

  // Deactivate plans CoralPay no longer lists (only after a complete, successful write)
  if (complete) {
    const keptIds = [...payloads.keys()]
    const { data: delisted, error: delistError } = await supabase
      .from('subscription_plans')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq('biller_id', ctx.billerId)
      .eq('is_active', true)
      .not('id', 'in', `(${keptIds.join(',')})`)
      .select('id')

    if (delistError) {
      record(`Failed to deactivate delisted plans for "${ctx.label}": ${delistError.message}`)
    }
    else if (delisted && delisted.length > 0) {
      console.warn(`[sync-coralpay] Deactivated ${delisted.length} delisted plan(s) for "${ctx.label}": ${delisted.map(p => p.id).join(', ')}`)
    }
  }
  else {
    console.warn(`[sync-coralpay] Skipped delisting for "${ctx.label}" because some packages could not be written`)
  }

  // Apply "one active airtime plan" rule for telcos
  if (ctx.kind === 'telco' && airtimePlans.length > 1) {
    const primary = selectPrimaryAirtimePlan(airtimePlans)
    const inactiveIds = airtimePlans.filter(p => p.id !== primary?.id).map(p => p.id)

    if (primary && inactiveIds.length > 0) {
      console.warn(`[sync-coralpay] Deactivating extra airtime plans for ${ctx.label}: ${inactiveIds.join(', ')}`)
      const { error: extraError } = await supabase
        .from('subscription_plans')
        .update({ is_active: false })
        .in('id', inactiveIds)

      if (extraError) {
        record(`Failed to deactivate extra airtime plans for "${ctx.label}": ${extraError.message}`)
      }
    }
  }

  return payloads.size
}

/**
 * Background Task: Syncs CoralPay billers + packages into local `billers`
 * and `subscription_plans` tables.
 *
 * - Idempotent (safe to run repeatedly); skips if another run holds the lock
 * - Reads fresh vendor data (clears the CoralPay catalog cache first)
 * - Preserves existing deterministic UUIDs
 * - Classifies airtime vs data according to catalog taxonomy whitelist
 * - Deactivates (never deletes) plans CoralPay has delisted
 */
export default defineTask({
  meta: {
    name: 'sync-coralpay-catalog',
    description: 'Pull billers and packages from CoralPay into the database',
  },
  async run() {
    // Set synchronously, before any await, so a second call in the same tick sees it
    if (syncInProgress) {
      console.warn('[sync-coralpay] Catalog sync already running in this process. Skipping.')
      return { result: 'skipped', reason: 'already running' }
    }
    syncInProgress = true

    try {
      if (!(await acquireLock(SYNC_LOCK_KEY, SYNC_LOCK_TTL_SECONDS))) {
        console.warn('[sync-coralpay] Another catalog sync is already running. Skipping.')
        return { result: 'skipped', reason: 'already running' }
      }

      try {
        return await runSync()
      }
      finally {
        await releaseLock(SYNC_LOCK_KEY)
      }
    }
    finally {
      syncInProgress = false
    }
  },
})

async function runSync() {
  const supabase = createAdminSupabaseClient()
  const startTime = Date.now()

  console.warn('[sync-coralpay] Starting catalog sync...')

  // Read fresh vendor data — cached biller groups (6h) and packages (1h)
  // would otherwise write stale prices into the catalog.
  await invalidateCacheByPrefix('coralpay:biller-group')
  await invalidateCacheByPrefix('coralpay:packages')

  // Validate configuration
  const groups = groupsToSyncConfigSchema.parse(GROUPS_TO_SYNC)

  let totalBillers = 0
  let totalPackages = 0
  const errors: string[] = []
  const record = (msg: string) => {
    console.error(`[sync-coralpay] ${msg}`)
    errors.push(msg)
  }

  for (const group of groups) {
    console.warn(`[sync-coralpay] Fetching billers for group ${group.slug} (id: ${group.id})...`)

    let billers: Awaited<ReturnType<typeof getBillersByGroupId>>
    try {
      billers = await getBillersByGroupId(group.id)
    }
    catch (error) {
      record(`Error fetching biller group "${group.slug}": ${errorMessage(error)}`)
      continue
    }

    if (!billers || billers.length === 0) {
      console.warn(`[sync-coralpay] No billers found for group ${group.slug}`)
      continue
    }

    for (const biller of billers) {
      const rawVendorSlug = biller.slug
      const lowerVendorSlug = rawVendorSlug.toLowerCase()

      // Vendor values are interpolated into PostgREST filters below — reject anything unexpected
      if (!SAFE_SLUG_PATTERN.test(rawVendorSlug) || !Number.isInteger(biller.id)) {
        record(`Skipping biller with unexpected slug/id: ${JSON.stringify({ slug: rawVendorSlug, id: biller.id })}`)
        continue
      }

      if (group.slug === 'AIRTIME_AND_DATA') {
        const catalogItem = getCatalogItemByVendorSlug(rawVendorSlug)

        // If not on sell list, deactivate existing row if present
        if (!catalogItem) {
          const { data: existingBiller, error: lookupError } = await supabase
            .from('billers')
            .select('id')
            .or(`coralpay_biller_id.eq.${biller.id},vendor_slug.eq.${rawVendorSlug},slug.eq.${lowerVendorSlug}`)
            .maybeSingle()

          if (lookupError) {
            record(`Lookup failed for non-sell-list biller "${rawVendorSlug}" (more than one match?): ${lookupError.message}`)
            continue
          }

          if (existingBiller) {
            console.warn(`[sync-coralpay] Deactivating non-sell-list biller "${rawVendorSlug}" (${existingBiller.id})`)
            const { error: billerOffError } = await supabase.from('billers').update({ is_active: false }).eq('id', existingBiller.id)
            const { error: plansOffError } = await supabase.from('subscription_plans').update({ is_active: false }).eq('biller_id', existingBiller.id)
            if (billerOffError || plansOffError) {
              record(`Failed to deactivate biller "${rawVendorSlug}": ${(billerOffError ?? plansOffError)?.message}`)
            }
          }
          continue
        }

        // Resolve existing biller row to maintain identity stability.
        // On a lookup error (e.g. two rows match) skip the biller — never mint
        // a new id, or orders and carts would point at a duplicate.
        const { data: existingBiller, error: lookupError } = await supabase
          .from('billers')
          .select('id')
          .or(`coralpay_biller_id.eq.${biller.id},vendor_slug.eq.${rawVendorSlug},slug.eq.${lowerVendorSlug},slug.eq.${catalogItem.slug}`)
          .maybeSingle()

        if (lookupError) {
          record(`Lookup failed for biller "${rawVendorSlug}" (more than one match?); skipped to protect identity: ${lookupError.message}`)
          continue
        }

        const billerId = existingBiller?.id || generateDeterministicUuid(`coralpay:biller:${lowerVendorSlug}`)

        const billerPayload: BillerInsert = {
          id: billerId,
          coralpay_biller_id: biller.id,
          name: catalogItem.name,
          slug: catalogItem.slug,
          vendor_slug: rawVendorSlug,
          group_slug: group.slug,
          category: catalogItem.kind, // 'telco' | 'isp'
          skip_validation: biller.skipValidation ?? false,
          is_restricted: biller.isRestricted ?? false,
          handle_with_product_code: biller.handleWithProductCode ?? false,
          is_active: true,
          updated_at: new Date().toISOString(),
        }

        const { error: billerError } = await supabase
          .from('billers')
          .upsert(billerPayload, { onConflict: 'id' })

        if (billerError) {
          record(`Failed to upsert biller "${rawVendorSlug}": ${billerError.message}`)
          continue
        }

        totalBillers++
        totalPackages += await syncBillerPlans(supabase, {
          billerId,
          coralpayBillerId: biller.id,
          vendorSlug: rawVendorSlug,
          groupSlug: group.slug,
          groupCategory: group.category,
          kind: catalogItem.kind,
          label: catalogItem.slug,
        }, errors)
      }
      else {
        // Electricity, Pay TV, Betting, Transport, Education
        const billerId = generateDeterministicUuid(`coralpay:biller:${lowerVendorSlug}`)

        const billerPayload: BillerInsert = {
          id: billerId,
          coralpay_biller_id: biller.id,
          name: biller.name,
          slug: lowerVendorSlug,
          vendor_slug: rawVendorSlug,
          group_slug: group.slug,
          category: group.category,
          skip_validation: biller.skipValidation ?? false,
          is_restricted: biller.isRestricted ?? false,
          handle_with_product_code: biller.handleWithProductCode ?? false,
          is_active: true,
          updated_at: new Date().toISOString(),
        }

        const { error: billerError } = await supabase
          .from('billers')
          .upsert(billerPayload, { onConflict: 'slug' })

        if (billerError) {
          record(`Failed to upsert biller "${lowerVendorSlug}": ${billerError.message}`)
          continue
        }

        totalBillers++
        totalPackages += await syncBillerPlans(supabase, {
          billerId,
          coralpayBillerId: biller.id,
          vendorSlug: rawVendorSlug,
          groupSlug: group.slug,
          groupCategory: group.category,
          label: lowerVendorSlug,
        }, errors)
      }
    }
  }

  // Invalidate Redis cache for billers and subscription-plans
  await invalidateCacheByPrefix('billers')
  await invalidateCacheByPrefix('subscription-plans')

  const durationMs = Date.now() - startTime
  console.warn(
    `[sync-coralpay] Catalog sync completed in ${durationMs}ms. `
    + `Synced ${totalBillers} billers and ${totalPackages} packages.`,
  )

  return {
    result: errors.length === 0 ? 'success' : 'partial_success',
    billersSynced: totalBillers,
    packagesSynced: totalPackages,
    durationMs,
    errors: errors.length > 0 ? errors : undefined,
  }
}
