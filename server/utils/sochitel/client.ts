// Sochitel (ARTX) REST client: the only place a Sochitel request is built and signed.
// Docs: https://clientportal.sochitel.com/apidoc.html
import type { KeyObject } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { createHash, createPrivateKey, randomInt, sign } from 'node:crypto'
import { z } from 'zod'
import { describeError } from '#server/utils/error-handler'

const READ_TIMEOUT_MS = 20_000
/** The operators list is several MB */
const CATALOG_TIMEOUT_MS = 90_000
const PURCHASE_TIMEOUT_MS = 45_000
const TRAILING_SLASHES = /\/+$/

const envelopeSchema = z.object({
  sysErr: z.coerce.number(),
  sysId: z.coerce.string().optional(),
  sysMsg: z.coerce.string().optional(),
  response: z.unknown().optional(),
})

export type SochitelEnvelope = z.infer<typeof envelopeSchema>
export interface SochitelReply { httpStatus: number, body: SochitelEnvelope }

/** No usable answer (timeout, network, not Sochitel's JSON). For a purchase: the outcome is unknown. */
export class SochitelNoReplyError extends Error {
  override name = 'SochitelNoReplyError'
}

/** Sochitel answered with an error code. */
export class SochitelApiError extends Error {
  override name = 'SochitelApiError'
  constructor(readonly code: number, readonly httpStatus: number, detail?: string) {
    super(`Sochitel error ${code} (HTTP ${httpStatus})${detail ? `: ${detail}` : ''}`)
  }
}

interface SochitelConfig { baseUrl: string, userId: string, privateKey: KeyObject }

/** Throws when a setting is missing or the key is unreadable. Never puts a value in the message. */
export function sochitelConfig(): SochitelConfig {
  const { sochitelBaseUrl, sochitelUserId, sochitelPrivateKeyBase64 } = useRuntimeConfig()
  const missing = Object.entries({
    SOCHITEL_BASE_URL: sochitelBaseUrl,
    SOCHITEL_USER_ID: sochitelUserId,
    SOCHITEL_PRIVATE_KEY_BASE64: sochitelPrivateKeyBase64,
  }).filter(([, value]) => !value).map(([name]) => name)
  if (missing.length > 0)
    throw new Error(`Sochitel is not configured: ${missing.join(', ')} not set`)

  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(Buffer.from(String(sochitelPrivateKeyBase64), 'base64').toString('utf8'))
  }
  catch {
    throw new Error('SOCHITEL_PRIVATE_KEY_BASE64 is not a base64-encoded PEM private key')
  }
  return { baseUrl: String(sochitelBaseUrl).replace(TRAILING_SLASHES, ''), userId: String(sochitelUserId), privateKey }
}

/** 18 digits: UTC weekday (1 Monday to 7 Sunday), then 17 random digits. */
function createNonce(now: Date): string {
  let nonce = String(now.getUTCDay() || 7)
  while (nonce.length < 18)
    nonce += randomInt(10)
  return nonce
}

/** The signed headers for one request. The signature covers the path with its query, the host and the body digest. */
export function signedHeaders(method: 'GET' | 'POST', url: URL, body: string, config: Pick<SochitelConfig, 'userId' | 'privateKey'>, now = new Date()): Record<string, string> {
  const date = now.toUTCString().replace('GMT', '+0000')
  const nonce = createNonce(now)
  const digest = `SHA-256=${createHash('sha256').update(body, 'utf8').digest('base64')}`
  const toSign = [
    `(request-target): ${method.toLowerCase()} ${url.pathname}${url.search}`,
    `host: ${url.host}`,
    `date: ${date}`,
    `nonce: ${nonce}`,
    `digest: ${digest}`,
  ].join('\n')
  const signature = sign('sha256', Buffer.from(toSign), config.privateKey).toString('base64')
  return {
    Date: date,
    Nonce: nonce,
    Digest: digest,
    Authorization: `Signature keyId="${config.userId}", algorithm="rsa-sha256", headers="(request-target) host date nonce digest", signature="${signature}"`,
  }
}

/** One request, never retried here. Configuration errors throw before anything is sent. */
async function send(method: 'GET' | 'POST', path: string, timeoutMs: number, payload?: Record<string, string>): Promise<SochitelReply> {
  const config = sochitelConfig()
  const url = new URL(config.baseUrl + path)
  const body = payload ? JSON.stringify(payload) : ''
  const headers = signedHeaders(method, url, body, config)

  let httpStatus: number
  let text: string
  try {
    const response = await fetch(url, {
      method,
      headers: { ...headers, Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      ...(payload ? { body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    httpStatus = response.status
    text = await response.text()
  }
  catch (error) {
    throw new SochitelNoReplyError(`No reply from Sochitel: ${describeError(error)}`)
  }

  try {
    return { httpStatus, body: envelopeSchema.parse(JSON.parse(text)) }
  }
  catch {
    // The text is left out: a purchase reply can hold a card code
    throw new SochitelNoReplyError(`Sochitel sent an unreadable reply (HTTP ${httpStatus})`)
  }
}

/** A read whose errors are thrown as SochitelApiError. */
async function read(path: string, timeoutMs = READ_TIMEOUT_MS): Promise<unknown> {
  const { httpStatus, body } = await send('GET', path, timeoutMs)
  if (body.sysErr !== 0)
    throw new SochitelApiError(body.sysErr, httpStatus, body.sysMsg)
  return body.response
}

const balanceSchema = z.object({ balance: z.coerce.number(), currency: z.string() })

export async function getSochitelBalance() {
  return balanceSchema.parse(await read('/balance'))
}

/** Every operator with its products, unparsed. */
export function getOperators(): Promise<unknown> {
  return read('/operators', CATALOG_TIMEOUT_MS)
}

/** One operator with its products, unparsed. */
export function getOperator(operatorId: string): Promise<unknown> {
  return read(`/operators/${encodeURIComponent(operatorId)}`)
}

/** Field names from the docs; all values are strings there. */
export interface SochitelPurchase extends Record<string, string> {
  operator: string
  product: string
  recipient: string
  amount: string
  currency: string
  reference: string
}

/** Spends money. Throws SochitelNoReplyError when the outcome is unknown; never retry it. */
export function postTransaction(purchase: SochitelPurchase): Promise<SochitelReply> {
  return send('POST', '/transaction', PURCHASE_TIMEOUT_MS, purchase)
}

export function getTransaction(reference: string): Promise<SochitelReply> {
  return send('GET', `/transaction/user/${encodeURIComponent(reference)}`, READ_TIMEOUT_MS)
}
