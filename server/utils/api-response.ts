// Typed API Response Helpers

export interface ApiSuccessResponse<T = unknown> {
  success: true
  message: string
  data: T
  timestamp: string
}

export interface ApiValidationErrorItem {
  field: string
  message: string
  code: string
}

export interface ApiErrorResponse {
  success: false
  message: string
  statusCode: number
  error?: string
  timestamp: string
}

// specialized error response shape for validation
export interface ApiValidationErrorResponse extends ApiErrorResponse {
  error: 'VALIDATION_ERROR'
  errors: ApiValidationErrorItem[]
}

export type ApiResponse<T = unknown>
  = | ApiSuccessResponse<T>
    | ApiErrorResponse
    | ApiValidationErrorResponse

export const apiResponse = {
  success: <T>(data: T, message = 'Operation successful'): ApiSuccessResponse<T> => ({
    success: true,
    message,
    data,
    timestamp: new Date().toISOString(),
  }),

  // signature
  error: (message: string, statusCode = 500, errorCode?: string): ApiErrorResponse => ({
    success: false,
    message,
    statusCode,
    error: errorCode,
    timestamp: new Date().toISOString(),
  }),

  // helper specifically for validation errors
  validationError: (
    errors: ApiValidationErrorItem[],
    message = 'Validation failed',
    statusCode = 400,
  ): ApiValidationErrorResponse => ({
    success: false,
    message,
    statusCode,
    error: 'VALIDATION_ERROR',
    errors,
    timestamp: new Date().toISOString(),
  }),
}

export function isSuccessResponse<T = unknown>(res: unknown): res is ApiSuccessResponse<T> {
  return (
    typeof res === 'object'
    && res !== null
    && 'success' in res
    && (res as any).success === true
    && 'data' in res
  )
}

/**
 * HTTP status an error envelope should be sent with: its `statusCode` when the
 * body is `{ success: false, statusCode: 4xx/5xx }`, otherwise undefined.
 * Used by plugins/api-status.ts so handlers can keep returning the envelope.
 */
export function errorStatusFromBody(body: unknown): number | undefined {
  if (typeof body !== 'object' || body === null)
    return undefined

  const { success, statusCode } = body as { success?: unknown, statusCode?: unknown }
  if (success !== false || typeof statusCode !== 'number' || !Number.isInteger(statusCode))
    return undefined

  return statusCode >= 400 && statusCode <= 599 ? statusCode : undefined
}
