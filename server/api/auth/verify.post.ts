import { defineEventHandler } from 'h3'
import { verifyAuthToken } from '~~/server/utils/auth-verifier'
import { handleUtilityError } from '~~/server/utils/error-handler'
import { enforceUserRateLimit } from '~~/server/utils/rate-limit'
import { createAndSetFirebaseSessionCookie, refreshedSessionLifetimeMs } from '~~/server/utils/session'
import { apiResponse } from '#server/utils/api-response'
import { CLIENT_PROFILE_COLUMNS, toClientProfile } from '#server/utils/profile'
import { createAdminSupabaseClient } from '#server/utils/supabase'

export default defineEventHandler(async (event) => {
  try {
    const adminSupabase = createAdminSupabaseClient()

    // Verify Firebase ID Token with checkRevoked = true
    const { decodedToken, idToken } = await verifyAuthToken(event, true)
    await enforceUserRateLimit(event, decodedToken.uid)

    // Ensure email is verified in the token
    if (!decodedToken.email_verified) {
      return apiResponse.error('Email is still not verified. Please check your inbox.', 403)
    }

    // The verification link can arrive long after sign-in: same 7-day limit as refresh
    const lifetimeMs = refreshedSessionLifetimeMs(decodedToken.auth_time)
    if (lifetimeMs === 0) {
      return apiResponse.error('For your security, please sign in again.', 401, 'SESSION_EXPIRED')
    }

    // Update Supabase profile verified status
    const { data: profile, error: updateError } = await adminSupabase
      .from('users')
      .update({ verified: true })
      .eq('user_id', decodedToken.uid)
      .select(CLIENT_PROFILE_COLUMNS)
      .maybeSingle()

    if (updateError) {
      console.error('[verify] Failed to update profile:', updateError.message)
      return apiResponse.error('Failed to update verification status.', 500)
    }

    if (!profile) {
      return apiResponse.error('User profile not found. Please sign up first.', 404)
    }

    if (profile.status !== 'active') {
      return apiResponse.error('This account has been suspended. Please contact support.', 403, 'ACCOUNT_SUSPENDED')
    }

    // Generate and set Firebase Session Cookie
    await createAndSetFirebaseSessionCookie(event, idToken, lifetimeMs)

    return apiResponse.success({
      profile: toClientProfile(profile),
    }, 'Email verified and logged in successfully.')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to process verification')
  }
})
