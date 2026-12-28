import { apiResponse } from '#server/utils/api-response'
import { handleUtilityError } from '#server/utils/error-handler'
import { verifyPalmpaySignature } from '#server/utils/palmpay/sign'
import { PALMPAY_VA_ORDER_STATUS, palmpayWebhookSchema } from '#server/utils/palmpay/webhook-schema'
import { createAdminSupabaseClient } from '#server/utils/supabase'
import { processVirtualAccountCredit } from '#server/utils/virtual-account/process-credit'

/**
 * PalmPay stops resending only on HTTP 200 with the plain text `success`;
 * anything else is retried 8 times (5s up to 15h).
 */
const ACKNOWLEDGED = 'success'

export default defineEventHandler(async (event) => {
  const reject = <T extends { statusCode: number }>(error: T) => {
    setResponseStatus(event, error.statusCode)
    return error
  }

  try {
    const body = await readBody(event)
    const config = useRuntimeConfig()
    const { palmpayPublicKey } = config

    if (!palmpayPublicKey) {
      return reject(apiResponse.error('Server configuration error: PalmPay public key missing', 500))
    }

    // Log raw body in development for debugging actual PalmPay payload shape
    // if (process.env.NODE_ENV === 'development' || process.env.NITRO_ENV === 'development') {
    //   console.warn('[PalmPay Webhook] Raw body:', JSON.stringify(body, null, 2))
    // }

    // Signature Verification (uses public key + body.sign field)
    const signatureCheck = verifyPalmpaySignature(event, body, palmpayPublicKey)

    if (!signatureCheck.isValid) {
      // console.warn('[PalmPay Signature] ❌ Verification failed')
      return reject(apiResponse.error(signatureCheck.error ?? 'Invalid signature', 401))
    }

    // console.warn('[PalmPay Signature] ✅ Signature verified successfully')

    // validate payload
    const validated = palmpayWebhookSchema.parse(body)
    const { virtualAccountNo, orderStatus, amount, reference, description, rawPayload } = validated

    if (orderStatus !== PALMPAY_VA_ORDER_STATUS.SUCCESS) {
      console.warn(JSON.stringify({ level: 'warn', service: 'webhook-credit', event: 'order_not_successful', orderStatus, reference }))

      // Failed is final. Any other status may still change, so let PalmPay send it again.
      return orderStatus === PALMPAY_VA_ORDER_STATUS.FAILED
        ? ACKNOWLEDGED
        : reject(apiResponse.error('Order is not successful yet', 409))
    }

    // console.warn(`[PalmPay Webhook] Processing credit → VA: ${virtualAccountNo}, Amount: ${amount}, Ref: ${reference}`)

    const adminSupabase = createAdminSupabaseClient()

    const result = await processVirtualAccountCredit(adminSupabase, {
      virtualAccountNo,
      amount,
      reference,
      description,
      metadata: rawPayload,
    })

    if (!result.success) {
      return reject(apiResponse.error(result.message, result.statusCode || 500))
    }

    // console.warn(`[PalmPay Webhook] ✅ Success → Ref: ${reference}, Amount: ${amount}`)

    return ACKNOWLEDGED
  }
  catch (error: any) {
    return reject(handleUtilityError(error, 'Failed to process webhook'))
  }
})
