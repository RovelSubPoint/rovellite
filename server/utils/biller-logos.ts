/**
 * Centralised biller logo map.
 * Single source of truth — replaces the seven inline maps in legacy category handlers.
 *
 * Keys: lowercase biller slug (matches billers.slug in the DB)
 * Values: static image path under /public/images/
 *
 * Used by: billers.get.ts, plan-helpers.ts
 */

// Per-category fallback images
const CATEGORY_FALLBACKS: Record<string, string> = {
  airtime: '/images/data/mtn.png',
  data: '/images/data/mtn.png',
  electricity: '/images/electricity/Canva.png',
  solar: '/images/rs-placeholder.png', // no solar logos yet; add per-slug entries below
  paytv: '/images/paytv/dstv.png',
  betting: '/images/betting/default.png',
  education: '/images/education/Canva.png',
  transport: '/images/transport/randomtp.png',
}

const DEFAULT_FALLBACK = '/images/rs-placeholder.png'

const LOGOS: Record<string, string> = {
  // ── Airtime & Data (telco) ──
  'mtn': '/images/data/mtn.png',
  'mtn_postpaid': '/images/data/mtn.png',
  'airtel': '/images/data/airtel.png',
  'glo': '/images/data/glo.png',
  '9mobile': '/images/data/9mobile.png',

  // ── Data (ISP) ──
  'smile': '/images/data/smile.png',
  'spectranet': '/images/data/spectranet.png',
  'swift': '/images/data/swift.png',
  'ipnx': '/images/data/ipnx.png',
  'vdt': '/images/data/vdt.png',

  // ── Electricity ──
  'ekedc': '/images/electricity/ekedc.png',
  'eedc': '/images/electricity/eedc.png',
  'aedc': '/images/electricity/aedc.png',
  'ikedc': '/images/electricity/ikedc.png',
  'ibedc': '/images/electricity/ibedc.png',
  'kedco': '/images/electricity/kedco.png',
  'kaedco': '/images/electricity/kaedco.png',
  'jedc': '/images/electricity/jedc.png',
  'aple': '/images/electricity/apl.png',
  'bedc': '/images/electricity/bedc.png',
  'yedc': '/images/electricity/yedc.png',
  'phedc': '/images/electricity/phed.png',

  // ── Pay TV ──
  'dstv': '/images/paytv/dstv.png',
  'gotv': '/images/paytv/gotv.png',
  'startimes': '/images/paytv/startimes.png',
  'showmax': '/images/paytv/showmax.png',

  // ── Betting ──
  'betking': '/images/betting/betking.png',
  'bet9ja': '/images/betting/bet9ja.png',
  'bangbet': '/images/betting/betbang.png',
  'betpawa': '/images/betting/betpawa.png',
  'sportybet': '/images/betting/sportybet.png',
  'livescorebet': '/images/betting/livescore.png',
  'footballcom': '/images/betting/football.com.png',
  'merrybet': '/images/betting/merrybet.png',
  '25lotto': '/images/betting/25lotto.png',
  '1xbet': '/images/betting/1xbet.png',
  'betbaba': '/images/betting/betbaba.png',
  'betway': '/images/betting/betway.png',
  'nairabet': '/images/betting/nairabet.png',
  'winners_golden_chance': '/images/betting/golden-chance-lotto.png',
  'accessbet': '/images/betting/accessbet.png',
  'cloudbet': '/images/betting/cloudbet.png',
  'betland': '/images/betting/betland.png',
  'greenlotto': '/images/betting/greenlotto.png',
  'hallabet': '/images/betting/hallbet.png',
  'eliestlotto': '/images/betting/elliestlotto.png',
  'western_lotto': '/images/betting/westernlotto.png',
  'ginjahbet': '/images/betting/ginjabet.png',
  'msport': '/images/betting/msport.png',
  'mlotto': '/images/betting/mlotto.png',
  'zoomlifestyle': '/images/betting/zoomlifestyle.png',
  'megamillion': '/images/betting/megamill.png',
  'surebet': '/images/betting/surebet.png',

  // ── Education ──
  'waec': '/images/education/waec.png',
  'jamb': '/images/education/jamb.png',

  // ── Transport ──
  'lasg_cowry_card_wallet': '/images/transport/cowry.png',
  'shuttlers': '/images/transport/shuttlers.png',
  'karrygo': '/images/transport/karrygo.png',
  'wakanow': '/images/transport/wakanow.png',
  'anambra_comfort_line': '/images/transport/acl.png',
  'tracas_nigeria': '/images/transport/tracas.png',
}

/**
 * Resolves a biller slug to its logo image path.
 * Falls back to a category-specific placeholder, then a generic placeholder.
 */
export function resolveBillerLogo(
  slug: string | null | undefined,
  category?: string | null,
): string {
  if (!slug)
    return DEFAULT_FALLBACK
  return LOGOS[slug.toLowerCase()]
    ?? (category ? CATEGORY_FALLBACKS[category.toLowerCase()] : null)
    ?? DEFAULT_FALLBACK
}
