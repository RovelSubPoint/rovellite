import type { H3Event } from 'h3'
import { describeError } from './error-handler'

/** Lets work finish after the response is sent: Vercel keeps the function alive for it. Failures are logged. */
export function runInBackground(event: H3Event, label: string, work: Promise<unknown>): void {
  const logged = work.catch(error => console.error(JSON.stringify({ level: 'error', event: 'background_task_failed', label, message: describeError(error) })))
  if (typeof event.waitUntil === 'function')
    event.waitUntil(logged)
}
