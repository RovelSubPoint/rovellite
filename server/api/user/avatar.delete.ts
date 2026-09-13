import { defineEventHandler } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { getDefaultAvatarUrl } from '#server/utils/avatar'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'

export default defineEventHandler(async (event) => {
  try {
    // Authenticate via session cookie or Bearer token
    const userId
      = event.context.user?.uid
        || (await verifyAuthToken(event)).decodedToken.uid

    if (!userId) {
      return apiResponse.error('Authentication is required to remove an avatar', 401)
    }

    const adminSupabase = createAdminSupabaseClient()

    // The default avatar is derived from the user's name, so read it first
    const { data: profile, error: profileError } = await adminSupabase
      .from('profiles')
      .select('full_name')
      .eq('user_id', userId)
      .single()

    if (profileError || !profile) {
      return apiResponse.error('User profile not found', 404)
    }

    const avatarUrl = getDefaultAvatarUrl(profile.full_name)

    const { error: updateError } = await adminSupabase
      .from('profiles')
      .update({ avatar_url: avatarUrl, updated_at: new Date().toISOString() })
      .eq('user_id', userId)

    if (updateError) {
      console.error('[user/avatar] Failed to reset avatar_url:', updateError.message)
      return apiResponse.error('Failed to reset avatar', 500)
    }

    return apiResponse.success({ avatarUrl }, 'Avatar reset to default successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to remove avatar')
  }
})
