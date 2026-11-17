import { getAuth } from 'firebase-admin/auth'
import { defineEventHandler, readBody } from 'h3'
import { z } from 'zod'
import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { createAdminSupabaseClient } from '#server/utils/supabase'

const updateRoleSchema = z.object({
  targetUserId: z.string().trim().min(1, { error: 'targetUserId is required' }).max(128),
  newRole: z.enum(['user', 'admin'], { error: 'newRole must be "user" or "admin"' }),
})

// Admin-only: admin-guard.ts has already confirmed the caller is an active admin
export default defineEventHandler(async (event) => {
  const adminUid = event.context.user?.uid

  try {
    const { targetUserId, newRole } = updateRoleSchema.parse(await readBody(event))

    // An admin changing their own role could leave the platform with no admin
    if (targetUserId === adminUid) {
      return apiResponse.error('You cannot change your own role.', 400)
    }

    console.warn(JSON.stringify({ event: 'admin.update_role.request', adminUid, targetUserId, newRole }))

    const adminSupabase = createAdminSupabaseClient()

    // Update the Single Source of Truth (Supabase)
    const { data: updated, error: dbError } = await adminSupabase
      .from('users')
      .update({ role: newRole })
      .eq('user_id', targetUserId)
      .select('user_id')
      .maybeSingle()

    if (dbError) {
      console.error(JSON.stringify({ event: 'admin.update_role.error', adminUid, targetUserId, error: dbError.message }))
      return apiResponse.error('Failed to update the user role.', 500)
    }

    if (!updated) {
      return apiResponse.error('User not found.', 404)
    }

    // Update Firebase Custom Claims immediately
    const firebaseAuth = getAuth()
    await firebaseAuth.setCustomUserClaims(targetUserId, { role: newRole })

    // Revoke the target user's active sessions
    // This invalidates their current session cookie globally
    await firebaseAuth.revokeRefreshTokens(targetUserId)

    console.warn(JSON.stringify({ event: 'admin.update_role.result', adminUid, targetUserId, newRole }))

    return apiResponse.success({ targetUserId, updatedRole: newRole }, `Successfully updated user role to ${newRole} and revoked active sessions.`)
  }
  catch (error: any) {
    console.error(JSON.stringify({ event: 'admin.update_role.error', adminUid, error: error?.message }))
    return handleUtilityError(error, 'Error updating user role')
  }
})
