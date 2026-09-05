# Cart API Documentation & Frontend Usage Guide

This document contains request/response payload examples for all Cart CRUD endpoints and short guidance on how the frontend should integrate server-side cart operations without modifying existing checkout flows.

---

## Authorization Header
All endpoints require a valid Firebase ID Token in the Authorization header:
```
Authorization: Bearer <FIREBASE_ID_TOKEN>
```

---

## API Endpoints & Payload Examples

### 1. GET `/api/cart`
Retrieves or creates the persistent cart for the authenticated user along with item details and cart-level summary.

**Request**:
- Method: `GET`
- Path: `/api/cart`
- Body: None

**Response** (`200 OK`):
```json
{
  "success": true,
  "message": "Cart retrieved successfully",
  "data": {
    "id": "a3b1c2d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d",
    "userId": "firebase-uid-12345",
    "items": [
      {
        "id": "f8e7d6c5-b4a3-2f1e-0d9c-8b7a6f5e4d3c",
        "cartId": "a3b1c2d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d",
        "planId": "11111111-2222-3333-4444-555555555555",
        "planName": "MTN Data 1GB 30 Days",
        "serviceProvider": "CORALPAY",
        "billerSlug": "mtn-data",
        "targetIdentifier": "08012345678",
        "amount": 1000,
        "isVariableAmount": false,
        "planPrice": 1000,
        "createdAt": "2026-09-02T14:00:00.000Z",
        "updatedAt": "2026-09-02T14:00:00.000Z"
      },
      {
        "id": "e9d8c7b6-a5f4-3e2d-1c0b-9a8f7e6d5c4b",
        "cartId": "a3b1c2d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d",
        "planId": "66666666-7777-8888-9999-000000000000",
        "planName": "Airtime Top-up",
        "serviceProvider": "CORALPAY",
        "billerSlug": "airtime",
        "targetIdentifier": "08099998888",
        "amount": 500,
        "isVariableAmount": true,
        "planPrice": 0,
        "createdAt": "2026-09-02T14:05:00.000Z",
        "updatedAt": "2026-09-02T14:05:00.000Z"
      }
    ],
    "summary": {
      "itemCount": 2,
      "estimatedTotal": 1500
    },
    "createdAt": "2026-09-02T14:00:00.000Z",
    "updatedAt": "2026-09-02T14:05:00.000Z"
  },
  "timestamp": "2026-09-02T14:05:00.000Z"
}
```

---

### 2. POST `/api/cart/items`
Adds an item to the user's cart or updates an existing item if `(cart_id, plan_id, target_identifier)` already exists (upsert).

**Request**:
- Method: `POST`
- Path: `/api/cart/items`
- Body:
```json
{
  "planId": "11111111-2222-3333-4444-555555555555",
  "targetIdentifier": "08012345678",
  "amount": 1000
}
```
*(Note: `amount` is optional for fixed-price plans, but required and must be `>= 50` NGN for variable-price plans).*

**Response** (`200 OK`):
```json
{
  "success": true,
  "message": "Cart item added successfully",
  "data": {
    "id": "f8e7d6c5-b4a3-2f1e-0d9c-8b7a6f5e4d3c",
    "cartId": "a3b1c2d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d",
    "planId": "11111111-2222-3333-4444-555555555555",
    "planName": "MTN Data 1GB 30 Days",
    "serviceProvider": "CORALPAY",
    "billerSlug": "mtn-data",
    "targetIdentifier": "08012345678",
    "amount": 1000,
    "isVariableAmount": false,
    "planPrice": 1000,
    "createdAt": "2026-09-02T14:00:00.000Z",
    "updatedAt": "2026-09-02T14:10:00.000Z"
  },
  "timestamp": "2026-09-02T14:10:00.000Z"
}
```

**Validation Error Example** (`400 Bad Request`):
```json
{
  "success": false,
  "message": "Validation failed",
  "statusCode": 400,
  "error": "VALIDATION_ERROR",
  "errors": [
    {
      "field": "amount",
      "message": "Subscription amount must be at least 50 NGN",
      "code": "TOO_SMALL"
    }
  ],
  "timestamp": "2026-09-02T14:10:00.000Z"
}
```

---

### 3. PATCH `/api/cart/items/:id`
Updates `targetIdentifier` or `amount` (or both) for an existing cart item owned by the authenticated user.

**Request**:
- Method: `PATCH`
- Path: `/api/cart/items/f8e7d6c5-b4a3-2f1e-0d9c-8b7a6f5e4d3c`
- Body:
```json
{
  "targetIdentifier": "08087654321",
  "amount": 2000
}
```

**Response** (`200 OK`):
```json
{
  "success": true,
  "message": "Cart item updated successfully",
  "data": {
    "id": "f8e7d6c5-b4a3-2f1e-0d9c-8b7a6f5e4d3c",
    "cartId": "a3b1c2d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d",
    "planId": "11111111-2222-3333-4444-555555555555",
    "planName": "MTN Data 1GB 30 Days",
    "serviceProvider": "CORALPAY",
    "billerSlug": "mtn-data",
    "targetIdentifier": "08087654321",
    "amount": 2000,
    "isVariableAmount": false,
    "planPrice": 1000,
    "createdAt": "2026-09-02T14:00:00.000Z",
    "updatedAt": "2026-09-02T14:15:00.000Z"
  },
  "timestamp": "2026-09-02T14:15:00.000Z"
}
```

---

### 4. DELETE `/api/cart/items/:id`
Removes a specific item from the user's cart.

**Request**:
- Method: `DELETE`
- Path: `/api/cart/items/f8e7d6c5-b4a3-2f1e-0d9c-8b7a6f5e4d3c`
- Body: None

**Response** (`200 OK`):
```json
{
  "success": true,
  "message": "Cart item deleted successfully",
  "data": {
    "success": true
  },
  "timestamp": "2026-09-02T14:20:00.000Z"
}
```

---

### 5. DELETE `/api/cart`
Clears all items from the current user's cart.

**Request**:
- Method: `DELETE`
- Path: `/api/cart`
- Body: None

**Response** (`200 OK`):
```json
{
  "success": true,
  "message": "Cart cleared successfully",
  "data": {
    "success": true
  },
  "timestamp": "2026-09-02T14:25:00.000Z"
}
```

---

## Frontend Integration Notes

1. **Cart State Management**:
   - The frontend composable/store should call `GET /api/cart` on user login or app initialization to hydrate the persistent cart state from Supabase.
   - Use `$fetch` for authenticated client interactions with the cart endpoints.

2. **Add to Cart Flow**:
   - When a user selects a plan and target identifier (e.g. phone number or smartcard number), call `POST /api/cart/items` with `{ planId, targetIdentifier, amount }`.
   - If the item already exists for that target identifier, the backend safely updates the item's amount.

3. **No Changes Required to Checkout Flow**:
   - Existing `/api/checkout` and `/api/cart/validate` endpoints continue operating unchanged.
   - The frontend can present the server cart items to the user and pass items to `/api/cart/validate` or `/api/checkout` as needed when checking out.
