import { createError, defineEventHandler, getHeader, isError } from 'h3'

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

// Resolved once at module load — config never changes at runtime
const { siteUrl } = useRuntimeConfig()

if (!siteUrl) {
  console.warn(
    '[csrf] NUXT_SITE_URL is not set — falling back to x-forwarded-host. '
    + 'Set NUXT_SITE_URL in production to avoid relying on proxy headers.',
  )
}

export default defineEventHandler((event) => {
  // 1. Skip Nuxt internals
  if (event.path.startsWith('/_nuxt'))
    return

  // 2. Skip PalmPay webhook — legitimately cross-origin, uses RSA signature auth
  if (event.path.startsWith('/api/webhook/'))
    return

  // 3. Only enforce on state-mutating methods
  if (!MUTATING_METHODS.has(event.method))
    return

  const origin = getHeader(event, 'origin')

  // 4. No Origin header → internal server-side $fetch within Nitro — safe, skip
  if (!origin)
    return

  try {
    // 5. Resolve the expected host inside try so a malformed siteUrl is caught:
    //    - Prefer the explicit siteUrl from runtimeConfig (set via NUXT_SITE_URL)
    //    - Fall back to x-forwarded-host (Vercel / reverse proxies) then raw Host
    const expectedHost = siteUrl
      ? new URL(siteUrl).host
      : (getHeader(event, 'x-forwarded-host') ?? getHeader(event, 'host'))

    const originHost = new URL(origin).host

    if (originHost !== expectedHost) {
      console.warn(
        `[csrf] Blocked — origin "${originHost}" does not match expected "${expectedHost}" (path: ${event.path})`,
      )
      throw createError({ statusCode: 403, statusMessage: 'CSRF blocked: origin mismatch' })
    }
  }
  catch (error: unknown) {
    // Re-throw H3 errors (our own createError above) without wrapping
    if (isError(error))
      throw error

    // Covers: malformed Origin header OR malformed NUXT_SITE_URL (missing protocol etc.)
    console.error('[csrf] Failed to parse origin or siteUrl:', error)
    throw createError({ statusCode: 403, statusMessage: 'CSRF: invalid origin header' })
  }
})
