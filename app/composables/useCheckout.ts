// composables/useCheckout.ts
interface SubscribeInput {
  planId: string
  targetIdentifier: string
  idempotencyKey: string
  amount?: number // variable-amount plans only
  confirmDuplicate?: boolean // the customer chose to buy again while an identical order is pending
}

interface SubscribeResult {
  orderId: string
  status: string
  amount: number
  planName: string
  serviceProvider: string
  targetIdentifier: string
}

interface SubscribeResponse {
  success: boolean
  message: string
  data: SubscribeResult
}

export function useCheckout() {
  const toast = useToast()
  const isPaying = ref(false)
  // The last attempt was refused because an identical order is still pending
  const duplicatePending = ref(false)

  function fail(description: string) {
    toast.add({ title: 'Payment failed', description, color: 'error' })
    return null
  }

  async function subscribe(input: SubscribeInput): Promise<SubscribeResult | null> {
    if (isPaying.value)
      return null
    isPaying.value = true
    duplicatePending.value = false

    try {
      const res = await $fetch<SubscribeResponse>('/api/checkout/subscribe', {
        method: 'POST',
        body: {
          subscriptionPlanId: input.planId, // different key name from the cart endpoint
          targetIdentifier: input.targetIdentifier,
          idempotencyKey: input.idempotencyKey,
          amount: input.amount,
          confirmDuplicate: input.confirmDuplicate,
        },
      })

      // apiResponse.error may arrive as a normal body, so check the flag too
      if (!res.success)
        return fail(res.message)
      return res.data
    }
    catch (e: any) {
      console.error('[checkout] subscribe failed:', e?.statusCode, e?.data)

      const status = e?.statusCode
      duplicatePending.value = e?.data?.error === 'DUPLICATE_PENDING_ORDER'
      if ([400, 404, 409, 503].includes(status)) {
        // The endpoint's own messages, e.g. "Insufficient wallet balance..."
        return fail(e.data?.message ?? 'Please check your details and try again.')
      }
      if (status === 401)
        return fail('Your session has expired. Please sign in again.')
      if (!status)
        return fail('Check your connection and try again. You won\'t be charged twice.')
      return fail('Something went wrong. Please try again.')
    }
    finally {
      isPaying.value = false
    }
  }

  return { subscribe, isPaying, duplicatePending }
}
