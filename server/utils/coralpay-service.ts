// CoralPay VAS Service Layer
// Single source of truth for all CoralPay REST interactions.
// Encapsulates: authentication, HTTP transport, response validation,
// caching, and ISO 8583 response code interpretation.
//
// API route handlers delegate here — they never construct raw
// CoralPay requests themselves.

import type {
  CoralPayBaseResponse,
  CoralPayBiller,
  CoralPayCustomerData,
  CoralPayCustomerLookupPayload,
  CoralPayPackage,
  CoralPayProcessPaymentPayload,
  CoralPayTransactionData,
} from '#shared/types/coralpay'
import Buffer from 'node:buffer'
import { createError } from 'h3'
import { isFailureCode, isSuccessCode } from '#shared/types/coralpay'
import {
  coralPayCustomerLookupPayloadSchema,
  coralPayPaymentLookupQuerySchema,
  coralPayProcessPaymentPayloadSchema,
} from '#shared/validations/coralpay.schema'
import { CACHE_TTL, cacheKeys, getOrSet } from './redis-cache'

// Errors

/**
 * Thrown by `processPayment` when the request may have reached CoralPay but no
 * usable response came back (timeout, dropped connection, HTTP error).
 * The vendor may still settle the payment, so callers must poll
 * `paymentLookup` and never refund on this error.
 */
export class CoralPayOutcomeUnknownError extends Error {
  constructor(readonly paymentReference: string, options?: { cause?: unknown }) {
    super(`CoralPay outcome unknown for payment ${paymentReference}`, options)
    this.name = 'CoralPayOutcomeUnknownError'
  }
}

// Configuration

const TRAILING_SLASHES = /\/+$/

/**
 * Base URL for the CoralPay environment selected by CORALPAY_ENV:
 * - 'sandbox' (default when unset) → CORALPAY_SANDBOX_BASE_URL
 * - 'production'                   → CORALPAY_BASE_URL, never the sandbox URL
 * The selected URL must be configured; an unknown CORALPAY_ENV is rejected.
 */
function resolveCoralPayBaseUrl(config: {
  CORALPAY_ENV?: string
  CORALPAY_BASE_URL?: string
  CORALPAY_SANDBOX_BASE_URL?: string
}): string {
  const environment = (config.CORALPAY_ENV || 'sandbox').trim().toLowerCase()
  if (environment !== 'sandbox' && environment !== 'production') {
    throw createError({
      statusCode: 500,
      message: `Invalid CORALPAY_ENV "${config.CORALPAY_ENV}"; expected "sandbox" or "production"`,
    })
  }

  const [name, url] = environment === 'production'
    ? ['CORALPAY_BASE_URL', config.CORALPAY_BASE_URL]
    : ['CORALPAY_SANDBOX_BASE_URL', config.CORALPAY_SANDBOX_BASE_URL]

  const normalized = url?.trim().replace(TRAILING_SLASHES, '')
  if (!normalized) {
    throw createError({
      statusCode: 500,
      message: `CoralPay ${environment} base URL not configured (${name})`,
    })
  }
  return normalized
}

function getCoralPayConfig() {
  const config = useRuntimeConfig()
  const { CORALPAY_USERNAME, CORALPAY_PASSWORD } = config

  if (!CORALPAY_USERNAME || !CORALPAY_PASSWORD) {
    throw createError({
      statusCode: 500,
      message: 'CoralPay credentials not configured',
    })
  }

  return {
    baseUrl: resolveCoralPayBaseUrl(config),
    credentials: Buffer.Buffer.from(`${CORALPAY_USERNAME}:${CORALPAY_PASSWORD}`).toString('base64'),
  }
}

// Internal HTTP Helper

async function coralPayFetch<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST'
    body?: unknown
    timeout?: number
  } = {},
): Promise<CoralPayBaseResponse<T>> {
  const { baseUrl, credentials } = getCoralPayConfig()
  const { method = 'GET', body, timeout = 60000 } = options

  const contentType = method === 'POST' ? 'application/json' : 'text/plain'

  try {
    const response = await $fetch<CoralPayBaseResponse<T>>(`${baseUrl}${path}`, {
      method,
      headers: {
        'Authorization': `Basic ${credentials}`,
        'Content-Type': contentType,
        'Accept': 'application/json',
      },
      body: body ?? undefined,
      timeout,
    })

    return response
  }
  catch (error: any) {
    const status: number | undefined = error?.statusCode ?? error?.response?.status

    // CoralPay answers some outcomes with an HTTP error status but its normal
    // envelope (e.g. 404 + responseCode 25 "not found" on payment-lookup).
    // That is the vendor's answer, not a transport failure: return it so the
    // caller interprets it like any other response.
    if (isCoralPayEnvelope(error?.data)) {
      console.warn(`[CoralPay] ${path} answered HTTP ${status} with responseCode ${error.data.responseCode}`)
      return error.data as CoralPayBaseResponse<T>
    }

    // Status and path only: the raw message embeds the vendor URL, the body may hold PII
    console.error(`❌ [CoralPay Provider Error] Request to ${path} failed${status ? ` with HTTP ${status}` : ''}:`, status ? '' : (error?.message || error))

    if (status === 404) {
      throw createError({ statusCode: 404, message: 'CoralPay has no record for this request.', cause: error })
    }

    throw createError({
      statusCode: 502,
      message: 'Payment provider (CoralPay) is temporarily unavailable. Please try again shortly.',
      cause: error,
    })
  }
}

/** True for a body shaped like CoralPay's response envelope ({ error, responseCode, ... }). */
function isCoralPayEnvelope(data: unknown): data is CoralPayBaseResponse<unknown> {
  return typeof data === 'object' && data !== null
    && typeof (data as { responseCode?: unknown }).responseCode === 'string'
    && typeof (data as { error?: unknown }).error === 'boolean'
}

// Biller Group Methods
/**
 * Fetch billers by CoralPay group ID.
 * Cached in Redis for CACHE_TTL.BILLER_GROUP seconds.
 */
export async function getBillersByGroupId(id: number | string): Promise<CoralPayBiller[]> {
  return getOrSet(
    cacheKeys.billerGroupById(id),
    async () => {
      const response = await coralPayFetch<CoralPayBiller[]>(`/billers/group/${encodeURIComponent(id)}`)

      if (response.error === true) {
        throw createError({ statusCode: 502, message: response.message || 'Failed to fetch biller group' })
      }

      return response.responseData
    },
    CACHE_TTL.BILLER_GROUP,
  )
}

// Package Methods

/**
 * Fetch packages for a biller by slug.
 * Cached in Redis for CACHE_TTL.PACKAGES seconds.
 */
export async function getPackagesByBillerSlug(slug: string): Promise<CoralPayPackage[]> {
  return getOrSet(
    cacheKeys.packagesBySlug(slug),
    async () => {
      const response = await coralPayFetch<CoralPayPackage[]>(`/packages/biller/slug/${encodeURIComponent(slug)}`)

      // Throw (never cache) a vendor error, so the sync sees a failure rather than "no packages"
      if (response.error === true) {
        throw createError({ statusCode: 502, message: response.message || 'Failed to fetch packages' })
      }

      return response.responseData
    },
    CACHE_TTL.PACKAGES,
  )
}

//  Customer Lookup

/** Carries a vendor error response out of `getOrSet` so it is returned but never cached. */
class UncacheableLookupResponse extends Error {
  constructor(readonly response: CoralPayBaseResponse<CoralPayCustomerData>) {
    super('Customer lookup returned an error response')
    this.name = 'UncacheableLookupResponse'
  }
}

/**
 * Perform customer lookup/validation with CoralPay.
 * Successful lookups are cached for CACHE_TTL.CUSTOMER_LOOKUP seconds, keyed by
 * biller, product and customer. Error responses are returned but never cached,
 * so a transient vendor error can't stick for 10 minutes.
 */
export async function customerLookup(
  payload: CoralPayCustomerLookupPayload,
): Promise<CoralPayBaseResponse<CoralPayCustomerData>> {
  // Validate payload
  const validated = coralPayCustomerLookupPayloadSchema.parse(payload)

  const cacheKey = cacheKeys.customerLookup(
    validated.billerSlug,
    String(validated.customerId),
    validated.productName,
  )

  try {
    return await getOrSet(
      cacheKey,
      async () => {
        const response = await coralPayFetch<CoralPayCustomerData>(
          '/transactions/customer-lookup',
          { method: 'POST', body: validated },
        )
        // getOrSet never caches a thrown fetcher
        if (response.error === true) {
          throw new UncacheableLookupResponse(response)
        }
        return response
      },
      CACHE_TTL.CUSTOMER_LOOKUP,
    )
  }
  catch (error) {
    if (error instanceof UncacheableLookupResponse) {
      return error.response
    }
    throw error
  }
}

// Process Payment

/**
 * Submit a payment to CoralPay.
 * NOT cached — every call is a financial transaction.
 *
 * Failures before the request is sent (invalid payload, missing credentials)
 * throw as-is. Any failure after that throws `CoralPayOutcomeUnknownError`,
 * because the vendor may already have processed the payment.
 */
export async function processPayment(
  payload: CoralPayProcessPaymentPayload,
): Promise<CoralPayBaseResponse<CoralPayTransactionData>> {
  // Validate payload and credentials before anything is sent
  const validated = coralPayProcessPaymentPayloadSchema.parse(payload)
  getCoralPayConfig()

  try {
    return await coralPayFetch<CoralPayTransactionData>(
      '/transactions/process-payment',
      { method: 'POST', body: validated, timeout: 30000 },
    )
  }
  catch (error) {
    throw new CoralPayOutcomeUnknownError(validated.paymentReference, { cause: error })
  }
}

// Payment Lookup
/**
 * Look up a payment status by reference or transaction ID.
 * NOT cached — used for polling pending transactions.
 */
export async function paymentLookup(query: {
  paymentReference?: string
  transactionId?: string
}): Promise<CoralPayBaseResponse<CoralPayTransactionData>> {
  // Validate query
  const validated = coralPayPaymentLookupQuerySchema.parse(query)

  const params = new URLSearchParams()
  if (validated.paymentReference)
    params.append('paymentReference', validated.paymentReference)
  if (validated.transactionId)
    params.append('transactionId', validated.transactionId)

  // Path exactly as VAS API v1.9.3 writes it: trailing slash before the query
  return coralPayFetch<CoralPayTransactionData>(
    `/transactions/payment-lookup/?${params.toString()}`,
  )
}

// Vend Outcome Interpretation (VAS API v1.9.3)

type VendSignal = 'SUCCESS' | 'FAILED' | 'PENDING'

/** 00 succeeded, 06 failed; 09/68 pending and 25/96 are requeried too (doc: never reverse on them). */
function codeSignal(code: string): VendSignal {
  if (isSuccessCode(code))
    return 'SUCCESS'
  return isFailureCode(code) ? 'FAILED' : 'PENDING'
}

function vendStatusSignal(vendStatus: string): VendSignal {
  const status = vendStatus.toUpperCase()
  if (status === 'CONFIRMED')
    return 'SUCCESS'
  return status === 'FAILED' ? 'FAILED' : 'PENDING' // PENDING, AWAITING_SERVICE_PROVIDER, unknown
}

/** The vended token for billers that return one (`tokenData.stdToken.value`, e.g. Discos). */
export function extractVendToken(data: CoralPayTransactionData | null | undefined): string | undefined {
  const value = data?.tokenData?.stdToken?.value
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Interpret a vend (process-payment) or vend enquiry (payment-lookup) response.
 * Used by the fulfillment task to decide: complete, poll, or rollback.
 *
 * The vend signals are `responseData.vendStatus` and the vend code
 * (`responseData.statusCode`, else the envelope `responseCode`):
 * - COMPLETE — `error: false`, code 00 AND `vendStatus: CONFIRMED` (the doc makes
 *              vendStatus mandatory; 00 alone is never proof of delivery)
 * - FAIL     — every signal says failure (06 / FAILED): the only refundable outcome
 * - POLL     — anything else: pending, 25, 96, unknown, conflicting signals, or a
 *              `paymentReference` that isn't the one we sent
 */
export function interpretResponse(
  response: CoralPayBaseResponse<CoralPayTransactionData>,
  expectedPaymentReference?: string,
): {
  action: 'COMPLETE' | 'POLL' | 'FAIL'
  code: string
  message: string
  customerMessage?: string
  transactionId?: string
  token?: string
} {
  const data = response.responseData
  const code = data?.statusCode || response.responseCode || ''
  const customerMessage = data?.customerMessage || response.message
  const transactionId = data?.transactionId
  const token = extractVendToken(data)
  const result = { code, message: response.message, customerMessage, transactionId, token }

  // The doc requires the echoed reference to equal ours; a different one is not our vend
  if (expectedPaymentReference && data?.paymentReference && data.paymentReference !== expectedPaymentReference) {
    return { ...result, action: 'POLL', message: `Payment reference mismatch: expected ${expectedPaymentReference}, got ${data.paymentReference}` }
  }

  const hasVendStatus = typeof data?.vendStatus === 'string' && data.vendStatus.length > 0
  const signals = [codeSignal(code)]
  if (hasVendStatus)
    signals.push(vendStatusSignal(data!.vendStatus as string))

  if (response.error === false && hasVendStatus && signals.every(s => s === 'SUCCESS')) {
    return { ...result, action: 'COMPLETE' }
  }

  if (signals.every(s => s === 'FAILED')) {
    return { ...result, action: 'FAIL', message: customerMessage || response.message }
  }

  // Not definitely settled — keep polling. Refunding here could pay the customer
  // twice if the vendor settles later.
  return { ...result, action: 'POLL', message: response.message || `Unsettled response code: ${code || '(none)'}` }
}
