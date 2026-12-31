import { defineEventHandler } from 'h3'
import { runCronTask } from '#server/utils/cron'

/** Daily gift card and eSIM catalogue and price update, called by Vercel Cron (vercel.json). */
export default defineEventHandler(event => runCronTask(event, 'sync-sochitel-catalog'))
