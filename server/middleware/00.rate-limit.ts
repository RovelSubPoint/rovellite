import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { consumeIpRateLimit } from '#server/utils/rate-limit'

// Runs first, before any Firebase or database work: per-route, per-IP limit.
// The per-user limit is applied once the uid is verified (see utils/rate-limit.ts).
// Only paths in RATE_LIMIT_RULES are counted (matched after normalising slashes).
export default defineEventHandler(async (event) => {
  const refusal = await consumeIpRateLimit(event)
  if (refusal)
    return apiResponse.error(refusal.message, 429, 'RATE_LIMITED')
})
