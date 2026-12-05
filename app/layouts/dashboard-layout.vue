<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui'
// import type { VirtualAccountResponse } from '../../types/palmpay'

import { useCartStore } from '#imports' // cart store
import { useAuth } from '@/composables/use-auth'
import { useProfileStore } from '@/stores/profile' // profile store

const toast = useToast()
const route = useRoute()

const { signOutUser } = useAuth()

const store = useProfileStore()
const cartStore = useCartStore()

const items: NavigationMenuItem[] = [{
  label: 'Dashboard',
  icon: '/images/icons/dashboard.svg',
  to: '/app/dashboard',
  // active: route.path.startsWith()
}, {
  label: 'Data',
  icon: '/images/icons/data.svg',
  to: '/app/data',
  active: route.path.startsWith('/app/data'),
}, {
  label: 'Airtime',
  icon: '/images/icons/airtime.svg',
  to: '/app/airtime',
  active: route.path.startsWith('/app/airtime'),
}, {
  label: 'TV/Decoders',
  icon: '/images/icons/tv-decoder.svg',
  to: '/app/tvDecoders',
  active: route.path.startsWith('/app/tvDecoders'),
}, {
  label: 'Betting',
  icon: '/images/icons/betting.svg',
  to: '/app/betting',
  active: route.path.includes('/app/betting'),
}, {
  label: 'Electricity',
  icon: '/images/icons/electricity.svg',
  to: '/app/electricity',
  active: route.path.startsWith('/app/electricity'),
}, {
  label: 'Education',
  icon: '/images/icons/education.svg',
  to: '/app/education',
  active: route.path.startsWith('/app/education'),
}, {
  label: 'Transportation',
  icon: 'images/icons/transportation.svg',
  to: '/app/transportation',
  active: route.path.startsWith('/app/transportation'),
}, {
  label: 'Solar System',
  icon: '/images/icons/solar.svg',
  to: '/app/solarSystem',
  active: route.path.startsWith('/app/solarSystem'),
}, {
  label: 'Funding History',
  icon: '/images/icons/fundwallet.svg',
  to: '/app/fundingHistory',
  active: route.path.startsWith('/app/fundWallet'),
}, {
  label: 'Transactions',
  icon: '/images/icons/transactions.svg',
  to: '/app/transactions',
  active: route.path.startsWith('/app/transactions'),
}]

const open = ref(false)
const loading = ref(false)

async function logOut() {
  loading.value = true
  try {
    const result = await signOutUser()
    if (!result.success) {
      throw new Error('Logout failed')
    }
    open.value = false
    navigateTo('/login')
  }
  catch {
    toast.add({
      title: 'Logout Failed',
      description: 'An error occurred while logging out. Please try again.',
      color: 'error',
    })
  }
  finally {
    loading.value = false
  }
}

const fullName = store.userProfile?.full_name as string

// Trim whitespace and split
const parts = fullName?.trim().split(' ')

// Extract first name and join the rest as the last name
const firstName = parts[0]
// const lastName = parts.slice(1).join(" ");
</script>

<template>
  <UDashboardGroup class="bg-[#F9F9FB]">
    <UDashboardSidebar collapsible :default-size="20" :ui="{ root: 'rounded-r-[40px] bg-white', footer: 'border-t border-default', header: 'flex items-center shrink justify-center p-1', body: 'px-0 py-4' }">
      <template #header="{ collapsed }">
        <div v-if="!collapsed" class="w-auto h-(--ui-header-height) flex items-center justify-center py-2">
          <NuxtImg
            loading="eager"
            src="/images/landing-page/rovel-new-logo.svg"
            width="100"
            height="100"
            alt="Rovelsub point header logo"
            class="w-auto h-20 mx-auto"
          />
        </div>
        <!-- Show a smaller logo when the sidebar is collapsed -->
        <div v-else class="w-auto flex items-center justify-center">
          <NuxtImg
            loading="eager"
            src="/images/landing-page/rovel-new-logo.svg"
            width="100"
            height="100"
            alt="Rovelsub point header logo"
            class="w-auto h-6 mx-auto"
          />
        </div>
      </template>
      <template #default="{ collapsed }">
        <nav class="font-poppins">
          <ul>
            <li v-for="item in items" :key="item.label">
              <NuxtLink v-if="collapsed" :to="item.to" class="flex gap-2 items-center p-2 text-sm font-medium text-gray-700 truncate">
                <NuxtImg :src="item.icon" :alt="item.label" width="30" height="30" class="w-5 h-5" />
              </NuxtLink>
              <NuxtLink v-else :to="item.to" class="flex gap-2 items-center px-6 p-2 text-sm font-medium text-gray-700 truncate">
                <NuxtImg :src="item.icon" :alt="item.label" width="30" height="30" class="w-6 h-6" />
                <span class="text-[18px]">{{ item.label }}</span>
              </NuxtLink>
            </li>
          </ul>
        </nav>
      </template>

      <template #footer="{ collapsed }">
        <UButton :label="collapsed ? undefined : 'Log Out'" icon="i-lucide-log-out" color="error" variant="ghost" :loading :ui="{ label: 'text-[18px]', leadingIcon: 'text-[#676A6D]' }" class="w-full gap-2 text-sm font-medium text-gray-700" @click="logOut" />
      </template>
    </UDashboardSidebar>
    <UDashboardPanel resizable class="font-poppins">
      <template #header>
        <UDashboardNavbar class="shadow-sm border-b-0 z-40  h-(--ui-header-height-mobile) sm:h-(--ui-header-height)">
          <template #title>
            <span class="text-[16px] md:text-[24px] font-normal">
              Welcome, <span class="text-[#1177FE] font-bold uppercase">{{ firstName }}</span>
            </span>
          </template>
          <template #leading>
            <UDashboardSidebarCollapse />
          </template>
          <template #right>
            <div class="gap-3 flex">
              <UChip
                size="3xl"
                color="error"
                :text="cartStore.cartItemCount"
                :show="cartStore.cartItemCount > 0"
              >
                <UButton
                  icon="i-lucide-shopping-cart"
                  to="/app/cart"
                  size="lg"
                  color="neutral"
                  variant="ghost"
                  active-color="primary"
                  active-variant="solid"
                  class="p-2 border border-secondary-100"
                >
                  <span class="hidden sm:inline font-semibold text-[16px] tracking-[2%]">My Cart</span>
                </UButton>
              </UChip>

              <UPopover
                v-model:open="open" :content="{
                  align: 'end',
                  side: 'bottom',
                  sideOffset: 8,
                }"
              >
                <UButton
                  :avatar="{
                    src: store.userProfile?.avatar_url ?? undefined,
                    icon: 'i-lucide-circle-user-round',
                    loading: 'lazy',
                    size: 'md',
                  }"
                  size="md"
                  class="p-0 rounded-full size-8 justify-center"
                />

                <template #content>
                  <div class="w-56 p-4 flex flex-col gap-3 bg-default rounded-sm">
                    <div class="flex items-center gap-2">
                      <UAvatar icon="i-lucide-image" :src="store.userProfile?.avatar_url ?? undefined" size="md" class="border border-primary" loading="lazy" />
                      <div class="flex flex-col min-w-0">
                        <span class="text-sm font-medium truncate capitalize">{{ store.userProfile?.full_name }}</span>
                        <span class="text-xs text-muted truncate">{{ store.userProfile?.email }}</span>
                      </div>
                    </div>

                    <USeparator />

                    <UButton
                      label="Settings"
                      to="/app/settings"
                      icon="i-lucide-cog"
                      color="neutral"
                      variant="ghost"
                      block
                      class="justify-start"
                      @click="open = false"
                    />

                    <USeparator />

                    <UButton
                      label="Sign out"
                      icon="i-lucide-log-out"
                      color="error"
                      variant="ghost"
                      :loading
                      block
                      class="justify-start"
                      @click="logOut"
                    />
                  </div>
                </template>
              </UPopover>
            </div>
          </template>
        </UDashboardNavbar>
      </template>

      <template #body>
        <slot />
      </template>
    </UDashboardPanel>
  </UDashboardGroup>
</template>

<style scoped>
.scroll {
  scrollbar-width: thin;
}
.router-link-active {
  font-weight: 900;
  color: #34383D;
  background-color: #F2FBFF;
  position: relative;

  &::before {
    content: '';
    position: absolute;
    right: 0;
    top: 0;
    bottom: 0;
    width: 8px;
    background-color: #1177FE;
  }
}

.cart-active.router-link-exact-active {
  background-color: #3b82f6 !important; /* Example Blue */
  color: white !important;
}
</style>
