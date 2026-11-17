import admin from 'firebase-admin'
import { defineEventHandler, readBody } from 'h3'
import { changePasswordSchema } from '~~/shared/validations/auth'
import { apiResponse } from '#server/utils/api-response'
import { requireUserId } from '#server/utils/auth-verifier'
import { handleUtilityError } from '#server/utils/error-handler'
import { verifyCurrentPassword } from '#server/utils/password'
import { createAndSetFirebaseSessionCookie } from '#server/utils/session'

export default defineEventHandler(async (event) => {
  try {
    const userId = await requireUserId(event)

    const body = await readBody(event)
    const { currentPassword, newPassword } = changePasswordSchema.parse(body)

    // Resolve the email from Firebase rather than trusting token claims
    const userRecord = await admin.auth().getUser(userId)

    if (!userRecord.email) {
      return apiResponse.error('This account has no email address and cannot use password sign-in', 400)
    }

    const apiKey = useRuntimeConfig().public.firebase.apiKey

    // Re-authenticate: confirm the caller actually knows the current password.
    // A valid session alone must not be enough to change credentials.
    const check = await verifyCurrentPassword(userRecord.email, currentPassword, apiKey)
    if (!check.ok) {
      return apiResponse.error(check.message, check.statusCode)
    }

    // Current password confirmed — apply the new one
    await admin.auth().updateUser(userId, { password: newPassword })

    // Firebase revokes existing refresh tokens on a password change, which would
    // invalidate the __session cookie on the very next request (01.auth-refresh
    // verifies with checkRevoked). Mint a fresh cookie so the user stays signed in.
    try {
      const reSignIn = await verifyCurrentPassword(userRecord.email, newPassword, apiKey)
      if (reSignIn.ok) {
        await createAndSetFirebaseSessionCookie(event, reSignIn.idToken)
      }
    }
    catch (sessionError: any) {
      // Non-fatal: the password change already succeeded. The user will simply
      // need to sign in again on their next request.
      console.warn('[user/change-password] Could not refresh session cookie:', sessionError?.message)
    }

    return apiResponse.success(null, 'Password updated successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to change password')
  }
})
