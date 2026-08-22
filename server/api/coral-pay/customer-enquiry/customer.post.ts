import type { PlanMetadata } from '#server/utils/plan-helpers'
import { createError, defineEventHandler, readBody } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { customerLookup } from '#server/utils/coralpay-service'
import { handleUtilityError } from '#server/utils/error-handler'
import { extractBillerInfo, resolveBillerSlug } from '#server/utils/plan-helpers'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { customerEnquiryPayloadSchema } from '#shared/validations/coralpay.schema'

export default defineEventHandler(async (event) => {
  try {
    const body = await readBody(event)

    // Validate payload with Zod (supports plan-based & explicit shapes)
    const payload = customerEnquiryPayloadSchema.parse(body)

    let billerSlug = payload.billerSlug
    let productName = payload.productName

    // 1. If plan-based, load plan from subscription_plans table
    if (payload.subscriptionPlanId) {
      const adminSupabase = createAdminSupabaseClient()
      const { data: plan, error: planError } = await adminSupabase
        .from('subscription_plans')
        .select('id, name, slug, price, is_active, metadata, biller_id, billers(slug)')
        .eq('id', payload.subscriptionPlanId)
        .single()

      if (planError || !plan) {
        throw createError({
          statusCode: 404,
          message: 'Subscription plan not found',
        })
      }

      if (!plan.is_active) {
        throw createError({
          statusCode: 400,
          message: 'This subscription plan is currently inactive',
        })
      }

      const metadata = (plan.metadata ?? {}) as PlanMetadata
      const billerInfo = extractBillerInfo(plan.billers as any)
      const resolvedBillerSlug = resolveBillerSlug(billerInfo, metadata)

      if (!resolvedBillerSlug) {
        throw createError({
          statusCode: 400,
          message: 'Unable to resolve biller slug for subscription plan',
        })
      }

      billerSlug = resolvedBillerSlug
      productName = metadata.coralpay?.packageSlug || plan.slug || plan.name
    }

    // 2. Delegate to existing customerLookup service
    const lookupResult = await customerLookup({
      customerId: payload.customerId,
      billerSlug: billerSlug!,
      productName,
    })

    if (lookupResult.error === true) {
      return apiResponse.error(
        lookupResult.message || 'Customer lookup failed',
        400,
        lookupResult.responseCode,
      )
    }

    // 3. Return normalized success response
    return apiResponse.success(
      lookupResult.responseData,
      lookupResult.message || 'Customer lookup successful',
    )
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to perform customer lookup')
  }
})
