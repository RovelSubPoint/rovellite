<script setup lang="ts">
import type { DropdownMenuItem, TabsItem } from '@nuxt/ui'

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

const { subscribe, isPaying } = useCheckout()
const cartStore = useCartStore()
const { displayedBalance, refresh: refreshWallet } = await useWallet()
const { format } = useCurrency()
const toast = useToast()
const route = useRoute()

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
  title: 'Buy Data',
  layout: 'dashboard-layout',
  middleware: 'auth',
})

// ISPs (Smile, Spectranet, ...) sell to an account ID, not a mobile number
const isTelco = ['MTN', 'AIRTEL', 'GLO', '9MOBILE'].includes(String(route.params.slug).toUpperCase())

// Same rule the server applies at checkout; the output is the local 0803xxxxxxx form
const telcoPhoneSchema = z.string().trim().min(1, 'Enter a phone number to continue').transform((value, ctx) => {
  const phone = normalizeNgMobile(value)
  if (!phone) {
    ctx.addIssue({ code: 'custom', message: 'Enter a valid Nigerian mobile number, e.g. 08031234567' })
    return z.NEVER
  }
  return phone
})

const phoneSchema = isTelco
  ? telcoPhoneSchema
  : z.string().trim().min(1, 'Enter an account ID to continue')

const formSchema = z.object({
  phoneNumber: phoneSchema,
})

type Schema = z.output<typeof formSchema>

const [DefineFormTemplate, ReuseFormTemplate] = createReusableTemplate<{
  plan: SubscriptionPlan | null
}>()

const isDesktop = useMediaQuery('(min-width: 768px)')

const open = ref(false)
const showSuccess = ref(false)
const selectedPlan = ref<SubscriptionPlan | null>(null)

function openPlan(plan: SubscriptionPlan) {
  if (!checkPhone())
    return
  selectedPlan.value = plan
  open.value = true
}

const state = reactive<Partial<Schema>>({
  // plan: '',
  phoneNumber: '',
})

const phoneResult = computed(() => phoneSchema.safeParse(state.phoneNumber))
const showPhoneError = ref(false) // hidden until the customer leaves the field or tries to continue
const phoneError = computed(() =>
  showPhoneError.value && !phoneResult.value.success ? phoneResult.value.error.issues[0]?.message : undefined,
)

// Returns the valid number or account ID, or shows why it can't be used
function checkPhone() {
  showPhoneError.value = true
  if (phoneResult.value.success)
    return phoneResult.value.data

  toast.add({ title: phoneError.value, color: 'error' })
  return null
}

const dataItemsTab = ref<TabsItem[]>([
  {
    label: 'Daily',
    slot: 'daily' as const,
  },
  {
    label: 'Weekly',
    slot: 'weekly' as const,
  },
  {
    label: 'Monthly',
    slot: 'monthly' as const,
  },
  {
    label: 'Social',
    slot: 'social' as const,
  },
])

const { data, status, error, refresh: refreshsub } = useLazyFetch<SubscriptionPlansResponse>('/api/subscription-plans', {
  query: {
    biller: route.params.slug,
    productType: 'data',
    // biller: 'MTN',
  },
})

const subplans = computed(() => data.value?.data ?? [])

function cart(phoneNumber: string) {
  cartStore.addToCart({
    planId: selectedPlan.value?.id ?? '',
    amount: selectedPlan.value?.price ?? 0,
    targetIdentifier: phoneNumber,
  })
}

const loading = ref(false)

async function itemToCart(selectedItem: SubscriptionPlan) {
  const phoneNumber = checkPhone()
  if (!phoneNumber)
    return

  loading.value = true
  try {
    await $fetch('/api/cart/validate', {
      method: 'POST',
      body: {
        subscriptionPlanId: selectedItem.id,
        targetIdentifier: phoneNumber,
        amount: selectedItem.price,
      },
    })

    cart(phoneNumber) // push to cart store now that validation passed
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
watch(() => [state.phoneNumber], () => {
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
    // amount: parsed.data.amount, // airtime is always variable-amount
    idempotencyKey: idempotencyKey.value,
  })
  if (!order)
    return // the composable already showed the error; the modal stays open

  idempotencyKey.value = undefined // the next purchase gets a fresh key
  open.value = false
  showSuccess.value = true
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
    <!-- Loading Skeleton when data is fetching from the API -->
    <div v-if="status === 'pending'" class="max-w-200 mx-auto border">
      <div class="border-2 border-[#E3EDF0] rounded-b-2xl p-4 sm:p-6">
        <div class="flex gap-4 w-full sm:max-w-lg mx-auto items-center mb-4">
          <USkeleton class="w-full h-8" />
          <USkeleton class="w-8 h-8" />
        </div>
        <div class="w-full sm:max-w-lg mx-auto">
          <div class="">
            <p class="mb-4">
              <USkeleton class="w-24 h-5" />
            </p>
          </div>
          <div class="flex gap-4 mb-3">
            <USkeleton class="w-12 h-6" />
            <USkeleton class="w-12 h-6" />
            <USkeleton class="w-12 h-6" />
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            <USkeleton class="w-full h-20" />
            <USkeleton class="w-full h-20" />
            <USkeleton class="w-full h-20" />
            <USkeleton class="w-full h-20" />
          </div>
        </div>
      </div>
    </div>

    <div v-else-if="error">
      {{ error }}
      <UButton variant="outline" @click="refreshsub()">
        Retry
      </UButton>
    </div>

    <section v-else-if="subplans" class="max-w-200 mx-auto">
      <!-- form body -->
      <div class="border-2 border-[#E3EDF0] rounded-b-2xl p-4 sm:p-6">
        <div class="flex gap-4 w-full sm:max-w-lg mx-auto items-start mb-4">
          <UFormField :error="phoneError" class="w-full">
            <UInput
              v-model="state.phoneNumber"
              :avatar="{
                src: subplans[0]?.image ?? '/images/rs-placeholder.png',
                loading: 'lazy',
              }"
              size="xl" class="w-full"
              variant="outline"
              :placeholder="isTelco ? 'Enter Phone Number' : 'Enter Account ID'" :type="isTelco ? 'tel' : 'text'"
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
            <p class="mb-2 font-semibold text-[#4D5155]">
              Top Up Data
            </p>
            <UTabs :items="dataItemsTab" variant="link" class="w-full mb-2.5">
              <template #weekly>
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4 mt-2">
                  plans for weekly data here
                </div>
              </template>
              <template #daily>
                <DefineFormTemplate v-slot="{ plan }">
                  <div class="space-y-2.5">
                    <div class="flex justify-between items-center">
                      <h4>Service Provider</h4>
                      <span class="flex items-center gap-2">
                        <NuxtImg :src="plan?.image ?? '/images/rs-placeholder.png'" class="w-10 h-10" alt="provider logo" />
                        <p class="text-[#676A6D] font-bold">Data</p>
                      </span>
                    </div>
                    <div class="flex justify-between gap-4 items-center">
                      <h4>Package</h4>
                      <h4 class="text-[#676A6D] font-bold text-ellipsis truncate text-nowrap">
                        {{ plan?.name }}
                      </h4>
                    </div>
                    <div class="flex justify-between items-center">
                      <h4>{{ isTelco ? 'Phone Number' : 'Account ID' }}</h4>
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
                        <!-- {{ format(plan?.price) }} -->
                        {{ plan?.price }}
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
                        :ui="{ base: 'bg-gray-400 text-black' }" size="xl" class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold" :loading="loading" :disabled="loading || !phoneResult.success" :label="loading ? 'Adding...' : 'Add to Cart'"
                        @click="plan && itemToCart(plan)"
                      />

                      <UButton
                        class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold"
                        size="xl"
                        :loading="isPaying"
                        :disabled="isPaying || !phoneResult.success"
                        :label="isPaying ? 'Processing' : 'Pay Now'"
                        @click="plan && payNow(plan)"
                      />
                    </div>
                  </div>
                </DefineFormTemplate>
                <div class="grid grid-cols-2 sm:grid-cols-3 gap-4 mt-2">
                  <UButton v-for="plans in subplans" :key="plans.id" class="border-2 border-secondary-200 hover:bg-transparent hover:border-primary rounded-[8px] p-4 bg-transparent" @click="openPlan(plans)">
                    <div class="bg-secondary rounded-[8px] flex flex-col gap-2 justify-between p-2 text-black w-full">
                      <p class="text-primary">
                        {{ plans.name }}
                      </p>
                      <p>{{ format(plans.price) }}</p>
                    </div>
                  </UButton>
                </div>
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
              </template>
              <template #monthly>
                <p>monthly data plans here</p>
              </template>
              <template #social>
                <p>social data plans here</p>
              </template>
            </UTabs>
          </div>
        </div>
      </div>
    </section>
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
  </main>
</template>
