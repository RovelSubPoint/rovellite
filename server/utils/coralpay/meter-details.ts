import type { Json } from '~~/types/supabase-schema'

export interface MeterDetails {
  units: string | null
  unitsType: string | null
  /** Key change tokens. When present, the customer enters kct1, then kct2, then the main token. */
  kct1: string | null
  kct2: string | null
}

function field(source: Json | undefined, ...names: string[]): string | null {
  if (typeof source !== 'object' || source === null || Array.isArray(source))
    return null
  for (const name of names) {
    const value = source[name]
    if ((typeof value === 'string' && value.trim()) || typeof value === 'number')
      return String(value).trim()
  }
  return null
}

/**
 * CoralPay's own message to the customer on a completed order ("Your payment of … was
 * successful. Token: …"). The only place a service without a token field can show its result.
 */
export function readCustomerMessage(vendorResponse: Json): string | null {
  return field(vendorResponse, 'customerMessage')
}

/**
 * What an electricity customer needs besides the main token, read from the
 * CoralPay reply stored on a completed order. Null for anything else. Picks named
 * fields only: the rest of the reply (our CoralPay balance, customer data) stays private.
 */
export function readMeterDetails(vendorResponse: Json): MeterDetails | null {
  if (typeof vendorResponse !== 'object' || vendorResponse === null || Array.isArray(vendorResponse))
    return null
  const tokenData = vendorResponse.tokenData
  if (typeof tokenData !== 'object' || tokenData === null || Array.isArray(tokenData))
    return null

  const details: MeterDetails = {
    units: field(tokenData.stdToken, 'units'),
    unitsType: field(tokenData.stdToken, 'unitsType'),
    // Some replies only carry the older names for the same two tokens
    kct1: field(tokenData, 'kct1', 'resetToken'),
    kct2: field(tokenData, 'kct2', 'configureToken'),
  }
  return details.units || details.kct1 || details.kct2 ? details : null
}
