import { z } from 'zod'

export const addCartItemSchema = z.object({
  planId: z.uuid({ error: 'Invalid subscription plan ID format' }),
  targetIdentifier: z.string().trim().min(1, { error: 'Target identifier is required (e.g. phone number)' }),
  amount: z.number().positive({ error: 'Amount must be a positive number' }).optional(),
})

export type AddCartItemInput = z.infer<typeof addCartItemSchema>

export const updateCartItemSchema = z
  .object({
    targetIdentifier: z
      .string()
      .trim()
      .min(1, { error: 'Target identifier cannot be empty' })
      .optional(),
    amount: z.number().positive({ error: 'Amount must be a positive number' }).optional(),
  })
  .refine(
    data => data.targetIdentifier !== undefined || data.amount !== undefined,
    {
      message: 'At least one field (targetIdentifier or amount) must be provided for update',
    },
  )

export type UpdateCartItemInput = z.infer<typeof updateCartItemSchema>
