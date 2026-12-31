import type { VendStage, VendStatus } from '#server/utils/fulfillment/types'
// What a Sochitel reply means. Every rule comes from their API docs (POST and GET
// /transaction, appendix 5.1 and 5.3). Where the docs leave doubt, the order is
// rechecked or held for review, never refunded.
import type { SochitelReply } from './client'
import { z } from 'zod'

const textSchema = z.coerce.string().transform(text => text.trim())
const transactionSchema = z.object({
  id: textSchema.optional(),
  reference: textSchema.optional(),
  status: textSchema,
  pin: z.union([z.literal(false), z.null(), z.object({ number: textSchema.nullish(), serial: textSchema.nullish(), instructions: z.string().nullish() })]).optional(),
  instructions: z.string().nullish(),
})

export interface SochitelClassification {
  status: VendStatus
  /** The transaction status, or `E<code>` for an API error without a transaction */
  code: string
  transactionId: string | null
  voucher: { code: string, serial: string | null, instructions: string | null } | null
  reason: string
}

/** Purchase errors the docs mark "Transaction created: No", plus requests refused at sign-in (2-15). */
const NOTHING_BOUGHT = new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 101, 102, 105, 106, 107, 108, 109, 110, 111])

const ESIM_CODE = /LPA:1\$/i

const PENDING_STATUSES = new Set(['9', '46'])

/**
 * Final failures (error type 2). Left out on purpose, so held for review: 1 and 14
 * (unknown error), 15 (reference already used), 27, 41 (abandoned, "contact support
 * on status"), 48 and 50 (communication error), 59 (manual verification), 71 (no
 * response from operator). The code may have been issued in those.
 */
const FAILED_STATUSES = new Set([
  ...['2', '3', '4', '6', '7', '8', '13', '20', '24', '29', '32', '35', '36', '37', '39', '42', '43', '53', '56', '57', '58'],
  ...['60', '61', '63', '65', '66', '67', '68', '70', '72', '73', '74', '75', '76', '77'],
])

export function classifySochitelReply({ httpStatus, body }: SochitelReply, reference: string, stage: VendStage): SochitelClassification {
  const parsed = transactionSchema.safeParse(body.response)
  const detail = body.sysMsg ? `: ${body.sysMsg.slice(0, 200)}` : ''

  if (!parsed.success) {
    const result = (status: VendStatus, reason: string): SochitelClassification =>
      ({ status, code: `E${body.sysErr}`, transactionId: null, voucher: null, reason: `Sochitel error ${body.sysErr} (HTTP ${httpStatus})${detail}. ${reason}` })

    if (stage === 'payment-lookup')
      return body.sysErr === 18 ? result('REVIEW_REQUIRED', 'Sochitel has no record of this purchase') : result('PENDING', 'The check gave no answer')
    // 16 is "no transaction created" only with HTTP 503. 104 may mean the first request did get through
    if (NOTHING_BOUGHT.has(body.sysErr) || (body.sysErr === 16 && httpStatus === 503))
      return result('FAILED', 'Nothing was bought')
    return result('PENDING', 'Outcome not known yet')
  }

  const transaction = parsed.data
  const pin = transaction.pin || null
  // The docs put instructions at the top level; real replies have them inside `pin`
  const instructions = pin?.instructions?.trim() || transaction.instructions?.trim() || null
  // An eSIM's number is only "See instructions": the code itself is in the text
  const voucher = pin?.number || (instructions && ESIM_CODE.test(instructions))
    ? { code: pin?.number || '', serial: pin?.serial || null, instructions }
    : null
  const result = (status: VendStatus, reason: string): SochitelClassification => ({
    status,
    code: transaction.status,
    transactionId: transaction.id || null,
    voucher: status === 'SUCCESS' ? voucher : null,
    reason: `Sochitel status ${transaction.status}${detail}. ${reason}`,
  })

  if (transaction.reference && transaction.reference.toLowerCase() !== reference.toLowerCase())
    return result('REVIEW_REQUIRED', 'The reply is for a different purchase')
  if (transaction.status === '0') {
    if (body.sysErr !== 0)
      return result('REVIEW_REQUIRED', `Success with error ${body.sysErr}`)
    return voucher ? result('SUCCESS', 'Delivered') : result('REVIEW_REQUIRED', 'Successful, but no code was sent')
  }
  if (PENDING_STATUSES.has(transaction.status))
    return result('PENDING', 'Still in progress')
  if (FAILED_STATUSES.has(transaction.status) && !voucher)
    return result('FAILED', 'The purchase failed')
  return result('REVIEW_REQUIRED', 'The docs do not settle whether the code was issued')
}
