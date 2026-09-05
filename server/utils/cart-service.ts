import type {
  CartItemResponse,
  CartResponse,
  DbCartItemRow,
  DbCartItemWithOwnership,
  DbCartItemWithPlan,
  DbPlanRow,
  SupabaseAdminClient,
} from '~~/shared/types/cart'
import type { PlanMetadata } from '#server/utils/plan-helpers'
import { createError } from 'h3'
import {
  extractBillerInfo,
  isVariableAmountPlan,
  resolveBillerSlug,
  safePrice,
} from '#server/utils/plan-helpers'

// Constants

const SELECT_PLAN_FIELDS = 'id, name, price, service_provider, is_active, metadata, biller_id, billers(slug, category)'

const SELECT_CART_ITEM_WITH_PLAN = `
  id,
  cart_id,
  plan_id,
  target_identifier,
  amount,
  product_name,
  created_at,
  updated_at,
  subscription_plans!inner (${SELECT_PLAN_FIELDS})
` as const

// Helpers

function formatCartItem(
  itemRow: DbCartItemRow,
  planRow: DbPlanRow,
): CartItemResponse {
  const metadata = (planRow.metadata ?? {}) as PlanMetadata
  const billerInfo = extractBillerInfo(planRow.billers)
  const billerSlug = resolveBillerSlug(billerInfo, metadata)
  const planPrice = safePrice(planRow.price)
  const isVariable = isVariableAmountPlan(planPrice, metadata)

  const effectiveAmount = isVariable
    ? safePrice(itemRow.amount)
    : (itemRow.amount !== null && itemRow.amount !== undefined
        ? safePrice(itemRow.amount)
        : planPrice)

  return {
    id: itemRow.id,
    cartId: itemRow.cart_id,
    planId: planRow.id,
    planName: planRow.name,
    serviceProvider: planRow.service_provider,
    billerSlug,
    targetIdentifier: itemRow.target_identifier,
    amount: effectiveAmount,
    isVariableAmount: isVariable,
    planPrice,
    createdAt: itemRow.created_at ?? new Date().toISOString(),
    updatedAt: itemRow.updated_at ?? new Date().toISOString(),
  }
}

function roundAmount(value: number): number {
  return Math.round(value * 100) / 100
}

// Service Functions

/**
 * Gets or creates a cart record for a given user_id.
 */
export async function getOrCreateUserCart(
  adminSupabase: SupabaseAdminClient,
  userId: string,
): Promise<string> {
  const { data: existingCart, error: fetchError } = await adminSupabase
    .from('carts')
    .select('id')
    .eq('user_id', userId)
    .maybeSingle()

  if (fetchError) {
    console.error('[cart-service] Error fetching user cart:', fetchError.message)
    throw createError({ statusCode: 500, message: 'Failed to retrieve user cart' })
  }

  if (existingCart) {
    return existingCart.id
  }

  const { data: newCart, error: insertError } = await adminSupabase
    .from('carts')
    .insert({ user_id: userId })
    .select('id')
    .single()

  if (insertError) {
    // Handle race condition where cart was created simultaneously
    if (insertError.code === '23505') {
      const { data: retryCart } = await adminSupabase
        .from('carts')
        .select('id')
        .eq('user_id', userId)
        .single()
      if (retryCart)
        return retryCart.id
    }
    console.error('[cart-service] Error creating user cart:', insertError.message)
    throw createError({ statusCode: 500, message: 'Failed to create user cart' })
  }

  return newCart.id
}

/**
 * Fetches the user's cart along with items and cart-level summary.
 */
export async function getCartWithItems(
  adminSupabase: SupabaseAdminClient,
  userId: string,
): Promise<CartResponse> {
  const { data: cartRow, error: cartError } = await adminSupabase
    .from('carts')
    .select('id, created_at, updated_at')
    .eq('user_id', userId)
    .maybeSingle()

  if (cartError) {
    console.error('[cart-service] Error fetching cart:', cartError.message)
    throw createError({ statusCode: 500, message: 'Failed to retrieve cart' })
  }

  let cartId: string
  let createdAt: string
  let updatedAt: string

  if (!cartRow) {
    cartId = await getOrCreateUserCart(adminSupabase, userId)
    const now = new Date().toISOString()
    createdAt = now
    updatedAt = now
  }
  else {
    cartId = cartRow.id
    createdAt = cartRow.created_at ?? new Date().toISOString()
    updatedAt = cartRow.updated_at ?? new Date().toISOString()
  }

  const { data: items, error: itemsError } = await adminSupabase
    .from('cart_items')
    .select(SELECT_CART_ITEM_WITH_PLAN)
    .eq('cart_id', cartId)
    .order('created_at', { ascending: true })

  if (itemsError) {
    console.error('[cart-service] Error fetching cart items:', itemsError.message)
    throw createError({ statusCode: 500, message: 'Failed to retrieve cart items' })
  }

  const formattedItems: CartItemResponse[] = (items as DbCartItemWithPlan[] ?? [])
    .map(item => formatCartItem(item, item.subscription_plans))

  const estimatedTotal = formattedItems.reduce((sum, item) => sum + item.amount, 0)

  return {
    id: cartId,
    userId,
    items: formattedItems,
    summary: {
      itemCount: formattedItems.length,
      estimatedTotal: roundAmount(estimatedTotal),
    },
    createdAt,
    updatedAt,
  }
}

/**
 * Adds or updates an item in the user's cart (upsert by cart_id, plan_id, target_identifier).
 */
export async function addOrUpdateCartItem(
  adminSupabase: SupabaseAdminClient,
  userId: string,
  input: { planId: string, targetIdentifier: string, amount?: number },
): Promise<{ item: CartItemResponse, cart: CartResponse }> {
  const cartId = await getOrCreateUserCart(adminSupabase, userId)

  // 1. Validate plan existence and active status
  const { data: plan, error: planError } = await adminSupabase
    .from('subscription_plans')
    .select(SELECT_PLAN_FIELDS)
    .eq('id', input.planId)
    .single()

  if (planError || !plan) {
    throw createError({ statusCode: 404, message: 'Subscription plan not found' })
  }

  if (!plan.is_active) {
    throw createError({ statusCode: 400, message: 'This subscription plan is currently unavailable' })
  }

  // 2. Validate and resolve amount
  const metadata = (plan.metadata ?? {}) as PlanMetadata
  const rawPrice = safePrice((plan as DbPlanRow).price)
  const isVariable = isVariableAmountPlan(rawPrice, metadata)

  let finalAmount: number

  if (isVariable) {
    if (input.amount === undefined || input.amount === null) {
      throw createError({
        statusCode: 400,
        message: 'An amount is required for variable-price subscription plans',
      })
    }
    if (input.amount < 50) {
      throw createError({
        statusCode: 400,
        message: 'Subscription amount must be at least 50 NGN',
      })
    }
    finalAmount = roundAmount(input.amount)
  }
  else {
    finalAmount = input.amount !== undefined && input.amount !== null
      ? roundAmount(input.amount)
      : rawPrice
  }

  const now = new Date().toISOString()

  // Upsert cart item
  const { data: upsertedItem, error: upsertError } = await adminSupabase
    .from('cart_items')
    .upsert(
      {
        cart_id: cartId,
        plan_id: input.planId,
        target_identifier: input.targetIdentifier,
        amount: finalAmount,
        product_name: plan.name,
        updated_at: now,
      },
      { onConflict: 'cart_id,plan_id,target_identifier' },
    )
    .select(SELECT_CART_ITEM_WITH_PLAN)
    .single()

  if (upsertError) {
    console.error('[cart-service] Error upserting cart item:', upsertError.message)
    throw createError({ statusCode: 500, message: 'Failed to add item to cart' })
  }

  // Update cart updated_at
  await adminSupabase
    .from('carts')
    .update({ updated_at: now })
    .eq('id', cartId)

  const typedUpserted = upsertedItem as DbCartItemWithPlan
  const formattedItem = formatCartItem(typedUpserted, typedUpserted.subscription_plans)
  const updatedCart = await getCartWithItems(adminSupabase, userId)

  return { item: formattedItem, cart: updatedCart }
}

/**
 * Patches a specific cart item belonging to the current user.
 */
export async function patchCartItem(
  adminSupabase: SupabaseAdminClient,
  userId: string,
  itemId: string,
  input: { targetIdentifier?: string, amount?: number },
): Promise<CartItemResponse> {
  // Fetch item and verify user ownership via carts relation
  const { data: existingItem, error: fetchError } = await adminSupabase
    .from('cart_items')
    .select(`
      id,
      cart_id,
      plan_id,
      target_identifier,
      amount,
      product_name,
      created_at,
      updated_at,
      carts!inner(user_id),
      subscription_plans!inner (${SELECT_PLAN_FIELDS})
    `)
    .eq('id', itemId)
    .single()

  const typedExisting = existingItem as DbCartItemWithOwnership | null

  if (fetchError || !typedExisting || typedExisting.carts?.user_id !== userId) {
    throw createError({ statusCode: 404, message: 'Cart item not found' })
  }

  const planRow = typedExisting.subscription_plans
  const metadata = (planRow.metadata ?? {}) as PlanMetadata
  const rawPrice = safePrice(planRow.price)
  const isVariable = isVariableAmountPlan(rawPrice, metadata)

  let updatedAmount = typedExisting.amount

  if (input.amount !== undefined) {
    if (isVariable && input.amount < 50) {
      throw createError({
        statusCode: 400,
        message: 'Subscription amount must be at least 50 NGN',
      })
    }
    updatedAmount = roundAmount(input.amount)
  }
  else if (isVariable && (updatedAmount === null || updatedAmount < 50)) {
    throw createError({
      statusCode: 400,
      message: 'An amount of at least 50 NGN is required for this variable-price plan',
    })
  }

  const updatedTarget = input.targetIdentifier ?? typedExisting.target_identifier
  const now = new Date().toISOString()

  // Perform update
  const { data: updatedItem, error: updateError } = await adminSupabase
    .from('cart_items')
    .update({
      target_identifier: updatedTarget,
      amount: updatedAmount,
      updated_at: now,
    })
    .eq('id', itemId)
    .select(SELECT_CART_ITEM_WITH_PLAN)
    .single()

  if (updateError) {
    if (updateError.code === '23505') {
      throw createError({
        statusCode: 409,
        message: 'An item with this plan and target identifier already exists in your cart',
      })
    }
    console.error('[cart-service] Error updating cart item:', updateError.message)
    throw createError({ statusCode: 500, message: 'Failed to update cart item' })
  }

  // Update cart updated_at
  await adminSupabase
    .from('carts')
    .update({ updated_at: now })
    .eq('id', typedExisting.cart_id)

  const typedUpdated = updatedItem as DbCartItemWithPlan
  return formatCartItem(typedUpdated, typedUpdated.subscription_plans)
}

/**
 * Deletes a specific cart item belonging to the authenticated user.
 */
export async function deleteCartItem(
  adminSupabase: SupabaseAdminClient,
  userId: string,
  itemId: string,
): Promise<{ success: true }> {
  const { data: existingItem, error: fetchError } = await adminSupabase
    .from('cart_items')
    .select('id, cart_id, carts!inner(user_id)')
    .eq('id', itemId)
    .single()

  const typedExisting = existingItem as (DbCartItemRow & { carts: { user_id: string } }) | null

  if (fetchError || !typedExisting || typedExisting.carts?.user_id !== userId) {
    throw createError({ statusCode: 404, message: 'Cart item not found' })
  }

  const { error: deleteError } = await adminSupabase
    .from('cart_items')
    .delete()
    .eq('id', itemId)

  if (deleteError) {
    console.error('[cart-service] Error deleting cart item:', deleteError.message)
    throw createError({ statusCode: 500, message: 'Failed to delete cart item' })
  }

  await adminSupabase
    .from('carts')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', typedExisting.cart_id)

  return { success: true }
}

/**
 * Clears all items in the authenticated user's cart.
 */
export async function clearUserCart(
  adminSupabase: SupabaseAdminClient,
  userId: string,
): Promise<{ success: true }> {
  const { data: cartRow } = await adminSupabase
    .from('carts')
    .select('id')
    .eq('user_id', userId)
    .maybeSingle()

  if (!cartRow) {
    return { success: true }
  }

  const { error: deleteError } = await adminSupabase
    .from('cart_items')
    .delete()
    .eq('cart_id', cartRow.id)

  if (deleteError) {
    console.error('[cart-service] Error clearing cart items:', deleteError.message)
    throw createError({ statusCode: 500, message: 'Failed to clear cart' })
  }

  await adminSupabase
    .from('carts')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', cartRow.id)

  return { success: true }
}
