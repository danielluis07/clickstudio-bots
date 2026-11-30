ALTER TABLE "bot_turn_record" ADD COLUMN "cut_off_replies" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bot_turn_record" ADD COLUMN "overlong_replies" integer DEFAULT 0 NOT NULL;