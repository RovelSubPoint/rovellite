CREATE TABLE "cashback_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"biller_slug" text NOT NULL,
	"plan_slug" text,
	"rate_percent" numeric(5, 3) NOT NULL,
	"max_amount" numeric(12, 2) NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cashback_rules_biller_plan_key" UNIQUE NULLS NOT DISTINCT("biller_slug","plan_slug"),
	CONSTRAINT "cashback_rules_rate_check" CHECK (rate_percent > 0 AND rate_percent <= 100),
	CONSTRAINT "cashback_rules_max_check" CHECK (max_amount > 0),
	CONSTRAINT "cashback_rules_slug_check" CHECK (biller_slug = lower(biller_slug))
);
--> statement-breakpoint
ALTER TABLE "cashback_rules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cashback_amount" numeric(12, 2);