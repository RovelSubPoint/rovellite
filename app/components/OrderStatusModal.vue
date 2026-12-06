<script setup lang="ts">
import type { OrderFinancialStatus, OrderStatus } from '#shared/types/order'

interface TrackedOrder {
  orderId: string
  planName: string
  amount: number
  targetIdentifier?: string
}

interface OrderResult {
  status: OrderStatus
  financialStatus: OrderFinancialStatus
  targetIdentifier: string | null
  fulfillmentToken: string | null
}

interface OrderResponse {
  success: boolean
  message: string
  statusCode?: number
  data?: OrderResult
}

type ViewState = 'processing' | 'success' | 'refunded' | 'review'

const props = defineProps<{
  orders: TrackedOrder[]
  note?: string // extra line, e.g. "You were not charged again."
}>()

// An order reached its final state, so balances and lists may have changed
const emit = defineEmits<{ settled: [] }>()

const open = defineModel<boolean>('open', { default: false })

const FIRST_CHECK_MS = 3_000
const CHECK_EVERY_MS = 5_000
const CHECK_EVERY_PER_ORDER_MS = 2_000 // the API allows 100 requests a minute, then bans for 5 minutes
const GIVE_UP_AFTER_MS = 180_000 // the server's own vendor retries take about 150s

const results = ref<Record<string, OrderResult>>({})
const stopped = ref(false) // no longer checking, although something is still processing
const sessionExpired = ref(false)
const copiedId = ref('')

let timer: ReturnType<typeof setTimeout> | undefined
let run = 0 // a reply from an earlier run must not touch the current one
let deadline = 0

function stateOf(orderId: string): ViewState {
  const order = results.value[orderId]
  if (!order)
    return 'processing'
  if (order.status === 'COMPLETED')
    return 'success'
  if (order.financialStatus === 'REFUNDED')
    return 'refunded'
  // FAILED alone never means refunded (see shared/types/order.ts)
  if (order.financialStatus === 'REVIEW_REQUIRED' || order.status === 'FAILED')
    return 'review'
  return 'processing'
}

const STATES: Record<ViewState, { label: string, icon: string, class: string }> = {
  processing: { label: 'Processing', icon: 'i-lucide-loader-circle', class: 'text-primary' },
  success: { label: 'Successful', icon: 'i-lucide-circle-check', class: 'text-success' },
  refunded: { label: 'Failed, refunded to your wallet', icon: 'i-lucide-undo-2', class: 'text-error' },
  review: { label: 'Under review', icon: 'i-lucide-circle-alert', class: 'text-warning' },
}

const rows = computed(() => props.orders.map((order) => {
  const state = stateOf(order.orderId)
  const result = results.value[order.orderId]
  return {
    ...order,
    state,
    view: STATES[state],
    targetIdentifier: result?.targetIdentifier ?? order.targetIdentifier,
    token: result?.fulfillmentToken,
  }
}))

// The whole purchase: one state when every order agrees, "mixed" when a cart differs
const overall = computed<ViewState | 'mixed'>(() => {
  const states = rows.value.map(row => row.state)
  if (!states.length || states.includes('processing'))
    return 'processing'
  return states.every(state => state === states[0]) ? states[0]! : 'mixed'
})

const heading = computed(() => {
  switch (overall.value) {
    case 'success':
      return {
        ...STATES.success,
        title: 'Successful',
        text: rows.value.length > 1 ? 'All your orders were delivered.' : 'Your order was delivered.',
      }
    case 'refunded':
      return { ...STATES.refunded, title: 'Failed', text: 'The purchase failed and was refunded to your wallet.' }
    case 'review':
      return {
        ...STATES.review,
        title: 'Under review',
        text: 'We are checking with the provider. You have not been refunded yet; we will update you.',
      }
    case 'mixed':
      return { ...STATES.review, title: 'Some orders need attention', text: 'See each order below.' }
    default:
      if (sessionExpired.value) {
        return {
          ...STATES.processing,
          icon: 'i-lucide-clock',
          title: 'Still processing',
          text: 'Your payment was received. Sign in again to see the result.',
        }
      }
      if (stopped.value) {
        return {
          ...STATES.processing,
          icon: 'i-lucide-clock',
          title: 'Still processing',
          text: 'This is taking longer than usual. Check Transactions for the result; please don\'t pay again.',
        }
      }
      return {
        ...STATES.processing,
        title: 'Processing payment',
        text: 'You can close this; your order will continue.',
      }
  }
})

const checking = computed(() => overall.value === 'processing' && !stopped.value)

function formatNaira(amount: number) {
  return new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' }).format(amount)
}

function stop() {
  run++
  clearTimeout(timer)
}

async function checkOrder(orderId: string, id: number) {
  try {
    const res = await $fetch<OrderResponse>(`/api/orders/${orderId}`)
    if (id !== run)
      return

    // Errors can arrive with HTTP 200, so check the flag
    if (res.success && res.data) {
      results.value[orderId] = res.data
      if (stateOf(orderId) !== 'processing') {
        emit('settled')
        refreshNuxtData('transactions')
      }
    }
    else if (res.statusCode === 401) {
      sessionExpired.value = true
      stopped.value = true
    }
  }
  catch (err: any) {
    if (id !== run)
      return
    // Anything else is a hiccup: the next check tries again
    if (err?.statusCode === 401 || err?.statusCode === 429) {
      sessionExpired.value = err.statusCode === 401
      stopped.value = true
    }
  }
}

async function check(id: number) {
  const pending = props.orders.filter(order => stateOf(order.orderId) === 'processing')
  await Promise.all(pending.map(order => checkOrder(order.orderId, id)))
  if (id !== run)
    return

  const left = props.orders.filter(order => stateOf(order.orderId) === 'processing').length
  if (!left || stopped.value)
    return

  if (Date.now() >= deadline) {
    stopped.value = true
    return
  }
  timer = setTimeout(check, Math.max(CHECK_EVERY_MS, left * CHECK_EVERY_PER_ORDER_MS), id)
}

function start() {
  stop()
  results.value = {}
  stopped.value = false
  sessionExpired.value = false
  copiedId.value = ''
  deadline = Date.now() + GIVE_UP_AFTER_MS

  const id = run
  timer = setTimeout(check, FIRST_CHECK_MS, id)
}

async function copyToken(orderId: string, token: string) {
  try {
    await navigator.clipboard.writeText(token)
    copiedId.value = orderId
  }
  catch {
    copiedId.value = '' // clipboard blocked: the token is still selectable
  }
}

watch([open, () => props.orders], () => {
  if (open.value && props.orders.length)
    start()
  else
    stop()
}, { immediate: true })

onBeforeUnmount(stop)
</script>

<template>
  <UModal v-model:open="open" :title="heading.title" :description="heading.text" :close="false" :ui="{ header: 'sr-only', content: 'divide-y-0' }">
    <template #body>
      <div class="flex flex-col items-center gap-4 font-poppins">
        <UIcon :name="heading.icon" class="size-12 md:size-16" :class="[heading.class, { 'animate-spin': checking }]" />

        <div class="text-center space-y-1" role="status">
          <p class="text-[18px] md:text-[24px] font-bold text-[#34383D]">
            {{ heading.title }}
          </p>
          <p class="text-[14px] md:text-[16px] text-[#808385]">
            {{ heading.text }}
          </p>
          <p v-if="note" class="text-[14px] font-semibold text-[#34383D]">
            {{ note }}
          </p>
        </div>

        <!-- progress of a single order -->
        <ul v-if="rows.length === 1 && overall === 'processing'" class="space-y-2 text-[14px] md:text-[16px] text-[#34383D]">
          <li class="flex items-center gap-2">
            <UIcon name="i-lucide-check" class="size-5 text-success" />
            Wallet debited
          </li>
          <li class="flex items-center gap-2">
            <UIcon :name="checking ? 'i-lucide-loader-circle' : 'i-lucide-clock'" class="size-5 text-primary" :class="{ 'animate-spin': checking }" />
            Waiting for provider
          </li>
          <li class="flex items-center gap-2 text-[#808385]">
            <UIcon name="i-lucide-circle" class="size-5" />
            Delivered
          </li>
        </ul>

        <!-- one row per order -->
        <ul class="w-full divide-y divide-[#E3EDF0] border border-[#E3EDF0] rounded-lg max-h-72 overflow-y-auto">
          <li v-for="row in rows" :key="row.orderId" class="p-3 space-y-1">
            <div class="flex justify-between gap-4">
              <p class="font-semibold text-[#34383D] truncate">
                {{ row.planName }}
              </p>
              <p class="font-semibold text-[#34383D] text-nowrap">
                {{ formatNaira(row.amount) }}
              </p>
            </div>
            <div class="flex justify-between gap-4 text-sm">
              <p class="text-[#808385] truncate">
                {{ row.targetIdentifier }}
              </p>
              <p v-if="rows.length > 1" class="flex items-center gap-1 text-right" :class="row.view.class">
                <UIcon :name="row.view.icon" class="size-4 shrink-0" :class="{ 'animate-spin': row.state === 'processing' && checking }" />
                {{ row.view.label }}
              </p>
            </div>
            <div v-if="row.token" class="flex items-center justify-between gap-2 bg-[#F2FBFF] rounded-md p-2">
              <p class="text-sm break-all select-all">
                <span class="text-[#808385]">Token:</span> <span class="font-bold">{{ row.token }}</span>
              </p>
              <UButton
                :icon="copiedId === row.orderId ? 'i-lucide-check' : 'i-lucide-copy'" color="neutral" variant="ghost" size="sm"
                aria-label="Copy token" @click="copyToken(row.orderId, row.token)"
              />
            </div>
          </li>
        </ul>

        <div class="flex gap-3 w-full">
          <UButton
            v-if="overall !== 'success'" to="/app/transactions" label="View Transactions" variant="outline"
            class="flex-1 justify-center rounded-full font-semibold" @click="open = false"
          />
          <UButton :label="checking ? 'Close' : 'Done'" class="flex-1 justify-center rounded-full font-semibold" @click="open = false" />
        </div>
      </div>
    </template>
  </UModal>
</template>
