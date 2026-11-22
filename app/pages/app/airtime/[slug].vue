<script setup lang="ts">
// import type { FormSubmitEvent } from '@nuxt/ui'
import type { DropdownMenuItem } from '@nuxt/ui'
import { createReusableTemplate, useMediaQuery } from '@vueuse/core'

import { z } from 'zod'

import { normalizeNgMobile } from '#shared/validations/phone'
import EarnSlide from '@/components/slides/EarnSlide.vue'
import RechargeSlide from '@/components/slides/RechargeSlide.vue'
import ReferSlide from '@/components/slides/ReferSlide.vue'

interface SubscriptionPlan {
  id: string
  name: string
  slug: string
  price: number
  isVariableAmount: boolean
  productType: string
  serviceProvider: string
  billerSlug: string
  image: string
}

interface SubscriptionPlansResponse {
  success: boolean
  message: string
  data: SubscriptionPlan[]
  timestamp: string
}

// const { getUser } = useAuth()
// const { addToCart } = useAddToCart()
const { subscribe, isPaying } = useCheckout()
const cartStore = useCartStore()
const { displayedBalance, refresh: refreshWallet } = await useWallet()
const route = useRoute()
const toast = useToast()
// const { format } = useCurrency()

const beneficiaries = ref<DropdownMenuItem[]>([
  {
    label: 'Suleiman',
    description: '07095057433',
  },
  {
    label: 'Akorede',
    description: '09085027435',
  },
])

definePageMeta({
  title: 'Buy Airtime',
  layout: 'dashboard-layout',
  middleware: 'auth',
})

const [DefineFormTemplate, ReuseFormTemplate] = createReusableTemplate<{
  plan: SubscriptionPlan | null
}>()

const isDesktop = useMediaQuery('(min-width: 768px)')

const open = ref(false)
const showSuccess = ref(false)
const selectedPlan = ref<SubscriptionPlan | null>(null)

// Same rule the server applies at checkout; the output is the local 0803xxxxxxx form
const phoneSchema = z.string().trim().min(1, 'Enter a phone number to continue').transform((value, ctx) => {
  const phone = normalizeNgMobile(value)
  if (!phone) {
    ctx.addIssue({ code: 'custom', message: 'Enter a valid Nigerian mobile number, e.g. 08031234567' })
    return z.NEVER
  }
  return phone
})

const amountSchema = z
  .number({ error: 'Enter an amount' })
  .int('Amount must be a whole number')
  .min(50, 'Minimum is ₦50')
  .max(200_000, 'Maximum is ₦200,000')

const formSchema = z.object({
  amount: amountSchema,
  phoneNumber: phoneSchema,
})

type Schema = z.output<typeof formSchema>

const state = reactive<Partial<Schema>>({
  amount: undefined,
  phoneNumber: '',
})

const phoneResult = computed(() => phoneSchema.safeParse(state.phoneNumber))
const showPhoneError = ref(false) // hidden until the customer leaves the field or tries to continue
const phoneError = computed(() =>
  showPhoneError.value && !phoneResult.value.success ? phoneResult.value.error.issues[0]?.message : undefined,
)

// Returns the valid number, or shows why it can't be used
function checkPhone() {
  showPhoneError.value = true
  if (phoneResult.value.success)
    return phoneResult.value.data

  toast.add({ title: phoneError.value, color: 'error' })
  return null
}

const amountResult = computed(() => amountSchema.safeParse(state.amount))
const showAmountError = ref(false)
const amountError = computed(() =>
  showAmountError.value && !amountResult.value.success ? amountResult.value.error.issues[0]?.message : undefined,
)

// Returns the valid amount, or shows why it can't be used
function checkAmount() {
  showAmountError.value = true
  if (amountResult.value.success)
    return amountResult.value.data

  toast.add({ title: amountError.value, color: 'error' })
  return null
}

const canProceed = computed(() => phoneResult.value.success && amountResult.value.success)

function cart(phoneNumber: string, amount: number) {
  cartStore.addToCart({
    planId: selectedPlan.value?.id ?? '',
    targetIdentifier: phoneNumber,
    amount,
  })
}

const { data, refresh: _refreshsub, status, error } = useLazyFetch<SubscriptionPlansResponse>('/api/subscription-plans', {
  query: {
    biller: route.params.slug,
    productType: 'airtime',
    // biller: 'MTN',
  },
})

const airtimeOffer = computed(() => {
  if (data.value?.success) {
    return data.value.data?.[0] ?? null
  }
  return null
})

function openPlan(plan: SubscriptionPlan) {
  selectedPlan.value = plan
  open.value = true
}

function onNext() {
  if (!airtimeOffer.value)
    return // narrows to `SubscriptionPlan`
  if (!checkPhone() || !checkAmount())
    return
  openPlan(airtimeOffer.value)
}

// Mock API response, swap for your real fetch later
const plans = [
  { id: 'a1', amount: 100 },
  { id: 'a2', amount: 200 },
  { id: 'a3', amount: 300 },
  { id: 'a4', amount: 400 },
  { id: 'a5', amount: 500 },
  { id: 'a6', amount: 600 },
  { id: 'a7', amount: 700 },
  { id: 'a8', amount: 800 },
]

const itemsTiles = plans.map(p => ({
  label: `₦${p.amount.toLocaleString()}`,
  value: p.amount,
}))

const loading = ref(false)

async function itemToCart(selectedItem: SubscriptionPlan) {
  const phoneNumber = checkPhone()
  if (!phoneNumber)
    return
  const amount = checkAmount()
  if (!amount)
    return

  loading.value = true
  try {
    await $fetch('/api/cart/validate', {
      method: 'POST',
      body: {
        subscriptionPlanId: selectedItem.id,
        targetIdentifier: phoneNumber,
        amount,
      },
    })

    cart(phoneNumber, amount) // push to cart store now that validation passed
    open.value = false
  }
  catch (err) {
    toast.add({
      title: 'Failed to validate cart',
      description: err instanceof Error ? err.message : 'Something went wrong',
      color: 'error',
    })
  }
  finally {
    loading.value = false
  }
}

// One key per purchase attempt, not per click
const idempotencyKey = ref<string>()

// Different details = a different purchase, so a new key
watch(() => [state.phoneNumber, state.amount], () => {
  idempotencyKey.value = undefined
})

async function payNow(plan: SubscriptionPlan) {
  const parsed = formSchema.safeParse(state)
  if (!parsed.success) {
    console.error('[airtime] form invalid:', parsed.error.issues)
    return
  }

  idempotencyKey.value ??= crypto.randomUUID()

  const order = await subscribe({
    planId: plan.id,
    targetIdentifier: parsed.data.phoneNumber,
    amount: parsed.data.amount, // airtime is always variable-amount
    idempotencyKey: idempotencyKey.value,
  })
  if (!order)
    return // the composable already showed the error; the modal stays open

  idempotencyKey.value = undefined // the next purchase gets a fresh key
  open.value = false
  showSuccess.value = true

  // toast.add({
  //   title: 'Order placed',
  //   description: `${format(order.amount)} airtime to ${order.targetIdentifier} is being processed.`,
  //   color: 'success',
  // })
  // refresh the wallet balance here (whatever feeds `displayedBalance`)
  refreshWallet()
  // refresh table on dashboard
  refreshNuxtData('transactions')
}

type Slide
  = | { type: 'refer', title: string, description: string, image: string }
    | { type: 'earn', title: string, description: string, image: string }
    | { type: 'recharge', title: string, description: string, image: string }

const slideComponents = {
  refer: ReferSlide,
  earn: EarnSlide,
  recharge: RechargeSlide,
} as const

const items: Slide[] = [
  { type: 'refer', title: 'Refer & Earn', description: 'Invite friends and earn on their first transaction.', image: '/images/data/refer.png' },
  { type: 'earn', title: 'Earn As An Agent', description: 'Buy cheaper and resell at you own prices', image: '/images/data/refer.png' },
  { type: 'recharge', title: 'Recharge & Get Rewarded!', description: 'Get 6% cashback on every purchase', image: '/images/data/recharge-wallet.png' },
]

function slideProps(item: Slide) {
  const { type, ...rest } = item
  return rest
}
</script>

<template>
  <main class="bg-white font-poppins rounded-[20px] md:p-7 relative">
    <section class="max-w-200 mx-auto rounded-t-2xl">
      <UCarousel
        v-slot="{ item }"
        dots
        :autoplay="{ delay: 5000 }"
        :items="items"
        :ui="{
          root: 'relative',
          item: 'w-full',
          container: 'transition-[height]',
          dots: 'absolute inset-x-0 bottom-3 justify-center ps-6 gap-1.5',
          dot: 'w-2 h-1.5 rounded-full bg-white transition-all duration-300 data-[state=active]:w-6 data-[state=active]:bg-[#1177FE]',
        }"
      >
        <component :is="slideComponents[item.type]" v-bind="slideProps(item)" />
      </UCarousel>
    </section>

    <!-- Loading skeleton while the airtime plan is being fetched -->
    <div v-if="status === 'pending'" class="max-w-200 mx-auto">
      <div class="border-2 border-[#E3EDF0] rounded-b-2xl p-4 sm:p-6">
        <!-- phone number + beneficiaries -->
        <div class="flex gap-4 w-full sm:max-w-lg mx-auto items-center mb-4">
          <USkeleton class="w-full h-10" />
          <USkeleton class="w-8 h-8 shrink-0" />
        </div>
        <div class="w-full sm:max-w-lg mx-auto">
          <USkeleton class="w-36 h-5 mb-4" />
          <!-- amount tiles -->
          <div class="grid grid-cols-4 gap-3 mb-4">
            <USkeleton v-for="tile in 8" :key="tile" class="w-full h-18 rounded-lg" />
          </div>
          <!-- amount input + next button -->
          <div class="flex gap-4 justify-between items-center">
            <USkeleton class="w-48 h-8" />
            <USkeleton class="w-14 h-8" />
          </div>
        </div>
      </div>
    </div>

    <section v-else class="max-w-200 mx-auto">
      <div class="border-2 border-[#E3EDF0] rounded-b-2xl p-4 sm:p-6">
        <div class="flex gap-4 w-full sm:max-w-lg mx-auto items-start mb-4">
          <UFormField :error="phoneError" class="w-full">
            <UInput
              v-model="state.phoneNumber"
              :avatar="{
                src: airtimeOffer?.image ?? '/images/rs-placeholder.png',
                loading: 'lazy',
              }"
              size="xl" class="w-full"
              variant="outline"
              placeholder="Enter Phone Number" type="tel"
              @blur="showPhoneError = !!state.phoneNumber"
            />
          </UFormField>
          <div>
            <UDropdownMenu :items="beneficiaries">
              <UButton icon="i-lucide-user-round" color="neutral" variant="outline" />
            </UDropdownMenu>
          </div>
        </div>
        <div class="w-full sm:max-w-lg mx-auto">
          <div class="">
            <p class="mb-4 font-semibold text-[#4D5155]">
              Select an amount
            </p>
          </div>
          <!-- radio group button tiles -->
          <div>
            <URadioGroup
              v-model="state.amount"
              :items="itemsTiles"
              variant="card"
              indicator="hidden"
              :ui="{
                fieldset: 'grid grid-cols-4 gap-3',
                item: 'justify-center text-center border p-2',
                wrapper: 'rounded-md bg-secondary flex items-center justify-center p-4',
                label: 'text-primary font-semibold md:font-bold',
              }"
              class="mb-4 text-primary"
            />
          </div>
          <div class="flex gap-4 justify-between items-start">
            <UFormField :error="amountError">
              <UInput
                v-model="state.amount" :ui="{
                  base: 'rounded-none border-0 ring-0 outline-0 border-b border-accented focus:border-primary focus-visible:border-primary',
                }" icon="i-lucide-hash" variant="none" class="rounded-none outline-none border-none" placeholder="50 - 200,000"
                type="number" inputmode="numeric" min="50" max="200000"
                @blur="showAmountError = !!state.amount"
              />
            </UFormField>
            <UButton @click="onNext()">
              Next
            </UButton>

            <DefineFormTemplate v-slot="{ plan }">
              <div class="space-y-2.5">
                <div class="flex justify-between items-center">
                  <h4>Service Provider</h4>
                  <span class="flex items-center gap-2">
                    <NuxtImg :src="plan?.image ?? '/images/rs-placeholder.png'" class="w-10 h-10" alt="provider logo" />
                    <p class="text-[#676A6D] font-bold">Airtime</p>
                  </span>
                </div>
                <div class="flex justify-between gap-4 items-center">
                  <h4>Package</h4>
                  <h4 class="text-[#676A6D] font-bold text-ellipsis truncate text-nowrap">
                    {{ plan?.name }}
                  </h4>
                </div>
                <div class="flex justify-between items-center">
                  <h4>Phone Number</h4>
                  <h4 class="text-[#676A6D] font-bold">
                    {{ phoneResult.success ? phoneResult.data : state.phoneNumber }}
                  </h4>
                </div>
                <div class="flex justify-between items-center">
                  <h4>Save Beneficiary</h4>
                  <USwitch />
                </div>
                <div class="flex justify-between items-center">
                  <h4>Bonus To Earn</h4>
                  <span class="bg-secondary text-primary rounded-lg p-2">
                    #20 Cashback
                  </span>
                </div>
                <USeparator />
                <div class="flex justify-between items-center">
                  <h4>Amount</h4>
                  <span class="text-primary">
                    {{ state.amount }}
                  </span>
                </div>
                <USeparator />

                <div class="bg-[#F9F9FB] flex justify-between items-center p-3 rounded-lg">
                  <h4>Wallet Balance</h4>
                  <span class="text-[#676A6D] font-bold">
                    {{ displayedBalance }}
                  </span>
                </div>
                <div class="flex sm:items-start gap-4">
                  <UButton
                    :ui="{ base: 'bg-gray-400 text-black' }" size="xl" class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold" :loading="loading" :disabled="loading || !canProceed" :label="loading ? 'Adding...' : 'Add to Cart'"
                    @click="plan && itemToCart(plan)"
                  />
                  <UButton
                    class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold"
                    size="xl"
                    :loading="isPaying"
                    :disabled="isPaying || !canProceed"
                    :label="isPaying ? 'Processing' : 'Pay Now'"
                    @click="plan && payNow(plan)"
                  />
                </div>
              </div>
            </DefineFormTemplate>

            <UModal
              v-if="isDesktop" v-model:open="open" :close="{
                color: 'primary',
                icon: 'i-lucide-circle-x',
                variant: 'ghost',
                class: 'rounded-full',
              }" :ui="{ header: 'min-h-min', close: 'absolute top-4 inset-s-4 w-fit' }"
            >
              <template #body>
                <ReuseFormTemplate :plan="selectedPlan" />
              </template>
            </UModal>

            <UDrawer
              v-else v-model:open="open" :ui="{ actions: 'm-0' }" :close="{
                color: 'neutral',
                icon: 'i-lucide-circle-x',
                variant: 'ghost',
                class: 'rounded-full',
              }"
            >
              <template #body>
                <ReuseFormTemplate :plan="selectedPlan" />
              </template>
            </UDrawer>
          </div>
        </div>
      </div>
      <!-- modals -->
      <UModal
        v-model:open="showSuccess"
        :close="{
          color: 'primary',
          variant: 'outline',
          class: 'rounded-full',
        }"
      >
        <template #content>
          <div class="h-50 md:h-65 m-4 relative flex flex-col justify-center items-center gap-4">
            <UButton icon="i-lucide-x" color="neutral" size="sm" variant="subtle" class="rounded-full absolute top-2 right-2" />
            <span class="rounded-full flex items-center justify-center w-fit">
              <NuxtImg src="/images/payment-processing.svg" alt="payment svg" class="size-10 md:size-20 text-white" />
            </span>
            <p class="text-[18px] md:text-[32px] font-bold text-[#34383D]">
              Transaction Processing
            </p>
            <p class="text-center text-[15px] md:text-[18px] text-[#808385]">
              Your transaction is being processed completed.
            </p>
          </div>
        </template>
      </UModal>
    </section>
  </main>
</template>
