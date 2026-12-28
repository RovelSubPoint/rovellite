interface WalletProfile {
  email: string
  status: string
  verified: boolean
  full_name: string
  avatar_url: string | null
}

interface WalletData {
  id: string
  user_id: string
  balance: number
  /** Deposits, without refunds. null when the server could not read it */
  total_credited: number | null
  /** Purchases minus refunds. null when the server could not read it */
  total_spent: number | null
  currency: string
  status: string
  created_at: string
  updated_at: string
  profiles?: WalletProfile
}

interface WalletResponse {
  success: boolean
  message: string
  data: WalletData
  timestamp: string
}

/**
 * Fetches the authenticated user's wallet from /api/wallet and exposes
 * formatted/derived state for use across the app (Wallet component,
 * standalone balance displays, etc.)
 */
export async function useWallet() {
  const store = useProfileStore()

  const { data: walletData, pending, error, refresh } = await useFetch<WalletResponse>('/api/wallet', {
    query: { userId: store.userProfile?.user_id },
  })

  const isAmountVisible = ref(true)

  const balance = computed(() => walletData.value?.data?.balance ?? 0)

  function displayAmount(amount: number | null | undefined): string {
    if (!isAmountVisible.value || !walletData.value?.success)
      return '••••'
    if (amount === null || amount === undefined)
      return '—'

    const formatted = new Intl.NumberFormat('en-US', {
      style: 'decimal',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount)
    return `₦${formatted}`
  }

  const displayedBalance = computed(() => displayAmount(balance.value))
  const displayedTotalCredited = computed(() => displayAmount(walletData.value?.data?.total_credited))
  const displayedTotalSpent = computed(() => displayAmount(walletData.value?.data?.total_spent))

  function toggleAmountVisibility() {
    isAmountVisible.value = !isAmountVisible.value
  }

  return {
    walletData,
    balance,
    displayedBalance,
    displayedTotalCredited,
    displayedTotalSpent,
    isAmountVisible,
    toggleAmountVisibility,
    pending,
    error,
    refresh,
  }
}
