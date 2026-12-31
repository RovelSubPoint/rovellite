import { defineEventHandler, getRouterParam, setResponseStatus } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { getGiftCardBrands } from '#server/utils/sochitel/storefront'
import { createAdminSupabaseClient } from '#server/utils/supabase'

/** One brand's page: its countries and the cards sold in each. `planId` is what checkout takes. */
export default defineEventHandler(async (event) => {
  try {
    const slug = getRouterParam(event, 'brand')
    const brand = (await getGiftCardBrands(createAdminSupabaseClient())).find(found => found.slug === slug)
    if (!brand) {
      setResponseStatus(event, 404)
      return apiResponse.error('Gift card not found', 404)
    }
    return apiResponse.success(brand, 'Gift card retrieved successfully')
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to fetch gift card')
  }
})
