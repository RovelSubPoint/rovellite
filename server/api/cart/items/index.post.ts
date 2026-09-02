import { addCartItemSchema } from '~~/shared/validations/cart'
import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { addOrUpdateCartItem } from '#server/utils/cart-service'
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

    const input = await readValidatedBody(event, addCartItemSchema.parse)

    const adminSupabase = createAdminSupabaseClient()
    const result = await addOrUpdateCartItem(adminSupabase, userId, input)

    return apiResponse.success(result.item, 'Cart item added successfully')
  }
  catch (error: any) {
    if (isError(error))
      throw error
    return handleUtilityError(error, 'Failed to add item to cart')
  }
})
