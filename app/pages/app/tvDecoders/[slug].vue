<script setup lang="ts">
import { createReusableTemplate, useMediaQuery } from '@vueuse/core'
import type { FormSubmitEvent, TabsItem } from '@nuxt/ui'
import { z } from 'zod'

import EarnSlide from '@/components/slides/EarnSlide.vue'
import RechargeSlide from '@/components/slides/RechargeSlide.vue'
import ReferSlide from '@/components/slides/ReferSlide.vue'

const { addToCart } = useAddToCart()
const route = useRoute()
const toast = useToast()
const { getUser } = useAuth()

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

const loadspinner = ref(false)
const slug = route.params.slug as string
const billerId = route.query.billerId as string
const category = route.query.category as string

const { data, status, error, refresh: refresh } = useLazyFetch<SubscriptionPlansResponse>('/api/subscription-plans', {
  query: {
    biller: route.params.slug,
    // biller: 'MTN',
  }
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
const formSchema = z.object({
  decoderNumber: z.string()
    .regex(/^\d{11}$/, 'Enter a valid 11-digit meter number'),
})

type Schema = z.output<typeof formSchema>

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
  } catch (err) {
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
      <section class="max-w-200 mx-auto">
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

      <!-- form body -->
       <div class="border border-red-500 p-4 sm:px-6">
        <div class="flex gap-4 w-full sm:max-w-lg mx-auto items-center mb-4 border-indigo-400">
          <UFormField label="SmartCard Number" class="w-full">
            <UInput
            :avatar="{
              src: '/images/rs-placeholder.png',
              loading: 'lazy',
            }"
            v-model="state.decoderNumber"
            size="xl" class="w-full"
            variant="outline"
            placeholder="5444xxxxxxx"
          />
          </UFormField>
        </div>
        <!-- <div class="mb-4 border border-indigo-400">
          <pre>{{ subplans }}</pre>
          <p>{{ error }}</p>
        </div>  -->

        <div class="w-full sm:max-w-lg mx-auto">
          <div class="">
            <UTabs :items="ExclusivePayTvItemsTab" variant="link" class="w-full border border-red-400 mb-4">
              <template #hot>
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4 mt-2">
                  <UButton v-for="plans in tvPlans" :key="plans.id" @click="openPlan(plans)" class="border rounded-sm p-3">
                    <div class="bg-secondary rounded-sm flex flex-col gap-4 justify-between p-3">
                      <p>{{ plans.name }}</p>
                      <p>{{ plans.price }}</p>
                    </div>
                  </UButton>
                </div>
              </template>
              <template #premium>
                <DefineFormTemplate v-slot="{ plan }">
                  <div class="space-y-2.5">
                    <div class="border flex justify-between items-center">
                      <h4>Service Provider</h4>
                      <span class="border">
                        <NuxtImg src="/images/rs-placeholder.png" class="w-10 h-10" alt="placeholder" />
                      </span>
                    </div>
                    <div class="border flex justify-between items-center">
                      <h4>Package</h4>
                      <h4>{{ plan?.name }}</h4>
                    </div>
                    <div class="border flex justify-between items-center">
                      <h4>SmartCard Number</h4>
                      <h4>{{ state.decoderNumber }}</h4>
                    </div>
                    <div class="border flex justify-between items-center">
                      <h4>Save Beneficiary</h4>
                      <USwitch />
                    </div>
                    <div class="border flex justify-between items-center">
                      <h4>Bonus To Earn</h4>
                      <span class="bg-secondary text-primary rounded-lg p-2">
                        #20 Cashback
                      </span>
                    </div>
                    <USeparator />
                    <div class="border flex justify-between items-center">
                      <h4>Amount</h4>
                      <span class="text-primary">
                        {{ plan?.price }}
                      </span>
                    </div>
                    <USeparator />
                    <div class="border flex gap-4">
                      <UButton @click="plan && itemToCart(plan)" :ui="{ base: 'bg-gray-400 text-black' }" size="xl" class="rounded-full flex-1 justify-center">Add To Cart</UButton>
                      <UButton class="rounded-full flex-1 justify-center" size="xl">Pay Now</UButton>
                    </div>
                  </div>
                </DefineFormTemplate>
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4 mt-2">
                  <UButton v-for="plans in tvPlans" :key="plans.id" @click="openPlan(plans)" class="border rounded-sm p-3">
                    <div class="bg-secondary rounded-sm flex flex-col gap-4 justify-between p-3">
                      <p>{{ plans.name }}</p>
                      <p>{{ plans.price }}</p>
                    </div>
                  </UButton>
                </div>
                <UModal v-if="isDesktop" v-model:open="open" :title="selectedPlan?.name">
                  <template #body>
                    <ReuseFormTemplate :plan="selectedPlan" />
                  </template>
                </UModal>

                <UDrawer
                  v-else v-model:open="open" :ui="{ actions: 'border m-0' }" :close="{
                    color: 'primary',
                    icon: 'i-lucide-circle-x',
                    variant: 'ghost',
                    class: 'rounded-full',
                  }"
                  :title="selectedPlan?.name"
                >
                  <template #body>
                    <ReuseFormTemplate :plan="selectedPlan" />
                  </template>
                </UDrawer>
              </template>
            </UTabs>
          </div>
        </div>
      </div>
    </section>
  </main>
</template>
