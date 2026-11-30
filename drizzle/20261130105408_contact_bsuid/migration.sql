ALTER TABLE "contact" ADD COLUMN "bsuid" text;--> statement-breakpoint
ALTER TABLE "contact" ADD COLUMN "bsuid_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbox_event" ADD COLUMN "contact_bsuid" text GENERATED ALWAYS AS (coalesce(
        payload #>> '{value,messages,0,from_user_id}',
        payload #>> '{value,messages,0,system,previous_user_id}',
        payload #>> '{value,statuses,0,recipient_user_id}',
        payload #>> '{value,message_echoes,0,to_user_id}',
        payload #>> '{value,history,0,threads,0,context,user_id}',
        payload #>> '{value,state_sync,0,contact,user_id}'
      )) STORED;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_tenant_id_bsuid_unique" ON "contact" ("tenant_id","bsuid") WHERE "bsuid" is not null;--> statement-breakpoint
CREATE INDEX "inbox_event_contact_bsuid_idx" ON "inbox_event" ("phone_number_id","contact_bsuid");--> statement-breakpoint
-- Meta sends a BSUID beside the phone since April 2026, and raw events keep it
-- for 30 days: each Contact takes the one of its latest event. A notice of a
-- changed number is left out, since it is about two numbers. Erased events of
-- deleted Contacts have neither column.
UPDATE "contact" SET "bsuid" = latest."bsuid", "bsuid_seen_at" = latest."received_at"
FROM (
  SELECT DISTINCT ON (seen."tenant_id", seen."bsuid") seen.*
  FROM (
    SELECT DISTINCT ON (c."id")
      c."id" AS "contact_id", c."tenant_id", e."contact_bsuid" AS "bsuid", e."received_at"
    FROM "contact" c
    JOIN "channel" ch ON ch."tenant_id" = c."tenant_id"
    JOIN "inbox_event" e
      ON e."phone_number_id" = ch."phone_number_id" AND e."contact_phone" = c."phone"
    WHERE e."contact_bsuid" ~ '^[A-Z]{2}\.[A-Za-z0-9]{1,128}$'
      AND (e."payload" #>> '{value,messages,0,type}') IS DISTINCT FROM 'system'
    ORDER BY c."id", e."received_at" DESC, e."id" DESC
  ) seen
  ORDER BY seen."tenant_id", seen."bsuid", seen."received_at" DESC, seen."contact_id"
) latest
WHERE "contact"."id" = latest."contact_id";
