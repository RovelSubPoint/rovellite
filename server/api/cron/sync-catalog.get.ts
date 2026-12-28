import { defineEventHandler } from 'h3'
import { runCronTask } from '#server/utils/cron'

/** Daily price and plan update, called by Vercel Cron (vercel.json). */
export default defineEventHandler(event => runCronTask(event, 'sync-coralpay-catalog'))
