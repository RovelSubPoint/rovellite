<!-- slides/StatSlide.vue -->
<script setup lang="ts">
defineProps<{
  title: string
  description: string
  image: string
}>()
</script>

<template>
  <div class="relative w-full h-28 rounded-t-2xl bg-[#DCEAFB] overflow-hidden flex items-center justify-between">
    <div class="flex flex-col gap-1 pl-6 pr-2 max-w-[60%]">
      <h3 class="text-lg font-bold text-[#1F2937]">
        {{ title }}
      </h3>
      <p class="text-sm text-[#4D5155] leading-snug">
        {{ description }}
      </p>
    </div>
    <img :src="image" class="h-full w-auto object-cover shrink-0" loading="lazy" :alt="title">
  </div>
</template>
