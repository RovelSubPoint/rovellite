import type { ApiErrorResponse, ApiValidationErrorItem } from './api-response'
import * as z from 'zod'
import { apiResponse } from './api-response'
import { AUTH_UNAVAILABLE_MESSAGE, isAuthServiceUnavailable } from './firebase-errors'

function toErrorCode(issue: { code?: string }) {
  // map this however; this keeps it deterministic.
  // Examples: "invalid_type" -> "INVALID_TYPE"
  return (issue.code ?? 'custom').toUpperCase()
}

// error handler
export function handleUtilityError(
  error: unknown,
  defaultMessage: string,
): ApiErrorResponse {
  // Zod validation errors
  if (error instanceof z.ZodError || (error && typeof error === 'object' && 'name' in error && (error as any).name === 'ZodError')) {
    const zodError = error as { issues?: Array<{ message: string, path?: Array<string | number>, code?: string }> }
    const issues = zodError.issues || (error as any).errors || []

    const formattedErrors: ApiValidationErrorItem[] = issues.map((iss: any) => ({
      field: iss.path?.length ? iss.path.join('.') : 'root',
      message: iss.message || 'Validation error',
      code: toErrorCode(iss),
    }))

    // render validation error
    return apiResponse.validationError(formattedErrors)
  }

  // Supabase error instances
  if (error instanceof Error && error.name === 'PostgrestError') {
    const supabaseError = error as Error & {
      code?: string
      details?: string
      hint?: string
    }
    if (supabaseError.code === '23505')
      return apiResponse.error(supabaseError.details || supabaseError.message || 'Duplicate record', 409)
    return internalError(error, defaultMessage)
  }

  // Catch firebase Auth errors
  if (error instanceof Error && error.name === 'AuthError') {
    return internalError(error, defaultMessage)
  }

  // Catch Firebase Admin SDK errors (e.g. auth/email-already-exists)
  if (error instanceof Error && 'code' in error && typeof (error as any).code === 'string') {
    const firebaseErrorCode = (error as any).code
    // Firebase Admin not initialized / unreachable: a temporary outage, not a bug in the request
    if (isAuthServiceUnavailable(error)) {
      console.error(`[error-handler] ${defaultMessage}: auth service unavailable (${firebaseErrorCode})`)
      return apiResponse.error(AUTH_UNAVAILABLE_MESSAGE, 503)
    }
    if (
      firebaseErrorCode === 'auth/email-already-exists'
      || firebaseErrorCode === 'auth/phone-number-already-exists'
    ) {
      return apiResponse.error(
        'An account with this email or phone number already exists.',
        409,
      )
    }
  }

  // Nuxt/H3 createError instances
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const httpError = error as { statusCode: number, statusMessage?: string, message?: string }
    return apiResponse.error(
      httpError.statusMessage || httpError.message || defaultMessage,
      httpError.statusCode,
      httpError.statusCode === 429 ? 'RATE_LIMITED' : undefined,
    )
  }

  return internalError(error, defaultMessage)
}

/**
 * 500: the client gets only the route's fallback message. The original error
 * (DB, Firebase or vendor detail) stays in the server logs.
 */
function internalError(error: unknown, defaultMessage: string): ApiErrorResponse {
  console.error(`[error-handler] ${defaultMessage}:`, error instanceof Error ? error.message : error)
  return apiResponse.error(defaultMessage, 500)
}
