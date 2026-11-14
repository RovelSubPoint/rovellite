import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { listStalePendingOrders, STALE_PENDING_MIN_AGE_MINUTES } from '#server/utils/fulfillment/admin-refund'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const querySchema = z.object({
  olderThanMinutes: z.coerce.number().int().min(STALE_PENDING_MIN_AGE_MINUTES).max(60 * 24 * 90).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

/**
 * Admin API Endpoint: orders still PENDING_FULFILLMENT after
 * STALE_PENDING_MIN_AGE_MINUTES (default), oldest first — the ones
 * reconciliation can't settle. Refund one with POST /api/admin/orders/:id/refund.
 * Automatically guarded by `server/middleware/admin-guard.ts` (requires admin role).
 */
export default defineEventHandler(async (event) => {
  try {
    const query = await getValidatedQuery(event, querySchema.parse)
    const orders = await listStalePendingOrders(createAdminSupabaseClient(), query)
    return apiResponse.success({ orders, count: orders.length }, 'Stale pending orders retrieved')
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to list stale pending orders')
  }
})
