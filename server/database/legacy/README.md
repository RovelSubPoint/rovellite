# Legacy migrations (already applied, kept for history)

`0001`–`0005` were written by hand and **already applied in the Supabase
console**. The files were kept only as a record. Their effect is part of the
live schema, so it is captured in `migrations/0000_baseline.sql` (a schema
dump). Never run these again.

New changes go through `server/database/schema.ts` → `pnpm db:generate`
(or `pnpm db:new-sql` for functions/backfills). See CLAUDE.md → Database.
