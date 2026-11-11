import type { Config } from 'drizzle-kit'
import process from 'node:process'
import { defineConfig } from 'drizzle-kit'

// Loads .env when present; never overrides variables already set, so an
// inline `DATABASE_URL=... pnpm db:migrate` targets another database.
try {
  process.loadEnvFile()
}
catch {}

if (!process.env.DATABASE_URL)
  throw new Error('DATABASE_URL is not set (use the direct/session connection, port 5432)')

export default defineConfig({
  dialect: 'postgresql',
  schema: './server/database/schema.ts',
  out: './server/database/migrations',
  // Only our tables; Supabase-managed schemas (auth, storage, ...) are never touched
  schemaFilter: ['public'],
  // Own table name: staging's default drizzle.__drizzle_migrations holds an
  // unrelated 2025 row from an earlier prototype. Must match mark-baseline.ts.
  migrations: {
    table: 'rovel_sub_point_migration',
    schema: 'drizzle',
  },
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
  strict: true,
  verbose: true,
}) satisfies Config
