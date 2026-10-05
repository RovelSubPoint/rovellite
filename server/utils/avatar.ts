// Default Avatar Helper
// Generates an initials-based avatar URL for users with no uploaded picture,
// and for users who remove the one they had.

/** Brand blue used as the default avatar background */
const AVATAR_BACKGROUND = '0894DE'
const AVATAR_FOREGROUND = 'fff'

/**
 * Builds a deterministic initials avatar URL for a display name.
 *
 * Falls back to a neutral placeholder when the name is empty, so the
 * generated URL is never malformed.
 *
 * @param name Full name to derive initials from (e.g. "john doe")
 * @returns An absolute https URL served by ui-avatars.com
 */
export function getDefaultAvatarUrl(name: string): string {
  const trimmed = (name ?? '').trim()
  const safeName = trimmed.length > 0 ? trimmed : 'User'

  return `https://ui-avatars.com/api/?name=${encodeURIComponent(safeName)}&background=${AVATAR_BACKGROUND}&color=${AVATAR_FOREGROUND}`
}
