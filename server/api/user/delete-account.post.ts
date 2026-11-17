import admin from 'firebase-admin'
import { defineEventHandler, readBody } from 'h3'
import { deleteAccountSchema } from '~~/shared/validations/auth'
import { apiResponse } from '#server/utils/api-response'
import { requireUserId } from '#server/utils/auth-verifier'
import { handleUtilityError } from '#server/utils/error-handler'
import { verifyCurrentPassword } from '#server/utils/password'
import { clearFirebaseSessionCookie } from '#server/utils/session'
import { createAdminSupabaseClient } from '#server/utils/supabase'

/**
 * Account deletion — soft-delete in Supabase, hard-delete in Firebase Auth.
 *
 * Financial records (transactions, orders, wallets) are deliberately retained
 * for audit and KYC compliance; the profile is marked `blocked` instead of
 * being removed, and access is revoked by deleting the Firebase Auth user.
 */
export default defineEventHandler(async (event) => {
  try {
    const userId = await requireUserId(event)

    const body = await readBody(event)
    const { currentPassword } = deleteAccountSchema.parse(body ?? {})

    // Re-authenticate: deletion is irreversible, a valid session alone is not enough
    const userRecord = await admin.auth().getUser(userId)
    if (!userRecord.email) {
      return apiResponse.error('This account has no email address and cannot use password sign-in', 400)
    }

    const check = await verifyCurrentPassword(userRecord.email, currentPassword, useRuntimeConfig().public.firebase.apiKey)
    if (!check.ok) {
      return apiResponse.error(check.message, check.statusCode)
    }

    const adminSupabase = createAdminSupabaseClient()

    // 1. Soft-delete the profile — audit trail is preserved
    const { error: updateError } = await adminSupabase
      .from('users')
      .update({ status: 'blocked', updated_at: new Date().toISOString() })
      .eq('user_id', userId)

    if (updateError) {
      console.error('[user/delete-account] Failed to soft-delete profile:', updateError.message)
      return apiResponse.error('Failed to delete account', 500)
    }

    // 2. Revoke access by removing the Firebase Auth user.
    //    This is the step that actually locks the account out, so a failure
    //    here must surface rather than be swallowed.
    try {
      await admin.auth().deleteUser(userId)
    }
    catch (firebaseError: any) {
      // Already gone — treat as success so retries are idempotent
      if (firebaseError?.code !== 'auth/user-not-found') {
        console.error('[user/delete-account] Firebase deletion failed:', firebaseError?.message)
        return apiResponse.error(
          'Your profile was disabled but the account could not be fully deleted. Please contact support.',
          500,
        )
      }
    }

    // 3. Drop the session cookie
    clearFirebaseSessionCookie(event)

    return apiResponse.success(null, 'Account deleted successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to delete account')
  }
})
