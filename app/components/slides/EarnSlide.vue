<!-- slides/StatSlide.vue -->
<script setup lang="ts">
defineProps<{
  title: string
  description: string
  image?: string
}>()
</script>

<template>
   <div class="relative w-full min-h-34 rounded-t-2xl bg-[#DCEAFB] overflow-hidden flex justify-center items-center">
    <div class="flex items-center justify-between gap-1 sm:gap-8 md:gap-24 lg:gap-30 max-w-lg mx-auto">
      <img :src="image" class="h-full w-20" loading="lazy" :alt="title">
      <div class="flex flex-col gap-1 max-w-[76%]">
        <h3 class="text-lg font-bold text-[#4D5155]">
          {{ title }}
        </h3>
        <p class="text-sm text-[#4D5155] leading-snug">
          {{ description }}
        </p>
      </div>
    </div>
  </div>
</template>
