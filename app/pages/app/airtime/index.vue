<script setup lang="ts">
import type { BillersApiResponse } from '#shared/types/client-biller'

definePageMeta({
  title: 'Airtime',
  layout: 'dashboard-layout',
  middleware: 'auth',
  keepalive: true,
})

// const isLoading = ref(false)
const { data, error: fetcherror, refresh, status } = await useLazyFetch<BillersApiResponse>('/api/billers', {
  key: 'airtime-plan',
  query: {
    category: 'airtime',
  },
  watch: false,
})

const airtimeBillers = computed(() => data.value?.data ?? [])
</script>

<template>
  <main class="">
    <!-- Loading Skeleton when data is fetching from the API -->
    <div v-if="status === 'pending'" class="min-h-full">
      <UPageGrid class="grid grid-cols-3 md:grid-cols-4 lg:grid-cols-4 gap-3 gap-y-4 md:gap-x-5 md:gap-y-7">
        <div class="bg-white rounded-lg aspect-square flex items-center justify-center">
          <USkeleton class="object-contain w-12 h-12 md:w-24 md:h-24 rounded-full" />
        </div>
        <div class="bg-white rounded-lg aspect-square flex items-center justify-center">
          <USkeleton class="object-contain w-12 h-12 md:w-24 md:h-24 rounded-full" />
        </div>
        <div class="bg-white rounded-lg aspect-square flex items-center justify-center">
          <USkeleton class="object-contain w-12 h-12 md:w-24 md:h-24 rounded-full" />
        </div>
        <div class="bg-white rounded-lg aspect-square flex items-center justify-center">
          <USkeleton class="object-contain w-12 h-12 md:w-24 md:h-24 rounded-full" />
        </div>
      </UPageGrid>
    </div>

    <div v-if="fetcherror" class="flex items-center space-x-4">
      <p>Error: {{ fetcherror }}</p>
      <UButton variant="outline" @click="refresh()">
        Retry
      </UButton>
    </div>

    <UPageGrid v-else-if="airtimeBillers" class="grid grid-cols-3 md:grid-cols-4 lg:grid-cols-4 gap-4 gap-y-4 md:gap-x-5 md:gap-y-7">
      <NuxtLink
        v-for="provider in airtimeBillers"
        :key="provider.id"
        :to="{
          path: `/app/airtime/${provider.slug}`,
          query: {
            category: provider.category,
            name: provider.name,
          },
        }"
        class="block p-2 sm:p-3 bg-white rounded-lg border-2 border-[#DBF4FF] hover:border-primary transition-colors text-ellipsis overflow-hidden"
      >
        <div class="flex items-center gap-2 flex-col">
          <NuxtImg
            :src="provider.image"
            :alt="`${provider.name} logo`" class="object-contain w-12 h-12 md:w-24 md:h-24"
          />
          <h2 class="w-full text-[14px] tracking-[2%] font-semibold text-[#676A6D] leading-[150%] truncate text-center">
            {{ provider.name }}
          </h2>
        </div>
      </NuxtLink>
    </UPageGrid>
  </main>
</template>
