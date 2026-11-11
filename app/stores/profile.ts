import type { Profile } from '../../types/supabase'

// Define store
export const useProfileStore = defineStore('profile', () => {
  const userProfile = ref<Profile | null>(null)
  const loading = ref(false)

  const showError = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[ProfileStore Error]', message)
  }

  // Handle fetching profile
  // The server resolves the caller from the session cookie (profiles has no
  // public read access), so it can only ever return the signed-in user's row.
  async function fetchProfile() {
    loading.value = true

    try {
      userProfile.value = await $fetch<Profile | null>('/api/auth/user')
    }
    catch (err) {
      showError(err)
      userProfile.value = null
    }
    finally {
      loading.value = false
    }
  }

  // Handle clearing profile
  function clearProfile() {
    userProfile.value = null
    loading.value = false
  }

  const getProfile = () => userProfile // Get profile

  return {
    userProfile,
    loading,
    fetchProfile,
    clearProfile,
    getProfile,
  }
})
