// Gift card and eSIM codes are as good as cash, so orders.fulfillment_token holds them
// encrypted (AES-256-GCM). The order id is bound in: a code copied onto another
// order can't be opened.
import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { z } from 'zod'

const PREFIX = 'enc:v1:'
const IV_BYTES = 12
const TAG_BYTES = 16

const voucherSchema = z.object({
  code: z.string(),
  serial: z.string().nullable(),
  instructions: z.string().nullable(),
})

export type Voucher = z.infer<typeof voucherSchema>

/** Throws when the key is missing or not 32 bytes, so callers can check it before buying. */
export function voucherKey(): Buffer {
  const key = Buffer.from(String(useRuntimeConfig().voucherEncryptionKey ?? ''), 'base64')
  if (key.length !== 32)
    throw new Error('VOUCHER_ENCRYPTION_KEY must be 32 random bytes in base64')
  return key
}

export function sealVoucher(voucher: Voucher, orderId: string): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', voucherKey(), iv).setAAD(Buffer.from(orderId))
  const data = Buffer.concat([cipher.update(JSON.stringify(voucher), 'utf8'), cipher.final()])
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

/** The saved code, or null when it can't be opened (wrong key, wrong order, damaged). */
export function openVoucher(sealed: string | null, orderId: string): Voucher | null {
  if (!sealed?.startsWith(PREFIX))
    return null
  try {
    const bytes = Buffer.from(sealed.slice(PREFIX.length), 'base64')
    const decipher = createDecipheriv('aes-256-gcm', voucherKey(), bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
      .setAAD(Buffer.from(orderId))
      .setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
    const text = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
    return voucherSchema.parse(JSON.parse(text))
  }
  catch {
    console.error(JSON.stringify({ level: 'error', event: 'voucher.open_failed', orderId }))
    return null
  }
}
