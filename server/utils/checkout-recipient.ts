import type { CheckoutPlan } from './checkout-pricing'
import { createError } from 'h3'
import { normalizeNgMobile } from '#shared/validations/phone'

// Checkout Recipient — what a plan is bought for, checked BEFORE the debit RPC
// so a bad recipient is a 400, not a vendor failure after the wallet was charged.

/**
 * Returns the target to store on the order and send to the vendor.
 * - Telco plans (airtime/data): a Nigerian mobile number in any common format
 *   (0803…, 803…, 234803…, +234803…), normalised to local `0803xxxxxxx`.
 *   Anything else is a 400. The network isn't checked: numbers are ported.
 * - Other plans (ISP accounts, meters, smartcards): passed through trimmed.
 */
export function resolveCheckoutTarget(plan: Pick<CheckoutPlan, 'name' | 'billerCategory'>, target: string): string {
  const trimmed = target.trim()
  if (plan.billerCategory !== 'telco')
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
