import type { H3Event } from 'h3'
import admin from 'firebase-admin'
import { deleteCookie, setCookie } from 'h3'

const SESSION_COOKIE = '__session'

// A Firebase session cookie's expiry is signed into it when it is minted, so it
// cannot be extended. The session is kept alive by minting a new 30-minute
// cookie through POST /api/auth/refresh. Firebase accepts 5 minutes to 14 days.
const SESSION_TTL_MS = 30 * 60 * 1000 // 30 minutes
const MIN_SESSION_TTL_MS = 5 * 60 * 1000 // Firebase's minimum

/** Firebase's guidance: only mint a first session cookie from a sign-in this recent. */
const MAX_SIGN_IN_AGE_SECONDS = 5 * 60

/**
 * Absolute session limit, counted from the original sign-in (`auth_time`).
 * Refreshing never resets it: a refreshed Firebase ID token keeps the original
 * `auth_time`; only signing in again with a password starts a new window.
 */
export const ABSOLUTE_SESSION_LIMIT_SECONDS = 7 * 24 * 60 * 60 // 7 days

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: !import.meta.dev,
  sameSite: 'lax',
  path: '/',
} as const

export function setFirebaseSessionCookie(event: H3Event, sessionCookie: string, expiresInMs = SESSION_TTL_MS) {
  setCookie(event, SESSION_COOKIE, sessionCookie, {
    ...COOKIE_OPTIONS,
    maxAge: Math.floor(expiresInMs / 1000),
    expires: new Date(Date.now() + expiresInMs), // for clients that ignore Max-Age
  })
}

export function clearFirebaseSessionCookie(event: H3Event) {
  // Same name, path and flags as when set, or the browser keeps the original
  deleteCookie(event, SESSION_COOKIE, { ...COOKIE_OPTIONS, expires: new Date(0) })
}

export async function createAndSetFirebaseSessionCookie(event: H3Event, idToken: string, expiresInMs = SESSION_TTL_MS) {
  const sessionCookie = await admin.auth().createSessionCookie(idToken, { expiresIn: expiresInMs })
  setFirebaseSessionCookie(event, sessionCookie, expiresInMs)
  return sessionCookie
}

/**
 * True when the ID token comes from a sign-in within the last 5 minutes.
 * Stops an old or stolen ID token being upgraded to a session cookie.
 */
export function isRecentSignIn(authTimeSeconds: number | undefined, nowMs = Date.now()): boolean {
  if (typeof authTimeSeconds !== 'number')
    return false
  return nowMs / 1000 - authTimeSeconds <= MAX_SIGN_IN_AGE_SECONDS
}

/** When the 7-day absolute limit for a sign-in at `authTimeSeconds` ends (epoch ms). */
export function absoluteSessionExpiry(authTimeSeconds: number): number {
  return (authTimeSeconds + ABSOLUTE_SESSION_LIMIT_SECONDS) * 1000
}

/**
 * Lifetime for a refreshed session cookie: 30 minutes, shortened so it never
 * outlives the 7-day absolute limit. 0 when the limit is reached (or
 * `auth_time` is missing): the user must sign in again.
 *
 * Firebase will not mint a cookie under 5 minutes, so in the last 5 minutes of
 * the window the cookie may outlast the limit by at most that much.
 */
export function refreshedSessionLifetimeMs(authTimeSeconds: number | undefined, nowMs = Date.now()): number {
  if (typeof authTimeSeconds !== 'number')
    return 0

  const remainingMs = absoluteSessionExpiry(authTimeSeconds) - nowMs
  if (remainingMs <= 0)
    return 0

  return Math.min(SESSION_TTL_MS, Math.max(remainingMs, MIN_SESSION_TTL_MS))
}
