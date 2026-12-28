import crypto from 'node:crypto'

/** How a BVN is stored and compared (`bvn_verifications.bvn_hash`). The raw value is never persisted. */
export function hashBvn(bvn: string): string {
  return crypto.createHash('sha256').update(bvn).digest('hex')
}
