import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { getEsimRegions } from '#server/utils/sochitel/storefront'
import { createAdminSupabaseClient } from '#server/utils/supabase'

/** Every country (plus Europe and Global) with its eSIM plans. `planId` is what checkout takes. */
export default defineEventHandler(async () => {
  try {
    return apiResponse.success(await getEsimRegions(createAdminSupabaseClient()), 'eSIM plans retrieved successfully')
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to fetch eSIM plans')
  }
})
