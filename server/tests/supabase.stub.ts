// Test replacement for server/utils/supabase.ts (wired in by hooks.mjs).
// Each test installs its in-memory fake on globalThis.__testSupabase.

export function createAdminSupabaseClient() {
  const client = (globalThis as { __testSupabase?: unknown }).__testSupabase
  if (!client)
    throw new Error('Test did not install globalThis.__testSupabase')
  return client
}
