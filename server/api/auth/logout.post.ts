import admin from 'firebase-admin'
import { defineEventHandler, getCookie } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { clearFirebaseSessionCookie } from '#server/utils/session'

export default defineEventHandler(async (event) => {
  const session = getCookie(event, '__session')

  // Always clear the cookie, even when it is already expired or invalid,
  // so a user can never get stuck "logged in" with a dead session.
  clearFirebaseSessionCookie(event)

  if (session) {
    try {
      const decodedClaims = await admin.auth().verifySessionCookie(session)
      await admin.auth().revokeRefreshTokens(decodedClaims.sub) // Revoke all tokens for security
    }
    catch (error: any) {
      // An expired or invalid cookie has nothing left to revoke
      console.warn(JSON.stringify({ level: 'warn', service: 'auth', event: 'logout_revoke_skipped', code: error?.code }))
    }
  }

  return apiResponse.success(null, 'Logged out successfully')
})
