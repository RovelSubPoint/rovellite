import type { SupabaseClient } from '@supabase/supabase-js'
import type { VirtualAccountCreatePayload, VirtualAccountCreateResponse } from '../../../types/palmpay'
import type { VirtualAccountInsert } from '../../../types/supabase'
import type { Database } from '../../../types/supabase-schema'
import { apiResponse } from '../api-response'
import { hashBvn } from '../bvn/hash'
import { handleUtilityError } from '../error-handler'
import { palmPayRequest } from '../palmpay/client'
import { withoutLicenseNumber } from './sanitize'

export async function createVirtualAccount(supabase: SupabaseClient<Database>, input: { userId: string, bvn: string }) {
  const { userId, bvn } = input

  if (!userId || !bvn) {
    throw createError({
      statusCode: 400,
      statusMessage: 'userId and bvn are required',
    })
  }

  try {
    // Fetch user data from users table
    const { data: profile, error: profileError } = await supabase
      .from('users')
      .select('full_name, email')
      .eq('user_id', userId)
      .single()

    if (profileError || !profile) {
      return apiResponse.error('User profile not found', 404)
    }

    // Check BVN verification status
    const { data: bvnVerification } = await supabase
      .from('bvn_verifications')
      .select('status, bvn_hash')
      .eq('user_id', userId)
      .single()

    if (!bvnVerification || bvnVerification.status !== 'verified') {
      return apiResponse.error(
        'BVN verification required before creating a virtual account',
        403,
        'BVN_NOT_VERIFIED',
      )
    }

    // An already-verified user passes /api/bvn/verify with any BVN, so check it here
    if (bvnVerification.bvn_hash !== hashBvn(bvn)) {
      return apiResponse.error(
        'This BVN does not match the one you verified. Please enter your verified BVN.',
        400,
        'BVN_MISMATCH',
      )
    }

    // Check if user already has a virtual account (duplicate prevention)
    const { data: existing } = await supabase
      .from('virtual_accounts')
      .select('virtual_account_no')
      .eq('user_id', userId)
      .maybeSingle()

    if (existing) {
      return apiResponse.error(
        `User already has a virtual account: ${existing.virtual_account_no}`,
        409,
        'DUPLICATE_ACCOUNT',
      )
    }

    // PalmPay payload using user data — nonceStr/requestTime/version handled by palmPayRequest
    const palmpayPayload: VirtualAccountCreatePayload = {
      customerName: profile.full_name || 'Unknown User',
      email: profile.email || 'noemail@example.com',
      virtualAccountName: `RovelSubPoint-${profile.full_name || 'User'}-${Date.now()}`,
      identityType: 'personal', // PalmPay's value for a BVN; NIN would be 'personal_nin'
      licenseNumber: bvn,
    }

    // Call PalmPay
    const response = await palmPayRequest<VirtualAccountCreateResponse>(
      '/api/v2/virtual/account/label/create',
      palmpayPayload,
    )

    if (response.respCode !== '00000000') {
      return apiResponse.error(
        response.respMsg || 'PalmPay virtual account creation failed',
        400,
      )
    }

    const vaData = response.data

    const vaInsert: VirtualAccountInsert = {
      user_id: userId,
      provider: 'palmpay',
      virtual_account_no: vaData.virtualAccountNo,
      virtual_account_name: vaData.virtualAccountName,
      status: vaData.status,
      // PalmPay's documented response has no appId, and the column is NOT NULL
      app_id: vaData.appId || useRuntimeConfig().palmpayAppId,
      raw_response: withoutLicenseNumber(vaData) as any,
    }

    // Save to db
    const { error: dbError } = await supabase
      .from('virtual_accounts')
      .insert(vaInsert)

    if (dbError) {
      console.error('Supabase insert error:', dbError)
      return apiResponse.error('Failed to save virtual account in database', 500)
    }

    return apiResponse.success({
      virtualAccountNo: vaData.virtualAccountNo,
      virtualAccountName: vaData.virtualAccountName,
      status: vaData.status,
    }, 'Virtual Account created successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Internal error while creating virtual account')
  }
}
