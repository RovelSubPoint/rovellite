/**
 * True when a Firebase Admin error means the auth service itself is unusable
 * (app not initialized, bad service account, network failure, Google 5xx),
 * not that the credential is bad. Such a request must not be treated as
 * "signed out": answer 503 and keep the session cookie.
 *
 * Token problems (expired, revoked, forged, disabled or deleted user) carry
 * other `auth/*` codes and stay a 401.
 */
export function isAuthServiceUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code !== 'string')
    return false
  return code.startsWith('app/') || code === 'auth/internal-error'
}

export const AUTH_UNAVAILABLE_MESSAGE = 'Sign-in is temporarily unavailable. Please try again shortly.'
