import type { H3Event } from 'h3'
import { getAuth } from 'firebase-admin/auth'
import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { loadAccount, verifyAuthToken } from '#server/utils/auth-verifier'
import { handleUtilityError } from '#server/utils/error-handler'
import { enforceUserRateLimit } from '#server/utils/rate-limit'
import {
  absoluteSessionExpiry,
  clearFirebaseSessionCookie,
  createAndSetFirebaseSessionCookie,
  refreshedSessionLifetimeMs,
} from '#server/utils/session'

/** Refuses the refresh and drops the current session cookie. */
function reject(event: H3Event, message: string, statusCode: number, code: string) {
  clearFirebaseSessionCookie(event)
  console.warn(JSON.stringify({ level: 'warn', service: 'auth', event: 'session_refresh_rejected', code }))
  return apiResponse.error(message, statusCode, code)
}

/**
 * POST /api/auth/refresh — exchanges a current Firebase ID token (Bearer) for a
 * new 30-minute session cookie. The client's Firebase SDK keeps the ID token
 * fresh; this route keeps the server session in step with it.
 *
 * Never extends past 7 days from the original sign-in (`auth_time`, which a
 * refreshed ID token keeps). Keeps the user authenticated only: financial
 * routes still enforce ownership, pricing, idempotency and atomicity themselves.
 */
export default defineEventHandler(async (event) => {
  try {
    // Signature, expiry and revocation (logout, password change, role change)
    let verified: Awaited<ReturnType<typeof verifyAuthToken>>
    try {
      verified = await verifyAuthToken(event, true)
    }
    catch (error: any) {
      // Firebase unavailable (503): keep the cookie; the client retries later
      if (error?.statusCode !== 401)
        throw error
      return reject(event, 'Your session has ended. Please sign in again.', 401, 'REAUTH_REQUIRED')
    }
    const { decodedToken, idToken } = verified
    const uid = decodedToken.uid

    // Per-user limit (verified uid). A 429 keeps the cookie: it is not a sign-out
    await enforceUserRateLimit(event, uid)

    if (!decodedToken.email_verified) {
      return reject(event, 'Email not verified. Please verify your email to log in.', 403, 'EMAIL_NOT_VERIFIED')
    }

    // 7-day absolute limit from the original sign-in; refreshing never resets it
    const lifetimeMs = refreshedSessionLifetimeMs(decodedToken.auth_time)
    if (lifetimeMs === 0) {
      return reject(event, 'For your security, please sign in again.', 401, 'SESSION_EXPIRED')
    }

    // Role and status from the database (a lookup failure throws 503 and keeps the cookie,
    // as does Firebase being unavailable below)
    const account = await loadAccount(uid)

    if (!account) {
      return reject(event, 'Your session has ended. Please sign in again.', 401, 'REAUTH_REQUIRED')
    }

    if (account.status !== 'active') {
      // Stop every device from refreshing, not just this one
      await getAuth().revokeRefreshTokens(uid).catch((error: any) => {
        console.error(JSON.stringify({ level: 'error', service: 'auth', event: 'suspended_revoke_failed', uid, code: error?.code }))
      })
      return reject(event, 'This account has been suspended. Please contact support.', 403, 'ACCOUNT_SUSPENDED')
    }

    // The token's role claim is stale (role changed in the database): sync the
    // claim and refuse to mint a cookie from this token. The client force-refreshes
    // its ID token, which then carries the current role, and calls refresh again.
    if (decodedToken.role !== account.role) {
      await getAuth().setCustomUserClaims(uid, { role: account.role })
      return reject(event, 'Your permissions changed. Refreshing your session…', 409, 'CLAIMS_REFRESH_REQUIRED')
    }

    await createAndSetFirebaseSessionCookie(event, idToken, lifetimeMs)

    const now = Date.now()
    return apiResponse.success({
      role: account.role,
      expiresAt: new Date(now + lifetimeMs).toISOString(),
      absoluteExpiresAt: new Date(absoluteSessionExpiry(decodedToken.auth_time)).toISOString(),
    }, 'Session refreshed')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to refresh session')
  }
})
