import type { SupabaseClient } from '@supabase/supabase-js'
import { defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { requireUserId } from '#server/utils/auth-verifier'
import { readCustomerMessage, readMeterDetails } from '#server/utils/coralpay/meter-details'
import { handleUtilityError } from '#server/utils/error-handler'
import { customerOrderMessage } from '#server/utils/fulfillment/customer-message'
import { isRecheckDue, recheckInBackground } from '#server/utils/fulfillment/recheck'
import { sochitelReceipt } from '#server/utils/sochitel/receipt'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const orderIdSchema = z.uuid('Invalid order ID format')

export default defineEventHandler(async (event) => {
  try {
    const idParam = getRouterParam(event, 'id')
    const orderId = orderIdSchema.parse(idParam)

    // Authenticate user via session context or Bearer token
    const userId = await requireUserId(event)

    const adminSupabase = createAdminSupabaseClient()

    const { data: order, error: fetchError } = await (adminSupabase as SupabaseClient) // untyped until cashback_amount is in the generated types
      .from('orders')
      .select(`
        id,
        user_id,
        plan_id,
        idempotency_key,
        target_identifier,
        amount,
        status,
        financial_status,
        vendor_tx_id,
        fulfillment_token,
        cashback_amount,
        vendor_response,
        created_at,
        updated_at,
        subscription_plans (
          name,
          service_provider,
          product_type,
          metadata
        ),
        users (
          email
        )
      `)
      .eq('id', orderId)
      .eq('user_id', userId)
      .single()

    if (fetchError || !order) {
      return apiResponse.error('Order not found', 404)
    }

    if (isRecheckDue(order))
      recheckInBackground(event, adminSupabase, userId)

    const planDetails = (order.subscription_plans as any) || {}
    const isSochitel = planDetails.service_provider === 'SOCHITEL'
    // The query above is limited to the buyer's own orders, so the code reaches nobody else
    const receipt = isSochitel
      ? sochitelReceipt({ orderId: order.id, status: order.status, productType: planDetails.product_type, metadata: planDetails.metadata, sealedCode: order.fulfillment_token })
      : null

    const result = {
      orderId: order.id,
      userId: order.user_id,
      planId: order.plan_id,
      planName: planDetails.name || null,
      serviceProvider: planDetails.service_provider || null,
      productType: planDetails.product_type || null,
      email: (order.users as any)?.email ?? null,
      targetIdentifier: order.target_identifier,
      amount: Number(order.amount),
      status: order.status,
      // FAILED alone no longer means refunded: REFUNDED vs REVIEW_REQUIRED (held for review)
      financialStatus: order.financial_status,
      vendorTxId: order.vendor_tx_id,
      fulfillmentToken: isSochitel ? null : order.fulfillment_token,
      giftCard: receipt?.giftCard ?? null,
      esim: receipt?.esim ?? null,
      // Electricity only: units and key change tokens. Never return vendor_response itself
      meterDetails: order.status === 'COMPLETED' ? readMeterDetails(order.vendor_response) : null,
      // The provider's own receipt text, for services without a token (e.g. an exam PIN)
      customerMessage: order.status === 'COMPLETED' ? readCustomerMessage(order.vendor_response) : null,
      // Naira credited to the wallet; 0 when this service earns none, null while not worked out
      cashbackAmount: order.cashback_amount === null ? null : Number(order.cashback_amount),
      errorMessage: customerOrderMessage(order),
      createdAt: order.created_at,
      updatedAt: order.updated_at,
    }

    return apiResponse.success(result, 'Order status retrieved successfully')
  }
  catch (error: any) {
    console.error('[orders/[id]] Error:', error.message)
    return handleUtilityError(error, 'Failed to fetch order status')
  }
})
