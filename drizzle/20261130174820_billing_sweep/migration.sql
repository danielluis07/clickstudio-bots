CREATE TABLE "billing_sweep" (
	"id" text PRIMARY KEY DEFAULT 'sweep',
	"spent_runs" integer NOT NULL,
	"first_task" text,
	CONSTRAINT "billing_sweep_single_row" CHECK ("id" = 'sweep')
);
