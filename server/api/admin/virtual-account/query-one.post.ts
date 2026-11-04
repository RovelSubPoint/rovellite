import { defineEventHandler, readValidatedBody } from 'h3'
import { z } from 'zod'
import { handleUtilityError } from '#server/utils/error-handler'
import { queryPalmPayVirtualAccount } from '#server/utils/virtual-account/query'

const queryVaSchema = z.object({
  virtualAccountNo: z.string().min(1, 'virtualAccountNo is required'),
})

/**
 * Admin API Endpoint: Query any PalmPay virtual account by account number.
 * Automatically guarded by `server/middleware/admin-guard.ts` (requires admin role).
 *
 * Users get their own account status from GET /api/virtual-account/:userId
 * (ownership-checked). See docs/security-lockdown-plan.md (#2).
 */
export default defineEventHandler(async (event) => {
  const adminUid = event.context.user?.uid

  try {
    const { virtualAccountNo } = await readValidatedBody(event, queryVaSchema.parse)

    // Audit trail: who queried which account
    console.warn(JSON.stringify({
      event: 'admin.virtual_account.query_one',
      adminUid,
      virtualAccountNo,
    }))

    // Already returns the apiResponse envelope (success or error)
    return await queryPalmPayVirtualAccount(virtualAccountNo)
  }
  catch (error) {
    return handleUtilityError(error, 'Failed to query virtual account')
  }
})
