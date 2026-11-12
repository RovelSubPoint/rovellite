// Nigerian phone numbers — one place for the cleanup rules, shared by signup
// (users.phone_number, stored E.164) and airtime/data recipients (sent to the
// vendor in local form, the format CoralPay sandbox accepted).

const PHONE_CLEANUP = /[^0-9+]/g

/** `+234` followed by 10 digits — the users.phone_number format (CHECK constraint). */
export const NG_E164_PHONE = /^\+234\d{10}$/

/** The 10 digits after the trunk 0 of a Nigerian mobile number: 070x, 080x, 081x, 090x, 091x. */
const NG_MOBILE_NATIONAL = /^[789][01]\d{8}$/

/**
 * Cleans a typed Nigerian number (`0803…`, `803…`, `234803…`, `+234803…`,
 * spaces and dashes allowed) into `+234…`. Not validated: check with NG_E164_PHONE.
 */
export function toNgE164(raw: string): string {
  const cleaned = raw.replace(PHONE_CLEANUP, '')
  if (cleaned.startsWith('0'))
    return `+234${cleaned.slice(1)}`
  if (cleaned.startsWith('234'))
    return `+${cleaned}`
  if (!cleaned.startsWith('+'))
    return `+234${cleaned}`
  return cleaned
}

/** Canonical local form (`0803xxxxxxx`) of a Nigerian mobile number, or null when it isn't one. */
export function normalizeNgMobile(raw: string): string | null {
  const e164 = toNgE164(raw)
  if (!NG_E164_PHONE.test(e164))
    return null
  const national = e164.slice(4)
  return NG_MOBILE_NATIONAL.test(national) ? `0${national}` : null
}
