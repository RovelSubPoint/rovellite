import { getPackagesByBillerSlug } from '#server/utils/coralpay-service'

/**
 * Fetches many billers' packages a few at a time into the cache, so the catalog
 * sync then reads them instantly while still writing one biller at a time. One by
 * one, ~124 billers take over 2.5 minutes, too close to Vercel's 5-minute limit.
 * Failures are ignored here: the sync asks again and records the error itself.
 */
export async function preloadPackages(slugs: string[], concurrency = 4): Promise<void> {
  const queue = [...slugs]
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let slug = queue.shift(); slug !== undefined; slug = queue.shift())
      await getPackagesByBillerSlug(slug).catch(() => {})
  }))
}
