import { defineNuxtRouteMiddleware } from 'nuxt/app'
import { useProfileStore } from '@/stores/profile'

export default defineNuxtRouteMiddleware(async () => {
  const ADMIN_DASHBOARD_PATH = '/admin/dashboard'
  const USER_DASHBOARD_PATH = '/app/dashboard'

  const profileStore = useProfileStore()
  const cachedProfile = profileStore.userProfile

  if (cachedProfile) {
    const role = cachedProfile?.role

    // Redirect them back to their appropriate dashboard
    return navigateTo(role === 'admin' ? ADMIN_DASHBOARD_PATH : USER_DASHBOARD_PATH)
  }
})
