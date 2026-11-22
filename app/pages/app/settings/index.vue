<script setup lang="ts">
import type { FormSubmitEvent } from '@nuxt/ui'
import * as z from 'zod'
import { useProfileStore } from '@/stores/profile'

const store = useProfileStore()
const toast = useToast()

definePageMeta({
  title: 'Settings',
  layout: 'dashboard-layout',
  middleware: 'auth',
})

const MAX_FILE_SIZE = 2 * 1024 * 1024 // 2MB
const _MIN_DIMENSIONS = { width: 200, height: 1600 } // min dimension
const _MAX_DIMENSIONS = { width: 200, height: 1600 } // max dimension
const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] // acepted image formats

function formatBytes(bytes: number, decimals = 2) {
  if (bytes === 0)
    return '0 Bytes'
  const k = 1024
  const dm = decimals < 0 ? 0 : decimals
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${Number.parseFloat((bytes / k ** i).toFixed(dm))} ${sizes[i]}`
}

const schema = z.object({
  avatar: z
    .instanceof(File, {
      message: 'Please select an image file.',
    })
    .refine(file => file.size <= MAX_FILE_SIZE, {
      message: `The image is too large. Please choose an image smaller than ${formatBytes(MAX_FILE_SIZE)}.`,
    })
    .refine(file => ACCEPTED_IMAGE_TYPES.includes(file.type), {
      message: 'Please upload a valid image file (JPEG, PNG, or WebP).',
    })
    .refine(
      file =>
      new Promise((_resolve) => {
        const reader = new FileReader()
        reader.onload = (e) => {
            const img = new Image()
            img.onload = () => {
            }
            img.src = e.target?.result as string
          }
          reader.readAsDataURL(file)
        }),
      ),
    })
    
    type Schema = z.output<typeof schema>
      
      const state = reactive<Partial<Schema>>({
        avatar: undefined,
      })
      const uploading = ref(false);

function createObjectUrl(file: File): string {
  return URL.createObjectURL(file)
}

async function uploadAvatar() {
if (!state.avatar)
  return

uploading.value = true
try {
  const formData = new FormData()
  formData.append('avatar', state.avatar)

  const res = await $fetch('/api/user/avatar', {
    method: 'POST',
    body: formData,
  })

  if (!res.success) {
    throw new Error(res.message || 'Failed to upload avatar')
  }

  await store.fetchProfile()
  state.avatar = undefined

  toast.add({ title: 'Profile picture updated', color: 'success' })
} catch (err: any) {
    toast.add({
      title: 'Upload failed',
description: err?.data?.message ?? err?.message ?? 'Something went wrong',      color: 'error',
    })
  }
  finally {
    uploading.value = false
  }
}

// Users without an uploaded picture get a generated ui-avatars.com image
// (server/utils/avatar.ts), so only offer removal for a real upload.
const hasCustomAvatar = computed(() => {
  const url = store.userProfile?.avatar_url
  return !!url && !url.startsWith('https://ui-avatars.com/')
})

const deleteModalOpen = ref(false)
const deleting = ref(false)

async function deleteAvatar() {
  deleting.value = true
  try {
    const res = await $fetch('/api/user/avatar', { method: 'DELETE' })

    // The API returns error envelopes with HTTP 200, so check success explicitly
    if (!res.success) {
      throw new Error(res.message || 'Failed to remove avatar')
    }

    if (store.userProfile) {
      store.userProfile.avatar_url = res.data.avatarUrl
    }
    deleteModalOpen.value = false

    toast.add({ title: 'Profile picture removed', color: 'success' })
  }
  catch (err: any) {
    toast.add({
      title: 'Could not remove picture',
      description: err?.data?.message ?? err?.message ?? 'Something went wrong',
      color: 'error',
    })
  }
  finally {
    deleting.value = false
  }
}

// Static for now: choosing a theme only updates the selected card
const themes = [
  { value: 'system', label: 'System', icon: 'i-lucide-monitor' },
  { value: 'light', label: 'Light', icon: 'i-lucide-sun' },
  { value: 'dark', label: 'Dark', icon: 'i-lucide-moon' },
]
const selectedTheme = ref('system')

// async function onSubmit(event: FormSubmitEvent<Schema>) {
//   console.warn(event.data)
// }
</script>

<template>
  <main class="bg-white rounded-[20px]">
    <!-- header/profile img -->
    <div class="">
      <!-- <UForm :schema="schema" :state="state" class="" @submit="onSubmit"> -->
        <div
          class="p-4 flex md:justify-center relative items-center rounded-[20px] h-40 md:h-45 bg-[linear-gradient(to_bottom,#DBF4FF_60%,#fff_40%)] sm:bg-[linear-gradient(to_bottom,#DBF4FF_70%,#fff_30%)]"
        >
          <UButton label="Delete Account" variant="ghost" trailing-icon="i-lucide-trash" class="text-[#01060C] absolute top-3 right-2 md:top-5 md:right-5" :ui="{ label: 'text-[14px] md:text-[20px] tracking-[2%] leading-[150%] text-normal' }" />
          <UFormField name="avatar" class="h-fit">
            <UFileUpload
              v-slot="{ open, removeFile }" v-model="state.avatar" accept="image/*"
              :ui="{ root: 'items-center' }"
            >
              <div class="relative w-fit">
                <UAvatar
                  :src="state.avatar ? createObjectUrl(state.avatar) : (store.userProfile?.avatar_url ?? undefined)" icon="i-lucide-image"
                  width="200" height="200" class="w-25 h-25 border-[1.5px] border-primary"
                />
                <UButton
                  :icon="state.avatar ? 'i-lucide-pencil' : 'i-lucide-camera'" color="neutral"
                  class="absolute top-1/2 -right-2 rounded-full text-primary shadow bg-white" @click="open()"
                />
              </div>
              <UButton v-if="state.avatar" label="Upload" color="primary" size="sm" class="mt-2" @click="uploadAvatar()" :loading="uploading" />

              <p v-if="state.avatar" class="text-xs text-muted mt-1.5">
                {{ state.avatar.name }}

                <UButton label="Remove" color="error" variant="link" size="xs" class="p-0" @click="removeFile()" />
              </p>

              <UButton
                v-else-if="hasCustomAvatar" label="Remove photo" icon="i-lucide-trash" color="error" variant="link"
                size="xs" class="p-0 mt-1.5" @click="deleteModalOpen = true"
              />
            </UFileUpload>
          </UFormField>
        </div>
        <section class="flex flex-col gap-4 md:flex-row px-4 md:px-7 mb-2">
          <div class="flex-1">
            <div class="mb-4">
              <h2 class="text-[#1D1C1C] text-[18px] md:text-[18px] font-bold leading-7.5 mb-4">
              Account
            </h2>
            <UFormField label="Full name" class="mb-4" :ui="{ label: 'text-[#1A1F24] text-[16px] leading-[150%] tracking-[2%]' }">
              <p class="text-[#34383D] md:text-[16px] capitalize">
                {{ store.userProfile?.full_name }}
              </p>
            </UFormField>
            <UFormField label="Email" :ui="{ label: 'text-[#1A1F24] text-[16px] leading-[150%] tracking-[2%]' }">
              <p class="text-[#34383D] md:text-[16px]">
                {{ store.userProfile?.email }}
              </p>
            </UFormField>
            </div>

            <div class="mb-4">
              <h2 class="text-[#1D1C1C] text-[18px] md:text-[18px] font-bold leading-7.5 mt-4 mb-4">
              Change Password
            </h2>
            <div class="space-y-4 max-w-100">
              <UFormField label="Add Current Password" :ui="{ label: 'text-[#34383D] text-[16px]' }">
                <UInput type="password" class="w-full" :ui="{ base: 'rounded-[5px]' }" />
              </UFormField>
              <UFormField label="New Password" :ui="{ label: 'text-[#34383D] text-[16px]' }">
                <UInput type="password" class="w-full" :ui="{ base: 'rounded-[5px]' }" />
              </UFormField>
              <UFormField label="Re-enter New Password" :ui="{ label: 'text-[#34383D] text-[16px]' }">
                <UInput type="password" class="w-full" :ui="{ base: 'rounded-[5px]' }" />
              </UFormField>
            </div>
            </div>

            <div class="mb-4">
              <h2 class="text-[#1D1C1C] text-[18px] md:text-[18px] font-bold leading-7.5">
              Appearance
            </h2>
            <UFormField label="Theme" :ui="{ label: 'text-[#34383D] text-[16px]' }">
              <URadioGroup
                v-model="selectedTheme" :items="themes" variant="card" indicator="hidden" orientation="horizontal"
                :ui="{
                  fieldset: 'grid grid-cols-3 gap-3',
                  item: 'relative justify-center p-4 border-default rounded-xl cursor-pointer transition not-has-data-[state=checked]:hover:border-indigo-300 has-data-[state=checked]:border-indigo-600 has-data-[state=checked]:bg-indigo-50 has-data-[state=checked]:text-indigo-600 has-focus-visible:ring-2 has-focus-visible:ring-indigo-300',
                  label: 'flex flex-col items-center gap-2 text-inherit cursor-pointer',
                }"
              >
                <template #label="{ item }">
                  <UIcon :name="item.icon" class="size-6" />
                  <span class="text-sm font-medium">{{ item.label }}</span>
                </template>
              </URadioGroup>
            </UFormField>
            </div>
          </div>

          <UButton type="submit" label="Update" color="primary" size="xl" class="rounded-full md:text-[24px] font-bold md:px-10 size-fit" />
        </section>
      <!-- </UForm> -->

      <UModal
        v-model:open="deleteModalOpen" title="Remove profile picture?"
        description="Your picture will be replaced with the default avatar." :dismissible="!deleting"
        :close="!deleting" :ui="{ footer: 'justify-end' }"
      >
        <template #footer>
          <UButton label="Cancel" color="neutral" variant="outline" :disabled="deleting" @click="deleteModalOpen = false" />
          <UButton label="Remove" color="error" :loading="deleting" @click="deleteAvatar()" />
        </template>
      </UModal>
    </div>
  </main>
</template>
