import type { SupabaseClient } from '@supabase/supabase-js'

/** What a plan earns: `ratePercent` of the amount paid, at most `maxAmount` naira. */
export interface CashbackOffer {
  ratePercent: number
  maxAmount: number
}

export interface CashbackRuleRow {
  plan_slug: string | null
  rate_percent: number | string
  max_amount: number | string
}

/** Display only; credit_order_cashback applies the same choice: a plan's own rule wins over its provider's. */
export function cashbackOffer(rules: CashbackRuleRow[], planSlug: string): CashbackOffer | null {
  const rule = rules.find(r => r.plan_slug === planSlug) ?? rules.find(r => r.plan_slug === null)
  return rule ? { ratePercent: Number(rule.rate_percent), maxAmount: Number(rule.max_amount) } : null
}

/** Active rules of one provider. None when they cannot be read: plans must still be sellable. */
export async function loadCashbackRules(supabase: SupabaseClient<any>, billerSlug: string): Promise<CashbackRuleRow[]> {
  const { data, error } = await supabase
    .from('cashback_rules')
    .select('plan_slug, rate_percent, max_amount')
    .eq('biller_slug', billerSlug.toLowerCase())
    .eq('is_active', true)
  if (error) {
    console.error(JSON.stringify({ level: 'error', event: 'cashback.rules_failed', billerSlug, error: error.message }))
    return []
  }
  return data ?? []
}
