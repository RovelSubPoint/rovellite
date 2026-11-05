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
import { isFailureCode, isPendingCode, isSuccessCode } from '#shared/types/coralpay'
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

function getCoralPayConfig() {
  const { CORALPAY_USERNAME, CORALPAY_PASSWORD } = useRuntimeConfig()

  if (!CORALPAY_USERNAME || !CORALPAY_PASSWORD) {
    throw createError({
      statusCode: 500,
      message: 'CoralPay credentials not configured',
    })
  }

  return {
    baseUrl: 'https://sandbox1.coralpay.com/coralpay-vas/api',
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
    // If it's already an H3 HTTP error, rethrow directly
    if (typeof error === 'object' && error !== null && 'statusCode' in error) {
      throw error
    }

    console.error(`❌ [CoralPay Provider Error] Request to ${path} failed:`, error?.message || error)

    throw createError({
      statusCode: 502,
      message: 'Payment provider (CoralPay) is temporarily unavailable. Please try again shortly.',
      cause: error,
    })
  }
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

  return coralPayFetch<CoralPayTransactionData>(
    `/transactions/payment-lookup?${params.toString()}`,
  )
}

// ISO 8583 Response Interpretation
/**
 * Interpret a CoralPay response and determine the appropriate action.
 * Used by the fulfillment task to decide: complete, poll, or rollback.
 */
export function interpretResponse(response: CoralPayBaseResponse<CoralPayTransactionData>): {
  action: 'COMPLETE' | 'POLL' | 'FAIL'
  code: string
  message: string
  customerMessage?: string
  transactionId?: string
  token?: string
} {
  const code = response.responseCode || response.responseData?.statusCode || ''
  const customerMessage = response.responseData?.customerMessage || response.message
  const transactionId = response.responseData?.transactionId
  const token = response.responseData?.token || response.responseData?.rechargeToken

  if (isSuccessCode(code) && response.error === false) {
    return { action: 'COMPLETE', code, message: response.message, customerMessage, transactionId, token }
  }

  if (isPendingCode(code)) {
    return { action: 'POLL', code, message: response.message, customerMessage, transactionId, token }
  }

  if (isFailureCode(code)) {
    return { action: 'FAIL', code, message: customerMessage || response.message, customerMessage, transactionId, token }
  }

  // Unknown or missing code — the outcome is not known, so keep polling.
  // Refunding here could pay the customer twice if the vendor settles later.
  return {
    action: 'POLL',
    code,
    message: response.message || `Unknown response code: ${code || '(none)'}`,
    customerMessage,
    transactionId,
    token,
  }
}
