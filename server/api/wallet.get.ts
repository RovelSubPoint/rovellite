import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { requireUserId } from '#server/utils/auth-verifier'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { getRovelsubUserWallet } from '#server/utils/wallet'

const walletSchema = z.object({
  // Omitted = the caller's own wallet; another user's wallet is admin-only
  userId: z.string().min(1).optional(),
})

export default defineEventHandler(async (event) => {
  try {
    const authUid = await requireUserId(event)

    const query = getQuery(event)
    const { userId: rawUserId } = walletSchema.parse(query)

    const targetUserId = rawUserId ?? authUid

    if (targetUserId !== authUid && event.context.user?.role !== 'admin') {
      return apiResponse.error('You are not authorized to view this wallet', 403)
    }

    const adminSupabase = createAdminSupabaseClient()
    const result = await getRovelsubUserWallet(adminSupabase, targetUserId)
    return result
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to fetch wallet')
  }
})
