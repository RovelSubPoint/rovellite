import { acquireLock, releaseLock } from './redis-cache'

export interface SkippedRun { result: 'skipped', reason: 'already running' }

/**
 * In-process guard: atomic within one server instance (the common case of a
 * cron and an admin click landing on the same process). The storage lock
 * covers other instances, best-effort.
 */
const runningInProcess = new Set<string>()

/** Runs `fn` unless another run holding `key` is in progress, which returns `skipped`. */
export async function runExclusive<T>(key: string, ttlSeconds: number, fn: () => Promise<T>): Promise<T | SkippedRun> {
  // Claimed synchronously, before any await, so a second call in the same tick sees it
  if (runningInProcess.has(key)) {
    console.warn(`[task-lock] ${key} already running in this process. Skipping.`)
    return { result: 'skipped', reason: 'already running' }
  }
  runningInProcess.add(key)

  try {
    if (!(await acquireLock(key, ttlSeconds))) {
      console.warn(`[task-lock] ${key} is held by another run. Skipping.`)
      return { result: 'skipped', reason: 'already running' }
    }

    try {
      return await fn()
    }
    finally {
      await releaseLock(key)
    }
  }
  finally {
    runningInProcess.delete(key)
  }
}
