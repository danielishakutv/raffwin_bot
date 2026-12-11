ALTER TABLE "raffles" ALTER COLUMN "audience" SET DEFAULT '{"include":[],"exclude":[],"rules":[],"winRules":[]}'::jsonb;--> statement-breakpoint
ALTER TABLE "entry_rules" ADD COLUMN "purpose" text DEFAULT 'entry' NOT NULL;--> statement-breakpoint
ALTER TABLE "entry_rules" ADD CONSTRAINT "entry_rules_purpose" CHECK ("purpose" IN ('entry', 'win'));--> statement-breakpoint
-- Raffles saved before winner rules have none
UPDATE "raffles" SET "audience" = "audience" || '{"winRules": []}'::jsonb WHERE NOT ("audience" ? 'winRules');
