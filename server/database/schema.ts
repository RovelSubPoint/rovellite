import { sql } from 'drizzle-orm'
import { boolean, check, date, foreignKey, index, integer, jsonb, numeric, pgEnum, pgPolicy, pgTable, text, timestamp, unique, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core'

export const bvnVerificationStatus = pgEnum('bvn_verification_status', ['pending', 'processing', 'verified', 'name_mismatch', 'bvn_invalid', 'service_error', 'failed'])
export const orderStatus = pgEnum('order_status', ['PENDING_FULFILLMENT', 'COMPLETED', 'FAILED'])
// What happened to the money, independent of fulfillment: a vendor failure is not a refund
export const orderFinancialStatus = pgEnum('order_financial_status', ['DEBITED', 'REFUNDED', 'REVIEW_REQUIRED'])
export const serviceProvider = pgEnum('service_provider', ['CORALPAY', 'SOCHITEL'])
export const userRole = pgEnum('user_role', ['user', 'admin'])
export const userStatus = pgEnum('user_status', ['active', 'suspended', 'blocked'])

export const users = pgTable('users', {
  userId: text('user_id').primaryKey().notNull(),
  email: text().notNull(),
  fullName: text('full_name').notNull(),
  avatarUrl: text('avatar_url'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  phoneNumber: text('phone_number').notNull(),
  bio: text(),
  location: text().notNull(),
  role: userRole().default('user').notNull(),
  verified: boolean().default(false).notNull(),
  referredBy: text('referred_by'),
  status: userStatus().default('active').notNull(),
  inviteCode: text('invite_code').notNull(),
}, table => [
  index('idx_users_user_id').using('btree', table.userId.asc().nullsLast().op('text_ops')),
  unique('users_email_key').on(table.email),
  unique('users_invite_code_key').on(table.inviteCode),
  // No policies: RLS denies anon/authenticated entirely. All access is server-side
  // with the service role (bypasses RLS); the browser reads via GET /api/auth/user.
  // Regex backslashes are doubled: in a template literal `\.` would silently become `.`
  check('email_format_check', sql`email ~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$'::text`),
  check('full_name_requirements', sql`(char_length(full_name) >= 6) AND (char_length(full_name) <= 50) AND (full_name ~ '^[a-z\\s\\-]+$'::text)`),
  check('location_must_be_nigeria', sql`location = 'Nigeria'::text`),
  check('phone_format_check', sql`phone_number ~ '^\\+234\\d{10}$'::text`),
]).enableRLS()

export const referrals = pgTable('referrals', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  inviterUserId: text('inviter_user_id').notNull(),
  referredUserId: text('referred_user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, table => [
  index('referrals_created_at_idx').using('btree', table.createdAt.asc().nullsLast().op('timestamptz_ops')),
  index('referrals_inviter_user_id_idx').using('btree', table.inviterUserId.asc().nullsLast().op('text_ops')),
  foreignKey({
    columns: [table.inviterUserId],
    foreignColumns: [users.userId],
    name: 'referrals_inviter_user_id_fkey',
  }).onDelete('cascade'),
  foreignKey({
    columns: [table.referredUserId],
    foreignColumns: [users.userId],
    name: 'referrals_referred_user_id_fkey',
  }).onDelete('cascade'),
  unique('referrals_referred_user_id_key').on(table.referredUserId),
  check('no_self_referral_check', sql`inviter_user_id <> referred_user_id`),
]).enableRLS()

export const wallets = pgTable('wallets', {
  id: uuid().default(sql`uuid_generate_v4()`).primaryKey().notNull(),
  userId: text('user_id').notNull(),
  balance: numeric({ precision: 15, scale: 2 }).default('0.00').notNull(),
  currency: text().default('NGN').notNull(),
  status: userStatus().default('active').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, table => [
  index('idx_wallets_user_id').using('btree', table.userId.asc().nullsLast().op('text_ops')),
  foreignKey({
    columns: [table.userId],
    foreignColumns: [users.userId],
    name: 'wallets_user_id_fkey',
  }).onDelete('cascade'),
  unique('unique_wallet_user').on(table.id, table.userId),
  unique('wallets_user_id_key').on(table.userId),
  check('wallets_balance_check', sql`balance >= (0)::numeric`),
]).enableRLS()

export const billers = pgTable('billers', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  coralpayBillerId: integer('coralpay_biller_id'),
  name: varchar({ length: 150 }).notNull(),
  slug: varchar({ length: 80 }).notNull(),
  groupSlug: varchar('group_slug', { length: 80 }).notNull(),
  category: varchar({ length: 50 }).notNull(),
  skipValidation: boolean('skip_validation').default(false),
  handleWithProductCode: boolean('handle_with_product_code').default(false),
  isRestricted: boolean('is_restricted').default(false),
  isActive: boolean('is_active').default(true),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  vendorSlug: text('vendor_slug'),
}, table => [
  index('idx_billers_category').using('btree', table.category.asc().nullsLast().op('text_ops')),
  index('idx_billers_group_slug').using('btree', table.groupSlug.asc().nullsLast().op('text_ops')),
  unique('billers_coralpay_biller_id_key').on(table.coralpayBillerId),
  unique('billers_slug_key').on(table.slug),
  unique('billers_vendor_slug_key').on(table.vendorSlug),
  pgPolicy('billers_service_role_write', { as: 'permissive', for: 'all', to: ['public'], using: sql`(auth.role() = 'service_role'::text)` }),
  pgPolicy('billers_public_read', { as: 'permissive', for: 'select', to: ['public'] }),
]).enableRLS()

export const subscriptionPlans = pgTable('subscription_plans', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  name: text().notNull(),
  price: numeric({ precision: 12, scale: 2 }).notNull(),
  serviceProvider: serviceProvider('service_provider').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  metadata: jsonb().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  billerId: uuid('biller_id'),
  slug: text(),
  productType: text('product_type').notNull(),
}, table => [
  index('idx_subscription_plans_active').using('btree', table.isActive.asc().nullsLast().op('bool_ops')).where(sql`(is_active = true)`),
  index('idx_subscription_plans_biller_id').using('btree', table.billerId.asc().nullsLast().op('uuid_ops')),
  index('idx_subscription_plans_biller_product_active').using('btree', table.billerId.asc().nullsLast().op('uuid_ops'), table.productType.asc().nullsLast().op('text_ops'), table.isActive.asc().nullsLast().op('bool_ops')),
  uniqueIndex('subscription_plans_slug_unique').using('btree', table.slug.asc().nullsLast().op('text_ops')),
  foreignKey({
    columns: [table.billerId],
    foreignColumns: [billers.id],
    name: 'subscription_plans_biller_id_fkey',
  }).onDelete('set null'),
  check('subscription_plans_price_check', sql`price >= (0)::numeric`),
  check('subscription_plans_product_type_check', sql`product_type = ANY (ARRAY['airtime'::text, 'data'::text, 'electricity'::text, 'solar'::text, 'paytv'::text, 'betting'::text, 'education'::text, 'transport'::text, 'giftcard'::text, 'esim'::text])`),
]).enableRLS()

export const virtualAccounts = pgTable('virtual_accounts', {
  id: uuid().default(sql`uuid_generate_v4()`).primaryKey().notNull(),
  userId: text('user_id').notNull(),
  provider: text().default('palmpay').notNull(),
  virtualAccountNo: text('virtual_account_no').notNull(),
  virtualAccountName: text('virtual_account_name').notNull(),
  status: text().notNull(),
  appId: text('app_id').notNull(),
  rawResponse: jsonb('raw_response').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, table => [
  index('idx_virtual_accounts_user_id').using('btree', table.userId.asc().nullsLast().op('text_ops')),
  index('idx_virtual_accounts_va_no').using('btree', table.virtualAccountNo.asc().nullsLast().op('text_ops')),
  foreignKey({
    columns: [table.userId],
    foreignColumns: [users.userId],
    name: 'fk_virtual_accounts_user_id',
  }).onDelete('cascade'),
  unique('virtual_accounts_user_id_key').on(table.userId),
  unique('virtual_accounts_virtual_account_no_key').on(table.virtualAccountNo),
]).enableRLS()

export const transactions = pgTable('transactions', {
  id: uuid().default(sql`uuid_generate_v4()`).primaryKey().notNull(),
  walletId: uuid('wallet_id').notNull(),
  virtualAccountNo: text('virtual_account_no').notNull(),
  type: text().notNull(),
  amount: numeric({ precision: 15, scale: 2 }).notNull(),
  reference: text().notNull(),
  status: text().default('success').notNull(),
  description: text(),
  metadata: jsonb().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  userId: text('user_id').notNull(),
}, table => [
  index('idx_transactions_reference').using('btree', table.reference.asc().nullsLast().op('text_ops')),
  index('idx_transactions_user_id').using('btree', table.userId.asc().nullsLast().op('text_ops')),
  index('idx_transactions_wallet_id').using('btree', table.walletId.asc().nullsLast().op('uuid_ops')),
  foreignKey({
    columns: [table.walletId, table.userId],
    foreignColumns: [wallets.id, wallets.userId],
    name: 'fk_wallet_user_match',
  }).onDelete('cascade'),
  foreignKey({
    columns: [table.userId],
    foreignColumns: [users.userId],
    name: 'transactions_user_id_fkey',
  }).onDelete('cascade'),
  foreignKey({
    columns: [table.walletId],
    foreignColumns: [wallets.id],
    name: 'transactions_wallet_id_fkey',
  }).onDelete('cascade'),
  unique('transactions_reference_key').on(table.reference),
  check('transactions_amount_check', sql`amount > (0)::numeric`),
  check('transactions_status_check', sql`status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text])`),
  check('transactions_type_check', sql`type = ANY (ARRAY['credit'::text, 'debit'::text])`),
]).enableRLS()

export const carts = pgTable('carts', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  userId: text('user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
}, table => [
  index('idx_carts_user_id').using('btree', table.userId.asc().nullsLast().op('text_ops')),
  unique('carts_user_id_key').on(table.userId),
]).enableRLS()

export const cartItems = pgTable('cart_items', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  cartId: uuid('cart_id').notNull(),
  planId: uuid('plan_id').notNull(),
  targetIdentifier: text('target_identifier').notNull(),
  amount: numeric({ precision: 12, scale: 2 }),
  productName: text('product_name'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
}, table => [
  index('idx_cart_items_cart_id').using('btree', table.cartId.asc().nullsLast().op('uuid_ops')),
  index('idx_cart_items_plan_id').using('btree', table.planId.asc().nullsLast().op('uuid_ops')),
  foreignKey({
    columns: [table.cartId],
    foreignColumns: [carts.id],
    name: 'cart_items_cart_id_fkey',
  }).onDelete('cascade'),
  foreignKey({
    columns: [table.planId],
    foreignColumns: [subscriptionPlans.id],
    name: 'cart_items_plan_id_fkey',
  }),
  unique('cart_items_unique_item').on(table.cartId, table.planId, table.targetIdentifier),
]).enableRLS()

export const bvnVerifications = pgTable('bvn_verifications', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  userId: text('user_id').notNull(),
  bvnHash: text('bvn_hash').notNull(),
  attemptCount: integer('attempt_count').default(0).notNull(),
  nameMatchResult: text('name_match_result'),
  nameMatchPercentage: text('name_match_percentage'),
  palmpayResponse: jsonb('palmpay_response'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  failureReason: text('failure_reason'),
  status: bvnVerificationStatus().default('pending').notNull(),
  // A BVN check is running until then; set by claim_bvn_check, cleared when it ends
  claimedUntil: timestamp('claimed_until', { withTimezone: true, mode: 'string' }),
}, table => [
  index('idx_bvn_verifications_status').using('btree', table.status.asc().nullsLast().op('enum_ops')),
  index('idx_bvn_verifications_user_id').using('btree', table.userId.asc().nullsLast().op('text_ops')),
  foreignKey({
    columns: [table.userId],
    foreignColumns: [users.userId],
    name: 'bvn_verifications_user_id_fkey',
  }).onDelete('cascade'),
  unique('unique_user_bvn').on(table.userId),
]).enableRLS()

export const orders = pgTable('orders', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  userId: text('user_id').notNull(),
  planId: uuid('plan_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  targetIdentifier: text('target_identifier').notNull(),
  amount: numeric({ precision: 12, scale: 2 }).notNull(),
  status: orderStatus().default('PENDING_FULFILLMENT').notNull(),
  financialStatus: orderFinancialStatus('financial_status').default('DEBITED').notNull(),
  vendorRequest: jsonb('vendor_request'),
  vendorResponse: jsonb('vendor_response'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  vendorTxId: varchar('vendor_tx_id', { length: 100 }),
  fulfillmentToken: text('fulfillment_token'),
  // null: not worked out yet; 0: none due; otherwise the amount credited (credit_order_cashback)
  cashbackAmount: numeric('cashback_amount', { precision: 12, scale: 2 }),
}, table => [
  index('idx_orders_idempotency_key').using('btree', table.idempotencyKey.asc().nullsLast().op('text_ops')),
  index('idx_orders_user_id').using('btree', table.userId.asc().nullsLast().op('text_ops')),
  index('idx_orders_vendor_tx_id').using('btree', table.vendorTxId.asc().nullsLast().op('text_ops')),
  foreignKey({
    columns: [table.planId],
    foreignColumns: [subscriptionPlans.id],
    name: 'orders_plan_id_fkey',
  }),
  foreignKey({
    columns: [table.userId],
    foreignColumns: [users.userId],
    name: 'orders_user_id_fkey',
  }),
  unique('orders_idempotency_key_key').on(table.idempotencyKey),
]).enableRLS()

// A provider without a rule earns no cashback. A rule with plan_slug covers only that plan.
export const cashbackRules = pgTable('cashback_rules', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  billerSlug: text('biller_slug').notNull(), // billers.slug in lower case
  planSlug: text('plan_slug'),
  ratePercent: numeric('rate_percent', { precision: 5, scale: 3 }).notNull(),
  maxAmount: numeric('max_amount', { precision: 12, scale: 2 }).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, table => [
  unique('cashback_rules_biller_plan_key').on(table.billerSlug, table.planSlug).nullsNotDistinct(),
  check('cashback_rules_rate_check', sql`rate_percent > 0 AND rate_percent <= 100`),
  check('cashback_rules_max_check', sql`max_amount > 0`),
  check('cashback_rules_slug_check', sql`biller_slug = lower(biller_slug)`),
]).enableRLS()

// Confirmed naira per US dollar, newest last; prices gift cards and eSIMs (sochitel/exchange-rate.ts)
export const usdNgnRates = pgTable('usd_ngn_rates', {
  id: uuid().defaultRandom().primaryKey().notNull(),
  rate: numeric({ precision: 12, scale: 4 }).notNull(),
  sourceDate: date('source_date').notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, () => [
  check('usd_ngn_rates_rate_check', sql`rate > 0`),
]).enableRLS()

export const auditPlanSnapshot = pgTable('audit_plan_snapshot', {
  id: uuid(),
  slug: text(),
  billerId: uuid('biller_id'),
  isActive: boolean('is_active'),
  price: numeric({ precision: 12, scale: 2 }),
  productType: text('product_type'),
  metadata: jsonb(),
}).enableRLS()

export const auditBillerSnapshot = pgTable('audit_biller_snapshot', {
  id: uuid(),
  slug: varchar({ length: 80 }),
  vendorSlug: text('vendor_slug'),
  category: varchar({ length: 50 }),
  isActive: boolean('is_active'),
}).enableRLS()
