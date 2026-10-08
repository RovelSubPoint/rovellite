<script setup lang="ts">
import type { TabsItem } from '@nuxt/ui'
import { createReusableTemplate, useMediaQuery } from '@vueuse/core'
import { z } from 'zod'

// const { addToCart } = useAddToCart()
const route = useRoute()
const toast = useToast()
const { format } = useCurrency()
const { displayedBalance } = await useWallet()
// const { getUser } = useAuth()

interface SubscriptionPlan {
  id: string
  name: string
  slug: string
  price: number
  isVariableAmount: boolean
  serviceProvider: string
  billerSlug: string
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
    // biller: 'MTN',
  },
})

const tvPlans = computed(() => data.value?.data ?? [])

// if (import.meta.client) {
//   const stop = watch(() => getUser(), (user) => {
//     if (user && !discoSlug.value) {
//       refresh()
//       stop()
//     }
//   }, { immediate: true })
// }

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

// form validation schema w/ zod
const _formSchema = z.object({
  decoderNumber: z.string()
    .regex(/^\d{11}$/, 'Enter a valid 11-digit meter number'),
})

type Schema = z.output<typeof _formSchema>

const [DefineFormTemplate, ReuseFormTemplate] = createReusableTemplate<{
  plan: SubscriptionPlan | null
}>()

const isDesktop = useMediaQuery('(min-width: 768px)')

const open = ref(false)
const selectedPlan = ref<SubscriptionPlan | null>(null)

function openPlan(plan: SubscriptionPlan) {
  selectedPlan.value = plan
  open.value = true
}

// form initial values
const state = reactive<Partial<Schema>>({
  decoderNumber: '',
})

const loading = ref(false)
async function itemToCart(selectedItem: SubscriptionPlan) {
  loading.value = true
  try {
    await $fetch('/api/cart/validate', {
      method: 'POST',
      body: {
        subscriptionPlanId: selectedItem.id,
        targetIdentifier: state.decoderNumber,
        amount: selectedItem.price,
      },
    })

    toast.add({
      title: 'Cart validated successfully',
    })
  }
  catch (err) {
    toast.add({
      title: 'Failed to validate cart',
      description: err instanceof Error ? err.message : 'Something went wrong',
      color: 'error',
    })
  }
}

// async function onSubmit(event: FormSubmitEvent<Schema>) {
//   loadspinner.value = true
//   try {
//     const { data, error } = await useFetch('/api/coral-pay/customer-enquiry/customer', {
//       method: 'POST',
//       body: {
//         customerId: event.data.decoderNumber,
//         productName: event.data.plan,
//         billerSlug: route.params.slug,
//       },
//     })

//     if (error.value) {
//       toast.add({
//         title: 'Failed to run customer enquiry',
//       })
//       console.warn(error.value)
//     }
//     else if (data.value) {
//       console.warn(data.value)
//       toast.add({
//         title: 'Successfully ran customer enquiry',
//       })
//     }
//   }
//   catch (error: any) {
//     throw createError(error)
//   }
//   finally {
//     state.decoderNumber = ''
//     state.plan = ''
//     state.price = ''
//     loadspinner.value = false
//   }
// }

// function cart() {
//   const selectedPlanDetails = selectPlan.value.find(plan => plan.name === state.plan)

//   addToCart({
//     productName: selectedPlanDetails?.name ?? '',
//     productId: selectedPlanDetails?.id ?? 0,
//     amount: selectedPlanDetails?.amount ?? 0,
//     billerId: selectedPlanDetails?.billerId ?? 0,
//     customerReference: state.decoderNumber ?? '',
//     image: decodeInfo.value?.image,
//     quantity: 1,
//   })
// }
</script>

<template>
  <main class="bg-white font-poppins rounded-[20px] md:p-7 relative">
    <!-- Loading Skeleton when data is fetching from the API -->
    <div v-if="status === 'pending'" class="">
      <SlugSkeleton />
    </div>

    <div v-if="error">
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
            src="/images/rs-placeholder.png"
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
        <div class="flex gap-4 w-full sm:max-w-lg mx-auto items-center mb-4 border-indigo-400">
          <UFormField label="SmartCard Number" class="w-full">
            <UInput
              v-model="state.decoderNumber"
              size="xl" class="w-full"
              variant="outline"
              placeholder="5444xxxxxxx"
            />
          </UFormField>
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
                    <NuxtImg src="/images/rs-placeholder.png" class="w-10 h-10" alt="placeholder" />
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
                  <h4>Meter Number</h4>
                  <h4 class="text-[#676A6D] font-bold">
                    {{ state.decoderNumber }}
                  </h4>
                </div>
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
                    :ui="{ base: 'bg-gray-400 text-black' }" size="xl" class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold" :loading="loading" :label="loading ? 'Adding...' : 'Add to Cart'"
                    @click="plan && itemToCart(plan)"
                  />
                  <UButton class="rounded-full flex-1 sm:flex-none px-8 justify-center font-semibold md:font-bold" size="xl">
                    Pay Now
                  </UButton>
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
                        {{ format(plans.price) }}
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
                        {{ format(plans.price) }}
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
  </main>
</template>
