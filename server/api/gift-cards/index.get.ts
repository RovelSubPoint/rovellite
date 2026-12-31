import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { getGiftCardBrands, summarizeBrand } from '#server/utils/sochitel/storefront'
import { createAdminSupabaseClient } from '#server/utils/supabase'

/** The gift card grid: each brand on sale with its section, countries and lowest price. */
export default defineEventHandler(async () => {
  try {
    const brands = await getGiftCardBrands(createAdminSupabaseClient())
    return apiResponse.success(brands.map(summarizeBrand), 'Gift cards retrieved successfully')
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to fetch gift cards')
  }
})
