CREATE TABLE "entry_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"match" text DEFAULT 'all' NOT NULL,
	"conditions" jsonb NOT NULL,
	"created_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "raffles" ALTER COLUMN "audience" SET DEFAULT '{"include":[],"exclude":[],"rules":[]}'::jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "entry_rules_name_key" ON "entry_rules" USING btree (lower("name"));--> statement-breakpoint
ALTER TABLE "entry_rules" ADD CONSTRAINT "entry_rules_match" CHECK ("match" IN ('all', 'any'));--> statement-breakpoint
ALTER TABLE "entry_rules" ADD CONSTRAINT "entry_rules_conditions" CHECK (jsonb_typeof("conditions") = 'array' AND jsonb_array_length("conditions") BETWEEN 1 AND 10);--> statement-breakpoint
-- Raffles saved before entry rules have none
UPDATE "raffles" SET "audience" = "audience" || '{"rules": []}'::jsonb WHERE NOT ("audience" ? 'rules');
