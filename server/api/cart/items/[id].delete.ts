import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { deleteCartItem } from '#server/utils/cart-service'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const itemIdParamSchema = z.uuid({ error: 'Invalid cart item ID format' })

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

    const rawItemId = getRouterParam(event, 'id')
    const itemId = itemIdParamSchema.parse(rawItemId)

    const adminSupabase = createAdminSupabaseClient()
    await deleteCartItem(adminSupabase, userId, itemId)

    return apiResponse.success({ success: true }, 'Cart item deleted successfully')
  }
  catch (error: unknown) {
    if (isError(error))
      throw error
    return handleUtilityError(error, 'Failed to delete cart item')
  }
})
