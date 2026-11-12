// Vendor adapters: bridge product data (plan, user) to each vendor's vend flow.
// Add a provider by implementing VendorAdapter and registering it below.
import type { VendorAdapter } from './types'
import { vendCoralPay } from '#server/utils/coralpay/vend'

/** Typed shape for CoralPay plan metadata */
interface CoralPayPlanMetadata {
  coralpay?: { packageSlug?: string }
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

    const metadata = (plan.metadata || {}) as CoralPayPlanMetadata
    const packageSlug = metadata?.coralpay?.packageSlug || metadata?.packageSlug
    if (!packageSlug) {
      throw new Error(`Plan ${planId} is missing coralpay.packageSlug in metadata`)
    }

    const { data: profile, error: profileError } = await supabase
      .from('users')
      .select('phone_number, full_name, email')
      .eq('user_id', userId)
      .single()

    if (profileError || !profile) {
      throw new Error(`User profile not found for userId: ${userId}`)
    }

    if (!profile.phone_number || !profile.email) {
      throw new Error(`User profile for ${userId} is missing required phone or email for vendor dispatch`)
    }

    return vendCoralPay({
      paymentReference: `ref_${orderId}`,
      customerId: targetIdentifier,
      packageSlug,
      amount,
      customerName: profile.full_name || 'Unknown Customer',
      phoneNumber: profile.phone_number,
      email: profile.email,
    }, hooks)
  },
}

/** Not yet implemented — throws (before dispatch) so nothing is ever faked as completed. */
export const sochitelAdapter: VendorAdapter = {
  async vend() {
    throw new Error('SOCHITEL fulfillment is not yet implemented')
  },
}

/** Keyed by orders/plans `service_provider`. */
export const VENDOR_ADAPTERS: Readonly<Record<string, VendorAdapter>> = {
  CORALPAY: coralPayAdapter,
  SOCHITEL: sochitelAdapter,
}
