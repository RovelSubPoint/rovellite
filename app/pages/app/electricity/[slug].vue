<script setup lang="ts">
import type { coralPayCustomerDataSchema } from '#shared/validations/coralpay.schema'
import { createReusableTemplate, useMediaQuery } from '@vueuse/core'
import { z } from 'zod'

const { subscribe, isPaying, duplicatePending } = useCheckout()
const cartStore = useCartStore()
const route = useRoute()
const toast = useToast()
const { format } = useCurrency()
const { displayedBalance, refresh: refreshWallet } = await useWallet()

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
  title: `Electricity - ${route.params.slug}` as string,
  description: () => 'This is a description for the page',
})

const { data, status, error: fetcherror, refresh } = useLazyFetch<SubscriptionPlansResponse>('/api/subscription-plans', {
  query: {
    biller: route.params.slug,
    productType: 'electricity',
  },
})

const discoPlans = computed(() => data.value?.data ?? [])
const discoName = computed(() => String(route.query.name ?? route.params.slug))
const planItems = computed(() => discoPlans.value.map(plan => ({ label: plan.name, value: plan.id })))

const state = reactive<{ planId?: string, customerId: string, amount?: number }>({
  planId: undefined,
  customerId: '',
  amount: undefined,
})

const selectedPlan = computed(() => discoPlans.value.find(plan => plan.id === state.planId) ?? null)

// Some providers sell a single meter type, so there is nothing to choose
watch(discoPlans, (plans) => {
  if (plans.length === 1)
    state.planId = plans[0]?.id
}, { immediate: true })

const amountSchema = z
  .number({ error: 'Enter an amount' })
  .int('Amount must be a whole number')
  .min(50, 'Minimum is ₦50')

const formSchema = computed(() => z.object({
  planId: z.string({ error: 'Please select a meter type' }),
  // Meters, postpaid accounts and order ids differ, so the customer lookup is the real check
  customerId: z.string().trim().min(1, 'Enter a meter number'),
  // Fixed-price plans always use their own price
  amount: selectedPlan.value && !selectedPlan.value.isVariableAmount ? z.unknown() : amountSchema,
}))

// Meter numbers are often typed or pasted in groups: 0123 4567 890
const customerId = computed(() => state.customerId.trim().replaceAll(' ', ''))
const formValid = computed(() => formSchema.value.safeParse(state).success)

// What the API may be sent: never an amount for a fixed-price plan
const chargeAmount = computed(() => selectedPlan.value?.isVariableAmount ? state.amount : undefined)
const payable = computed(() => selectedPlan.value?.isVariableAmount ? (state.amount || 0) : (selectedPlan.value?.price ?? 0))

const [DefineFormTemplate, ReuseFormTemplate] = createReusableTemplate()
const isDesktop = useMediaQuery('(min-width: 768px)')

const open = ref(false)
const showOrderStatus = ref(false)
const placedOrders = ref<{ orderId: string, planName: string, amount: number, targetIdentifier: string }[]>([])

const customerData = ref<z.infer<typeof coralPayCustomerDataSchema> | null>(null)
const customerName = computed(() => {
  const customer = customerData.value?.customer
  if (!customer)
    return ''
  return customer.customerName || `${customer.firstName ?? ''} ${customer.lastName ?? ''}`.trim() || customerId.value
})

const loadingCustomerInfo = ref(false)
const lookupError = ref<string>()
let lookupId = 0 // only the latest lookup may write its result

function resetLookup() {
  lookupId++
  customerData.value = null
  lookupError.value = undefined
  loadingCustomerInfo.value = false
}

// A verified customer only counts for the meter and meter type they were verified on
watch([customerId, () => state.planId], resetLookup)

async function lookup() {
  const plan = selectedPlan.value
  if (!plan || !formValid.value)
    return

  resetLookup()
  const id = lookupId
  loadingCustomerInfo.value = true

  try {
    const res = await $fetch('/api/customer-enquiry', {
      method: 'POST',
      body: {
        subscriptionPlanId: plan.id,
        customerId: customerId.value,
        amount: chargeAmount.value,
      },
    })
    if (id !== lookupId)
      return

    // Errors can arrive with HTTP 200, so check the flag
    if (!res.success)
      lookupError.value = res.statusCode === 401 ? 'Your session has expired. Please sign in again.' : res.message
    else if (!res.data?.customer)
      lookupError.value = 'No customer was found for this meter number.'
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
      lookupError.value = err?.data?.message ?? 'Could not verify this meter number. Please try again.'
  }
  finally {
    if (id === lookupId)
      loadingCustomerInfo.value = false
  }
}

// Runs only when the form is valid
function onSubmit() {
  open.value = true
  if (!customerData.value && !loadingCustomerInfo.value)
    lookup()
}

// The provider may ask for more than our own minimum (e.g. arrears)
const minimumError = computed(() => {
  const minimum = customerData.value?.minPayableAmount ?? 0
  return payable.value < minimum ? `The minimum for this meter is ${format(minimum)}.` : undefined
})

// Nothing can be bought until the customer is verified
const canProceed = computed(() => !!customerData.value && formValid.value && !minimumError.value)

const loading = ref(false)
async function itemToCart() {
  const plan = selectedPlan.value
  if (!plan || !canProceed.value)
    return

  const item = { targetIdentifier: customerId.value, amount: chargeAmount.value }

  loading.value = true
  try {
    const res = await $fetch('/api/cart/validate', {
      method: 'POST',
      body: { subscriptionPlanId: plan.id, ...item },
    })
    if (!res.success)
      throw new Error(res.message)

    // push to cart store now that validation passed
    if (await cartStore.addToCart({ planId: plan.id, ...item }))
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
watch([customerId, () => state.planId, () => state.amount], () => {
  idempotencyKey.value = undefined
  duplicatePending.value = false
})

async function payNow(confirmDuplicate = false) {
  const plan = selectedPlan.value
  if (!plan || !canProceed.value)
    return

  idempotencyKey.value ??= crypto.randomUUID()

  const targetIdentifier = customerId.value
  const order = await subscribe({
    planId: plan.id,
    targetIdentifier,
    amount: chargeAmount.value,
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
    <UButton icon="i-lucide-arrow-left" to="/app/electricity" variant="outline" class="hidden md:inline-block" :ui="{ base: 'bg-secondary/10 ring-secondary/25 text-primary hover:bg-primary/25' }" />
    <div v-if="status === 'pending'" class="">
      <SlugSkeleton />
    </div>
    <div v-else-if="fetcherror" class="text-center p-4 flex flex-col justify-center gap-4 h-full items-center space-x-4">
      <p>{{ fetcherror }}</p>
      <UButton variant="outline" @click="refresh()">
        Retry
      </UButton>
    </div>
    <div v-else-if="!discoPlans.length" class="flex flex-col items-center gap-4 p-8 text-center">
      <p class="text-[#676A6D]">
        {{ discoName }} is not available right now.
      </p>
      <UButton variant="outline" @click="refresh()">
        Retry
      </UButton>
    </div>
    <div v-else class="max-w-200 mx-auto border border-[#E3EDF0] rounded-lg">
      <!-- blue banner/ header -->
      <div class="rounded-t-lg flex justify-start md:justify-center gap-4 md:gap-8 h-24 sm:h-40 items-center p-4 md:px-6 bg-[#DBF4FF] w-full">
        <div class="flex gap-4 md:gap-8 items-center">
          <UButton icon="i-lucide-arrow-left" to="/app/electricity" variant="outline" class="md:hidden" :ui="{ base: 'bg-secondary/10 ring-secondary/25 text-primary hover:bg-primary/25' }" />
          <span class="">
            <NuxtImg :src="discoPlans[0]?.image ?? '/images/rs-placeholder.png'" :alt="`${discoName} logo`" class="object-contain w-16 h-auto md:w-24 md:h-auto" />
          </span>
          <p class="text-[18px] sm:text-[32px] font-bold text-[#4D5155] md:mr-auto">
            {{ discoName.toUpperCase() }}
          </p>
        </div>
      </div>
      <!-- form body -->
      <div class="w-full sm:max-w-lg mx-auto mt-9 mb-17.5">
        <div class="px-4 sm:px-6">
          <UForm :schema="formSchema" :state="state" class="space-y-4 md:space-y-6" @submit="onSubmit">
            <UFormField name="planId">
              <USelect v-model="state.planId" placeholder="Select Meter Type" :items="planItems" size="xl" class="w-full placeholder:text-[#4D5155]" />
            </UFormField>

            <UFormField name="customerId">
              <UInput v-model="state.customerId" size="xl" placeholder="Meter Number" class="w-full placeholder:text-[#4D5155]" />
            </UFormField>

            <UFormField v-if="!selectedPlan || selectedPlan.isVariableAmount" name="amount">
              <UInput v-model="state.amount" type="number" inputmode="numeric" min="50" size="xl" placeholder="Amount" class="w-full" />
            </UFormField>
            <p v-else class="font-semibold text-[#34383D]">
              Amount: {{ format(selectedPlan.price) }}
            </p>

            <UButton type="submit" label="Continue" class="w-full flex justify-center items-center font-bold text-[16px] sm:text-[20px] bg-[#1177FE] rounded-full text-white" />
          </UForm>
        </div>
      </div>

      <DefineFormTemplate>
        <div class="space-y-2.5">
          <div class="flex justify-between items-center">
            <h4>Service Provider</h4>
            <span class="flex items-center gap-2">
              <NuxtImg :src="selectedPlan?.image ?? '/images/rs-placeholder.png'" class="w-10 h-10 object-contain" alt="provider logo" />
              <p class="text-[#676A6D] font-bold">Electricity</p>
            </span>
          </div>
          <div class="flex justify-between gap-4 items-center">
            <h4 class="text-nowrap">
              Meter Type
            </h4>
            <h4 class="text-[#676A6D] font-bold truncate">
              {{ selectedPlan?.name }}
            </h4>
          </div>
          <div class="flex justify-between gap-4 items-center">
            <h4 class="text-nowrap">
              Meter Number
            </h4>
            <h4 class="text-[#676A6D] font-bold truncate">
              {{ customerId }}
            </h4>
          </div>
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
          <div v-if="customerData?.customer.address" class="flex justify-between gap-4">
            <h4>Address</h4>
            <p class="text-[#676A6D] text-sm text-right">
              {{ customerData.customer.address }}
            </p>
          </div>
          <p v-if="lookupError || minimumError" class="text-error text-sm">
            {{ lookupError || minimumError }}
          </p>
          <USeparator />
          <div class="flex justify-between items-center">
            <h4>Amount</h4>
            <span class="text-primary">
              {{ format(payable) }}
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
            <UButton label="Buy Again Anyway" color="warning" variant="outline" size="sm" :loading="isPaying" @click="payNow(true)" />
          </div>
          <div class="flex sm:items-start gap-4">
            <UButton
              :ui="{ base: 'bg-gray-400 text-black' }" size="xl" class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold"
              :loading="loading" :disabled="loading || isPaying || !canProceed" :label="loading ? 'Adding...' : 'Add to Cart'"
              @click="itemToCart()"
            />
            <UButton
              class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold" size="xl"
              :loading="isPaying" :disabled="isPaying || loading || !canProceed" :label="isPaying ? 'Processing' : 'Pay Now'"
              @click="payNow()"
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
          <ReuseFormTemplate />
        </template>
      </UModal>

      <UDrawer v-else v-model:open="open">
        <template #body>
          <ReuseFormTemplate />
        </template>
      </UDrawer>
    </div>

    <OrderStatusModal v-model:open="showOrderStatus" :orders="placedOrders" @settled="refreshWallet()" />
  </main>
</template>
