import type { H3Event } from 'h3'
import type { UserRole, UserStatus } from '~~/types/supabase'
import admin from 'firebase-admin'
import { createError, getHeader } from 'h3'
import { AUTH_UNAVAILABLE_MESSAGE, isAuthServiceUnavailable } from './firebase-errors'
import { enforceUserRateLimit } from './rate-limit'
import { createAdminSupabaseClient } from './supabase'

const FORBIDDEN_MESSAGE = 'You do not have permission to perform this action.'

export interface AccountState {
  role: UserRole
  status: UserStatus
}

/**
 * Extracts and verifies the Firebase Bearer token from the Authorization header.
 * Throws a 401 H3Error if missing or invalid, 503 if Firebase is unavailable.
 */
export async function verifyAuthToken(event: H3Event, checkRevoked = false) {
  const authHeader = getHeader(event, 'Authorization')

  if (!authHeader?.startsWith('Bearer ')) {
    throw createError({
      statusCode: 401,
      statusMessage: 'Unauthorized: Missing or invalid token format',
    })
  }

  const idToken = authHeader.split('Bearer ')[1] as string

  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken, checkRevoked)
    return { decodedToken, idToken }
  }
  catch (error: any) {
    if (isAuthServiceUnavailable(error)) {
      console.error(JSON.stringify({ level: 'error', service: 'auth', event: 'auth_service_unavailable', code: error?.code }))
      throw createError({ statusCode: 503, statusMessage: AUTH_UNAVAILABLE_MESSAGE })
    }
    // The Firebase reason (expired, revoked, wrong project, …) stays in the logs
    console.warn(JSON.stringify({ level: 'warn', service: 'auth', event: 'id_token_rejected', code: error?.code }))
    throw createError({
      statusCode: 401,
      statusMessage: 'Unauthorized',
    })
  }
}

/**
 * The account's current role and status from `users` — the source of truth,
 * never the token claims. Null when there is no row. Throws 503 when the
 * lookup fails, so a database outage never reads as "allowed" or "signed out".
 */
export async function loadAccount(uid: string): Promise<AccountState | null> {
  const { data, error } = await createAdminSupabaseClient()
    .from('users')
    .select('role, status')
    .eq('user_id', uid)
    .maybeSingle()

  if (error) {
    console.error(JSON.stringify({ level: 'error', service: 'auth', event: 'account_lookup_failed', uid, error: error.message }))
    throw createError({ statusCode: 503, statusMessage: 'Could not verify your account. Please try again.' })
  }

  return data ? { role: data.role, status: data.status } : null
}

/**
 * Uid of the caller: the session cookie (verified, and role/status loaded from
 * the database, by 01.auth-refresh) first, then a Bearer ID token checked for
 * revocation and an active account. Throws 401 / 403 otherwise.
 *
 * Authentication only: every financial operation still enforces ownership,
 * pricing, idempotency and atomic money movement on its own.
 */
export async function requireUserId(event: H3Event): Promise<string> {
  const sessionUid = event.context.user?.uid
  if (sessionUid)
    return sessionUid

  // The session cookie could not be checked (Firebase or database down): the
  // caller is not anonymous, so answer 503 rather than a 401 that reads as "signed out"
  if (event.context.authUnavailable && !getHeader(event, 'Authorization'))
    throw createError({ statusCode: 503, statusMessage: AUTH_UNAVAILABLE_MESSAGE })

  const { decodedToken } = await verifyAuthToken(event, true)
  const account = await loadAccount(decodedToken.uid)

  if (!account)
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  if (account.status !== 'active')
    throw createError({ statusCode: 403, statusMessage: 'This account has been suspended. Please contact support.' })

  // Same per-user limit as a cookie session (keyed by the verified uid)
  await enforceUserRateLimit(event, decodedToken.uid)

  // Same shape as a cookie session: ownership checks read the database role
  event.context.user = { ...decodedToken, role: account.role }
  return decodedToken.uid
}

/**
 * Confirms the session user is an active admin in the database rather than
 * trusting the role claim inside the cookie, which can be stale. Throws 403
 * otherwise. Returns the admin's uid.
 */
export async function requireAdmin(event: H3Event): Promise<string> {
  const uid = event.context.user?.uid
  if (!uid && event.context.authUnavailable)
    throw createError({ statusCode: 503, statusMessage: AUTH_UNAVAILABLE_MESSAGE })
  if (!uid)
    throw createError({ statusCode: 403, statusMessage: FORBIDDEN_MESSAGE })

  const account = await loadAccount(uid)
  if (account?.role !== 'admin' || account.status !== 'active')
    throw createError({ statusCode: 403, statusMessage: FORBIDDEN_MESSAGE })

  return uid
}
