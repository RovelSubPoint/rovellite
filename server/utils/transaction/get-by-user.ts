import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../types/supabase-schema'
import { apiResponse } from '../api-response'
import { handleUtilityError } from '../error-handler'
import { withOrderStatus } from './order-status'

export async function getRovelsubUserTransactions(
  supabase: SupabaseClient<Database>,
  userId: string,
  limit = 20,
) {
  try {
    // fetch user wallet
    const walletQuery = await supabase
      .from('wallets')
      .select('id')
      .eq('user_id', userId)
      .single()

    if (walletQuery.error) {
      return apiResponse.error('Failed to fetch wallet', 500)
    }

    const walletId = walletQuery.data?.id

    if (!walletId) {
      return apiResponse.error('Wallet not found for user', 404)
    }

    // fetch transactions for the wallet
    const { data, error } = await supabase
      .from('transactions')
      .select(`
        *,
        wallet:wallets!transactions_wallet_id_fkey (
          balance,
          currency
        )
      `)
      .eq('wallet_id', walletId)
      .order('created_at', { ascending: false })
      .limit(limit)

    if (error) {
      return apiResponse.error('Failed to fetch transactions', 500)
    }

    return apiResponse.success(await withOrderStatus(supabase, data || []), 'Transactions retrieved successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to fetch transactions')
  }
}
