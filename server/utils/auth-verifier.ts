import type { H3Event } from 'h3'
import admin from 'firebase-admin'
import { createError, getHeader } from 'h3'

/** The signed-in user's id, from the session cookie or else a Bearer token. Throws 401 when there is neither. */
export async function requireUserId(event: H3Event): Promise<string> {
  return event.context.user?.uid || (await verifyAuthToken(event)).decodedToken.uid
}

/**
 * Extracts and verifies the Firebase Bearer token from the Authorization header.
 * Throws a 401 H3Error if missing or invalid.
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
    throw createError({
      statusCode: 401,
      statusMessage: `Unauthorized: ${error.message}`,
    })
  }
}
