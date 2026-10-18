import type { AddCartItemInput } from '#shared/validations/cart'
import { useCartStore } from '@/stores/cart'

// const PLACEHOLDER_IMAGE = '/images/rs-placeholder.png' // swap for your actual path

export function useAddToCart() {
  const cartStore = useCartStore()
  const toast = useToast()

  function addToCart(item: AddCartItemInput) {
    if (!item.planId || !item.targetIdentifier) {
      toast.add({
        title: 'Missing Information',
        description: 'Please fill in all required fields.',
        color: 'error',
        icon: 'i-lucide-alert-circle',
      })
      return
    }

    if (!item.amount || item.amount <= 0) {
      toast.add({
        title: 'Invalid Amount',
        description: 'Please enter a valid amount.',
        color: 'error',
        icon: 'i-lucide-alert-circle',
      })
      return
    }

    cartStore.addToCart({
      planId: item.planId,
      targetIdentifier: item.targetIdentifier,
    })

    toast.add({
      title: 'Added to Cart',
      description: `${item.planId} added to cart`,
      icon: 'i-lucide-check',
    })
  }

  return { addToCart }
}
