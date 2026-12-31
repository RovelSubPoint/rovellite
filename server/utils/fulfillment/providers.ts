// Vendor adapters: bridge product data (plan, user) to each vendor's vend flow.
// Add a provider by implementing VendorAdapter and registering it below.
import type { Supabase, VendorAdapter } from './types'
import { requeryCoralPay, vendCoralPay } from '#server/utils/coralpay/vend'
import { sochitelPlanSchema } from '#server/utils/sochitel/catalog'
import { requerySochitel, sochitelReference, vendSochitel } from '#server/utils/sochitel/vend'
import { normalizeNgMobile } from '#shared/validations/phone'

/** The paymentReference an order is vended and requeried under. */
export function coralPayReference(orderId: string): string {
  return `ref_${orderId}`
}

/** Typed shape for CoralPay plan metadata (written by the catalog sync) */
interface CoralPayPlanMetadata {
  coralpay?: { packageSlug?: string, packageId?: number }
  packageSlug?: string
}

async function loadPlanMetadata(supabase: Supabase, planId: string): Promise<unknown> {
  const { data, error } = await supabase
    .from('subscription_plans')
    .select('metadata')
    .eq('id', planId)
    .single()
  if (error || !data)
    throw new Error(error?.message || 'Subscription plan metadata not found')
  return data.metadata
}

/** Reads the plan's CoralPay package and the buyer's contact details, then vends. */
export const coralPayAdapter: VendorAdapter = {
  async vend(supabase, order, hooks) {
    const { orderId, userId, planId, targetIdentifier, amount } = order

    // The doc accepts packageSlug or packageId; the slug is what has always been sent
    const metadata = (await loadPlanMetadata(supabase, planId) || {}) as CoralPayPlanMetadata
    const packageSlug = metadata?.coralpay?.packageSlug || metadata?.packageSlug
    const packageId = packageSlug ? undefined : metadata?.coralpay?.packageId
    if (!packageSlug && packageId === undefined) {
      throw new Error(`Plan ${planId} is missing coralpay.packageSlug/packageId in metadata`)
    }

    const { data: profile, error: profileError } = await supabase
      .from('users')
      .select('phone_number, full_name, email')
      .eq('user_id', userId)
      .single()

    if (profileError || !profile) {
      throw new Error(`User profile not found for userId: ${userId}`)
    }

    // phoneNumber is the only mandatory contact field (doc); name and email are optional
    if (!profile.phone_number) {
      throw new Error(`User profile for ${userId} is missing the phone number required for vendor dispatch`)
    }

    return vendCoralPay({
      paymentReference: coralPayReference(orderId),
      customerId: targetIdentifier,
      ...(packageSlug ? { packageSlug } : { packageId }),
      amount,
      phoneNumber: profile.phone_number,
      ...(profile.full_name ? { customerName: profile.full_name.slice(0, 300) } : {}),
      ...(profile.email ? { email: profile.email } : {}),
    }, hooks)
  },

  requery(order, hooks) {
    return requeryCoralPay(coralPayReference(order.orderId), hooks)
  },
}

/** Buys the plan's gift card or eSIM at its face value, in the product's own currency. */
export const sochitelAdapter: VendorAdapter = {
  async vend(supabase, order, hooks) {
    const metadata = await loadPlanMetadata(supabase, order.planId) as { sochitel?: unknown } | null
    const plan = sochitelPlanSchema.safeParse(metadata?.sochitel)
    if (!plan.success)
      throw new Error(`Plan ${order.planId} is missing its Sochitel product`)
    const phone = normalizeNgMobile(order.targetIdentifier)
    if (!phone)
      throw new Error('The order has no valid Nigerian mobile number')

    return vendSochitel(order.orderId, {
      operator: plan.data.operatorId,
      product: plan.data.productId,
      recipient: `234${phone.slice(1)}`,
      amount: String(plan.data.faceValue),
      currency: plan.data.currency,
    }, hooks)
  },

  requery(order, hooks) {
    return requerySochitel(order.orderId, hooks)
  },
}

/** The reference to quote to the vendor about an order; null for an unknown provider. */
export function vendorReference(provider: string | null | undefined, orderId: string): string | null {
  if (provider === 'CORALPAY')
    return coralPayReference(orderId)
  return provider === 'SOCHITEL' ? sochitelReference(orderId) : null
}

/** Keyed by orders/plans `service_provider`. */
export const VENDOR_ADAPTERS: Readonly<Record<string, VendorAdapter>> = {
  CORALPAY: coralPayAdapter,
  SOCHITEL: sochitelAdapter,
}
