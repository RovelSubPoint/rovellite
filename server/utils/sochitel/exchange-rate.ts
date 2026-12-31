// The naira per US dollar behind Sochitel prices. The nightly sync takes the day's
// rate from Frankfurter and keeps it only when Currency API agrees. Both are open
// source and need no key. Checkout reads the saved rate, so a price holds all day.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { createAdminSupabaseClient } from '#server/utils/supabase'
import type { NairaPricing } from './catalog'
import { z } from 'zod'

type Supabase = ReturnType<typeof createAdminSupabaseClient>

const FRANKFURTER_URL = 'https://api.frankfurter.dev/v2/rates?base=USD&quotes=NGN'
/** The second is the project's own fallback host */
const CURRENCY_API_URLS = [
  'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json',
  'https://latest.currency-api.pages.dev/v1/currencies/usd.min.json',
]
const TIMEOUT_MS = 10_000
const DAY_MS = 24 * 60 * 60_000

/** How far apart the two sources may be */
const MAX_SOURCE_GAP = 0.03
/** How far the rate may move from the last one before a person must confirm it */
const MAX_DAILY_MOVE = 0.10
/** A source may repeat Friday's rate over a long weekend, but no older */
const MAX_SOURCE_AGE_DAYS = 4
/** Without a confirmed rate for this long, gift cards and eSIMs stop selling */
const MAX_RATE_AGE_DAYS = 3

const quoteSchema = z.object({ date: z.iso.date(), rate: z.number().positive() })
type Quote = z.infer<typeof quoteSchema>
const frankfurterSchema = z.tuple([quoteSchema.extend({ base: z.literal('USD'), quote: z.literal('NGN') })])
const currencyApiSchema = z.object({ date: z.iso.date(), usd: z.object({ ngn: z.number().positive() }) })

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!response.ok)
    throw new Error(`HTTP ${response.status}`)
  return response.json()
}

async function fromFrankfurter(): Promise<Quote> {
  const [quote] = frankfurterSchema.parse(await getJson(FRANKFURTER_URL))
  return quote
}

async function fromCurrencyApi(): Promise<Quote> {
  return Promise.any(CURRENCY_API_URLS.map(async (url) => {
    const { date, usd } = currencyApiSchema.parse(await getJson(url))
    return { date, rate: usd.ngn }
  }))
}

const gap = (a: number, b: number) => Math.abs(a - b) / b

/** SOCHITEL_USD_NGN_RATE. Null when not set; NaN when set to something that isn't a rate. */
function manualRate(): number | null {
  const value = String(useRuntimeConfig().sochitelUsdNgnRate ?? '').trim()
  if (!value)
    return null
  const rate = Number(value)
  return Number.isFinite(rate) && rate > 0 ? rate : Number.NaN
}

/** The last confirmed rate, however old. */
async function lastRate(supabase: Supabase): Promise<{ rate: number, confirmedAt: number } | null> {
  // Untyped client: usd_ngn_rates joins the generated types on the next `pnpm db:types`
  const { data, error } = await (supabase as SupabaseClient)
    .from('usd_ngn_rates')
    .select('rate, confirmed_at')
    .order('confirmed_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error)
    throw new Error(`Failed to read the saved dollar rate: ${error.message}`)
  return data && { rate: Number(data.rate), confirmedAt: Date.parse(data.confirmed_at) }
}

/**
 * Saves today's rate when both sources agree and it hasn't moved too far. Throws
 * otherwise, leaving the last good rate in use. After a real move of more than 10%,
 * set SOCHITEL_USD_NGN_RATE to the new rate and sync: later rates are compared with that.
 */
export async function refreshUsdNgnRate(supabase: Supabase): Promise<number> {
  const [main, check] = await Promise.all([
    fromFrankfurter().catch((error) => { throw new Error('Frankfurter gave no usable dollar rate', { cause: error }) }),
    fromCurrencyApi().catch((error) => { throw new Error('Currency API gave no usable dollar rate', { cause: error }) }),
  ])

  for (const { date } of [main, check]) {
    if (Date.now() - Date.parse(date) > (MAX_SOURCE_AGE_DAYS + 1) * DAY_MS)
      throw new Error(`A dollar rate is from ${date}, which is too old`)
  }
  if (gap(main.rate, check.rate) > MAX_SOURCE_GAP)
    throw new Error(`The dollar rates disagree: ${main.rate} and ${check.rate}`)

  const previous = manualRate() || (await lastRate(supabase))?.rate
  if (previous && gap(main.rate, previous) > MAX_DAILY_MOVE)
    throw new Error(`The dollar rate moved from ${previous} to ${main.rate}; confirm it by setting SOCHITEL_USD_NGN_RATE`)

  const { error } = await (supabase as SupabaseClient).from('usd_ngn_rates').insert({ rate: main.rate, source_date: main.date })
  if (error)
    throw new Error(`Failed to save the dollar rate: ${error.message}`)
  return main.rate
}

/** SOCHITEL_MARGIN_PERCENT; null when unset or invalid. 0 is allowed. */
function marginPercent(): number | null {
  const value = String(useRuntimeConfig().sochitelMarginPercent ?? '').trim()
  const margin = Number(value)
  return value && Number.isFinite(margin) && margin >= 0 ? margin : null
}

/**
 * The rate and margin prices use now: SOCHITEL_USD_NGN_RATE when set, else the last
 * confirmed rate. Null when there is no margin or no recent rate: nothing from
 * Sochitel is then sold. A rate is never assumed.
 */
export async function nairaPricing(supabase: Supabase): Promise<NairaPricing | null> {
  const margin = marginPercent()
  if (margin === null)
    return null
  const manual = manualRate()
  if (manual !== null)
    return Number.isNaN(manual) ? null : { usdNgnRate: manual, marginPercent: margin }

  const saved = await lastRate(supabase)
  return saved && Date.now() - saved.confirmedAt <= MAX_RATE_AGE_DAYS * DAY_MS
    ? { usdNgnRate: saved.rate, marginPercent: margin }
    : null
}
