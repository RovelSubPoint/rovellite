import admin from 'firebase-admin'
import { defineEventHandler, readBody } from 'h3'
import { changePasswordSchema } from '~~/shared/validations/auth'
import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAndSetFirebaseSessionCookie } from '#server/utils/session'

/** Firebase REST errors that mean "the supplied current password is wrong" */
const BAD_CREDENTIAL_CODES = new Set([
  'INVALID_PASSWORD',
  'INVALID_LOGIN_CREDENTIALS',
  'MISSING_PASSWORD',
])

export default defineEventHandler(async (event) => {
  try {
    // Authenticate via session cookie or Bearer token
    const userId
      = event.context.user?.uid
        || (await verifyAuthToken(event)).decodedToken.uid

    if (!userId) {
      return apiResponse.error('Authentication is required to change your password', 401)
    }

    const body = await readBody(event)
    const { currentPassword, newPassword } = changePasswordSchema.parse(body)

    // Resolve the email from Firebase rather than trusting token claims
    const userRecord = await admin.auth().getUser(userId)

    if (!userRecord.email) {
      return apiResponse.error('This account has no email address and cannot use password sign-in', 400)
    }

    const config = useRuntimeConfig()
    const apiKey = config.public.firebase.apiKey

    // Re-authenticate: confirm the caller actually knows the current password.
    // A valid session alone must not be enough to change credentials.
    const verifyRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: userRecord.email,
          password: currentPassword,
          returnSecureToken: true,
        }),
      },
    )

    if (!verifyRes.ok) {
      const errorData = await verifyRes.json().catch(() => ({}))
      const code = errorData?.error?.message ?? ''

      if (BAD_CREDENTIAL_CODES.has(code) || code.startsWith('INVALID_LOGIN_CREDENTIALS')) {
        return apiResponse.error('The current password you entered is incorrect', 400)
      }

      if (code.startsWith('TOO_MANY_ATTEMPTS')) {
        return apiResponse.error(
          'Too many failed attempts. Please wait a moment before trying again.',
          429,
        )
      }

      console.error('[user/change-password] Re-authentication failed:', code)
      return apiResponse.error('Could not verify your current password', 400)
    }

    // Current password confirmed — apply the new one
    await admin.auth().updateUser(userId, { password: newPassword })

    // Firebase revokes existing refresh tokens on a password change, which would
    // invalidate the __session cookie on the very next request (01.auth-refresh
    // verifies with checkRevoked). Mint a fresh cookie so the user stays signed in.
    try {
      const reSignInRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: userRecord.email,
            password: newPassword,
            returnSecureToken: true,
          }),
        },
      )

      const reSignInData = await reSignInRes.json()

      if (reSignInData?.idToken) {
        await createAndSetFirebaseSessionCookie(event, reSignInData.idToken)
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
