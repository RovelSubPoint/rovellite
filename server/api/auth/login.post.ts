import type { Database } from '~~/types/supabase-schema'
import { getAuth } from 'firebase-admin/auth'
import { defineEventHandler } from 'h3'
import { verifyAuthToken } from '~~/server/utils/auth-verifier'
import { handleUtilityError } from '~~/server/utils/error-handler'
import { enforceUserRateLimit } from '~~/server/utils/rate-limit'
import { createAndSetFirebaseSessionCookie, isRecentSignIn } from '~~/server/utils/session'
import { apiResponse } from '#server/utils/api-response'
import { CLIENT_PROFILE_COLUMNS, toClientProfile } from '#server/utils/profile'
import { createAdminSupabaseClient } from '#server/utils/supabase'

type UserRole = Database['public']['Enums']['user_role']

export default defineEventHandler(async (event) => {
  try {
    const adminSupabase = createAdminSupabaseClient()

    // Verify Firebase ID Token, including revocation
    const { decodedToken, idToken } = await verifyAuthToken(event, true)
    await enforceUserRateLimit(event, decodedToken.uid)

    // Only a fresh sign-in may be turned into a session cookie
    if (!isRecentSignIn(decodedToken.auth_time)) {
      return apiResponse.error('Your sign-in has expired. Please sign in again.', 401, 'RECENT_SIGN_IN_REQUIRED')
    }

    // Ensure email is verified
    if (!decodedToken.email_verified) {
      return apiResponse.error('Email not verified. Please verify your email to log in.', 403)
    }

    // Check if user profile exists
    const { data: profile, error: profileError } = await adminSupabase
      .from('users')
      .select(CLIENT_PROFILE_COLUMNS)
      .eq('user_id', decodedToken.uid)
      .maybeSingle()

    if (profileError) {
      console.error('[login] Failed to load profile:', profileError.message)
      return apiResponse.error('Failed to log in', 500)
    }

    if (!profile) {
      return apiResponse.error('User profile not found. Please sign up first.', 404)
    }

    if (profile.status !== 'active') {
      return apiResponse.error('This account has been suspended. Please contact support.', 403, 'ACCOUNT_SUSPENDED')
    }

    // Auto-sync verification status for cross-device flows
    // If the token says verified, but DB is false (e.g., verified on phone, logging in on desktop)
    if (!profile.verified && decodedToken.email_verified) {
      const { error: syncError } = await adminSupabase
        .from('users')
        .update({ verified: true })
        .eq('user_id', decodedToken.uid)

      if (!syncError) {
        profile.verified = true
      }
    }

    // Sync Supabase Role to Firebase Custom Claims
    const currentClaimRole = decodedToken.role as UserRole | undefined
    const actualDbRole: UserRole = profile.role
    const claimsUpdated = currentClaimRole !== actualDbRole

    if (claimsUpdated) {
      // Inject the database role into the Firebase JWT. The ID token in hand still
      // carries the old role, so no session cookie is minted from it: the client
      // refreshes its token and calls login again, which then mints the cookie.
      await getAuth().setCustomUserClaims(decodedToken.uid, { role: actualDbRole })
    }
    else {
      // Generate/mint and set Firebase Session Cookie
      await createAndSetFirebaseSessionCookie(event, idToken)
    }

    return apiResponse.success({
      profile: toClientProfile(profile),
      role: actualDbRole,
      claimsUpdated,
    }, 'Login successful')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to log in')
  }
})
