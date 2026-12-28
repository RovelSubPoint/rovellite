import { z } from 'zod'
import { apiResponse, isSuccessResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { queryPalmPayVirtualAccount } from '#server/utils/virtual-account/query'
import { withoutLicenseNumber } from '#server/utils/virtual-account/sanitize'

const getVaSchema = z.object({
  userId: z.string().min(1, { error: 'userId is required' }),
})

export default defineEventHandler(async (event) => {
  try {
    const authUid
      = event.context.user?.uid
        || (await verifyAuthToken(event)).decodedToken.uid

    if (!authUid) {
      return apiResponse.error('Authentication is required to view virtual account', 401)
    }

    const userId = getRouterParam(event, 'userId')
    const { userId: validatedUserId } = getVaSchema.parse({ userId })

    if (validatedUserId !== authUid && event.context.user?.role !== 'admin') {
      return apiResponse.error('You are not authorized to view this virtual account', 403)
    }

    const adminSupabase = createAdminSupabaseClient()

    // Get Virtual Account
    const { data: vaData, error: vaError } = await adminSupabase
      .from('virtual_accounts')
      .select(`
        *,
        profiles:users (
          full_name, email, avatar_url, phone_number
        )
      `)
      .eq('user_id', validatedUserId)
      .single()

    if (vaError || !vaData) {
      return apiResponse.error('No virtual account found for this user', 404)
    }

    // Refresh latest status from PalmPay
    let freshData = null
    try {
      const queryResult = await queryPalmPayVirtualAccount(vaData.virtual_account_no)

      if (isSuccessResponse(queryResult) && queryResult.data) {
        freshData = withoutLicenseNumber(queryResult.data)

        if (freshData.status !== vaData.status) {
          await adminSupabase
            .from('virtual_accounts')
            .update({
              status: freshData.status,
              raw_response: { ...freshData },
            })
            .eq('virtual_account_no', vaData.virtual_account_no)
        }
      }
    }
    catch (palmError) {
      console.warn('PalmPay status refresh failed:', palmError)
      return apiResponse.error('Failed to refresh virtual account status')
    }

    // Get transactions for this virtual account
    const { data: transactions, error: transactionsError } = await adminSupabase
      .from('transactions')
      .select('*')
      .eq('virtual_account_no', vaData.virtual_account_no)

    if (transactionsError) {
      return apiResponse.error('Failed to fetch transactions', 500)
    }

    // Get user wallet
    const { data: walletData, error: walletError } = await adminSupabase
      .from('wallets')
      .select('*')
      .eq('user_id', validatedUserId)
      .single()

    if (walletError || !walletData) {
      return apiResponse.error('No wallet found for this user', 404)
    }

    return apiResponse.success({
      ...vaData,
      palmPayFresh: freshData,
      transactions,
      wallet: walletData,
    }, 'Virtual account retrieved successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to fetch virtual account')
  }
})
