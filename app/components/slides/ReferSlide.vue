<!-- slides/ReferSlide.vue -->
<script setup lang="ts">
defineProps<{
  title: string
  description: string
  image: string
}>()
</script>

<template>
  <div class="relative w-full min-h-28 rounded-t-2xl bg-[#DCEAFB] overflow-hidden flex items-center justify-between px-4 sm:px-34 md:px-40">
    <div class="flex flex-col gap-1 max-w-[75%]">
      <h3 class="text-md font-semibold text-[#4D5155]">
        {{ title }}
      </h3>
      <p class="text-sm text-[#4D5155] leading-snug">
        {{ description }}
      </p>
    </div>
    <img :src="image" class="absolute scale-95 sm:scale-100 h-full w-auto object-cover shrink-0 right-4 sm:right-16 md:right-32" loading="lazy" :alt="title">
  </div>
</template>
