CREATE TABLE "admin_master_secret" (
	"id" text PRIMARY KEY DEFAULT 'master' NOT NULL,
	"password_hash" text NOT NULL,
	"changed_by_admin_id" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_password_resets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"admin_id" uuid NOT NULL,
	"telegram_id" bigint NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admin_master_secret" ADD CONSTRAINT "admin_master_secret_changed_by_admin_id_admin_users_id_fk" FOREIGN KEY ("changed_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_password_resets" ADD CONSTRAINT "admin_password_resets_admin_id_admin_users_id_fk" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_password_resets_token_key" ON "admin_password_resets" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "admin_password_resets_admin_idx" ON "admin_password_resets" USING btree ("admin_id","created_at");--> statement-breakpoint
ALTER TABLE "admin_master_secret" ADD CONSTRAINT "admin_master_secret_one_row" CHECK ("id" = 'master');--> statement-breakpoint
ALTER TABLE "admin_master_secret" ADD CONSTRAINT "admin_master_secret_argon2id" CHECK ("password_hash" LIKE '$argon2id$%');
