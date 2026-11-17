import { z } from 'zod'
import { NG_E164_PHONE, toNgE164 } from './phone'

const whitespaceRegex = /\s+/

// Password policy — shared by signup and change-password so the two cannot drift
export const strongPasswordSchema = z.string({ message: 'Password is required' })
  .trim()
  .min(8, 'Password must be at least 8 characters')
  .max(12, 'Password cannot exceed 12 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/\d/, 'Password must contain at least one number')
  .regex(/[^A-Z0-9]/i, 'Password must contain at least one special character')

// signup validation schema
export const signupSchema = z.object({
  email: z.email({ message: 'Valid email is required' })
    .trim()
    .toLowerCase(),

  full_name: z.string()
    .trim()
    .min(6, 'Full name must be at least 6 characters')
    .max(20, 'Full name is too long')
    .regex(/^[a-z\s\-]+$/i, 'Full name can only contain letters, spaces and hyphens')
    .refine((val) => {
      // Split by whitespace and remove empty strings
      const nameParts = val.split(whitespaceRegex).filter(Boolean)

      // Check if there are at least 3 names (First + Last)
      if (nameParts.length < 2)
        return false

      // Ensure every name part is at least 2 characters
      return nameParts.every(part => part.length >= 3)
    }, {
      message: 'Each name must contain at least 3 letters',
    })
    .toLowerCase(),

  location: z.string({ message: 'Location is required' })
    .trim()
    .toLowerCase()
    .refine(val => val === 'nigeria', { message: 'Only Nigeria is accepted for now' })
    .transform(() => 'Nigeria'),

  phone: z.string({ message: 'Phone number is required' })
    .transform(toNgE164)
    .refine(val => NG_E164_PHONE.test(val), 'Must be a valid 10-digit Nigerian phone number'),

  referralCode: z
    .string()
    .trim()
    .toUpperCase()
    .optional()
    .or(z.literal('')),

  password: strongPasswordSchema,

  confirmPassword: z.string({ message: 'Confirm password is required' }).trim(),
}).refine(data => data.password === data.confirmPassword, {
  message: 'Passwords do not match',
  path: ['confirmPassword'],
})

export type SignupInput = z.infer<typeof signupSchema>

// login validation schema
export const loginSchema = z.object({
  email: z.email({ message: 'Valid email is required' })
    .trim()
    .toLowerCase(),
  password: z.string({ message: 'Password is required' }).min(1, 'Password is required'),
})

export type LoginInput = z.infer<typeof loginSchema>

// forgot password validation schema
export const forgotPasswordSchema = z.object({
  email: z.email({ message: 'Valid email is required' })
    .trim()
    .toLowerCase(),
})

export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>

// change password validation schema
export const changePasswordSchema = z.object({
  currentPassword: z.string({ message: 'Current password is required' })
    .min(1, 'Current password is required'),
  newPassword: strongPasswordSchema,
}).refine(data => data.currentPassword !== data.newPassword, {
  message: 'New password must be different from your current password',
  path: ['newPassword'],
})

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>

// Account deletion is irreversible, so it requires the current password (re-authentication)
export const deleteAccountSchema = z.object({
  currentPassword: z.string({ message: 'Current password is required' })
    .min(1, 'Current password is required'),
})

export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>
