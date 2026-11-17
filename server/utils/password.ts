/** Firebase REST errors that mean "the supplied current password is wrong" */
const BAD_CREDENTIAL_CODES = new Set([
  'INVALID_PASSWORD',
  'INVALID_LOGIN_CREDENTIALS',
  'MISSING_PASSWORD',
])

const SIGN_IN_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword'

export type PasswordCheck
  = | { ok: true, idToken: string }
    | { ok: false, statusCode: number, message: string }

/**
 * Re-authenticates a user by signing in with their password through the
 * Firebase REST API. A valid session alone must not be enough for sensitive
 * account changes (password change, account deletion).
 *
 * On success returns a fresh ID token for that user.
 */
export async function verifyCurrentPassword(
  email: string,
  password: string,
  apiKey: string,
): Promise<PasswordCheck> {
  const res = await fetch(`${SIGN_IN_URL}?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  })

  if (res.ok) {
    const data = await res.json().catch(() => ({}))
    if (typeof data?.idToken === 'string')
      return { ok: true, idToken: data.idToken }
    return { ok: false, statusCode: 400, message: 'Could not verify your current password' }
  }

  const errorData = await res.json().catch(() => ({}))
  const code: string = errorData?.error?.message ?? ''

  if (BAD_CREDENTIAL_CODES.has(code) || code.startsWith('INVALID_LOGIN_CREDENTIALS'))
    return { ok: false, statusCode: 400, message: 'The current password you entered is incorrect' }

  if (code.startsWith('TOO_MANY_ATTEMPTS'))
    return { ok: false, statusCode: 429, message: 'Too many failed attempts. Please wait a moment before trying again.' }

  console.error('[password] Re-authentication failed:', code)
  return { ok: false, statusCode: 400, message: 'Could not verify your current password' }
}
