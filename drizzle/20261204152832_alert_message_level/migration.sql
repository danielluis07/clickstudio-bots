-- One choice of which Contact messages raise an Alert replaces the Team message
-- and Any message switches (#354). Any message already covered team
-- Conversations, so it maps to "all" whatever Team message held, and no
-- Member's Alerts change. The old columns stay until no deployed code uses them
-- (ADR 0009). The new code neither reads nor writes them, so a message switch
-- changed under the old code after this backfill, or a choice made under the
-- new code before a rollback, is not carried across: an accepted loss for a
-- preference the Member can set again.
ALTER TABLE "alert_preference" ADD COLUMN "message_alerts" text DEFAULT 'team' NOT NULL;--> statement-breakpoint
UPDATE "alert_preference" SET "message_alerts" = CASE
  WHEN "any_message" THEN 'all'
  WHEN "team_message" THEN 'team'
  ELSE 'none'
END;
