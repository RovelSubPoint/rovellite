// Read-only health check of a database, for people without Supabase console access:
//   1. deposits credited 100x too much (kobo stored as naira, before the webhook fix)
//   2. public functions that anon/authenticated can still execute
//   3. wallets whose balance differs from the sum of their transactions
//   4. providers on sale that earn no cashback (betting, gift cards and eSIMs left out: they have none)
//
// Run: pnpm db:check   (targets DATABASE_URL; changes nothing)
import process from 'node:process'
import postgres from 'postgres'

try {
  process.loadEnvFile()
}
catch {}

if (!process.env.DATABASE_URL)
  throw new Error('DATABASE_URL is not set')
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1, onnotice: () => {} })

async function main() {
  try {
    // Postgres itself refuses any write inside this transaction
    await sql.begin('read only', async (tx) => {
      const deposits = await tx`
        SELECT user_id, reference, amount AS credited, round(amount / 100, 2) AS should_be, created_at
        FROM public.transactions
        WHERE type = 'credit'
          AND metadata->>'orderAmount' IS NOT NULL
          AND amount = (metadata->>'orderAmount')::numeric
        ORDER BY created_at`
      console.warn(`\nDeposits credited 100x too much: ${deposits.length}`)
      for (const d of deposits)
        console.warn(`  - user ${d.user_id}, ref ${d.reference}: credited ${d.credited}, should be ${d.should_be} (${d.created_at.toISOString()})`)

      const open = await tx`
        SELECT p.oid::regprocedure::text AS function
        FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.prokind = 'f'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
          )
          AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
        ORDER BY 1`
      console.warn(`\nFunctions the public can execute: ${open.length}`)
      for (const row of open)
        console.warn(`  - ${row.function}`)

      const drifted = await tx`
        SELECT w.user_id, w.balance,
          COALESCE(SUM(CASE WHEN t.type = 'credit' THEN t.amount ELSE -t.amount END) FILTER (WHERE t.status = 'success'), 0) AS ledger
        FROM public.wallets w
        LEFT JOIN public.transactions t ON t.wallet_id = w.id
        GROUP BY w.id
        HAVING w.balance <> COALESCE(SUM(CASE WHEN t.type = 'credit' THEN t.amount ELSE -t.amount END) FILTER (WHERE t.status = 'success'), 0)`
      console.warn(`\nWallets that do not match their transactions: ${drifted.length}`)
      for (const w of drifted)
        console.warn(`  - user ${w.user_id}: balance ${w.balance}, transactions add up to ${w.ledger}`)

      const [rules] = await tx`SELECT to_regclass('public.cashback_rules') IS NOT NULL AS ready`
      if (!rules?.ready) {
        console.warn('\nCashback: migration 0009 is not applied here')
        return
      }
      const noCashback = await tx`
        SELECT b.slug, b.name, b.category
        FROM public.billers b
        WHERE b.is_active AND b.category <> 'betting' AND b.group_slug <> 'SOCHITEL'
          AND EXISTS (SELECT 1 FROM public.subscription_plans p WHERE p.biller_id = b.id AND p.is_active)
          AND NOT EXISTS (SELECT 1 FROM public.cashback_rules r WHERE r.biller_slug = lower(b.slug) AND r.is_active)
        ORDER BY b.category, b.slug`
      console.warn(`\nProviders without a cashback rate: ${noCashback.length}`)
      for (const b of noCashback)
        console.warn(`  - ${b.category}: ${b.slug} (${b.name})`)
    })
  }
  finally {
    await sql.end()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
