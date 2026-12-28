import type { SupabaseClient } from '@supabase/supabase-js'
import type { PalmPayBaseResponse } from '../../../types/palmpay'
import type { Database } from '../../../types/supabase-schema'
import { palmPayRequest } from '../palmpay/client'
import { PALMPAY_VA_ORDER_STATUS, palmpayWebhookSchema } from '../palmpay/webhook-schema'
import { processVirtualAccountCredit } from './process-credit'

interface DepositListResponse extends PalmPayBaseResponse {
  data?: { totalCount: number, list?: Record<string, unknown>[] }
}

const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000 // PalmPay allows 30 days at most
const PAGE_SIZE = 500 // PalmPay's maximum
const MIN_INTERVAL_MS = 10_000

/** When each user was last checked, per server instance: limits how often page loads reach PalmPay. */
const lastChecked = new Map<string, number>()

/**
 * Asks PalmPay for the user's recent deposits and credits any we have not recorded.
 * For testing without a webhook (localhost, shared test merchant): runs only with
 * PALMPAY_DEPOSIT_POLLING=on. Credits go through the webhook's own schema and
 * service, keyed on PalmPay's orderNo, so the two can never credit one twice.
 * Never throws: a failed check must not stop the wallet from loading.
 */
export async function checkDeposits(supabase: SupabaseClient<Database>, userId: string): Promise<void> {
  if (useRuntimeConfig().palmpayDepositPolling !== true)
    return

  try {
    const { data: account, error } = await supabase
      .from('virtual_accounts')
      .select('virtual_account_no')
      .eq('user_id', userId)
      .maybeSingle()

    if (error)
      throw new Error(error.message)

    const now = Date.now()
    if (!account || now - (lastChecked.get(userId) ?? 0) < MIN_INTERVAL_MS)
      return
    lastChecked.set(userId, now)

    const response = await palmPayRequest<DepositListResponse>(
      '/api/v2/virtual/order/pageList',
      { accountNo: account.virtual_account_no, startTime: now - LOOKBACK_MS, endTime: now, pageIndex: 1, pageSize: PAGE_SIZE },
      { retries: 0, timeoutMs: 5000 },
    )

    if (response.respCode !== '00000000')
      throw new Error(`${response.respCode} ${response.respMsg}`)

    for (const order of response.data?.list ?? []) {
      // The list sends null where the webhook leaves a field out
      const parsed = palmpayWebhookSchema.safeParse(Object.fromEntries(Object.entries(order).filter(([, value]) => value !== null)))

      if (!parsed.success) {
        console.error(JSON.stringify({ level: 'error', service: 'deposit-check', event: 'invalid_order', orderNo: order.orderNo }))
        continue
      }

      const { orderStatus, virtualAccountNo, amount, reference, description, rawPayload } = parsed.data
      if (orderStatus !== PALMPAY_VA_ORDER_STATUS.SUCCESS || virtualAccountNo !== account.virtual_account_no)
        continue

      await processVirtualAccountCredit(supabase, { virtualAccountNo, amount, reference, description, metadata: rawPayload })
    }
  }
  catch (error) {
    console.error(JSON.stringify({ level: 'error', service: 'deposit-check', event: 'check_failed', error: error instanceof Error ? error.message : String(error) }))
  }
}
