import type { NetworkPrefixMismatch } from '#shared/validations/phone'
import type { CheckoutPlan } from './checkout-pricing'
import { createError } from 'h3'
import { networkPrefixMismatch, normalizeNgMobile } from '#shared/validations/phone'

// Checkout Recipient — what a plan is bought for, checked BEFORE the debit RPC
// so a bad recipient is a 400, not a vendor failure after the wallet was charged.

/** billers.category values bought for a phone number. Sochitel requires one for every purchase. */
const PHONE_CATEGORIES = new Set(['telco', 'giftcard', 'esim'])

/**
 * Returns the target to store on the order and send to the vendor.
 * - Telco plans (airtime/data), gift cards and eSIMs: a Nigerian mobile number in any common format
 *   (0803…, 803…, 234803…, +234803…), normalised to local `0803xxxxxxx`.
 *   Anything else is a 400. The network isn't checked: numbers are ported.
 * - Other plans (ISP accounts, meters, smartcards): passed through trimmed.
 */
export function resolveCheckoutTarget(plan: Pick<CheckoutPlan, 'name' | 'billerCategory'>, target: string): string {
  const trimmed = target.trim()
  if (!PHONE_CATEGORIES.has(plan.billerCategory ?? ''))
    return trimmed

  const phone = normalizeNgMobile(trimmed)
  if (!phone) {
    throw createError({
      statusCode: 400,
      message: `"${trimmed}" is not a valid Nigerian mobile number for "${plan.name}". Use a number like 08031234567.`,
    })
  }
  return phone
}

/**
 * Soft hint for a telco plan whose recipient's prefix belongs to another
 * network. NEVER blocks: ported numbers keep their prefix. Returned to the
 * client and logged (prefix only — never the full number) so wrong-network
 * failures can be traced. Same logic the frontend uses (shared/validations/phone.ts).
 */
export function checkoutNetworkWarning(
  plan: Pick<CheckoutPlan, 'id' | 'billerCategory' | 'billerSlug'>,
  target: string,
): NetworkPrefixMismatch | null {
  if (plan.billerCategory !== 'telco')
    return null

  const warning = networkPrefixMismatch(target, plan.billerSlug)
  if (warning) {
    console.warn(JSON.stringify({
      event: 'checkout.network_prefix_mismatch',
      planId: plan.id,
      prefix: target.slice(0, 4),
      selectedNetwork: warning.selectedNetwork,
      prefixNetwork: warning.prefixNetwork,
    }))
  }
  return warning
}
