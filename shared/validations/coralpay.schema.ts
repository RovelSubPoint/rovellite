import { z } from 'zod'

// CoralPay ISO 8583 Response Codes
// Strict Zod validation for all recognized CoralPay response codes.

/** Valid ISO 8583 response codes from CoralPay */
export const coralPayResponseCodeSchema = z.enum(['00', '09', '68', '06', '25', '96'])

// Base Response Envelope

/** Validates the common envelope shape for all CoralPay API responses */
export const coralPayBaseResponseSchema = z.object({
  error: z.boolean(),
  status: z.string(),
  message: z.string(),
  responseCode: z.string(),
  responseData: z.unknown(),
})

// Biller Schemas
export const coralPayBillerSchema = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  groupId: z.number().optional(),
  skipValidation: z.boolean().optional().default(false),
  handleWithProductCode: z.boolean().optional().default(false),
  isRestricted: z.boolean().optional().default(false),
  hideInstitution: z.boolean().optional().default(false),
  sendSms: z.boolean().optional().default(false),
  images: z.string().optional(),
})

export const coralPayBillerResponseSchema = coralPayBaseResponseSchema.extend({
  responseData: z.array(coralPayBillerSchema),
})

// Package Schemas
export const coralPayPackageSchema = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  amount: z.number().nullable(),
  billerId: z.number(),
  hasPending: z.boolean().optional().default(false),
  sequenceNumber: z.number().optional().default(0),
})

export const coralPayPackageResponseSchema = coralPayBaseResponseSchema.extend({
  responseData: z.array(coralPayPackageSchema),
})

// Customer Lookup Schemas
export const coralPayCustomerLookupPayloadSchema = z.object({
  customerId: z.union([z.string().min(1, { error: 'Customer ID is required' }), z.number()]),
  billerSlug: z.string().min(1, { error: 'Biller slug is required' }),
  productName: z.string().optional(),
})

export const customerEnquiryPayloadSchema = z.object({
  subscriptionPlanId: z.uuid({ error: 'Invalid subscription plan ID' }),
  customerId: z.union([z.string().min(1, { error: 'Customer ID is required' }), z.number()]),
  amount: z.number().positive({ error: 'Amount must be positive' }).optional(),
})

export const coralPayCustomerDataSchema = z.object({
  billerName: z.string(),
  customer: z.object({
    firstName: z.string(),
    lastName: z.string(),
    customerName: z.string(),
    accountNumber: z.string(),
    customerType: z.string(),
    arrearsBalance: z.number(),
    address: z.string(),
    phoneNumber: z.string(),
    emailAddress: z.string(),
  }),
  paid: z.boolean(),
  statusCode: z.string(),
  minPayableAmount: z.number(),
  customerMessage: z.string().optional(),
})

export const coralPayCustomerLookupResponseSchema = coralPayBaseResponseSchema.extend({
  responseData: coralPayCustomerDataSchema,
})

// Process Payment Schemas
/** Payment channels accepted by the VAS interface (doc appendix) */
export const CORALPAY_CHANNELS = [
  'ATM',
  'BANK_TRANSFER',
  'CASH_DEPOSIT',
  'CHAT_BOT',
  'CORPORATE_IBANKING',
  'INTERNET_BANKING',
  'KIOSK',
  'MOBILE',
  'OTHERS',
  'POS',
  'USSD',
  'WEB',
] as const

/** Vend value request (VAS API v1.9.3, process-payment) */
export const coralPayProcessPaymentPayloadSchema = z.object({
  paymentReference: z.string().min(1, { error: 'Payment reference is required' }).max(100, { error: 'Payment reference must be at most 100 characters' }),
  customerId: z.union([z.string().min(1, { error: 'Customer ID is required' }), z.number()]),
  orderId: z.string().min(1).optional(),
  packageSlug: z.string().min(1, { error: 'Package slug is required' }).optional(),
  packageId: z.number().int().positive().optional(),
  channel: z.enum(CORALPAY_CHANNELS).default('WEB'),
  // Mandatory for airtime/data; the doc only exempts DSTV/GOTV (out of scope)
  amount: z.number().positive({ error: 'Amount must be greater than zero' }),
  customerName: z.string().min(1).max(300, { error: 'Customer name must be at most 300 characters' }).optional(),
  phoneNumber: z.string().min(1, { error: 'Phone number is required' }),
  email: z.email({ error: 'Valid email is required' }).optional(),
  accountNumber: z.string().min(1).optional(),
}).refine(
  data => !!data.packageSlug || data.packageId !== undefined,
  { error: 'Either packageSlug or packageId is required', path: ['packageSlug'] },
)

export const coralPayTransactionDataSchema = z.looseObject({
  paymentReference: z.string().optional(),
  transactionId: z.string().optional(),
  vendStatus: z.string().optional(),
  statusCode: z.string().optional(),
  packageName: z.string().optional(),
  narration: z.string().optional(),
  amount: z.number().optional(),
  tokenData: z.looseObject({}).optional(),
  customerMessage: z.string().optional(),
})

export const coralPayProcessPaymentResponseSchema = coralPayBaseResponseSchema.extend({
  responseData: coralPayTransactionDataSchema,
})

// Payment Lookup Schemas
export const coralPayPaymentLookupQuerySchema = z.object({
  paymentReference: z.string().optional(),
  transactionId: z.string().optional(),
}).refine(
  data => !!data.paymentReference || !!data.transactionId,
  { error: 'Either paymentReference or transactionId is required' },
)

export const coralPayPaymentLookupResponseSchema = coralPayBaseResponseSchema.extend({
  responseData: coralPayTransactionDataSchema,
})

// Inferred Types
export type CoralPayResponseCodeInput = z.input<typeof coralPayResponseCodeSchema>
export type CoralPayCustomerLookupPayloadInput = z.input<typeof coralPayCustomerLookupPayloadSchema>
export type CustomerEnquiryPayloadInput = z.input<typeof customerEnquiryPayloadSchema>
export type CoralPayProcessPaymentPayloadInput = z.input<typeof coralPayProcessPaymentPayloadSchema>
export type CoralPayPaymentLookupQueryInput = z.input<typeof coralPayPaymentLookupQuerySchema>
