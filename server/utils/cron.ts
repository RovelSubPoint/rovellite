// Daily jobs on Vercel. Nitro's scheduledTasks only fire on a long-running server,
// so vercel.json calls /api/cron/* instead, with `Authorization: Bearer <CRON_SECRET>`.
import type { H3Event } from 'h3'
import { createHash, timingSafeEqual } from 'node:crypto'
import { getHeader, setResponseStatus } from 'h3'
import { apiResponse } from './api-response'

const sha256 = (value: string) => createHash('sha256').update(value).digest()

/** False when no secret is configured, so a missing CRON_SECRET closes the routes. */
export function isCronRequest(authorization: string | undefined, secret: string): boolean {
  if (!secret || !authorization)
    return false
  return timingSafeEqual(sha256(authorization), sha256(`Bearer ${secret}`))
}

/**
 * Runs a Nitro task for the scheduler. A run that failed or finished with errors
 * answers HTTP 500, so it shows up as failed in Vercel's logs; details stay in our logs.
 */
export async function runCronTask(event: H3Event, name: string) {
  const fail = (message: string, statusCode: number) => {
    setResponseStatus(event, statusCode)
    return apiResponse.error(message, statusCode)
  }

  const { cronSecret } = useRuntimeConfig()
  if (!isCronRequest(getHeader(event, 'authorization'), cronSecret)) {
    console.warn(JSON.stringify({ event: 'cron.rejected', task: name, reason: cronSecret ? 'bad secret' : 'CRON_SECRET is not set' }))
    return fail('Unauthorized', 401)
  }

  try {
    // A task returns its summary directly, e.g. { result: 'success', checked: 3 }
    const summary = await runTask(name) as { result?: unknown }
    console.warn(JSON.stringify({ event: 'cron.finished', task: name, ...summary }))
    return summary.result === 'partial_success'
      ? fail(`${name} finished with errors`, 500)
      : apiResponse.success({ result: summary.result }, `${name} finished`)
  }
  catch (error) {
    console.error(JSON.stringify({ event: 'cron.failed', task: name, message: error instanceof Error ? error.message : String(error) }))
    return fail(`${name} failed`, 500)
  }
}
