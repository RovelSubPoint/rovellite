import type { PlanMetadata } from '#server/utils/plan-helpers'
import { createError, defineEventHandler, readBody } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { customerLookup } from '#server/utils/coralpay-service'
import { handleUtilityError } from '#server/utils/error-handler'
import { extractBillerInfo, isVariableAmountPlan, safePrice } from '#server/utils/plan-helpers'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { customerEnquiryPayloadSchema } from '#shared/validations/coralpay.schema'

/** Some billers (Bet9ja, PHEDC) leave customerName empty and fill first/last name or `name` instead. */
function withCustomerName<T>(data: T): T {
  const customer = (data as { customer?: Record<string, unknown> } | null)?.customer
  if (!customer)
    return data
  const text = (key: string) => typeof customer[key] === 'string' ? customer[key].trim() : ''
  const customerName = text('customerName') || `${text('firstName')} ${text('lastName')}`.trim() || text('name')
  return { ...data, customer: { ...customer, customerName } }
}

export default defineEventHandler(async (event) => {
  try {
    // Auth Guard — customer enquiry returns user account holder details
    const authUid
      = event.context.user?.uid
        || (await verifyAuthToken(event)).decodedToken.uid

    if (!authUid) {
      return apiResponse.error('Authentication is required to perform customer enquiry', 401)
    }

    const body = await readBody(event)
    const payload = customerEnquiryPayloadSchema.parse(body)

    // Load plan details from subscription_plans table
    const adminSupabase = createAdminSupabaseClient()
    const { data: plan, error: planError } = await adminSupabase
      .from('subscription_plans')
      .select('id, name, slug, price, is_active, metadata, biller_id, billers(name, slug, vendor_slug, skip_validation, is_active)')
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
    const billerInfo = extractBillerInfo(plan.billers)

    // Don't spend a vendor call (or return account details) for a biller we no longer sell
    if (billerInfo?.is_active === false) {
      throw createError({
        statusCode: 400,
        message: 'This biller is currently unavailable',
      })
    }

    const vendorSlug = billerInfo?.vendor_slug || metadata.coralpay?.billerSlug || billerInfo?.slug

    if (!vendorSlug) {
      throw createError({
        statusCode: 400,
        message: 'Unable to resolve biller slug for subscription plan',
      })
    }

    // Check variable amount requirement
    const rawPrice = safePrice(plan.price)
    const isVariable = isVariableAmountPlan(rawPrice, metadata)
    if (isVariable && (payload.amount === undefined || payload.amount === null)) {
      throw createError({
        statusCode: 400,
        message: 'An amount is required for variable-price subscription plan verification',
      })
    }

    // Short-circuit: if biller has skip_validation = true, bypass CoralPay API call
    if (billerInfo?.skip_validation === true) {
      console.warn(JSON.stringify({ event: 'customer_enquiry', planId: plan.id, skipped: true }))
      const customerIdStr = String(payload.customerId)
      return apiResponse.success(
        {
          billerName: billerInfo.name || plan.name,
          customer: {
            firstName: '',
            lastName: '',
            customerName: customerIdStr,
            accountNumber: customerIdStr,
            customerType: 'PREPAID',
            arrearsBalance: 0,
            address: '',
            phoneNumber: customerIdStr,
            emailAddress: '',
          },
          paid: false,
          statusCode: '00',
          minPayableAmount: isVariable ? (payload.amount ?? 0) : rawPrice,
          enquiryRequired: false,
        },
        'Customer lookup bypassed (skipValidation=true)',
      )
    }

    const productName = metadata.coralpay?.packageSlug || plan.slug || plan.name

    // Delegate to customerLookup service using server vendor_slug
    const lookupResult = await customerLookup({
      customerId: payload.customerId,
      billerSlug: vendorSlug,
      productName,
    })

    // Plan id and response code only — never the customer payload (it holds PII)
    console.warn(JSON.stringify({
      event: 'customer_enquiry',
      planId: plan.id,
      responseCode: lookupResult.responseCode,
      skipped: false,
    }))

    if (lookupResult.error === true) {
      return apiResponse.error(
        lookupResult.message || 'Customer lookup failed',
        400,
        lookupResult.responseCode,
      )
    }

    return apiResponse.success(
      withCustomerName(lookupResult.responseData),
      lookupResult.message || 'Customer lookup successful',
    )
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to perform customer lookup')
  }
})
