<script setup lang="ts">
import type { TabsItem } from '@nuxt/ui'
import type { coralPayCustomerDataSchema } from '#shared/validations/coralpay.schema'
import { createReusableTemplate, useMediaQuery } from '@vueuse/core'
import { z } from 'zod'

const { subscribe, isPaying, duplicatePending } = useCheckout()
const cartStore = useCartStore()
const route = useRoute()
const toast = useToast()
const { format } = useCurrency()
const { displayedBalance, refresh: refreshWallet } = await useWallet()
// const { getUser } = useAuth()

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

definePageMeta({
  layout: 'dashboard-layout',
  middleware: 'auth',
})

useSeoMeta({
  title: `TV/Decoders - ${route.params.slug}` as string,
  description: () => 'This is a description for the page',
})

// const loadspinner = ref(false)
// const slug = route.params.slug as string
// const billerId = route.query.billerId as string
// const category = route.query.category as string

const { data, status, error, refresh } = useLazyFetch<SubscriptionPlansResponse>('/api/subscription-plans', {
  query: {
    biller: route.params.slug,
    productType: 'paytv',
    // biller: 'DSTV',
  },
})

const tvPlans = computed(() => data.value?.data ?? [])

const ExclusivePayTvItemsTab = ref<TabsItem[]>([
  {
    label: 'Hot',
    slot: 'hot' as const,
  },
  {
    label: 'Premium',
    slot: 'premium' as const,
  },
])

const formSchema = z.object({
  // Lengths differ between providers, so the customer lookup is the real check
  decoderNumber: z
    .string()
    .trim()
    .min(1, 'Enter a smartcard number to continue')
    .regex(/^\d{7,13}$/, 'Enter a valid smartcard number (7 to 13 digits)'),
})

type Schema = z.output<typeof formSchema>

const state = reactive<Partial<Schema>>({
  decoderNumber: '', // back to an empty string
})

const decoderResult = computed(() => formSchema.shape.decoderNumber.safeParse(state.decoderNumber))
const showDecoderError = ref(false)
const decoderError = computed(() =>
  showDecoderError.value && !decoderResult.value.success ? decoderResult.value.error.issues[0]?.message : undefined,
)

// Only for variable-price plans (e.g. DStv Top Up); fixed plans always use their own price
const amountSchema = z
  .number({ error: 'Enter an amount' })
  .int('Amount must be a whole number')
  .min(50, 'Minimum is ₦50')

const amount = ref<number>()
const amountResult = computed(() => amountSchema.safeParse(amount.value))
const showAmountError = ref(false)
const amountError = computed(() =>
  showAmountError.value && !amountResult.value.success ? amountResult.value.error.issues[0]?.message : undefined,
)

const customerData = ref<z.infer<typeof coralPayCustomerDataSchema> | null>(null)
const customerName = computed(() => {
  const customer = customerData.value?.customer
  if (!customer)
    return ''
  return customer.customerName || `${customer.firstName ?? ''} ${customer.lastName ?? ''}`.trim() || state.decoderNumber
})

const [DefineFormTemplate, ReuseFormTemplate] = createReusableTemplate<{
  plan: SubscriptionPlan | null
}>()

const isDesktop = useMediaQuery('(min-width: 768px)')

const open = ref(false)
const showOrderStatus = ref(false)
const placedOrders = ref<{ orderId: string, planName: string, amount: number, targetIdentifier: string }[]>([])
const selectedPlan = ref<SubscriptionPlan | null>(null)

const loadingCustomerInfo = ref(false)
const lookupError = ref<string>()
let lookupId = 0 // only the latest lookup may write its result

function resetLookup() {
  lookupId++
  customerData.value = null
  lookupError.value = undefined
  loadingCustomerInfo.value = false
}

// The previous customer's details must never sit under a new number
watch(() => state.decoderNumber, resetLookup)

function openPlan(plan: SubscriptionPlan) {
  showDecoderError.value = true
  if (!decoderResult.value.success) {
    toast.add({ title: decoderError.value, color: 'error' })
    return
  }

  // The lookup is made for one specific plan, so a new plan needs a new one
  if (selectedPlan.value?.id !== plan.id) {
    resetLookup()
    amount.value = undefined
    showAmountError.value = false
  }

  selectedPlan.value = plan
  open.value = true

  // Variable plans need an amount first, so the customer starts that lookup
  if (!plan.isVariableAmount && !customerData.value && !loadingCustomerInfo.value)
    lookup()
}

async function lookup() {
  const plan = selectedPlan.value
  if (!plan || !decoderResult.value.success)
    return

  if (plan.isVariableAmount) {
    showAmountError.value = true
    if (!amountResult.value.success)
      return
  }

  resetLookup()
  const id = lookupId
  loadingCustomerInfo.value = true

  try {
    const res = await $fetch('/api/customer-enquiry', {
      method: 'POST',
      body: {
        subscriptionPlanId: plan.id,
        customerId: decoderResult.value.data,
        amount: plan.isVariableAmount ? amount.value : undefined,
      },
    })
    if (id !== lookupId)
      return

    // Errors can arrive with HTTP 200, so check the flag
    if (!res.success)
      lookupError.value = res.statusCode === 401 ? 'Your session has expired. Please sign in again.' : res.message
    else if (!res.data?.customer)
      lookupError.value = 'No customer was found for this smartcard number.'
    else
      customerData.value = res.data
  }
  catch (err: any) {
    if (id !== lookupId)
      return
    if (err?.statusCode === 401)
      lookupError.value = 'Your session has expired. Please sign in again.'
    else if (err?.statusCode === 429)
      lookupError.value = 'Too many attempts. Please wait a few minutes and try again.'
    else
      lookupError.value = err?.data?.message ?? 'Could not verify this smartcard number. Please try again.'
  }
  finally {
    if (id === lookupId)
      loadingCustomerInfo.value = false
  }
}

// Nothing can be bought until the customer is verified for the selected plan
const canProceed = computed(() =>
  !!customerData.value
  && decoderResult.value.success
  && (!selectedPlan.value?.isVariableAmount || amountResult.value.success),
)

const loading = ref(false)
async function itemToCart(selectedItem: SubscriptionPlan) {
  if (!canProceed.value || !decoderResult.value.success)
    return

  const item = {
    targetIdentifier: decoderResult.value.data,
    amount: selectedItem.isVariableAmount ? amount.value : undefined,
  }

  loading.value = true
  try {
    const res = await $fetch('/api/cart/validate', {
      method: 'POST',
      body: { subscriptionPlanId: selectedItem.id, ...item },
    })
    if (!res.success)
      throw new Error(res.message)

    // push to cart store now that validation passed
    if (await cartStore.addToCart({ planId: selectedItem.id, ...item }))
      open.value = false
  }
  catch (err: any) {
    toast.add({
      title: 'Failed to validate cart',
      description: err?.data?.message ?? err?.message ?? 'Something went wrong',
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
watch(() => [state.decoderNumber, selectedPlan.value?.id, amount.value], () => {
  idempotencyKey.value = undefined
  duplicatePending.value = false
})

async function payNow(plan: SubscriptionPlan, confirmDuplicate = false) {
  if (!canProceed.value || !decoderResult.value.success)
    return

  idempotencyKey.value ??= crypto.randomUUID()

  const targetIdentifier = decoderResult.value.data
  const order = await subscribe({
    planId: plan.id,
    targetIdentifier,
    amount: plan.isVariableAmount ? amount.value : undefined,
    idempotencyKey: idempotencyKey.value,
    confirmDuplicate: confirmDuplicate || undefined,
  })
  if (!order)
    return // the composable already showed the error; the modal stays open

  idempotencyKey.value = undefined // the next purchase gets a fresh key
  open.value = false
  placedOrders.value = [{ orderId: order.orderId, planName: plan.name, amount: order.amount, targetIdentifier }]
  showOrderStatus.value = true
  refreshWallet()
  // refresh table on dashboard
  refreshNuxtData('transactions')
}
</script>

<template>
  <main class="bg-white font-poppins rounded-[20px] md:p-7 relative">
    <!-- Loading Skeleton when data is fetching from the API -->
    <div v-if="status === 'pending'" class="max-w-180 mx-auto">
      <!-- banner -->
      <div class="h-[106px] md:h-[160px] rounded-t-[20px] flex justify-start md:justify-center items-center p-4 md:px-6 bg-[#DBF4FF] w-full">
        <div class="flex gap-4 md:gap-8 items-center">
          <USkeleton class="rounded-full w-15 h-15 bg-white/70" />
          <USkeleton class="w-24 md:w-32 h-6 bg-white/70" />
        </div>
      </div>

      <div class="border-2 border-[#E3EDF0] p-4 sm:px-6">
        <!-- smartcard number -->
        <div class="w-full sm:max-w-lg mx-auto mb-4">
          <USkeleton class="w-36 h-4 mb-2" />
          <USkeleton class="w-full h-10" />
        </div>
        <!-- save beneficiary -->
        <div class="mb-2 sm:max-w-lg mx-auto flex justify-between items-center w-full">
          <USkeleton class="w-32 h-5" />
          <USkeleton class="w-9 h-5 rounded-full" />
        </div>

        <div class="w-full sm:max-w-lg mx-auto mb-4">
          <!-- tabs -->
          <div class="flex gap-4 p-2 border-b border-default">
            <USkeleton class="w-10 h-5" />
            <USkeleton class="w-18 h-5" />
          </div>
          <!-- plan cards -->
          <div class="grid grid-cols-2 sm:grid-cols-3 gap-4 mt-4">
            <div v-for="card in 6" :key="card" class="border border-secondary-200 rounded-[8px] overflow-hidden">
              <div class="p-3 sm:p-4 flex flex-col gap-2">
                <USkeleton class="w-full h-4" />
                <USkeleton class="w-2/3 h-4" />
              </div>
              <div class="bg-secondary py-2 flex justify-center items-center">
                <USkeleton class="w-20 h-5 bg-white/70" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-else-if="error">
      {{ error }}
      <UButton variant="outline" @click="refresh()">
        Retry
      </UButton>
    </div>

    <section v-else-if="tvPlans" class="max-w-180 mx-auto">
      <!-- blue banner/ header -->
      <section class="max-w-200 mx-auto h-[106px] md:h-[160px] rounded-t-[20px] flex justify-start md:justify-center gap-4 md:gap-8 items-center p-4 md:px-6 bg-[#DBF4FF] w-full">
        <div class="flex gap-4 md:gap-8 items-center">
          <NuxtImg
            v-if="route.params.slug"
            :src="tvPlans[0]?.image ?? '/images/rs-placeholder.png'"
            class="rounded-full w-15 h-15 border border-primary"
            alt="provider logo"
          />
          <USkeleton v-else class="rounded-full w-15 h-15" />
          <h1 class="text-lg md:text-xl font-semibold capitalize">
            {{ route.params.slug }}
          </h1>
        </div>
      </section>

      <!-- form body -->
      <div class="border-2 border-[#E3EDF0] p-4 sm:px-6">
        <div class="flex gap-4 w-full sm:max-w-lg mx-auto items-center mb-4">
          <UForm :schema="formSchema" :state="state" class="w-full max-w-3xl">
            <UFormField label="SmartCard Number" name="decoderNumber" :error="decoderError" required class="w-full">
              <UInput
                v-model="state.decoderNumber"
                type="text"
                inputmode="numeric"
                :loading="loadingCustomerInfo"
                size="xl" class="w-full"
                variant="outline"
                placeholder="5444xxxxxxx"
                :maxlength="13"
              />
            </UFormField>
            <p v-if="customerData" class="mt-2 text-success font-normal text-sm flex gap-2 items-center">
              <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24">
                <path d="M0 0h24v24H0z" fill="none" />
                <g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2">
                  <path d="m16 11l2 2l4-4m-6 12v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                  <circle cx="9" cy="7" r="4" />
                </g>
              </svg>
              <span>{{ customerName }}</span>
            </p>
          </UForm>
        </div>
        <div class="mb-2 sm:max-w-lg mx-auto flex justify-between items-center w-full">
          <p>Save Beneficiary</p>
          <USwitch />
        </div>

        <div class="w-full sm:max-w-lg mx-auto">
          <div class="">
            <DefineFormTemplate v-slot="{ plan }">
              <div class="space-y-2.5">
                <div class="flex justify-between items-center">
                  <h4>Service Provider</h4>
                  <span class="flex items-center gap-2">
                    <NuxtImg :src="plan?.image ?? '/images/rs-placeholder.png'" class="w-10 h-10" alt="provider logo" />
                    <p class="text-[#676A6D] font-bold">TV/Decoder</p>
                  </span>
                </div>
                <div class="flex justify-between gap-4 items-center">
                  <h4>Package</h4>
                  <h4 class="text-[#676A6D] font-bold text-ellipsis truncate text-nowrap">
                    {{ plan?.name }}
                  </h4>
                </div>
                <div class="flex justify-between items-center">
                  <h4>SmartCard Number</h4>
                  <h4 class="text-[#676A6D] font-bold">
                    {{ state.decoderNumber }}
                  </h4>
                </div>
                <UFormField v-if="plan?.isVariableAmount" label="Enter Amount" :error="amountError" required>
                  <UInput v-model="amount" type="number" inputmode="numeric" min="50" placeholder="Minimum ₦50" class="w-full" />
                </UFormField>
                <div class="flex justify-between gap-4 items-center">
                  <h4 class="text-nowrap">
                    Customer Name
                  </h4>
                  <USkeleton v-if="loadingCustomerInfo" class="w-32 h-5" />
                  <h4 v-else-if="customerData" class="text-success font-bold truncate">
                    {{ customerName }}
                  </h4>
                  <UButton v-else :label="lookupError ? 'Try Again' : 'Verify Customer'" size="sm" variant="outline" @click="lookup()" />
                </div>
                <p v-if="lookupError" class="text-error text-sm">
                  {{ lookupError }}
                </p>
                <!-- <div class="flex justify-between items-center">
                      <h4>Save Beneficiary</h4>
                      <USwitch />
                    </div> -->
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
                    {{ format(plan?.isVariableAmount ? (amount || 0) : (plan?.price ?? 0)) }}
                  </span>
                </div>
                <USeparator />

                <div class="bg-[#F9F9FB] flex justify-between items-center p-3 rounded-lg">
                  <h4>Wallet Balance</h4>
                  <span class="text-[#676A6D] font-bold">
                    {{ displayedBalance }}
                  </span>
                </div>
                <div v-if="duplicatePending" class="space-y-2">
                  <p class="text-warning text-sm">
                    An identical order is still being processed. Buying again will charge you a second time.
                  </p>
                  <UButton label="Buy Again Anyway" color="warning" variant="outline" size="sm" :loading="isPaying" @click="plan && payNow(plan, true)" />
                </div>
                <div class="flex sm:items-start gap-4">
                  <UButton
                    :ui="{ base: 'bg-gray-400 text-black' }" size="xl" class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold" :loading="loading" :disabled="loading || isPaying || !canProceed" :label="loading ? 'Adding...' : 'Add to Cart'"
                    @click="plan && itemToCart(plan)"
                  />
                  <UButton
                    class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold"
                    size="xl"
                    :loading="isPaying"
                    :disabled="isPaying || loading || !canProceed"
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
            <UTabs :items="ExclusivePayTvItemsTab" variant="link" class="w-full mb-4">
              <template #hot>
                <div class="grid grid-cols-2 sm:grid-cols-3 gap-4 mt-2">
                  <UButton v-for="plans in tvPlans" :key="plans.id" class="border border-secondary-200 hover:bg-transparent hover:border-primary rounded-[8px] bg-transparent flex-col p-0" @click="openPlan(plans)">
                    <div class="rounded-[8px] flex flex-col gap-2 p-3 sm:p-4 justify-between text-black w-full h-full">
                      <p class="">
                        {{ plans.name }}
                      </p>
                    </div>
                    <div class="w-full bg-secondary py-2 text-black rounded-b-[8px] flex justify-center items-center">
                      <p class="font-bold">
                        {{ plans.isVariableAmount ? 'Enter amount' : format(plans.price) }}
                      </p>
                    </div>
                  </UButton>
                </div>
              </template>
              <template #premium>
                <div class="grid grid-cols-2 sm:grid-cols-3 gap-4 mt-2">
                  <UButton v-for="plans in tvPlans" :key="plans.id" class="border border-secondary-200 hover:bg-transparent hover:border-primary rounded-[8px] bg-transparent flex-col p-0" @click="openPlan(plans)">
                    <div class="rounded-[8px] flex flex-col gap-2 p-3 sm:p-4 justify-between text-black w-full h-full">
                      <p class="">
                        {{ plans.name }}
                      </p>
                    </div>
                    <div class="w-full bg-secondary py-2 text-black rounded-b-[8px] flex justify-center items-center">
                      <p class="font-bold">
                        {{ plans.isVariableAmount ? 'Enter amount' : format(plans.price) }}
                      </p>
                    </div>
                  </UButton>
                </div>
              </template>
            </UTabs>
          </div>
        </div>
      </div>
    </section>

    <OrderStatusModal v-model:open="showOrderStatus" :orders="placedOrders" @settled="refreshWallet()" />
  </main>
</template>
