import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'

/** Runs the gift card and eSIM sync now, e.g. after changing the rate or margin. Guarded by admin-guard.ts. */
export default defineEventHandler(async () => {
  try {
    return apiResponse.success(await runTask('sync-sochitel-catalog'), 'Gift card and eSIM sync finished')
  }
  catch (error) {
    console.error('[admin/sync-sochitel] Sync failed:', error instanceof Error ? error.message : error)
    return handleUtilityError(error, 'Failed to sync gift cards and eSIMs')
  }
})
