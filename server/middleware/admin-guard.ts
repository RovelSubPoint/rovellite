import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { requireAdmin } from '#server/utils/auth-verifier'

export default defineEventHandler(async (event) => {
  // Only guard routes starting with /api/admin/
  if (!event.path.startsWith('/api/admin/'))
    return

  if (event.context.authUnavailable)
    return apiResponse.error('Sign-in is temporarily unavailable. Please try again shortly.', 503)

  // Fast reject on the cookie's role claim, then confirm against the database:
  // the claim can be stale (e.g. a demoted admin's cookie), the DB is the source of truth.
  if (event.context.user?.role !== 'admin')
    return apiResponse.error('You do not have permission to perform this action.', 403)

  try {
    await requireAdmin(event)
  }
  catch (error: any) {
    return apiResponse.error(error?.statusMessage ?? 'You do not have permission to perform this action.', error?.statusCode ?? 403)
  }
})
