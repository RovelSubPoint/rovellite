<script setup lang="ts">
interface Biller {
  id: string
  name: string
  slug: string
  group_slug: string
  category: string
  skip_validation: boolean
  handle_with_product_code: boolean
  is_restricted: boolean
  is_active: boolean
  coralpay_biller_id: number
  created_at: string
  updated_at: string
}

interface BillersResponse {
  success: boolean
  message: string
  data: Biller[]
  timestamp: string
}

useSeoMeta({
  title: 'Electricity',
  // change this description to a more relevant one later
  description: () => `This is a description for the page`,
})

definePageMeta({
  layout: 'dashboard-layout',
  middleware: 'auth',
  keepalive: true,
})
const { data, error: fetcherror, refresh, status } = await useLazyFetch<BillersResponse>('/api/billers', {
  key: 'disco-list',
  query: {
    category: 'electricity',
  },
  // immediate: !!getUser(),
  watch: false,
})

const availableDiscos = computed(()=> data.value?.data ?? [])
</script>

<template>
  <main class="font-poppins">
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
    <section v-else-if="availableDiscos" class="rounded-[20px] bg-white">
      <NuxtImg
        src="/images/electricity/electricity-banner.png"
        loading="eager"
        alt="Electricity Image"
        class="w-full h-48 object-cover rounded-[20px] mb-4 sm:mb-8"
      />
      <main class="grid grid-cols-3 md:grid-cols-4 lg:grid-cols-4 gap-3 gap-y-3 md:gap-x-5 md:gap-y-7 h-full bg-white p-4 rounded-lg">
        <NuxtLink
          v-for="discos in availableDiscos"
          :key="discos.slug"
          :to="{
          path: `/electricity/${discos.slug}`,
          // work on these link here
          query: {
              billerId: discos.coralpay_biller_id,
              category: discos.category,
              name: discos.name,
            },
        }"
          class="p-2 sm:p-4 bg-white rounded-lg border md:border-2 border-[#DBF4FF] hover:border-primary transition-colors flex flex-col gap-2 items-center justify-center text-center"
        >
          <span class="rounded-lg sm:p-2 flex items-center justify-center w-15 h-9.5 sm:w-20 sm:h-12.5">
            <NuxtImg src="/images/rs-placeholder.png" alt="rs placeholder" class="object-contain" />
          </span>
         <h2 class="hidden sm:inline-block text-[16px] tracking-[2%] font-semibold text-[#676A6D] leading-[150%]">
            {{ discos.name.toUpperCase() }}
          </h2>
        </NuxtLink>
      </main>
    </section>
  </main>
</template>
