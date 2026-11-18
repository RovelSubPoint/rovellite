import type admin from 'firebase-admin'
import type { UserRole } from '~~/types/supabase'

declare module 'h3' {
  interface H3EventContext {
    user?: admin.auth.DecodedIdToken & {
      role?: UserRole
    }
    /** Set by 01.auth-refresh when a session cookie could not be checked (Firebase or database down). */
    authUnavailable?: boolean
    /** Set once the per-user rate limit has been counted for this request. */
    userRateLimited?: boolean
  }
}
export {}
