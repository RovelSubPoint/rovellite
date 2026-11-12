// Vendor adapters: bridge product data (plan, user) to each vendor's vend flow.
// Add a provider by implementing VendorAdapter and registering it below.
import type { VendorAdapter } from './types'
import { requeryCoralPay, vendCoralPay } from '#server/utils/coralpay/vend'

/** The paymentReference an order is vended and requeried under. */
export function coralPayReference(orderId: string): string {
  return `ref_${orderId}`
}

/** Typed shape for CoralPay plan metadata (written by the catalog sync) */
interface CoralPayPlanMetadata {
  coralpay?: { packageSlug?: string, packageId?: number }
  packageSlug?: string
}

/** Reads the plan's CoralPay package and the buyer's contact details, then vends. */
export const coralPayAdapter: VendorAdapter = {
  async vend(supabase, order, hooks) {
    const { orderId, userId, planId, targetIdentifier, amount } = order

    const { data: plan, error: planError } = await supabase
      .from('subscription_plans')
      .select('metadata')
      .eq('id', planId)
      .single()

    if (planError || !plan) {
      throw new Error(planError?.message || 'Subscription plan metadata not found')
    }

    // The doc accepts packageSlug or packageId; the slug is what has always been sent
    const metadata = (plan.metadata || {}) as CoralPayPlanMetadata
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

/** Not yet implemented — throws (before dispatch) so nothing is ever faked as completed. */
export const sochitelAdapter: VendorAdapter = {
  async vend() {
    throw new Error('SOCHITEL fulfillment is not yet implemented')
  },
  async requery() {
    throw new Error('SOCHITEL requery is not yet implemented')
  },
}

/** Keyed by orders/plans `service_provider`. */
export const VENDOR_ADAPTERS: Readonly<Record<string, VendorAdapter>> = {
  CORALPAY: coralPayAdapter,
  SOCHITEL: sochitelAdapter,
}
