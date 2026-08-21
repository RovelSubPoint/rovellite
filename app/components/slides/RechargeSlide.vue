<!-- slides/CtaSlide.vue -->
<script setup lang="ts">
defineProps<{
  title: string
  description: string
  image: string
}>()
</script>

<template>
  <div class="relative w-full min-h-28 rounded-t-2xl bg-[#DCEAFB] overflow-hidden flex justify-center items-center p-4">
    <div class="flex items-center justify-between gap-4 sm:gap-8 md:gap-24 lg:gap-30 max-w-lg mx-auto">
      <div class="flex flex-col gap-1 max-w-[76%]">
        <h3 class="text-md font-semibold text-[#4D5155]">
          {{ title }}
        </h3>
        <p class="text-sm text-[#4D5155] leading-snug">
          {{ description }}
        </p>
      </div>
      <img :src="image" class="h-14 sm:h-20 w-auto object-cover shrink-0" loading="lazy" :alt="title">
    </div>
  </div>
</template>
