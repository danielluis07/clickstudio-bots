-- message_alerts replaced these switches (#354) and the deployed code no
-- longer reads or writes them, so they can go (ADR 0009).
ALTER TABLE "alert_preference" DROP COLUMN "team_message";--> statement-breakpoint
ALTER TABLE "alert_preference" DROP COLUMN "any_message";