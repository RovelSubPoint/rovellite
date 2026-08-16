<!-- slides/ReferSlide.vue -->
<script setup lang="ts">
defineProps<{
  title: string
  description: string
  image: string
}>()
</script>

<template>
  <div class="relative w-full min-h-28 rounded-2xl bg-[#DCEAFB] overflow-hidden flex items-center justify-between">
    <div class="flex flex-col gap-1 p-4 max-w-[65%]">
      <h3 class="text-md font-semibold text-[#4D5155]">
        {{ title }}
      </h3>
      <p class="text-sm text-[#4D5155] leading-snug">
        {{ description }}
      </p>
    </div>
    <img :src="image" class="absolute h-full w-auto object-cover shrink-0 right-4 sm:right-8 md:right-16" loading="lazy" :alt="title">
  </div>
</template>
