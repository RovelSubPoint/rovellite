import { z } from 'zod'

/** PalmPay "Virtual Account Order Status" (not the same values as its other order types). */
export const PALMPAY_VA_ORDER_STATUS = { SUCCESS: 1, FAILED: 2 } as const

/**
 * PalmPay webhook payload schema — matches the FLAT structure PalmPay actually sends.
 *
 * Sample real payload from PalmPay:
 * {
 *   orderNo, payerAccountNo, orderStatus, payerBankName, updateTime,
 *   sessionId, virtualAccountName, reference, orderAmount, createdTime,
 *   currency, payerAccountName, virtualAccountNo, appId, sign
 * }
 */
export const palmpayWebhookSchema = z.object({
  orderNo: z.string().trim().min(1, 'orderNo is required'),
  payerAccountNo: z.string().optional().default(''),
  orderStatus: z.union([z.string().min(1), z.number()]).transform(Number),
  payerBankName: z.string().optional().default(''),
  updateTime: z.number().optional(),
  sessionId: z.string().optional().default(''),
  virtualAccountName: z.string().optional().default(''),
  reference: z.string().optional().default(''),
  /** Integer kobo: 100 = NGN 1 */
  orderAmount: z.union([z.string(), z.number()]).transform(Number).pipe(z.number().int().positive()),
  createdTime: z.number().optional(),
  currency: z.string().optional().default('NGN'),
  payerAccountName: z.string().optional().default(''),
  virtualAccountNo: z.string().min(1, 'virtualAccountNo is required'),
  appId: z.string().optional().default(''),
  sign: z.string().optional().default(''),
}).transform(payload => ({
  /** Normalized fields used by processVirtualAccountCredit */
  virtualAccountNo: payload.virtualAccountNo,
  orderStatus: payload.orderStatus,
  /** Naira */
  amount: payload.orderAmount / 100,
  /** PalmPay's unique order number. Its `reference` is free text from the payer and can repeat. */
  reference: payload.orderNo,
  description: payload.payerAccountName
    ? `Credit from ${payload.payerAccountName} (${payload.payerBankName})`
    : 'Credit from Virtual Account',
  /** Full raw payload for metadata storage */
  rawPayload: payload,
}))
