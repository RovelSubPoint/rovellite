import type { BillerInsert, SubscriptionPlanInsert } from '~~/types/supabase'
import { z } from 'zod'
import {
  classifyProductType,
  getCatalogItemByVendorSlug,
  selectPrimaryAirtimePlan,
} from '#server/utils/catalog-taxonomy'
import { getBillersByGroupId, getPackagesByBillerSlug } from '#server/utils/coralpay-service'
import { invalidateCacheByPrefix } from '#server/utils/redis-cache'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { generateDeterministicUuid } from '#server/utils/uuid-utils'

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

/**
 * Background Task: Syncs CoralPay billers + packages into local `billers`
 * and `subscription_plans` tables.
 *
 * - Idempotent (safe to run repeatedly)
 * - Preserves existing deterministic UUIDs
 * - Classifies airtime vs data according to catalog taxonomy whitelist
 */
export default defineTask({
  meta: {
    name: 'sync-coralpay-catalog',
    description: 'Pull billers and packages from CoralPay into the database',
  },
  async run() {
    const supabase = createAdminSupabaseClient()
    const startTime = Date.now()

    console.warn('[sync-coralpay] Starting catalog sync...')

    // Validate configuration
    const groups = groupsToSyncConfigSchema.parse(GROUPS_TO_SYNC)

    let totalBillers = 0
    let totalPackages = 0
    const errors: string[] = []

    for (const group of groups) {
      console.warn(`[sync-coralpay] Fetching billers for group ${group.slug} (id: ${group.id})...`)

      try {
        const billers = await getBillersByGroupId(group.id)

        if (!billers || billers.length === 0) {
          console.warn(`[sync-coralpay] No billers found for group ${group.slug}`)
          continue
        }

        for (const biller of billers) {
          const rawVendorSlug = biller.slug
          const lowerVendorSlug = rawVendorSlug.toLowerCase()

          if (group.slug === 'AIRTIME_AND_DATA') {
            const catalogItem = getCatalogItemByVendorSlug(rawVendorSlug)

            // If not on sell list, deactivate existing row if present
            if (!catalogItem) {
              const { data: existingBiller } = await supabase
                .from('billers')
                .select('id')
                .or(`coralpay_biller_id.eq.${biller.id},vendor_slug.eq.${rawVendorSlug},slug.eq.${lowerVendorSlug}`)
                .maybeSingle()

              if (existingBiller) {
                console.warn(`[sync-coralpay] Deactivating non-sell-list biller "${rawVendorSlug}" (${existingBiller.id})`)
                await supabase.from('billers').update({ is_active: false }).eq('id', existingBiller.id)
                await supabase.from('subscription_plans').update({ is_active: false }).eq('biller_id', existingBiller.id)
              }
              continue
            }

            // Resolve existing biller row to maintain identity stability
            const { data: existingBiller } = await supabase
              .from('billers')
              .select('id')
              .or(`coralpay_biller_id.eq.${biller.id},vendor_slug.eq.${rawVendorSlug},slug.eq.${lowerVendorSlug},slug.eq.${catalogItem.slug}`)
              .maybeSingle()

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
              const errMsg = `Failed to upsert biller "${rawVendorSlug}": ${billerError.message}`
              console.error(`[sync-coralpay] ${errMsg}`)
              errors.push(errMsg)
              continue
            }

            totalBillers++

            // Packages for AIRTIME_AND_DATA biller
            try {
              const packages = await getPackagesByBillerSlug(rawVendorSlug)

              if (!packages || packages.length === 0) {
                console.warn(`[sync-coralpay] No packages found for biller "${rawVendorSlug}"`)
                continue
              }

              const activeAirtimePlans: { id: string, slug: string, name: string }[] = []

              for (const pkg of packages) {
                const packageSlug = pkg.slug.toLowerCase()
                const amount = pkg.amount ?? 0
                const isVariableAmount = amount === 0
                const productType = classifyProductType(group.slug, group.category, rawVendorSlug, pkg)

                // Plan ID is strictly derived from the vendor slug namespace
                const planId = generateDeterministicUuid(
                  `coralpay:package:${lowerVendorSlug}:${packageSlug}`,
                )

                const planPayload: SubscriptionPlanInsert = {
                  id: planId,
                  name: pkg.name,
                  slug: packageSlug,
                  price: amount,
                  product_type: productType,
                  service_provider: 'CORALPAY',
                  biller_id: billerId,
                  is_active: true,
                  metadata: {
                    coralpay: {
                      packageId: pkg.id,
                      packageSlug,
                      billerSlug: rawVendorSlug,
                      billerId: biller.id,
                      isVariableAmount,
                    },
                  },
                  updated_at: new Date().toISOString(),
                }

                const { error: planError } = await supabase
                  .from('subscription_plans')
                  .upsert(planPayload, { onConflict: 'id' })

                if (planError) {
                  const errMsg = `Failed to upsert plan "${packageSlug}": ${planError.message}`
                  console.error(`[sync-coralpay] ${errMsg}`)
                  errors.push(errMsg)
                  continue
                }

                if (productType === 'airtime') {
                  activeAirtimePlans.push({ id: planId, slug: packageSlug, name: pkg.name })
                }

                totalPackages++
              }

              // Apply "one active airtime plan" rule for telcos
              if (catalogItem.kind === 'telco' && activeAirtimePlans.length > 1) {
                const primary = selectPrimaryAirtimePlan(activeAirtimePlans)
                if (primary) {
                  const inactiveIds = activeAirtimePlans
                    .filter(p => p.id !== primary.id)
                    .map(p => p.id)

                  if (inactiveIds.length > 0) {
                    console.warn(`[sync-coralpay] Deactivating extra airtime plans for ${catalogItem.slug}: ${inactiveIds.join(', ')}`)
                    await supabase
                      .from('subscription_plans')
                      .update({ is_active: false })
                      .in('id', inactiveIds)
                  }
                }
              }
            }
            catch (pkgFetchErr: any) {
              const errMsg = `Error fetching packages for biller "${rawVendorSlug}": ${pkgFetchErr.message}`
              console.error(`[sync-coralpay] ${errMsg}`)
              errors.push(errMsg)
            }
          }
          else {
            // Electricity, Pay TV, Betting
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
              const errMsg = `Failed to upsert biller "${lowerVendorSlug}": ${billerError.message}`
              console.error(`[sync-coralpay] ${errMsg}`)
              errors.push(errMsg)
              continue
            }

            totalBillers++

            try {
              const packages = await getPackagesByBillerSlug(rawVendorSlug)

              if (!packages || packages.length === 0) {
                console.warn(`[sync-coralpay] No packages found for biller "${lowerVendorSlug}"`)
                continue
              }

              for (const pkg of packages) {
                const packageSlug = pkg.slug.toLowerCase()
                const amount = pkg.amount ?? 0
                const isVariableAmount = amount === 0

                const planId = generateDeterministicUuid(
                  `coralpay:package:${lowerVendorSlug}:${packageSlug}`,
                )

                const planPayload: SubscriptionPlanInsert = {
                  id: planId,
                  name: pkg.name,
                  slug: packageSlug,
                  price: amount,
                  product_type: group.category,
                  service_provider: 'CORALPAY',
                  biller_id: billerId,
                  is_active: true,
                  metadata: {
                    coralpay: {
                      packageId: pkg.id,
                      packageSlug,
                      billerSlug: rawVendorSlug,
                      billerId: biller.id,
                      isVariableAmount,
                    },
                  },
                  updated_at: new Date().toISOString(),
                }

                const { error: planError } = await supabase
                  .from('subscription_plans')
                  .upsert(planPayload, { onConflict: 'id' })

                if (planError) {
                  const errMsg = `Failed to upsert plan "${packageSlug}": ${planError.message}`
                  console.error(`[sync-coralpay] ${errMsg}`)
                  errors.push(errMsg)
                  continue
                }

                totalPackages++
              }
            }
            catch (pkgFetchErr: any) {
              const errMsg = `Error fetching packages for biller "${lowerVendorSlug}": ${pkgFetchErr.message}`
              console.error(`[sync-coralpay] ${errMsg}`)
              errors.push(errMsg)
            }
          }
        }
      }
      catch (groupFetchErr: any) {
        const errMsg = `Error fetching biller group "${group.slug}": ${groupFetchErr.message}`
        console.error(`[sync-coralpay] ${errMsg}`)
        errors.push(errMsg)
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
  },
})
