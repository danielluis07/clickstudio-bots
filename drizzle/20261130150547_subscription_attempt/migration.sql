CREATE TABLE "subscription_attempt" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"reference" text NOT NULL UNIQUE,
	"attempted_at" timestamp with time zone NOT NULL,
	"search_until" timestamp with time zone NOT NULL,
	"payer_email" text NOT NULL,
	"card_last_four" text,
	"mercado_pago_id" text UNIQUE,
	"outcome" text,
	"unwanted_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "disowned_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "subscription_attempt_tenant_idx" ON "subscription_attempt" ("tenant_id");--> statement-breakpoint
CREATE INDEX "subscription_attempt_open_idx" ON "subscription_attempt" ("checked_at") WHERE ("outcome" is null);--> statement-breakpoint
ALTER TABLE "subscription_attempt" ADD CONSTRAINT "subscription_attempt_tenant_id_organization_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "organization"("id") ON DELETE CASCADE;