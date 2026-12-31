import type { SupabaseClient } from '@supabase/supabase-js'
import type { WalletInsert, WalletRow } from '../../types/supabase'
import type { Database } from '../../types/supabase-schema'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { isTransientDbError, loadCheckoutPlans, resolveCheckoutAmount, toKobo } from './checkout-pricing'
import { checkoutNetworkWarning, resolveCheckoutTarget } from './checkout-recipient'
import { assertVendorAccepts } from './checkout-vendor-check'
import { handleUtilityError } from './error-handler'

const userIdSchema = z.object({
  userId: z.string().min(1, { error: 'userId is required' }),
})

const walletDebitSchema = z.object({
  userId: z.string().min(1, { error: 'userId is required' }),
  planId: z.uuid({ error: 'Invalid subscription plan ID' }),
  idempotencyKey: z.uuid({ error: 'Idempotency key must be a valid UUID' }),
  target: z.string().min(1, { error: 'Target identifier is required' }),
  amount: z.number().positive({ error: 'Amount must be greater than zero' }).optional(),
})

// create user wallet
export async function createRovelsubUserWallet(supabase: SupabaseClient<Database>, userId: string) {
  try {
    const { userId: validatedUserId } = userIdSchema.parse({ userId })

    /**
     * check is useful for UX, but NOT safe for concurrency.
     * DB constraint must be the source of truth.
     */
    const { data: existing } = await supabase
      .from('wallets')
      .select('id, balance, status')
      .eq('user_id', validatedUserId)
      .maybeSingle()

    if (existing) {
      return apiResponse.success(existing, 'Wallet already exists')
    }

    const walletInsert: WalletInsert = {
      user_id: validatedUserId,
      balance: 0,
      currency: 'NGN',
      status: 'active',
    }

    const { data, error } = await supabase
      .from('wallets')
      .insert(walletInsert)
      .select()
      .single()

    /**
     * Handle unique constraint (idempotency safety)
     */
    if (error) {
      // Postgres unique violation
      if (error.code === '23505') {
        const { data: existingWallet } = await supabase
          .from('wallets')
          .select('id, balance, status')
          .eq('user_id', validatedUserId)
          .single()

        return apiResponse.success(existingWallet, 'Wallet already exists')
      }

      throw error
    }

    return apiResponse.success(data as WalletRow, 'Wallet created successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to create wallet')
  }
}

function duplicatePendingError(orderId: string) {
  return apiResponse.error(
    `You already have a pending order for this plan and number (order ${orderId}). Wait for it to finish, or confirm to buy it again.`,
    409,
    'DUPLICATE_PENDING_ORDER',
  )
}

const DUPLICATE_PENDING_RPC_ERROR = /Duplicate pending order: ([\da-f-]+)/

// Map RPC errors to standard user-facing API responses (prevents drift)
export function mapDebitRpcError(message: string, fallbackMessage = 'Failed to process subscription checkout') {
  const duplicateId = message.match(DUPLICATE_PENDING_RPC_ERROR)?.[1]
  if (duplicateId)
    return duplicatePendingError(duplicateId)
  // Pricing / idempotency guards inside the RPC (migration 0005). The API checks
  // the same rules first, so reaching these means a caller bypassed that check.
  if (message.includes('Idempotency key was already used')) {
    return apiResponse.error(
      'This idempotency key was already used for a different checkout. Use a new key for a new purchase.',
      409,
      'IDEMPOTENCY_CONFLICT',
    )
  }
  if (message.includes('does not match the plan price') || message.includes('Amount is required') || message.includes('below the minimum')) {
    return apiResponse.error(message, 400, 'INVALID_AMOUNT')
  }
  if (message.includes('Insufficient balance') || message.includes('Insufficient wallet balance')) {
    return apiResponse.error('Insufficient wallet balance for this subscription', 400)
  }
  // Before the wallet checks below, which match any "not found" / "not active"
  if (message.includes('plan is not active') || message.includes('Plan is not active')) {
    return apiResponse.error('Subscription plan is not active', 400)
  }
  if (message.includes('Subscription plan not found') || message.includes('plan not found')) {
    return apiResponse.error('Subscription plan not found', 404)
  }
  if (message.includes('Wallet not found') || message.includes('not found')) {
    return apiResponse.error('Wallet not found for user', 404)
  }
  if (message.includes('Wallet is not active') || message.includes('not active')) {
    return apiResponse.error('Wallet is not active', 400)
  }
  return apiResponse.error(fallbackMessage, 500)
}

/**
 * How long a still-pending order for the same plan + target blocks a new
 * checkout with a different idempotency key. Covers the window in which a
 * client retries with a fresh key while the first order's vendor outcome is
 * still unknown — a second debit there could pay the customer twice.
 */
export const DUPLICATE_PENDING_WINDOW_MINUTES = 10

/**
 * Returns an error response when the user already has a recent pending order
 * for the same plan and target under a different key, else null. An early answer that
 * saves the vendor calls; the debit RPC repeats the check under the wallet lock.
 */
async function checkDuplicatePendingOrder(
  supabase: SupabaseClient<Database>,
  userId: string,
  planId: string,
  target: string,
  idempotencyKey: string,
) {
  const since = new Date(Date.now() - DUPLICATE_PENDING_WINDOW_MINUTES * 60_000).toISOString()
  const { data, error } = await supabase
    .from('orders')
    .select('id, created_at')
    .eq('user_id', userId)
    .eq('plan_id', planId)
    .eq('target_identifier', target)
    .eq('status', 'PENDING_FULFILLMENT')
    .neq('idempotency_key', idempotencyKey)
    .gte('created_at', since)
    .limit(1)

  if (error) {
    // Fail closed: if we can't check, don't risk a double purchase
    console.error(JSON.stringify({ event: 'checkout.duplicate_check_failed', message: error.message, code: error.code || null }))
    return isTransientDbError(error)
      ? apiResponse.error('Checkout is temporarily unavailable. Nothing was charged; please try again.', 503)
      : apiResponse.error('Failed to verify pending orders', 500)
  }

  const pending = data?.[0]
  if (!pending) {
    return null
  }

  console.warn(JSON.stringify({ event: 'checkout.duplicate_pending_blocked', userId, planId, pendingOrderId: pending.id }))
  return duplicatePendingError(pending.id)
}

/** True when this key already has an order: a replay charges nothing, so it needs no vendor check. */
async function isReplay(supabase: SupabaseClient<Database>, idempotencyKey: string): Promise<boolean> {
  const { data, error } = await supabase.from('orders').select('id').eq('idempotency_key', idempotencyKey).limit(1)
  // Unknown → treat as new: the vendor check runs, and the RPC still refuses to charge a used key
  return !error && (data?.length ?? 0) > 0
}

const AMOUNT_MISMATCH_MESSAGE = 'Debited amount does not match the validated price; held for reconciliation'

/** Flags an order whose recorded amount differs from the validated amount, so it is never fulfilled automatically. */
async function holdMismatchedOrder(
  supabase: SupabaseClient<Database>,
  orderId: string,
  expected: number,
  recorded: number,
) {
  console.error(JSON.stringify({ event: 'checkout.amount_mismatch', orderId, expected, recorded }))
  const { error } = await supabase
    .from('orders')
    .update({ error_message: AMOUNT_MISMATCH_MESSAGE, updated_at: new Date().toISOString() })
    .eq('id', orderId)
  if (error) {
    console.error('[wallet] Failed to flag mismatched order:', { orderId, error: error.message })
  }
}

/**
 * Debits the wallet for one subscription plan (wraps process_subscription_debit RPC).
 *
 * The amount is NEVER taken from the client for a fixed-price plan: it is
 * resolved from the database by `resolveCheckoutAmount` before the RPC runs,
 * and that same value is passed as p_amount, returned as `validated_amount`,
 * and used for fulfillment by the caller. Likewise the recipient: telco plans
 * get a normalised phone number (`resolveCheckoutTarget`), returned as
 * `validated_target` — the caller must fulfil to that, not the raw input.
 *
 * Idempotency: a replayed key returns the original order only when it matches
 * this request (same user, plan, target and amount); otherwise 409.
 *
 * Duplicate guard: a NEW key for the same user + plan + target while an order
 * from the last DUPLICATE_PENDING_WINDOW_MINUTES is still PENDING_FULFILLMENT
 * is a 409 DUPLICATE_PENDING_ORDER, unless `allowDuplicatePending` is set
 * (the customer explicitly confirmed a repeat purchase).
 */
export async function debitRovelsubUserWallet(
  supabase: SupabaseClient<Database>,
  userId: string,
  planId: string,
  idempotencyKey: string,
  target: string,
  amount?: number,
  options: { allowDuplicatePending?: boolean } = {},
) {
  try {
    const {
      userId: validatedUserId,
      planId: validatedPlanId,
      idempotencyKey: validatedIdempotencyKey,
      target: rawTarget,
      amount: clientAmount,
    } = walletDebitSchema.parse({
      userId,
      planId,
      idempotencyKey,
      target,
      amount,
    })

    // Authoritative price and recipient, resolved before any money moves
    const plans = await loadCheckoutPlans(supabase, [validatedPlanId])
    const plan = plans.get(validatedPlanId)!
    const validatedAmount = resolveCheckoutAmount(plan, clientAmount)
    const validatedTarget = resolveCheckoutTarget(plan, rawTarget)
    const networkWarning = checkoutNetworkWarning(plan, validatedTarget)

    // Block an accidental second purchase while an earlier one is still unresolved
    if (!options.allowDuplicatePending) {
      const duplicate = await checkDuplicatePendingOrder(supabase, validatedUserId, validatedPlanId, validatedTarget, validatedIdempotencyKey)
      if (duplicate) {
        return duplicate
      }
    }

    if (!await isReplay(supabase, validatedIdempotencyKey))
      await assertVendorAccepts(supabase, [{ plan, target: validatedTarget, amount: validatedAmount }])

    const { data, error: rpcError } = await (supabase as SupabaseClient).rpc( // untyped until p_duplicate_window_minutes is in the generated types
      'process_subscription_debit',
      {
        p_user_id: validatedUserId,
        p_plan_id: validatedPlanId,
        p_idempotency_key: validatedIdempotencyKey,
        p_target: validatedTarget,
        p_amount: validatedAmount,
        p_duplicate_window_minutes: options.allowDuplicatePending ? null : DUPLICATE_PENDING_WINDOW_MINUTES,
      },
    )

    if (rpcError) {
      return mapDebitRpcError(rpcError.message, 'Failed to process subscription checkout')
    }

    const orderResult = data as Record<string, any>
    const orderId = orderResult.order_id as string

    if (orderResult.already_processed) {
      // A replayed key must describe the same checkout, or it could be used to
      // pass off a different plan/amount as already paid.
      const { data: existing, error: existingError } = await supabase
        .from('orders')
        .select('user_id, plan_id, target_identifier, amount')
        .eq('id', orderId)
        .single()

      if (existingError || !existing) {
        return apiResponse.error('Failed to verify the existing order for this idempotency key', 500)
      }

      if (
        existing.user_id !== validatedUserId
        || existing.plan_id !== validatedPlanId
        || existing.target_identifier !== validatedTarget
        || toKobo(Number(existing.amount)) !== toKobo(validatedAmount)
      ) {
        return apiResponse.error(
          'This idempotency key was already used for a different checkout. Use a new key for a new purchase.',
          409,
          'IDEMPOTENCY_CONFLICT',
        )
      }

      return apiResponse.success(
        { ...orderResult, amount: Number(existing.amount), validated_amount: validatedAmount, validated_target: validatedTarget, network_warning: networkWarning },
        'Order was already processed (idempotency)',
      )
    }

    // Defence in depth: the RPC must have recorded exactly the validated amount
    const recordedAmount = Number(orderResult.amount)
    if (toKobo(recordedAmount) !== toKobo(validatedAmount)) {
      await holdMismatchedOrder(supabase, orderId, validatedAmount, recordedAmount)
      return apiResponse.error(AMOUNT_MISMATCH_MESSAGE, 500, 'AMOUNT_MISMATCH')
    }

    return apiResponse.success(
      { ...orderResult, validated_amount: validatedAmount, validated_target: validatedTarget, network_warning: networkWarning },
      'Wallet debited successfully',
    )
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to process subscription checkout')
  }
}

// get user wallet
export async function getRovelsubUserWallet(supabase: SupabaseClient<Database>, userId: string) {
  try {
    const { userId: validatedUserId } = userIdSchema.parse({ userId })

    const { data, error } = await supabase
      .from('wallets')
      .select(`
        *,
        profiles:users(full_name, email, avatar_url, status, verified)
      `)
      .eq('user_id', validatedUserId)
      .single()

    if (error || !data) {
      return apiResponse.error('Wallet not found', 404)
    }

    // Untyped client: get_wallet_totals joins the generated types on the next `pnpm db:types`
    const totals = await (supabase as SupabaseClient).rpc('get_wallet_totals', { p_user_id: validatedUserId })
    if (totals.error)
      console.error(JSON.stringify({ level: 'error', service: 'wallet', event: 'totals_failed', error: totals.error.message }))

    // null, not 0, when the totals could not be read: the wallet itself must still load
    return apiResponse.success({
      ...data,
      total_credited: totals.error ? null : Number(totals.data.total_credited),
      total_cashback: totals.error ? null : Number(totals.data.total_cashback ?? 0),
      total_spent: totals.error ? null : Number(totals.data.total_spent),
    }, 'Wallet retrieved successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to fetch wallet')
  }
}

// Cart Checkout (atomic multi-item debit)
export interface CartCheckoutItem {
  plan_id: string
  idempotency_key: string
  target: string
  amount: number
}

const cartCheckoutItemSchema = z.object({
  plan_id: z.string().uuid(),
  idempotency_key: z.string().min(1),
  target: z.string().min(1),
  amount: z.number().positive().optional(),
})

const cartCheckoutSchema = z.object({
  userId: z.string().min(1, 'userId is required'),
  masterIdempotencyKey: z.uuid('Master idempotency key must be a valid UUID'),
  items: z.array(cartCheckoutItemSchema).min(1, 'At least one item is required for cart checkout'),
})

/**
 * Debits the wallet once for N cart items (wraps process_cart_checkout RPC).
 *
 * Each item's amount is resolved from the database by `resolveCheckoutAmount`
 * before the RPC — a client item amount is never trusted for a fixed-price
 * plan. `clientTotal` must equal the server-computed total. The result carries
 * `validated_total`; any order whose recorded amount differs from its validated
 * amount is flagged `held: true` and must not be fulfilled.
 */
export async function debitRovelsubCartCheckout(
  supabase: SupabaseClient<Database>,
  userId: string,
  masterIdempotencyKey: string,
  items: CartCheckoutItem[],
  clientTotal: number,
  options: { allowDuplicatePending?: boolean } = {},
) {
  try {
    const {
      userId: validatedUserId,
      masterIdempotencyKey: validatedKey,
      items: parsedItems,
    } = cartCheckoutSchema.parse({
      userId,
      masterIdempotencyKey,
      items,
    })

    // Authoritative prices and recipients, resolved before any money moves
    const plans = await loadCheckoutPlans(supabase, parsedItems.map(i => i.plan_id))
    const validatedItems = parsedItems.map(item => ({
      ...item,
      amount: resolveCheckoutAmount(plans.get(item.plan_id)!, item.amount),
      target: resolveCheckoutTarget(plans.get(item.plan_id)!, item.target),
    }))
    // Soft hints only — ported numbers keep their prefix, so nothing is blocked
    const networkWarnings = validatedItems.flatMap((item) => {
      const warning = checkoutNetworkWarning(plans.get(item.plan_id)!, item.target)
      return warning ? [{ planId: item.plan_id, target: item.target, ...warning }] : []
    })

    const validatedTotalKobo = validatedItems.reduce((sum, i) => sum + toKobo(i.amount), 0)
    if (validatedTotalKobo !== toKobo(clientTotal)) {
      return apiResponse.error(
        `Total amount does not match the cart's prices (expected ₦${validatedTotalKobo / 100})`,
        400,
      )
    }

    // Idempotency: if this master key was used before, the cart must be the
    // same cart (same items, targets and amounts). Checked BEFORE the RPC —
    // per-item keys embed the product id, so a changed cart would otherwise
    // debit its new items under the old key.
    const { data: priorOrders, error: priorError } = await supabase
      .from('orders')
      .select('user_id, plan_id, idempotency_key, target_identifier, amount')
      .like('idempotency_key', `${validatedKey}-%`)

    if (priorError) {
      return apiResponse.error('Failed to verify the cart idempotency key', 500)
    }

    if (priorOrders && priorOrders.length > 0) {
      const byKey = new Map(priorOrders.map(o => [o.idempotency_key, o]))
      const sameCart = priorOrders.length === validatedItems.length
        && validatedItems.every((item) => {
          const prior = byKey.get(item.idempotency_key)
          return prior
            && prior.user_id === validatedUserId
            && prior.plan_id === item.plan_id
            && prior.target_identifier === item.target
            && toKobo(Number(prior.amount)) === toKobo(item.amount)
        })

      if (!sameCart) {
        return apiResponse.error(
          'This idempotency key was already used for a different cart. The changed cart was not processed; use a new key for a new purchase.',
          409,
          'IDEMPOTENCY_CONFLICT',
        )
      }
    }

    if (!priorOrders?.length)
      await assertVendorAccepts(supabase, validatedItems.map(item => ({ plan: plans.get(item.plan_id)!, target: item.target, amount: item.amount })))

    const { data, error: rpcError } = await (supabase as SupabaseClient).rpc( // untyped, as above
      'process_cart_checkout',
      {
        p_user_id: validatedUserId,
        p_items: validatedItems,
        p_master_idempotency_key: validatedKey,
        p_duplicate_window_minutes: options.allowDuplicatePending ? null : DUPLICATE_PENDING_WINDOW_MINUTES,
      },
    )

    if (rpcError) {
      return mapDebitRpcError(rpcError.message, 'Failed to process cart checkout')
    }

    const orderResult = data as { orders: Record<string, any>[] }
    const expectedByKey = new Map(validatedItems.map(i => [i.idempotency_key, i.amount]))

    // Defence in depth: each new order must have recorded exactly its validated amount
    for (const order of orderResult.orders ?? []) {
      const expected = expectedByKey.get(order.idempotency_key)
      if (!order.already_processed && expected !== undefined && toKobo(Number(order.amount)) !== toKobo(expected)) {
        order.held = true
        await holdMismatchedOrder(supabase, order.order_id, expected, Number(order.amount))
      }
    }

    const orders = orderResult.orders ?? []
    const alreadyProcessed = orders.length > 0 && orders.every(o => o.already_processed)

    return apiResponse.success(
      { ...orderResult, validated_total: validatedTotalKobo / 100, already_processed: alreadyProcessed, network_warnings: networkWarnings },
      alreadyProcessed ? 'Cart was already processed (idempotency)' : 'Wallet debited successfully',
    )
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to process cart checkout')
  }
}
