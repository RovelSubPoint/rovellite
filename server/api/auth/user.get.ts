import type { Profile } from '~~/types/supabase'
import { defineEventHandler } from 'h3'
import { CLIENT_PROFILE_COLUMNS, toClientProfile } from '#server/utils/profile'
import { createAdminSupabaseClient } from '#server/utils/supabase'

// Returns the signed-in user's profile, or null when there is no valid session.
// Deliberately a bare `Profile | null` (not the apiResponse envelope): the
// frontend auth plugin reads it directly to hydrate the profile store.
export default defineEventHandler(async (event): Promise<Profile | null> => {
  const decodedClaims = event.context.user

  if (!decodedClaims) {
    return null // No session = not authenticated
  }

  const { data, error } = await createAdminSupabaseClient()
    .from('users')
    .select(CLIENT_PROFILE_COLUMNS)
    .eq('user_id', decodedClaims.uid)
    .maybeSingle()

  if (error) {
    // Logged, not hidden: a DB failure must not look like "never signed in" in the logs
    console.error('[auth/user] Failed to load profile:', error.message)
    return null
  }

  return data ? toClientProfile(data) : null
})
