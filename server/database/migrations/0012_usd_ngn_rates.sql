CREATE TABLE "usd_ngn_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rate" numeric(12, 4) NOT NULL,
	"source_date" date NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usd_ngn_rates_rate_check" CHECK (rate > 0)
);
--> statement-breakpoint
ALTER TABLE "usd_ngn_rates" ENABLE ROW LEVEL SECURITY;