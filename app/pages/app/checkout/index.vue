<script setup lang="ts">
import { useCartStore } from '@/stores/cart'

definePageMeta({
  title: 'Checkout',
  layout: 'dashboard-layout',
  middleware: 'auth',
  // keepalive: true,
})

const { displayedBalance, refresh: refreshWallet } = await useWallet()
const cartStore = useCartStore()
const { format } = useCurrency()

interface CartCheckoutResponse {
  success: boolean
  message: string
  data: {
    orders: { orderId: string, status: string, amount: number, planName: string }[]
    totalAmount: number
    itemCount: number
    alreadyProcessed: boolean
  }
}

// Fixed-price plans are charged their current catalog price, not the price saved
// when the item was added; only variable plans use the customer's own amount.
const lines = computed(() => cartStore.items.map(item => ({
  ...item,
  payable: item.isVariableAmount ? item.amount : item.planPrice,
})))

const total = computed(() =>
  lines.value.reduce((sum, line) => sum + Math.round(line.payable * 100), 0) / 100,
)

const isPaying = ref(false)
const payError = ref('')
const showOrderStatus = ref(false)
const placedOrders = ref<CartCheckoutResponse['data']['orders']>([])
const alreadyPaid = ref(false)

// One idempotency key per cart. It must survive a reload: if a payment times out
// after the wallet was debited, paying again with a new key would charge twice.
const KEY_STORAGE = 'cart-checkout-key'
let savedKey: { signature: string, key: string } | null = null

function getIdempotencyKey() {
  const signature = JSON.stringify(lines.value.map(line => [line.id, line.payable]))

  if (!savedKey) {
    try {
      savedKey = JSON.parse(localStorage.getItem(KEY_STORAGE) ?? 'null')
    }
    catch {}
  }
  if (savedKey?.signature === signature)
    return savedKey.key

  savedKey = { signature, key: crypto.randomUUID() }
  try {
    localStorage.setItem(KEY_STORAGE, JSON.stringify(savedKey))
  }
  catch {}
  return savedKey.key
}

// Empties the cart that was just paid for. The key is dropped only once that
// worked; if it fails, paying the leftover cart again is a replay, not a charge.
async function clearPaidCart() {
  if (!await cartStore.clearCart())
    return

  savedKey = null
  try {
    localStorage.removeItem(KEY_STORAGE)
  }
  catch {}
}

async function payCart() {
  if (isPaying.value || !lines.value.length)
    return
  isPaying.value = true
  payError.value = ''

  try {
    const res = await $fetch<CartCheckoutResponse>('/api/checkout', {
      method: 'POST',
      body: {
        idempotencyKey: getIdempotencyKey(),
        totalAmount: total.value,
        cartItems: lines.value.map(line => ({
          productId: line.planId,
          productName: line.planName,
          amount: line.payable,
          billerId: line.billerSlug || line.planId,
          customerReference: line.targetIdentifier,
        })),
      },
    })

    // Errors can arrive with HTTP 200, so check the flag
    if (!res.success) {
      payError.value = res.message
      return
    }

    alreadyPaid.value = res.data.alreadyProcessed
    placedOrders.value = res.data.orders
    showOrderStatus.value = true
    await clearPaidCart()
    refreshWallet()
    refreshNuxtData('transactions')
  }
  catch (e: any) {
    const status = e?.statusCode
    if ([400, 404, 409, 503].includes(status))
      payError.value = e.data?.message ?? 'Please check your cart and try again.'
    else if (status === 401)
      payError.value = 'Your session has expired. Please sign in again.'
    else if (status === 429)
      payError.value = 'Too many attempts. Please wait a few minutes and try again.'
    else
      payError.value = 'We could not confirm your payment. Try again; you won\'t be charged twice for this cart.'
  }
  finally {
    isPaying.value = false
  }
}
</script>

<template>
  <main class="">
    <div class="flex flex-col gap-4 md:flex-row">
      <section class="rounded-[20px] bg-white p-4 w-full md:flex-1">
        <h2 class="text-[18px] md:text-[32px] md:leading-10.5 font-bold text-[#34383D] mb-2 md:mb-4">
          Checkout
        </h2>
        <div class="flex justify-between gap-4 items-center mb-4">
          <p class="text-base md:text-[18px] font-normal text-[#4D5155] capitalize">
            Item details
          </p>
          <UButton
            to="/app/cart"
            label="Edit Cart" leading-icon="i-lucide-edit-3" variant="ghost"
            class="rounded-sm px-1 py-0.5 text-[#808385] outline outline-[#80838554] text-sm"
            :ui="{ leadingIcon: 'size-3' }"
          />
        </div>

        <div class="rounded-sm mb-4 overflow-x-scroll p-1 flex gap-3.5 max-w-2xl">
          <div v-for="item in lines" :key="item.id" class="rounded-sm bg-[#F9F9FB] shadow-xs p-3.5 flex gap-2.5 max-w-60">
            <span class="border border-[#DBF4FF] bg-white rounded-md p-2 w-16 h-auto md:w-18 md:h-18 flex items-center justify-center">
              <NuxtImg
                src="/images/rs-placeholder.png"
                :alt="item.planName"
                class="rounded-full w-full h-full object-cover"
              />
            </span>
            <div class="flex flex-col flex-1 gap-0.5 md:gap-1.5 w-full text-ellipsis overflow-hidden">
              <h3 class="text-[#333333] text-[14px] truncate font-bold md:leading-[150%] tracking-[2%]">
                <span>{{ item.planName }}</span>
              </h3>
              <p class="text-[#565252] text-[14px] truncate tracking-[5%] font-normal leading-[150%]">
                <span>Id: {{ item.targetIdentifier }}</span>
              </p>
              <p class="text-[#565252] text-[14px] tracking-[5%] font-bold leading-[150%]">
                <span>{{ format(item.payable) }}</span>
              </p>
            </div>
          </div>
        </div>

        <div class="mb-4 md:mb-8">
          <p class="mb-4">
            Payment Method
          </p>
          <div class="border border-secondary p-3 rounded-sm flex gap-2.5 items-center md:gap-4 max-w-80">
            <span class="border border-primary rounded-sm p-2">
              <span class="bg-primary rounded-sm p-2 flex items-center justify-center">
                <UIcon name="i-lucide-credit-card" class="size-6 text-white" />
              </span>
            </span>

            <div>
              <p class="text-[15px] md:text-[16px] font-bold text-[#4D5155]">
                Wallet
              </p>
              <p class="text-[14px] md:text-[15px] text-[#808385]">
                Balance: {{ displayedBalance }}
              </p>
            </div>

            <span class="ml-auto">
              <UIcon name="i-lucide-circle-check" class="text-primary" />
            </span>
          </div>
        </div>
        <div class="p-4 text-center max-w-120 mx-auto hidden md:block">
          <UAlert v-if="payError" color="error" variant="subtle" :description="payError" class="mb-4 text-left" />
          <UButton
            class="justify-center md:text-[18px] w-full max-w-100 mx-auto py-3 rounded-[40px] font-bold mb-4"
            :loading="isPaying"
            :disabled="isPaying || !lines.length"
            :label="isPaying ? 'Processing' : 'Make Payment'"
            @click="payCart()"
          />
          <p>By clicking Make Payment, you agree to our <span class="text-primary">Terms of Use</span>, <span class="text-primary">Refund Policy</span>, and <span class="text-primary">Privacy Policy</span></p>
        </div>
      </section>

      <!-- summary section -->
      <div class="md:min-w-60 min-w-80">
        <section class="p-4 bg-white rounded-[20px]">
          <!-- should this section show if cart is empty -->
          <div class="text-[#565252]">
            <h4 class="font-bold text-black">
              Summary
            </h4>
            <USeparator class="my-4" />
            <!-- total product count -->
            <div class="text-[15px] md:text-[16px] flex gap-8 justify-between mb-2.5">
              <p>Total Products</p>
              <p class="font-bold">
                {{ cartStore.cartItemCount }}
              </p>
            </div>
            <div v-for="entity in lines" :key="entity.id" class="grid grid-cols-[1fr_auto] gap-4 overflow-hidden mb-2.5">
              <p class="truncate">
                {{ entity.planName }}
              </p>
              <p class="text-right">
                {{ format(entity.payable) }}
              </p>
            </div>
            <!-- rovelsub charges -->
            <div class="text-[15px] md:text-[16px] flex gap-8 justify-between mb-2">
              <p>Charges</p>
              <p class="font-bold">
                {{ format(0) }}
              </p>
            </div>
            <!-- bonus to earn -->
            <div class="text-[15px] md:text-[16px] flex gap-8 justify-between mb-2">
              <p>Bonus to Earn</p>
              <p class="bg-secondary text-primary rounded-sm px-1 p-0.5">
                {{ format(0) }}
              </p>
            </div>
            <!-- total amount -->
            <div class="md:text-[16px] flex gap-8 justify-between">
              <p>Total</p>
              <p class="text-primary font-bold">
                {{ format(total) }}
              </p>
            </div>
          </div>
        </section>

        <section class="hidden md:flex flex-col sm:flex-row md:flex-col gap-4 justify-center items-center mt-5">
          <NuxtLink
            to="/app/cart"
            class="bg-[#E6E6E7] flex items-center justify-center md:text-[18px] text-black w-full max-w-100 mx-auto py-3 rounded-[40px] font-bold"
          >
            Edit Cart
          </NuxtLink>
          <NuxtLink
            to="/app/dashboard"
            class="bg-[#E6E6E7] flex items-center justify-center md:text-[18px] text-black w-full max-w-100 mx-auto py-3 rounded-[40px] font-bold"
          >
            Continue Shopping
          </NuxtLink>
        </section>

        <div class="sm:p-4 text-center max-w-120 mx-auto md:hidden">
          <UAlert v-if="payError" color="error" variant="subtle" :description="payError" class="mb-4 text-left" />
          <UButton
            class="justify-center md:text-[18px] w-full max-w-100 mx-auto py-3 rounded-[40px] font-bold mb-4"
            :loading="isPaying"
            :disabled="isPaying || !lines.length"
            :label="isPaying ? 'Processing' : 'Make Payment'"
            @click="payCart()"
          />
          <p>By clicking Make Payment, you agree to our <span class="text-primary">Terms of Use</span>, <span class="text-primary">Refund Policy</span>, and <span class="text-primary">Privacy Policy</span></p>
        </div>
      </div>
    </div>
    <OrderStatusModal
      v-model:open="showOrderStatus" :orders="placedOrders"
      :note="alreadyPaid ? 'This cart was already paid for. You were not charged again.' : undefined"
      @settled="refreshWallet()"
    />
  </main>
</template>
