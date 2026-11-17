import type { Profile } from '~~/types/supabase'

/**
 * Columns a client may see, selected explicitly so a column added to `users`
 * later never reaches the browser by default (no `select('*')`).
 */
export const CLIENT_PROFILE_COLUMNS
  = 'user_id, email, full_name, avatar_url, phone_number, bio, location, role, verified, referred_by, status, invite_code, created_at, updated_at'

/**
 * Serialises a `users` row for the client. Every key is always present and an
 * empty value is `null`, never missing, so the client never sees `undefined`.
 */
export function toClientProfile(row: Profile): Profile {
  return {
    user_id: row.user_id,
    email: row.email,
    full_name: row.full_name,
    avatar_url: row.avatar_url ?? null,
    phone_number: row.phone_number,
    bio: row.bio ?? null,
    location: row.location,
    role: row.role,
    verified: row.verified,
    referred_by: row.referred_by ?? null,
    status: row.status,
    invite_code: row.invite_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}
