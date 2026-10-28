/**
 * DB-first biller shape returned by GET /api/billers.
 * Shared between server (billers.get.ts) and client (Vue pages).
 */
export interface ClientBiller {
  id: string
  name: string
  slug: string
  category: string
  skipValidation: boolean
  image: string
}

export interface BillersApiResponse {
  success: boolean
  message: string
  data: ClientBiller[]
  timestamp: string
}
