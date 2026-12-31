// The gift card or eSIM part of an order, as its buyer sees it.
import { openVoucher } from '#server/utils/voucher-code'
import { sochitelPlanSchema } from './catalog'
import { readEsimDetails } from './esim-details'

interface SochitelOrder {
  orderId: string
  status: string
  productType: string | null
  /** subscription_plans.metadata */
  metadata: unknown
  /** orders.fulfillment_token: the sealed code */
  sealedCode: string | null
}

/** Opens the code only once the order is delivered. Call it only for the order's own buyer. */
export function sochitelReceipt({ orderId, status, productType, metadata, sealedCode }: SochitelOrder) {
  const { data: plan } = sochitelPlanSchema.safeParse((metadata as { sochitel?: unknown } | null)?.sochitel)
  const voucher = status === 'COMPLETED' ? openVoucher(sealedCode, orderId) : null
  const instructions = voucher?.instructions ?? null

  return {
    giftCard: plan && productType === 'giftcard'
      ? {
          brand: plan.brand,
          region: plan.region,
          faceValue: plan.faceValue,
          currency: plan.currency,
          code: voucher?.code ?? null,
          serial: voucher?.serial ?? null,
          instructions,
        }
      : null,
    esim: plan && productType === 'esim'
      ? {
          region: plan.region,
          dataGb: plan.dataGb,
          days: plan.days,
          // QR code, LPA code, SM-DP+ address, activation code and ICCID
          installation: readEsimDetails(instructions),
          instructions,
        }
      : null,
  }
}
