import type { SupabaseClient } from '@supabase/supabase-js'
import type { BvnVerifyPayload, BvnVerifyResponse } from '../../../types/palmpay'
import type { Database } from '../../../types/supabase-schema'
import { apiResponse } from '../api-response'
import { handleUtilityError } from '../error-handler'
import { palmPayRequest } from '../palmpay/client'
import { MAX_BVN_ATTEMPTS, withBvnClaim } from './claim'
import { hashBvn } from './hash'

export async function verifyBvn(
  supabase: SupabaseClient<Database>,
  input: { userId: string, bvn: string },
) {
  const { userId, bvn } = input

  try {
    // Fetch user profile
    const { data: profile, error: profileError } = await supabase
      .from('users')
      .select('full_name')
      .eq('user_id', userId)
      .single()

    if (profileError || !profile) {
      return apiResponse.error('User profile not found', 404)
    }

    const bvnHash = hashBvn(bvn)

    return await withBvnClaim(supabase, userId, bvnHash, async ({ status, attempts }) => {
      if (status === 'verified')
        return apiResponse.success(null, 'BVN is already verified for this user')
      return checkBvn(supabase, { userId, bvn, bvnHash, fullName: profile.full_name, attempts })
    })
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to verify BVN')
  }
}

/** Asks EaseID, records the answer and counts the attempt. Runs inside the user's BVN claim. */
async function checkBvn(
  supabase: SupabaseClient<Database>,
  { userId, bvn, bvnHash, fullName, attempts }: { userId: string, bvn: string, bvnHash: string, fullName: string, attempts: number },
) {
  // Split full_name into firstName and lastName for EaseID
  const nameParts = fullName.trim().split(' ')
  const firstName = nameParts[0] || ''
  const lastName = nameParts.length > 1 ? (nameParts.at(-1) ?? '') : ''
  const middleName = nameParts.length > 2 ? nameParts.slice(1, -1).join(' ') : ''

  const payload: BvnVerifyPayload = {
    bvn,
    firstName,
    lastName,
    middleName,
  }

  // Call EaseID via palmPayRequest
  const config = useRuntimeConfig()
  const easeidBaseUrl = config.easeidBaseUrl as string

  const response = await palmPayRequest<BvnVerifyResponse>(
    '/api/validator-service/open/bvn/verify',
    payload,
    {
      baseUrl: easeidBaseUrl,
      version: 'V1.1',
    },
  )

  let newStatus: Database['public']['Enums']['bvn_verification_status'] = 'failed'
  let failureReason: string | null = null
  let incrementAttempt = true

  if (response.respCode === '00000000' && response.data) {
    if (response.data.nameMatchRlt === 'Exactly Match' || response.data.nameMatchRlt === 'Partial Match') {
      newStatus = 'verified'
    }
    else {
      newStatus = 'name_mismatch'
      failureReason = 'Name mismatch'
    }
  }
  else {
    // It's a PalmPay/EaseID API error
    const respMsgLower = (response.respMsg || '').toLowerCase()
    // OPEN_GW_* comes from the gateway (wrong URL, keys, signature, balance): the BVN
    // was never checked, even when the message says "invalid" (e.g. "invalid url router")
    const isGatewayError = response.respCode?.startsWith('OPEN_GW_')

    if (isGatewayError || respMsgLower.includes('balance') || respMsgLower.includes('insufficient')) {
      newStatus = 'service_error'
      failureReason = response.respMsg || 'BVN service error'
      incrementAttempt = false // Don't punish the user for our configuration or balance issue
    }
    else if (respMsgLower.includes('invalid') || respMsgLower.includes('not found')) {
      newStatus = 'bvn_invalid'
      failureReason = response.respMsg || 'Invalid BVN provided'
    }
    else {
      newStatus = 'service_error'
      failureReason = response.respMsg || 'Unknown service error'
      incrementAttempt = false // General service errors shouldn't count against user attempts
    }
  }

  const newAttemptCount = attempts + (incrementAttempt ? 1 : 0)

  // Upsert result
  const { error: upsertError } = await supabase.from('bvn_verifications').upsert(
    {
      user_id: userId,
      bvn_hash: bvnHash,
      status: newStatus,
      attempt_count: newAttemptCount,
      name_match_result: response.data?.nameMatchRlt || null,
      name_match_percentage: response.data?.namesMatchPercentage || null,
      palmpay_response: response as any,
      failure_reason: failureReason,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  )

  if (upsertError) {
    console.error(JSON.stringify({ level: 'error', service: 'bvn', event: 'save_failed', error: upsertError.message }))
    return apiResponse.error('Failed to update verification status', 500)
  }

  if (newStatus === 'service_error') {
    // The reason is ours to fix (balance, keys, URL): log it, don't show it to the customer
    console.error(JSON.stringify({ level: 'error', service: 'bvn', event: 'service_error', respCode: response.respCode, reason: failureReason }))
    return apiResponse.error(
      'BVN verification is temporarily unavailable. Please try again later.',
      503,
      'SERVICE_UNAVAILABLE',
    )
  }
  else if (newStatus === 'bvn_invalid') {
    return apiResponse.error(
      `The BVN provided is invalid (${failureReason}). You have ${MAX_BVN_ATTEMPTS - newAttemptCount} attempts remaining.`,
      400,
      'BVN_INVALID',
    )
  }
  else if (newStatus !== 'verified') {
    return apiResponse.error(
      `BVN verification failed. Name match result: ${response.data?.nameMatchRlt || 'No Match'}. You have ${MAX_BVN_ATTEMPTS - newAttemptCount} attempts remaining.`,
      400,
      'VERIFICATION_FAILED',
    )
  }

  return apiResponse.success(
    {
      nameMatchRlt: response.data?.nameMatchRlt,
      namesMatchPercentage: response.data?.namesMatchPercentage,
    },
    'BVN verified successfully',
  )
}
