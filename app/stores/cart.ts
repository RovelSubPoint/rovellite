import type { AddCartItemInput } from '#shared/validations/cart'
// This now perfectly matches your CartItem Props
export interface CartItemType {
  id: string // cart row id: use this for keys, update and remove
  cartId: string
  planId: string
  planName: string
  planPrice: number
  amount: number
  isVariableAmount: boolean
  billerSlug: string
  serviceProvider: string
  targetIdentifier: string // string, not number
  createdAt: string
  updatedAt: string
}

export interface CartSummary {
  itemCount: number
  estimatedTotal: number
}

export interface Cart {
  id: string
  userId: string
  items: CartItemType[]
  summary: CartSummary
  createdAt: string
  updatedAt: string
}

export interface CartResponse {
  success: boolean
  message: string
  data: Cart
  timestamp: string
}

export const useCartStore = defineStore('cart', () => {
  // State
  const items = ref<CartItemType[]>([])
  const isAddingItem = ref(false)
  const toast = useToast()

  // The only place that knows the DB's snake_case shape
  // function toCartItem(row: any) {
  //   return {
  //     planId: row.product_id,
  //     planName: row.product_name,
  //     amount: Number(row.amount),
  //     billerSlug: row.biller_slug ?? undefined,
  //     targetIdentifier: row.customer_reference,
  //   }
  // }

  const { data, refresh } = useLazyFetch<CartResponse>('/api/cart', {
    key: 'cart',
    server: false, // private, per-user data: no SEO value, and avoids SSR auth failures
    watch: false, // re-fetch whenever the cart items change
  })

  // Mirror the server response into `items`
  watch(data, (res) => {
    if (!res)
      return
    items.value = (res.data?.items ?? [])
  }, { immediate: true })

  // The count is simply the length of the array
  const cartItemCount = computed(() => items.value.length)

  // The total is the sum of all item amounts
  const cartTotalAmount = computed(() => {
    return items.value.reduce((total, item) => total + item.amount, 0)
  })

  // Actions
  async function addToCart(newItem: AddCartItemInput): Promise<boolean> {
    isAddingItem.value = true
    // Check if the item is already in the cart

    try {
      await $fetch('/api/cart/items', {
        method: 'POST',
        body: {
          planId: newItem.planId,
          targetIdentifier: newItem.targetIdentifier,
          amount: newItem.amount,
        },
      })
      await refresh() // the watcher on `data` re-maps items
      toast.add({ title: 'Added to cart', color: 'success' })
      return true
    }
    catch (e) {
      console.error('[cart] add failed:', e)
      toast.add({ title: 'Couldn\'t add to cart', color: 'error' })
      return false
    }
    finally {
      isAddingItem.value = false
    }
  }

  // Used by the quantity stepper in the cart page. Clamped to a minimum of
  // 1 — dropping an item to zero is the trash/remove button's job, not this.
  // function updateQuantity(planId: string, quantity: number) {
  //   const item = items.value.find(item => item.planId === planId)
  //   if (!item)
  //     return

  //   item.quantity = Math.max(1, Math.floor(quantity))
  // }

  async function removeFromCart(itemId: string): Promise<boolean> {
    const index = items.value.findIndex(item => item.id === itemId)
    const removed = items.value[index]
    if (!removed)
      return false

    // Optimistic: the row disappears immediately
    items.value.splice(index, 1)

    try {
      await $fetch(`/api/cart/items/${itemId}`, { method: 'DELETE' })
      return true
    }
    catch (e: any) {
    // Already gone on the server (another tab, for example): nothing to undo
      if (e?.statusCode === 404)
        return true

      console.error('[cart] remove failed:', e)
      // Put only this item back, in its original position
      items.value.splice(Math.min(index, items.value.length), 0, removed)
      toast.add({
        title: 'Couldn\'t remove item',
        color: 'error',
      })
      return false
    }
  }

  async function clearCart(): Promise<boolean> {
    const removed = items.value

    // Optimistic: the cart empties immediately
    items.value = []

    try {
      const res = await $fetch('/api/cart', { method: 'DELETE' })
      // Errors can arrive with HTTP 200, so check the flag
      if (!res.success)
        throw new Error(res.message)
    }
    catch (e) {
      console.error('[cart] clear failed:', e)
      items.value = removed
      toast.add({ title: 'Couldn\'t clear your cart', color: 'error' })
      return false
    }

    await refresh() // keep the fetched cart in step with the server
    return true
  }

  return {
    items,
    cartItemCount,
    cartTotalAmount,
    addToCart,
    // updateQuantity,
    removeFromCart,
    clearCart,
    // getLineTotal,
  }
})
