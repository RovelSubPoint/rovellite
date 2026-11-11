// One-time, per remote database (staging, prod): records 0000_baseline as
// already applied, so `drizzle-kit migrate` never replays it on a database
// that was built before Drizzle owned the schema. Writes the same row
// drizzle's migrator writes: sha256 of the file + the journal's `when`.
//
// Run: pnpm db:baseline   (targets DATABASE_URL; refuses if history exists)
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import postgres from 'postgres'

try {
  process.loadEnvFile()
}
catch {}

const MIGRATIONS = new URL('./migrations/', import.meta.url)
const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', MIGRATIONS), 'utf8')) as {
  entries: { tag: string, when: number }[]
}
const baseline = journal.entries[0]
if (!baseline || !baseline.tag.endsWith('_baseline'))
  throw new Error('First journal entry is not the baseline migration')

const hash = createHash('sha256').update(readFileSync(new URL(`${baseline.tag}.sql`, MIGRATIONS), 'utf8')).digest('hex')

if (!process.env.DATABASE_URL)
  throw new Error('DATABASE_URL is not set')
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1, onnotice: () => {} })

async function main(entry: { tag: string, when: number }) {
  try {
    await sql`CREATE SCHEMA IF NOT EXISTS drizzle`
    await sql`CREATE TABLE IF NOT EXISTS drizzle.rovel_sub_point_migration (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`
    const [row] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM drizzle.rovel_sub_point_migration`
    const count = row?.count ?? 0
    if (count > 0) {
      console.error(`Refusing: drizzle.rovel_sub_point_migration already has ${count} row(s).`)
      process.exitCode = 1
      return
    }
    await sql`INSERT INTO drizzle.rovel_sub_point_migration (hash, created_at) VALUES (${hash}, ${entry.when})`
    console.warn(`Marked ${entry.tag} as applied (created_at ${entry.when}).`)
  }
  finally {
    await sql.end()
  }
}

main(baseline).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
