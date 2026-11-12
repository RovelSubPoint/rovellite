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

// ── Network prefix hint ─────────────────────────────────────────────────────
//
// NOTE FOR FRONTEND ENGINEERS — reuse this, don't copy it:
//   import { networkPrefixMismatch } from '#shared/validations/phone'
//   const hint = networkPrefixMismatch(phoneInput, selectedBiller.slug) // 'MTN' | 'AIRTEL' | 'GLO' | '9MOBILE'
//   if (hint) showSoftWarning(hint.message) // e.g. "Continue anyway" + "Change network"
// It is a HINT, never a validation error: since 2013 Nigerian numbers can be
// ported between networks and keep their prefix, so a mismatch may be a valid
// ported line. Never disable the buy button on it. The server computes the same
// hint (checkout response `networkWarning` / `networkWarnings`) from this code.

/** A telco as identified by the catalog's public biller slug (catalog-taxonomy.ts CATALOG). */
export type NgNetwork = 'MTN' | 'AIRTEL' | 'GLO' | '9MOBILE'

const NETWORK_NAMES: Record<NgNetwork, string> = { 'MTN': 'MTN', 'AIRTEL': 'Airtel', 'GLO': 'Glo', '9MOBILE': '9mobile' }

/**
 * Original allocation of 4-digit prefixes (local form). Prefixes not listed
 * (e.g. 0702 shared ranges, newer allocations) yield no hint. Extend as needed.
 */
const NETWORK_PREFIXES: Record<NgNetwork, readonly string[]> = {
  'MTN': ['0703', '0704', '0706', '0707', '0803', '0806', '0810', '0813', '0814', '0816', '0903', '0906', '0913', '0916'],
  'AIRTEL': ['0701', '0708', '0802', '0808', '0812', '0901', '0902', '0904', '0907', '0911', '0912'],
  'GLO': ['0705', '0805', '0807', '0811', '0815', '0905', '0915'],
  '9MOBILE': ['0809', '0817', '0818', '0908', '0909'],
}

const PREFIX_TO_NETWORK = new Map<string, NgNetwork>(
  (Object.entries(NETWORK_PREFIXES) as [NgNetwork, readonly string[]][])
    .flatMap(([network, prefixes]) => prefixes.map(prefix => [prefix, network] as const)),
)

/** The network that originally issued this number's prefix, or null (invalid number or unlisted prefix). */
export function detectNgNetworkByPrefix(raw: string): NgNetwork | null {
  const phone = normalizeNgMobile(raw)
  return phone ? PREFIX_TO_NETWORK.get(phone.slice(0, 4)) ?? null : null
}

export interface NetworkPrefixMismatch {
  code: 'NETWORK_PREFIX_MISMATCH'
  selectedNetwork: NgNetwork
  prefixNetwork: NgNetwork
  message: string
}

/**
 * A soft warning when the number's prefix belongs to another network than the
 * one selected; null when they match, the network is unknown, or the prefix is unlisted.
 */
export function networkPrefixMismatch(raw: string, selectedNetwork: string | null | undefined): NetworkPrefixMismatch | null {
  const selected = selectedNetwork?.toUpperCase() as NgNetwork | undefined
  if (!selected || !(selected in NETWORK_PREFIXES))
    return null
  const prefixNetwork = detectNgNetworkByPrefix(raw)
  if (!prefixNetwork || prefixNetwork === selected)
    return null
  return {
    code: 'NETWORK_PREFIX_MISMATCH',
    selectedNetwork: selected,
    prefixNetwork,
    message: `This number looks like a ${NETWORK_NAMES[prefixNetwork]} number, but ${NETWORK_NAMES[selected]} was selected. If the number was ported to ${NETWORK_NAMES[selected]} this is fine; otherwise the purchase may fail.`,
  }
}
