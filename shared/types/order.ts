// Order states returned by GET /api/orders/:id (status, financialStatus).
//
// NOTE for the frontend: `status: 'FAILED'` no longer means the wallet was
// refunded. CoralPay's doc (VAS API v1.9.3 p.20) lists 06 / failed among the
// codes not to reverse on, so a vendor failure is held for review until CoralPay
// clarifies. Show the money outcome from `financialStatus`:
//   REFUNDED        → "Refunded to your wallet"
//   REVIEW_REQUIRED → "Under review — we'll update you" (no refund yet)
//   DEBITED         → paid (delivered, or still processing while status is PENDING_FULFILLMENT)
// The FAQ line "your wallet will either be refunded automatically…"
// (app/components/FAQs.vue) needs rewording to match.

export type OrderStatus = 'PENDING_FULFILLMENT' | 'COMPLETED' | 'FAILED'

export type OrderFinancialStatus = 'DEBITED' | 'REFUNDED' | 'REVIEW_REQUIRED'
