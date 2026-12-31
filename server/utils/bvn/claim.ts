// One BVN check at a time per user and per BVN, so parallel requests can't pass the
// attempt limit, open two accounts or share a BVN. The rules live in claim_bvn_check.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../types/supabase-schema'
import type { ApiErrorResponse } from '../api-response'
import { apiResponse } from '../api-response'

export const MAX_BVN_ATTEMPTS = 2
/** Longer than a PalmPay call with all its retries; only matters if the server dies mid-check */
const HOLD_SECONDS = 120

interface Claim {
  result: 'OK' | 'IN_PROGRESS' | 'MAX_ATTEMPTS' | 'IN_USE'
  status: Database['public']['Enums']['bvn_verification_status']
  attempts: number
}

const REFUSALS = {
  IN_PROGRESS: ['Your BVN is already being checked. Please wait a moment.', 409, 'BVN_CHECK_IN_PROGRESS'],
  MAX_ATTEMPTS: ['Maximum BVN verification attempts exceeded. Please contact support.', 403, 'MAX_ATTEMPTS_EXCEEDED'],
  IN_USE: ['This BVN is already linked to another account. Please contact support.', 409, 'BVN_IN_USE'],
} as const

/** Runs `check` while holding the claim, or returns why it can't run. `check` gets the status and attempts before it. */
export async function withBvnClaim<T>(
  supabase: SupabaseClient<Database>,
  userId: string,
  bvnHash: string,
  check: (before: Pick<Claim, 'status' | 'attempts'>) => Promise<T>,
): Promise<T | ApiErrorResponse> {
  // Untyped client: claim_bvn_check and claimed_until join the generated types on the next `pnpm db:types`
  const db = supabase as SupabaseClient
  const { data, error } = await db.rpc('claim_bvn_check', {
    p_user_id: userId,
    p_bvn_hash: bvnHash,
    p_max_attempts: MAX_BVN_ATTEMPTS,
    p_hold_seconds: HOLD_SECONDS,
  })
  if (error) {
    console.error(JSON.stringify({ level: 'error', service: 'bvn', event: 'claim_failed', error: error.message }))
    return apiResponse.error('Failed to check your BVN record. Please try again.', 500)
  }

  const claim = data as Claim
  if (claim.result !== 'OK') {
    const [message, statusCode, code] = REFUSALS[claim.result]
    return apiResponse.error(message, statusCode, code)
  }

  try {
    return await check(claim)
  }
  finally {
    const { error: releaseError } = await db.from('bvn_verifications').update({ claimed_until: null }).eq('user_id', userId)
    if (releaseError)
      console.error(JSON.stringify({ level: 'error', service: 'bvn', event: 'release_failed', error: releaseError.message }))
  }
}
