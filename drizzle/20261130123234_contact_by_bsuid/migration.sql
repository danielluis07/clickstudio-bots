CREATE TABLE "contact_former_address" (
	"tenant_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"address" text NOT NULL,
	"until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "contact" ADD COLUMN "username" text;--> statement-breakpoint
ALTER TABLE "message_change" ADD COLUMN "contact_bsuid_hash" text;--> statement-breakpoint
ALTER TABLE "contact" ALTER COLUMN "phone" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_former_address_contact_id_address_unique" ON "contact_former_address" ("contact_id","address");--> statement-breakpoint
CREATE INDEX "contact_former_address_tenant_id_address_idx" ON "contact_former_address" ("tenant_id","address");--> statement-breakpoint
CREATE INDEX "message_change_tenant_id_contact_bsuid_hash_idx" ON "message_change" ("tenant_id","contact_bsuid_hash");--> statement-breakpoint
ALTER TABLE "contact_former_address" ADD CONSTRAINT "contact_former_address_tenant_id_organization_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "contact_former_address" ADD CONSTRAINT "contact_former_address_contact_id_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contact"("id") ON DELETE CASCADE;