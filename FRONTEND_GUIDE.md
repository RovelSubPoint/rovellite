# Bill payments and cashback: frontend guide

How to build every bill page on the existing backend. Every service uses the same five calls,
so **copy `app/pages/app/electricity/index.vue` and `electricity/[slug].vue`** and change the
category, labels and field rules listed below.

> The cashback fields need migrations `0009` and `0010` on the database your server uses.
> Without them, plans return `cashback: null` and `GET /api/orders/:id` fails.

## What to build

| Page | State today | Work |
|---|---|---|
| Airtime, data, TV, electricity, betting | Working | Show cashback; remove the hard-coded cashback text |
| Education | Calls `/api/education`, which no longer exists | Rebuild list and detail page |
| Transport | Asks for `category=transportation`, so the list is empty; no detail page | Use `category=transport`; add `transportation/[slug].vue` |
| Solar | Fixed provider names; the form only shows a toast | Rebuild list and detail page with `category=solar` |
| Order result | Shows the token only | Add key change tokens, units, provider message, cashback |
| Transactions, dashboard | Working | Label cashback rows; add a cashback total |

Remove the made-up offers: "Get 6% cashback" (`airtime/[slug].vue:277`, `data/[slug].vue:238`) and
"#20 Cashback" (`airtime/[slug].vue:415`, `data/[slug].vue:366`, `tvDecoders/[slug].vue:436`).

## The flow

```
1. GET  /api/billers?category=…            providers
2. GET  /api/subscription-plans?biller=…   plans, prices, cashback offer
3. POST /api/customer-enquiry              check the meter, card or profile code
4. POST /api/checkout/subscribe            pay (useCheckout().subscribe)
5. GET  /api/orders/:id                    poll for the result (OrderStatusModal)
```

Replies look like `{ success, message, data }`. **An error can arrive with HTTP 200, so always
check `success`**, then show `message`.

### 1. Providers

Categories: `airtime`, `data`, `electricity`, `paytv`, `betting`, `education`, `transport`, `solar`.
Any other value returns an empty list.

Fields: `id, name, slug, category, skipValidation, image`. Providers with nothing to buy are left out.

### 2. Plans

`GET /api/subscription-plans?biller={slug}&productType={category}`. `productType` is required for
airtime and data.

```json
{
  "id": "uuid",
  "name": "JAMB DE",
  "slug": "jamb_de",
  "price": 5700,
  "productType": "education",
  "isVariableAmount": false,
  "billerSlug": "jamb",
  "image": "/images/…",
  "cashback": { "ratePercent": 0.7, "maxAmount": 150 }
}
```

- `isVariableAmount: false`: show `price`, no amount field, and **don't send `amount`**.
- `isVariableAmount: true`: ask for an amount, ₦50 or more.
- `cashback: null`: show nothing about cashback.

### 3. Check the customer

```json
{ "subscriptionPlanId": "uuid", "customerId": "1259257649123", "amount": 1000 }
```

Send `amount` only for variable plans. Show `data.customer.customerName` and ask the customer to
confirm it before paying. If `data.minPayableAmount` is more than the amount, block payment.

When the provider has `skipValidation: true` (WAEC, Showmax, Tracas), the reply has
`enquiryRequired: false` and `customerName` only repeats what was typed. Don't present it as a verified name.

Limit: 10 checks a minute. Check on submit, not on every key press.

### 4. Pay

Use `useCheckout().subscribe({ planId, targetIdentifier, amount, idempotencyKey })`.

- Create the key with `crypto.randomUUID()`. **Keep the same key when retrying the same purchase**;
  make a new one when any detail changes or after a successful order.
- Success is HTTP 202 with `orderId`. It means *paid and processing*, not delivered.
- The server checks the price and customer with CoralPay again before charging, so this call can take
  several seconds. Keep the button loading.

| Status | Meaning | Do |
|---|---|---|
| 400 | Wrong amount, number or customer; low balance | Show `message` |
| 409 `DUPLICATE_PENDING_ORDER` | Same purchase is still processing | Ask "Buy again?", then resend with `confirmDuplicate: true` |
| 409 (other) | Price changed or not on sale | Show `message`, reload the plans |
| 503 | CoralPay can't answer | Show `message`; nothing was charged |

### 5. Result

Poll as `OrderStatusModal.vue` does now (first after 3s, then every 5s, stop after 3 minutes).

| `status` | `financialStatus` | Show |
|---|---|---|
| `PENDING_FULFILLMENT` | `DEBITED` | Processing |
| `COMPLETED` | `DEBITED` | Successful |
| `FAILED` | `REFUNDED` | Failed, refunded to your wallet |
| any | `REVIEW_REQUIRED` | Under review. **Never say refunded** |

On a completed order, also show whatever is present:

| Field | Show |
|---|---|
| `fulfillmentToken` | Token, with a copy button |
| `meterDetails.kct1`, `.kct2` | "Enter these first, in this order": kct1, kct2, then the token |
| `meterDetails.units`, `.unitsType` | "16.3 Kwh" |
| `customerMessage` | The provider's message, as plain text with line breaks kept (never `v-html`) |
| `cashbackAmount` | "You earned ₦7.00 cashback" when above 0. Hide when 0 or `null` |

`cashbackAmount` can still be `null` just after `COMPLETED`, because it is credited a moment later.
Fetch the order once more after about 2 seconds, then refresh the wallet and transactions.

## Each service

| Service | Category | Customer field label | Notes |
|---|---|---|---|
| JAMB | `education` | Profile code | Fixed price. |
| WAEC | `education` | Phone number | No customer check. See "Not confirmed yet" |
| Schools (PPA, SAC, Ladi Kwali) | `education` | Student or payment ID | Customer check required |
| LCC, Cowry | `transport` | Account or card number | Top-up, customer enters the amount |
| Shuttlers, KarryGo, Trips, Wakanow, Total | `transport` | Account or booking ID | Customer enters the amount |
| Tracas | `transport` | Phone number | Fixed-fare tickets, no customer check |
| Lumos and other solar | `solar` | Account or customer ID | Customer enters the amount |

The labels are our best reading: CoralPay's document doesn't name them. Don't enforce a fixed length
on these fields; let the customer check decide. The current solar form's 11-digit rule must go.

Some transport tickets have no fare from CoralPay. The backend hides them until a fare appears.

## Cashback

The server works out and credits cashback. **The frontend only displays it and never sends it.**

Before payment, as an estimate:

```ts
function cashbackEstimate(amount: number, offer: { ratePercent: number, maxAmount: number } | null) {
  if (!offer)
    return 0
  return Math.min(Math.floor(amount * offer.ratePercent + 1e-6) / 100, offer.maxAmount)
}
```

₦1,000 of MTN airtime at 0.7% earns ₦7. At most ₦150, however large the purchase.
Say "You'll earn ₦7.00 cashback", not "₦7.00 off": the customer pays the full amount first.

- **Transactions:** cashback is its own credit, with `reference` starting `cashback_`, description
  "Cashback: {plan}" and `metadata.order_id`. Refunds start with `refund_`.
- **Wallet:** `GET /api/wallet` returns `total_cashback` beside `total_credited` (deposits only) and
  `total_spent`. Each is `null` if it could not be read; show "—", not 0.

No cashback: LCC, Cowry, Domestic Trips, betting, WAEC, schools and any provider without a rate.

## Not confirmed yet

- **WAEC and JAMB PIN:** CoralPay has not said which field carries the PIN. Show both
  `fulfillmentToken` and `customerMessage`. Don't launch these two until a real purchase shows the PIN.
- **Sandbox:** WAEC, JAMB and Lumos are unavailable there, so they can't be tested end to end.
- **Domestic Trips ("Trips Local"):** the cashback rate is still to be decided.

## Test before release

- [ ] Fixed plan sends no `amount`; variable plan refuses less than ₦50
- [ ] Changing the number or plan clears the verified customer
- [ ] Double-clicking Pay makes one order
- [ ] Pending, successful, refunded and under-review orders each read correctly
- [ ] A completed order shows its token, message and cashback
- [ ] LCC and betting show no cashback anywhere
