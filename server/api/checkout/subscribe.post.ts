import { defineEventHandler, readBody } from 'h3'
import { z } from 'zod'
import { requireUserId } from '#server/utils/auth-verifier'
import { checkoutSubscription } from '#server/utils/checkout-subscription'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'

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
    const userId = await requireUserId(event)

    return await checkoutSubscription(event, createAdminSupabaseClient(), userId, payload, 'Subscription order sent. Fulfillment in progress.')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to process subscription checkout')
  }
})
