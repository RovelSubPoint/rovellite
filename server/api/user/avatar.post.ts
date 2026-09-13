import { defineEventHandler, readMultipartFormData } from 'h3'
import { apiResponse } from '#server/utils/api-response'
import { verifyAuthToken } from '#server/utils/auth-verifier'
import { uploadImageToCloudinary } from '#server/utils/cloudinary'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'

/** Image types accepted for avatars */
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

/** Hard upload ceiling — 2 MB */
const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024

export default defineEventHandler(async (event) => {
  try {
    // Authenticate via session cookie or Bearer token
    const userId
      = event.context.user?.uid
        || (await verifyAuthToken(event)).decodedToken.uid

    if (!userId) {
      return apiResponse.error('Authentication is required to upload an avatar', 401)
    }

    const formData = await readMultipartFormData(event)

    if (!formData || formData.length === 0) {
      return apiResponse.error('No file was uploaded', 400)
    }

    // Take the first entry that actually carries a file (has a filename)
    const filePart = formData.find(part => part.filename && part.data)

    if (!filePart?.data) {
      return apiResponse.error('No image file found in the request', 400)
    }

    // Validate MIME type before touching the vendor
    if (!filePart.type || !ALLOWED_MIME_TYPES.has(filePart.type)) {
      return apiResponse.error(
        `Unsupported file type${filePart.type ? ` (${filePart.type})` : ''}. Allowed types: JPEG, PNG, WebP.`,
        400,
      )
    }

    // Validate size
    if (filePart.data.length > MAX_FILE_SIZE_BYTES) {
      return apiResponse.error('Image is too large. Maximum size is 2MB.', 400)
    }

    // Upload to a per-user folder with a stable public_id, so a re-upload
    // replaces the previous avatar instead of orphaning it.
    const avatarUrl = await uploadImageToCloudinary(
      filePart.data,
      `rovellite/avatars/${userId}`,
      'avatar',
    )

    const adminSupabase = createAdminSupabaseClient()

    const { error: updateError } = await adminSupabase
      .from('profiles')
      .update({ avatar_url: avatarUrl, updated_at: new Date().toISOString() })
      .eq('user_id', userId)

    if (updateError) {
      console.error('[user/avatar] Failed to persist avatar_url:', updateError.message)
      return apiResponse.error('Avatar uploaded but the profile could not be updated', 500)
    }

    return apiResponse.success({ avatarUrl }, 'Avatar updated successfully')
  }
  catch (error: any) {
    return handleUtilityError(error, 'Failed to upload avatar')
  }
})
