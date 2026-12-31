import type { SupabaseClient } from '@supabase/supabase-js'
import type { H3Event } from 'h3'
import type { Database } from '~~/types/supabase-schema'
import { setResponseStatus } from 'h3'
import { fulfillOrder } from '#server/tasks/fulfill'
import { apiResponse } from './api-response'
import { runInBackground } from './run-in-background'
import { debitRovelsubUserWallet } from './wallet'

export interface SubscriptionPurchase {
  subscriptionPlanId: string
  targetIdentifier: string
  idempotencyKey: string
  amount?: number
  /** The customer chose to buy again while an identical order is pending */
  confirmDuplicate?: boolean
}

/**
 * Buys one plan: debits the wallet, starts delivery in the background and answers 202.
 * Shared by POST /api/checkout and the older POST /api/checkout/subscribe.
 */
export async function checkoutSubscription(
  event: H3Event,
  supabase: SupabaseClient<Database>,
  userId: string,
  purchase: SubscriptionPurchase,
  acceptedMessage: string,
) {
  // The wallet service resolves the authoritative amount (plan price for fixed
  // plans, validated customer amount for variable plans) BEFORE debiting.
  const result = await debitRovelsubUserWallet(
    supabase,
    userId,
    purchase.subscriptionPlanId,
    purchase.idempotencyKey,
    purchase.targetIdentifier,
    purchase.amount,
    { allowDuplicatePending: purchase.confirmDuplicate === true },
  )

  if (!result.success) {
    setResponseStatus(event, result.statusCode || 400)
    return result
  }

  const order = result.data as Record<string, unknown>
  // The one amount used for the debit, the order, fulfillment and the response
  const amount = Number(order.validated_amount)
  // The recipient as validated and stored on the order (telco numbers normalised)
  const targetIdentifier = String(order.validated_target)

  // A replayed key: return the existing order, deliver nothing again
  if (order.already_processed) {
    return apiResponse.success(
      { orderId: order.order_id, status: order.status, amount, alreadyProcessed: true },
      'Order was already processed (idempotency)',
    )
  }

  runInBackground(event, 'fulfillment', fulfillOrder(supabase, {
    orderId: order.order_id as string,
    userId,
    planId: purchase.subscriptionPlanId,
    targetIdentifier,
    amount,
    serviceProvider: order.service_provider as string,
    planName: order.plan_name as string,
  }))

  setResponseStatus(event, 202)
  return apiResponse.success(
    {
      orderId: order.order_id,
      status: 'PENDING_FULFILLMENT',
      amount,
      planName: order.plan_name,
      serviceProvider: order.service_provider,
      targetIdentifier,
      // Soft hint (never blocks): the number's prefix belongs to another network
      networkWarning: order.network_warning ?? null,
    },
    acceptedMessage,
  )
}
