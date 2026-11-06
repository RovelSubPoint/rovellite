import type { PlanMetadata } from './plan-helpers'
import type { createAdminSupabaseClient } from './supabase'
import { createError } from 'h3'
import { isVariableAmountPlan, safePrice } from './plan-helpers'

// Checkout Pricing — single source of truth for what a plan costs at checkout.
//
// Fixed-price plans are charged plan.price from the database, never a client
// amount. Variable-price plans (airtime, electricity tokens, …) are charged the
// customer's amount, subject to MIN_VARIABLE_AMOUNT. Every debit path calls this
// BEFORE the debit RPC, so the wallet debit, order amount, transaction row and
// CoralPay request all use the same validated value.

/** Smallest amount a customer may enter for a variable-price plan (NGN). */
export const MIN_VARIABLE_AMOUNT = 50

/** Naira → integer kobo, so money is compared without floating-point error. */
export function toKobo(amount: number): number {
  return Math.round(amount * 100)
}

/** Rounds naira to 2 decimal places (kobo precision). */
export function roundNaira(amount: number): number {
  return toKobo(amount) / 100
}

function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`
}

export interface CheckoutPlan {
  id: string
  name: string
  price: number
  isVariableAmount: boolean
  isActive: boolean
}

/**
 * Returns the one amount a checkout may charge for `plan`.
 * - Fixed price: plan.price. A client amount is optional, but if sent it must
 *   equal the price exactly (to the kobo) — a different amount is a 400, never
 *   silently corrected, so a tampered request is visible.
 * - Variable price: the client amount, required and >= MIN_VARIABLE_AMOUNT,
 *   rounded to kobo. The catalog price (usually 0) is never used.
 * Throws an H3 400 error; callers let `handleUtilityError` map it.
 */
export function resolveCheckoutAmount(
  plan: Pick<CheckoutPlan, 'name' | 'price' | 'isVariableAmount'>,
  clientAmount: number | null | undefined,
): number {
  const hasClientAmount = clientAmount !== undefined && clientAmount !== null

  if (!plan.isVariableAmount) {
    if (hasClientAmount && toKobo(clientAmount) !== toKobo(plan.price)) {
      throw createError({
        statusCode: 400,
        message: `Amount ${formatNaira(clientAmount)} does not match the price of "${plan.name}" (${formatNaira(plan.price)}). Fixed-price plans are charged their listed price; omit the amount or send the exact price.`,
      })
    }
    return roundNaira(plan.price)
  }

  if (!hasClientAmount) {
    throw createError({
      statusCode: 400,
      message: `An amount is required for variable-price subscription plans (minimum ${MIN_VARIABLE_AMOUNT} NGN)`,
    })
  }

  if (!Number.isFinite(clientAmount) || clientAmount < MIN_VARIABLE_AMOUNT) {
    throw createError({
      statusCode: 400,
      message: `Subscription amount must be at least ${MIN_VARIABLE_AMOUNT} NGN`,
    })
  }

  return roundNaira(clientAmount)
}

/**
 * Loads the plans a checkout refers to, keyed by id.
 * Throws 404 for an unknown plan and 400 for an inactive one, so nothing is
 * debited for a plan we don't sell.
 */
export async function loadCheckoutPlans(
  supabase: ReturnType<typeof createAdminSupabaseClient>,
  planIds: string[],
): Promise<Map<string, CheckoutPlan>> {
  const uniqueIds = [...new Set(planIds)]

  const { data, error } = await supabase
    .from('subscription_plans')
    .select('id, name, price, is_active, metadata')
    .in('id', uniqueIds)

  if (error) {
    throw createError({ statusCode: 500, message: 'Failed to load subscription plan pricing' })
  }

  const plans = new Map<string, CheckoutPlan>()
  for (const row of data ?? []) {
    const price = safePrice(row.price)
    plans.set(row.id, {
      id: row.id,
      name: row.name,
      price,
      isVariableAmount: isVariableAmountPlan(price, (row.metadata ?? {}) as PlanMetadata),
      isActive: row.is_active,
    })
  }

  for (const id of uniqueIds) {
    const plan = plans.get(id)
    if (!plan) {
      throw createError({ statusCode: 404, message: 'Subscription plan not found' })
    }
    if (!plan.isActive) {
      throw createError({ statusCode: 400, message: `Subscription plan "${plan.name}" is not active` })
    }
  }

  return plans
}
