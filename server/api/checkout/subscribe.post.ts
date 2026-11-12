import { defineEventHandler, readBody } from 'h3'
import { z } from 'zod'
import { fulfillOrder } from '#server/tasks/fulfill'
import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { debitRovelsubUserWallet } from '#server/utils/wallet'

// Validation Schema
const subscribeSchema = z.object({
  subscriptionPlanId: z.uuid({ error: 'Invalid subscription plan ID' }),
  targetIdentifier: z.string().min(1, { error: 'Target identifier is required' }),
  idempotencyKey: z.uuid({ error: 'Idempotency key must be a valid UUID' }),
  // Only meaningful for variable-price plans; for fixed-price plans it must equal
  // the plan price or be omitted. Enforced by resolveCheckoutAmount in the wallet service.
  amount: z
    .number()
    .positive({ error: 'Amount must be greater than zero' })
    .optional(),
  // Set when the customer confirms buying again while an identical order is still pending
  confirmDuplicate: z.boolean().optional(),
})

// Handler
export default defineEventHandler(async (event) => {
  try {
    const body = await readBody(event)
    const payload = subscribeSchema.parse(body)

    // Authenticate user via session context or Bearer token
    const userId
      = event.context.user?.uid
        || (await verifyAuthToken(event)).decodedToken.uid

    if (!userId) {
      return apiResponse.error('Authentication is required to subscribe', 401)
    }

    const adminSupabase = createAdminSupabaseClient()

    // Same service as /api/checkout: the authoritative amount (plan price for
    // fixed plans, validated customer amount for variable plans) is resolved
    // BEFORE the debit RPC, and replayed keys are checked against the original order.
    const result = await debitRovelsubUserWallet(
      adminSupabase,
      userId,
      payload.subscriptionPlanId,
      payload.idempotencyKey,
      payload.targetIdentifier,
      payload.amount,
      { allowDuplicatePending: payload.confirmDuplicate === true },
    )

    if (!result.success) {
      event.node.res.statusCode = result.statusCode || 400
      return result
    }

    const orderResult = result.data as Record<string, unknown>
    // The one amount used for the debit, the order, fulfillment and the response
    const finalAmount = Number(orderResult.validated_amount)
    // The recipient as validated and stored on the order (telco numbers normalised)
    const finalTarget = String(orderResult.validated_target)

    // If this was a duplicate idempotency key, return the existing order
    if (orderResult.already_processed) {
      return apiResponse.success(
        {
          orderId: orderResult.order_id,
          status: orderResult.status,
          amount: finalAmount,
          alreadyProcessed: true,
        },
        'Order was already processed (idempotency)',
      )
    }

    // Dispatch background fulfillment
    const fulfillmentPromise = fulfillOrder(adminSupabase, {
      orderId: orderResult.order_id as string,
      userId,
      planId: payload.subscriptionPlanId,
      targetIdentifier: finalTarget,
      amount: finalAmount,
      serviceProvider: orderResult.service_provider as string,
      planName: orderResult.plan_name as string,
    })

    if (typeof event.waitUntil === 'function') {
      event.waitUntil(fulfillmentPromise)
    }
    else {
      fulfillmentPromise.catch((err) => {
        console.error('[checkout/subscribe] Background fulfillment error:', err)
      })
    }

    // Return 202 Accepted immediately
    event.node.res.statusCode = 202

    return apiResponse.success(
      {
        orderId: orderResult.order_id,
        status: 'PENDING_FULFILLMENT',
        amount: finalAmount,
        planName: orderResult.plan_name,
        serviceProvider: orderResult.service_provider,
        targetIdentifier: finalTarget,
        // Soft hint (never blocks): the number's prefix belongs to another network
        networkWarning: orderResult.network_warning ?? null,
      },
      'Subscription order sent. Fulfillment in progress.',
    )
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to process subscription checkout')
  }
})
