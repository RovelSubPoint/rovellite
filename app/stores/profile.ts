import type { Profile } from '../../types/supabase'

// Define store
export const useProfileStore = defineStore('profile', () => {
  const userProfile = ref<Profile | null>(null)
  const loading = ref(false)
  let profileRequest: Promise<Profile | null> | null = null
  let requestVersion = 0

  const showError = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[ProfileStore Error]', message)
  }

  // Handle fetching profile
  // The server resolves the caller from the session cookie (profiles has no
  // public read access), so it can only ever return the signed-in user's row.
  function fetchProfile() {
    if (profileRequest)
      return profileRequest

    const version = requestVersion
    loading.value = true
    const request = $fetch<Profile | null>('/api/auth/user')
      .then((profile) => {
        if (version === requestVersion)
          userProfile.value = profile
        return profile
      })
      .catch((err: unknown) => {
        if (version === requestVersion) {
          showError(err)
          userProfile.value = null
        }
        return null
      })
      .finally(() => {
        if (version === requestVersion) {
          loading.value = false
          profileRequest = null
        }
      })

    profileRequest = request
    return request
  }

  // Handle clearing profile
  function clearProfile() {
    requestVersion++
    profileRequest = null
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
