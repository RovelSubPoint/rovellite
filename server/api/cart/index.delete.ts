import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { clearUserCart } from '#server/utils/cart-service'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'

export default defineEventHandler(async (event) => {
  try {
    const userId
      = event.context.user?.uid
        || (await verifyAuthToken(event)).decodedToken.uid

    if (!userId) {
      throw createError({
        statusCode: 401,
        statusMessage: 'Authentication required',
      })
    }

    const adminSupabase = createAdminSupabaseClient()
    await clearUserCart(adminSupabase, userId)

    return apiResponse.success({ success: true }, 'Cart cleared successfully')
  }
  catch (error: unknown) {
    if (isError(error))
      throw error
    return handleUtilityError(error, 'Failed to clear cart')
  }
})
