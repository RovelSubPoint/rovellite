import { setResponseStatus } from 'h3'
import { errorStatusFromBody } from '#server/utils/api-response'

/**
 * Routes return the error envelope (`apiResponse.error`, `handleUtilityError`)
 * instead of throwing. This sends it with its real HTTP status, so clients,
 * caches, logs and webhook senders see a 401/403/500 rather than a 200.
 */
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('beforeResponse', (event, response) => {
    const status = errorStatusFromBody(response.body)
    if (status)
      setResponseStatus(event, status)
  })
})
