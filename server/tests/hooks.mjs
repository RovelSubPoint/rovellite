// Node module hooks that let server code run under `node --test` without Nuxt:
// - resolves the #server / #shared / ~~ aliases and extensionless .ts imports
// - resolves Nuxt's transitive deps (h3) from nuxt's own install (pnpm is strict)
// - replaces the Supabase client with tests/supabase.stub.ts, so tests can
//   never reach a real database
// - replaces firebase-admin with tests/firebase.stub.ts, so tests can never
//   reach a real Firebase project
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const ALIASES = [['#server/', 'server/'], ['#shared/', 'shared/'], ['~~/', '']]
// realpath: node_modules/nuxt is a pnpm symlink; its deps live next to the real path
const NUXT_PACKAGE_URL = pathToFileURL(realpathSync(`${ROOT}node_modules/nuxt/package.json`)).href
const FROM_NUXT = new Set(['h3'])
const SUPABASE_UTIL_PATH = /\/server\/utils\/supabase(?:\.ts)?$/
const HAS_JS_TS_EXTENSION = /\.[cm]?[jt]s$/
const SUPABASE_STUB = pathToFileURL(`${ROOT}server/tests/supabase.stub.ts`).href
const FIREBASE_ADMIN = new Set(['firebase-admin', 'firebase-admin/auth'])
const FIREBASE_STUB = pathToFileURL(`${ROOT}server/tests/firebase.stub.ts`).href

export async function resolve(specifier, context, nextResolve) {
  for (const [alias, dir] of ALIASES) {
    if (specifier.startsWith(alias)) {
      specifier = pathToFileURL(ROOT + dir + specifier.slice(alias.length)).href
      break
    }
  }

  if (FIREBASE_ADMIN.has(specifier))
    return nextResolve(FIREBASE_STUB, context)

  if (FROM_NUXT.has(specifier))
    return nextResolve(specifier, { ...context, parentURL: NUXT_PACKAGE_URL })

  const isPath = specifier.startsWith('file:') || specifier.startsWith('.')
  if (isPath) {
    const url = new URL(specifier, context.parentURL)
    if (SUPABASE_UTIL_PATH.test(url.pathname))
      return nextResolve(SUPABASE_STUB, context)
    if (!HAS_JS_TS_EXTENSION.test(url.pathname) && existsSync(`${fileURLToPath(url)}.ts`))
      return nextResolve(`${url.href}.ts`, context)
  }

  return nextResolve(specifier, context)
}
