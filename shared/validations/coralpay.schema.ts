import { z } from 'zod'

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

// Payment Lookup Schemas
export const coralPayPaymentLookupQuerySchema = z.object({
  paymentReference: z.string().optional(),
  transactionId: z.string().optional(),
}).refine(
  data => !!data.paymentReference || !!data.transactionId,
  { error: 'Either paymentReference or transactionId is required' },
)
