// Test replacement for `firebase-admin` and `firebase-admin/auth` (wired in by hooks.mjs).
// Each test installs its in-memory fake Auth on globalThis.__testFirebaseAuth,
// so tests can never reach a real Firebase project.

function auth() {
  const fake = (globalThis as { __testFirebaseAuth?: unknown }).__testFirebaseAuth
  if (!fake)
    throw new Error('Test did not install globalThis.__testFirebaseAuth')
  return fake
}

export const getAuth = auth

export default { auth, apps: [] as unknown[] }
