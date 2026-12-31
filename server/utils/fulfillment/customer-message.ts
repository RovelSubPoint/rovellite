/**
 * What the buyer is told about an order that isn't delivered. orders.error_message is
 * written for admins (vendor codes, who refunded it and why) and must never reach them.
 */
export function customerOrderMessage({ status, financial_status }: { status: string, financial_status: string }): string | null {
  if (financial_status === 'REFUNDED')
    return 'This purchase could not be completed. The money is back in your wallet.'
  if (financial_status === 'REVIEW_REQUIRED')
    return 'We are checking this purchase with the provider. If it was not delivered, you will be refunded.'
  if (status === 'FAILED')
    return 'This purchase could not be completed. Please contact support.'
  return null
}
