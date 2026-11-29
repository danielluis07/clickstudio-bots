CREATE TABLE "billing_warning" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"event_at" timestamp with time zone NOT NULL,
	"user_id" text NOT NULL,
	"first_tried_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_warning_event_unique" ON "billing_warning" ("tenant_id","kind","event_at","user_id");--> statement-breakpoint
ALTER TABLE "billing_warning" ADD CONSTRAINT "billing_warning_tenant_id_organization_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "organization"("id") ON DELETE CASCADE;