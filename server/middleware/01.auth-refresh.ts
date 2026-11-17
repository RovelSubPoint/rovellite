import type { UserRole } from '~~/types/supabase'
import admin from 'firebase-admin'
import { defineEventHandler, getCookie } from 'h3'
import { apiResponse } from '~~/server/utils/api-response'
import { loadAccount } from '~~/server/utils/auth-verifier'
import { clearFirebaseSessionCookie } from '~~/server/utils/session'

export default defineEventHandler(async (event) => {
  // Pathname only: a dot or "/api/" inside the query string must not change the outcome
  const pathname = event.path.split('?')[0] ?? ''

  // Only API requests need the user. Pages get it through GET /api/auth/user,
  // so verifying here too would cost a second Firebase call per page view.
  // Logout and refresh verify credentials themselves.
  if (!pathname.startsWith('/api/') || pathname === '/api/auth/logout' || pathname === '/api/auth/refresh')
    return

  const sessionCookie = getCookie(event, '__session')
  if (!sessionCookie)
    return

  let claims: admin.auth.DecodedIdToken
  try {
    // Verify the session cookie and check for revocation (logout, password change, role change)
    claims = await admin.auth().verifySessionCookie(sessionCookie, true)
  }
  catch {
    // Expired, revoked or forged: drop it and continue anonymously.
    // Protected routes answer 401 themselves; public ones still work.
    clearFirebaseSessionCookie(event)
    event.context.user = undefined
    return
  }

  try {
    // Role and status come from the database on every request, never from the
    // cookie's claims: a suspension or demotion takes effect immediately.
    const account = await loadAccount(claims.uid)

    if (!account || account.status !== 'active') {
      clearFirebaseSessionCookie(event)
      event.context.user = undefined
      return
    }

    event.context.user = { ...claims, role: account.role as UserRole }
  }
  catch (error: any) {
    // Database unavailable: fail closed for this request but keep the cookie
    event.context.user = undefined
    return apiResponse.error(error?.statusMessage ?? 'Could not verify your account. Please try again.', error?.statusCode ?? 503)
  }
})
