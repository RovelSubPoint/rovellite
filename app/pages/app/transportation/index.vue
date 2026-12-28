<script setup lang="ts">
import type { BillersApiResponse } from '#shared/types/client-biller'

useSeoMeta({
  title: 'Transportation',
  // change this description to a more relevant one later
  description: () => `This is a description for the page`,
})
definePageMeta({
  title: 'Transportation',
  layout: 'dashboard-layout',
  middleware: 'auth',
  keepalive: true,
})

const { data, error: fetcherror, refresh, status } = await useLazyFetch<BillersApiResponse>('/api/billers', {
  key: 'Transportation-list',
  // immediate: !!getUser(),
  query: {
    category: 'transportation',
  },
  watch: false,
})

const Billers = computed(() => data.value?.data ?? [])
</script>

<template>
  <main>
    <!-- Loading Skeleton when data is fetching from the API -->
    <div v-if="status === 'pending'" class="">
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
      <p>{{ fetcherror }}</p>
      <UButton variant="outline" @click="refresh()">
        Retry
      </UButton>
    </div>
    <section v-else-if="Billers.length">
      <UPageGrid class="grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 md:gap-y-6">
        <NuxtLink
          v-for="provider in Billers"
          :key="provider.id"
          :to="{
            path: `/app/transportation/${provider.slug}`,
            query: {
              category: provider.category,
              name: provider.name,
            },
          }"
          class="block p-2 sm:p-3 bg-white rounded-lg border-2 border-[#DBF4FF] hover:border-primary transition-colors text-ellipsis overflow-hidden"
        >
          <span class="rounded-lg sm:p-2 flex items-center justify-center w-15 h-8.75 sm:w-20 sm:h-12.5 p-1">
            <NuxtImg src="/images/rs-placeholder.png" alt="Transportation Logo" class="object-contain" />
          </span>
          <h4 class="font-poppins text-[14px] md:text-[16px] text-[#676A6D] leading-[150%] tracking-[1%] sm:font-bold">
            {{ provider.name }}
          </h4>
        </NuxtLink>
      </UPageGrid>
    </section>
  </main>
</template>
