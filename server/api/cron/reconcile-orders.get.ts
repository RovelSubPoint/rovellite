import { defineEventHandler } from 'h3'
import { runCronTask } from '#server/utils/cron'

/** Daily requery of pending orders, called by Vercel Cron (vercel.json). Never re-sends a vend. */
export default defineEventHandler(event => runCronTask(event, 'reconcile-vendor-orders'))
