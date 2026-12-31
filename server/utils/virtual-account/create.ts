import type { SupabaseClient } from '@supabase/supabase-js'
import type { VirtualAccountCreatePayload, VirtualAccountCreateResponse } from '../../../types/palmpay'
import type { VirtualAccountInsert } from '../../../types/supabase'
import type { Database } from '../../../types/supabase-schema'
import { apiResponse } from '../api-response'
import { MAX_BVN_ATTEMPTS, withBvnClaim } from '../bvn/claim'
import { hashBvn } from '../bvn/hash'
import { handleUtilityError } from '../error-handler'
import { palmPayRequest } from '../palmpay/client'
import { withoutLicenseNumber } from './sanitize'

/** PalmPay: "LicenseNumber verification failed", i.e. it refused the BVN */
const LICENSE_REJECTED = 'AC100007'

/** Counts an attempt: only when PalmPay refused the BVN, never for a service or setup error. */
async function rejectBvn(supabase: SupabaseClient<Database>, userId: string, attempts: number) {
  const { error } = await supabase
    .from('bvn_verifications')
    .update({ status: 'bvn_invalid', attempt_count: attempts, failure_reason: 'Rejected by PalmPay', updated_at: new Date().toISOString() })
    .eq('user_id', userId)

  if (error)
    console.error('BVN attempt was not recorded:', error)

  return apiResponse.error(
    `PalmPay could not confirm this BVN. You have ${MAX_BVN_ATTEMPTS - attempts} attempts remaining.`,
    400,
    'BVN_INVALID',
  )
}

async function refuseSecondAccount(supabase: SupabaseClient<Database>, userId: string) {
  const { data, error } = await supabase
    .from('virtual_accounts')
    .select('virtual_account_no')
    .eq('user_id', userId)
    .maybeSingle()
  if (error)
    throw new Error(`Failed to check for an existing account: ${error.message}`)
  return data
    ? apiResponse.error(`User already has a virtual account: ${data.virtual_account_no}`, 409, 'DUPLICATE_ACCOUNT')
    : null
}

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

    const existing = await refuseSecondAccount(supabase, userId)
    if (existing)
      return existing

    const { data: bvnRecord, error: bvnRecordError } = await supabase
      .from('bvn_verifications')
      .select('status, bvn_hash')
      .eq('user_id', userId)
      .maybeSingle()

    if (bvnRecordError) {
      console.error('BVN record lookup error:', bvnRecordError)
      return apiResponse.error('Failed to check your BVN record. Please try again.', 500)
    }

    // Without the pre-check the status stays `pending`, never `verified`: PalmPay accepting
    // a BVN is not proof that it belongs to this customer
    const isVerified = bvnRecord?.status === 'verified'

    if (!isVerified && useRuntimeConfig().bvnPrecheck !== false) {
      return apiResponse.error(
        'BVN verification required before creating a virtual account',
        403,
        'BVN_NOT_VERIFIED',
      )
    }

    // An already-verified user passes /api/bvn/verify with any BVN, so check it here
    if (isVerified && bvnRecord.bvn_hash !== hashBvn(bvn)) {
      return apiResponse.error(
        'This BVN does not match the one you verified. Please enter your verified BVN.',
        400,
        'BVN_MISMATCH',
      )
    }

    return await withBvnClaim(supabase, userId, hashBvn(bvn), async ({ attempts }) =>
      // Again, now that no other request of this user can be creating one
      await refuseSecondAccount(supabase, userId)
      ?? openAccount(supabase, { userId, bvn, profile, isVerified, attempts }))
  }
  catch (error: any) {
    return handleUtilityError(error, 'Internal error while creating virtual account')
  }
}

/** Asks PalmPay for the account and saves it. Runs inside the user's BVN claim. */
async function openAccount(
  supabase: SupabaseClient<Database>,
  { userId, bvn, profile, isVerified, attempts }: { userId: string, bvn: string, profile: { full_name: string, email: string }, isVerified: boolean, attempts: number },
) {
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

  if (response.respCode === LICENSE_REJECTED && !isVerified) {
    return await rejectBvn(supabase, userId, attempts + 1)
  }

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
