CREATE TABLE "player_tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"color" text DEFAULT 'slate' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"public" boolean DEFAULT false NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"blocks_entries" boolean DEFAULT false NOT NULL,
	"system" text,
	"created_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "user_tags" (
	"user_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	"added_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "raffles" ADD COLUMN "audience" jsonb DEFAULT '{"include":[],"exclude":[]}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "user_tags" ADD CONSTRAINT "user_tags_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_tags" ADD CONSTRAINT "user_tags_tag_id_player_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "player_tags"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "player_tags_name_key" ON "player_tags" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "player_tags_system_key" ON "player_tags" USING btree ("system");--> statement-breakpoint
CREATE UNIQUE INDEX "user_tags_pkey_idx" ON "user_tags" USING btree ("user_id","tag_id");--> statement-breakpoint
CREATE INDEX "user_tags_tag_idx" ON "user_tags" USING btree ("tag_id");--> statement-breakpoint
ALTER TABLE "player_tags" ADD CONSTRAINT "player_tags_system" CHECK ("system" IS NULL OR "system" IN ('default', 'blocked'));--> statement-breakpoint
ALTER TABLE "player_tags" ADD CONSTRAINT "player_tags_color" CHECK ("color" IN ('slate', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'));--> statement-breakpoint
ALTER TABLE "raffles" ADD CONSTRAINT "raffles_audience" CHECK (jsonb_typeof("audience"->'include') = 'array' AND jsonb_typeof("audience"->'exclude') = 'array');--> statement-breakpoint
-- The two built-in tags: everyone gets "Player"; "No raffles" keeps a player out of every raffle
INSERT INTO "player_tags" ("name", "color", "description", "is_default", "system") VALUES ('Player', 'slate', 'Every player gets this tag when they sign up.', true, 'default');--> statement-breakpoint
INSERT INTO "player_tags" ("name", "color", "description", "blocks_entries", "system") VALUES ('No raffles', 'red', 'Players with this tag cannot enter any raffle. Tickets they already hold stay valid.', true, 'blocked');--> statement-breakpoint
INSERT INTO "user_tags" ("user_id", "tag_id") SELECT u."id", t."id" FROM "users" u CROSS JOIN "player_tags" t WHERE t."system" = 'default';
