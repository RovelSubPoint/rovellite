// CoralPay VAS API Types
// Fully typed interfaces for CoralPay ISO 8583 response codes,
// API request/response payloads, and domain models.
//
import type { z } from 'zod'
import type { coralPayProcessPaymentPayloadSchema } from '#shared/validations/coralpay.schema'

// Base API Response

/** Common envelope for all CoralPay API responses */
export interface CoralPayBaseResponse<T = unknown> {
  error: boolean
  status: string
  message: string
  responseCode: string
  responseData: T
}

// Biller Types

/** A single biller in CoralPay's biller catalog */
export interface CoralPayBiller {
  id: number
  name: string
  slug: string
  groupId: number
  skipValidation: boolean
  handleWithProductCode: boolean
  isRestricted: boolean
  hideInstitution: boolean
  sendSms: boolean
  images?: string
}

// Package Types

/** A biller package/plan in CoralPay */
export interface CoralPayPackage {
  id: number
  name: string
  slug: string
  amount: number | null
  billerId: number
  hasPending: boolean
  sequenceNumber: number
}

// Customer Lookup

/** Payload for customer-lookup POST request */
export interface CoralPayCustomerLookupPayload {
  customerId: string | number
  billerSlug: string
  productName?: string
}

/** Customer details from lookup response */
export interface CoralPayCustomerData {
  billerName: string
  customer: {
    firstName: string
    lastName: string
    customerName: string
    accountNumber: string
    customerType: string
    arrearsBalance: number
    address: string
    phoneNumber: string
    emailAddress: string
  }
  paid: boolean
  statusCode: string
  minPayableAmount: number
  customerMessage?: string
}

// Process Payment

/** Payload for process-payment POST request — inferred from its Zod schema (single source of truth) */
export type CoralPayProcessPaymentPayload = z.input<typeof coralPayProcessPaymentPayloadSchema>

/** Vend statuses (VAS API v1.9.3 appendix) */
export type CoralPayVendStatus = 'CONFIRMED' | 'PENDING' | 'FAILED' | 'AWAITING_SERVICE_PROVIDER'

/** Vended token, returned for some billers (e.g. Discos) */
export interface CoralPayTokenData {
  stdToken?: { value?: string, [key: string]: unknown }
  [key: string]: unknown
}

/** `responseData` of a vend (process-payment) or vend enquiry (payment-lookup) */
export interface CoralPayTransactionData {
  paymentReference?: string
  transactionId?: string
  vendStatus?: CoralPayVendStatus | (string & {})
  statusCode?: string
  packageName?: string
  narration?: string
  amount?: number
  tokenData?: CoralPayTokenData
  customerMessage?: string
  [key: string]: unknown
}
