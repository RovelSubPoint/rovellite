import type { CoralPayPackage } from '#shared/types/coralpay'
// Asks CoralPay about a purchase before any money moves: is the price still
// right, and does the customer number exist? Runs after the pricing and
// recipient rules and before the debit RPC. Every refusal here charges nothing.
import type { CheckoutPlan } from './checkout-pricing'
import type { createAdminSupabaseClient } from './supabase'
import { createError, isError } from 'h3'
import { toKobo } from './checkout-pricing'
import { customerLookup, getLivePackage } from './coralpay-service'
import { isUnpricedTicket } from './plan-helpers'
import { invalidateCacheByPrefix } from './redis-cache'

type Supabase = ReturnType<typeof createAdminSupabaseClient>

export interface CheckoutLine {
  plan: CheckoutPlan
  target: string
  amount: number
}

/** Codes that say CoralPay could not answer, not that the customer number is wrong */
const LOOKUP_UNAVAILABLE_CODES = new Set(['96', '05', '09', '68'])

function refuse(statusCode: number, message: string): Error {
  return createError({ statusCode, message: `${message} Nothing was charged.` })
}

function unavailable(plan: CheckoutPlan): Error {
  return refuse(503, `We could not confirm "${plan.name}" with the provider right now. Please try again shortly.`)
}

/** Runs a CoralPay call; any failure to get an answer becomes a 503 the customer can retry. */
async function ask<T>(plan: CheckoutPlan, step: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  }
  catch (error) {
    // Plan id only: the customer number is personal data
    console.error(JSON.stringify({ event: 'checkout.vendor_check_failed', step, planId: plan.id, message: error instanceof Error ? error.message : String(error) }))
    if (isError(error) && error.statusCode === 404)
      throw refuse(409, `"${plan.name}" is no longer available.`)
    throw unavailable(plan)
  }
}

/** Saves the provider's new price so the customer sees it on refresh, instead of after the nightly sync. */
async function savePrice(supabase: Supabase, plan: CheckoutPlan, price: number): Promise<void> {
  const { error } = await supabase
    .from('subscription_plans')
    .update({ price, updated_at: new Date().toISOString() })
    .eq('id', plan.id)
  if (error) {
    console.error(JSON.stringify({ event: 'checkout.price_update_failed', planId: plan.id, message: error.message }))
    return
  }
  await invalidateCacheByPrefix('subscription-plans')
  await invalidateCacheByPrefix('cart:validation')
}

async function checkPrice(supabase: Supabase, plan: CheckoutPlan, livePackage: CoralPayPackage, amount: number): Promise<void> {
  const livePrice = livePackage.amount ?? 0

  if (livePrice > 0) {
    if (toKobo(livePrice) === toKobo(amount))
      return
    console.warn(JSON.stringify({ event: 'checkout.price_changed', planId: plan.id, charged: amount, livePrice }))
    if (!plan.isVariableAmount)
      await savePrice(supabase, plan, livePrice)
    throw refuse(409, `The price of "${plan.name}" is now ₦${livePrice.toLocaleString('en-NG')}. Refresh the page to see the new price and try again.`)
  }

  // No price from CoralPay: right for airtime or a meter, wrong for a plan we list at a price
  if (!plan.isVariableAmount)
    throw unavailable(plan)

  // A ticket has a set fare, so a customer can't choose it. Toll and card top-ups are
  // also "transport" but need a customer number, so their biller never skips validation.
  if (isUnpricedTicket({ category: plan.productType, price: 0, skipValidation: plan.skipValidation }))
    throw refuse(409, `The fare for "${plan.name}" is not available yet, so it can't be bought.`)
}

async function checkCustomer(plan: CheckoutPlan, target: string): Promise<void> {
  if (plan.skipValidation)
    return
  const { vendorSlug, packageSlug } = plan
  if (!vendorSlug)
    throw unavailable(plan)

  // Same call and cache key as POST /api/customer-enquiry, so a number just checked on the page is not asked again
  const reply = await ask(plan, 'customer', () => customerLookup({ customerId: target, billerSlug: vendorSlug, productName: packageSlug ?? undefined }))
  if (reply.error !== true)
    return
  console.warn(JSON.stringify({ event: 'checkout.customer_not_confirmed', planId: plan.id, responseCode: reply.responseCode }))
  throw LOOKUP_UNAVAILABLE_CODES.has(reply.responseCode)
    ? unavailable(plan)
    : refuse(400, `We could not confirm this number for "${plan.name}". Check it and try again.`)
}

/**
 * Confirms each line's live price and customer with CoralPay, or throws an H3
 * error. One call at a time: CoralPay rejects parallel requests.
 */
export async function assertVendorAccepts(supabase: Supabase, lines: CheckoutLine[]): Promise<void> {
  const packages = new Map<string, CoralPayPackage>()

  for (const { plan, target, amount } of lines) {
    if (plan.serviceProvider !== 'CORALPAY')
      continue

    let livePackage = packages.get(plan.id)
    if (!livePackage) {
      livePackage = await ask(plan, 'price', () => getLivePackage(plan))
      packages.set(plan.id, livePackage)
    }
    await checkPrice(supabase, plan, livePackage, amount)
    await checkCustomer(plan, target)
  }
}
