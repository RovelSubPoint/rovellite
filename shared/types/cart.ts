import type { createAdminSupabaseClient } from '#server/utils/supabase'

export type SupabaseAdminClient = ReturnType<typeof createAdminSupabaseClient>

export interface DbBillerRow {
  slug: string
  category: string
}

export interface DbPlanRow {
  id: string
  name: string
  price: number | null
  service_provider: string
  is_active: boolean
  metadata: Record<string, unknown> | null
  biller_id: string | null
  billers: DbBillerRow | null
}

export interface DbCartItemRow {
  id: string
  cart_id: string
  plan_id: string
  target_identifier: string
  amount: number | null
  product_name: string | null
  created_at: string | null
  updated_at: string | null
}

export interface DbCartItemWithPlan extends DbCartItemRow {
  subscription_plans: DbPlanRow
}

export interface DbCartItemWithOwnership extends DbCartItemRow {
  carts: { user_id: string }
  subscription_plans: DbPlanRow
}

export interface CartItemResponse {
  id: string
  cartId: string
  planId: string
  planName: string
  serviceProvider: string
  billerSlug: string | null
  targetIdentifier: string
  amount: number
  isVariableAmount: boolean
  planPrice: number
  createdAt: string
  updatedAt: string
}

export interface CartSummary {
  itemCount: number
  estimatedTotal: number
}

export interface CartResponse {
  id: string
  userId: string
  items: CartItemResponse[]
  summary: CartSummary
  createdAt: string
  updatedAt: string
}
