// Order states returned by GET /api/orders/:id (status, financialStatus).
//
// Show the money outcome from `financialStatus`, never from `status: 'FAILED'` alone:
//   REFUNDED        → "Refunded to your wallet"
//   REVIEW_REQUIRED → "Under review — we'll update you" (no refund yet)
//   DEBITED         → paid (delivered, or still processing while status is PENDING_FULFILLMENT)

export type OrderStatus = 'PENDING_FULFILLMENT' | 'COMPLETED' | 'FAILED'

export type OrderFinancialStatus = 'DEBITED' | 'REFUNDED' | 'REVIEW_REQUIRED'
