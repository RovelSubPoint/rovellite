-- Generated as rename + DROP/ADD of every constraint; hand-tidied to in-place renames.
-- FKs and the phone CHECK follow the table/column by OID, so they need no statement.
-- The primary key name isn't tracked by Drizzle, hence the manual RENAME of profiles_pkey.
ALTER TABLE "profiles" RENAME TO "users";--> statement-breakpoint
ALTER TABLE "users" RENAME COLUMN "phone" TO "phone_number";--> statement-breakpoint
ALTER TABLE "users" RENAME CONSTRAINT "profiles_pkey" TO "users_pkey";--> statement-breakpoint
ALTER TABLE "users" RENAME CONSTRAINT "profiles_email_key" TO "users_email_key";--> statement-breakpoint
ALTER TABLE "users" RENAME CONSTRAINT "profiles_invite_code_key" TO "users_invite_code_key";--> statement-breakpoint
ALTER INDEX "idx_profiles_user_id" RENAME TO "idx_users_user_id";
