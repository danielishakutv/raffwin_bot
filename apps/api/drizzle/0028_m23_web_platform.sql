CREATE TABLE "account_claim_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"source" text NOT NULL,
	"notification_id" uuid,
	"created_by_admin_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedupe_key" text,
	"deliveries_queued_at" timestamp with time zone,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by_admin_id" uuid,
	"ack_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_recovery_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"admin_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"used_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_roles" (
	"key" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"permissions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_system" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by_admin_id" uuid,
	"updated_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purpose" text NOT NULL,
	"channel" text NOT NULL,
	"destination" text NOT NULL,
	"user_id" uuid,
	"admin_id" uuid,
	"code_hash" text,
	"payload" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"send_count" integer DEFAULT 1 NOT NULL,
	"last_sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"destination_known" boolean DEFAULT false NOT NULL,
	"ip_hash" text,
	"user_agent" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "book_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"opening_balance_kobo" bigint DEFAULT 0 NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by_admin_id" uuid,
	"updated_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "book_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"amount_kobo" bigint NOT NULL,
	"category" text NOT NULL,
	"occurred_on" date NOT NULL,
	"counterparty" text,
	"note" text NOT NULL,
	"reference" text,
	"raffle_id" uuid,
	"transfer_group_id" uuid,
	"idempotency_key" uuid NOT NULL,
	"created_by_admin_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by_admin_id" uuid,
	"void_reason" text
);
--> statement-breakpoint
CREATE TABLE "integrations" (
	"key" text PRIMARY KEY NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets_enc" text,
	"secret_hints" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_test_at" timestamp with time zone,
	"last_test_ok" boolean,
	"last_test_message" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_failure_at" timestamp with time zone,
	"last_failure_message" text,
	"last_success_at" timestamp with time zone,
	"updated_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbound_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"purpose" text NOT NULL,
	"destination" text NOT NULL,
	"to_name" text,
	"subject" text,
	"body" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"not_before" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"provider_message_id" text,
	"units" integer,
	"error_kind" text,
	"error" text,
	"user_id" uuid,
	"admin_id" uuid,
	"alert_id" uuid,
	"ref_type" text,
	"ref_id" text,
	"dedupe_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text DEFAULT 'paystack' NOT NULL,
	"event" text NOT NULL,
	"reference" text NOT NULL,
	"order_id" uuid,
	"payload_hash" text NOT NULL,
	"payload" jsonb NOT NULL,
	"ip_hash" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"method" text NOT NULL,
	"naira_kobo" integer NOT NULL,
	"rate_id" uuid NOT NULL,
	"naira_per_raff_kobo" integer NOT NULL,
	"base_raffs" integer NOT NULL,
	"bonus_raffs" integer NOT NULL,
	"bonus_percent" integer DEFAULT 0 NOT NULL,
	"package_label" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"paystack_email" text NOT NULL,
	"authorization_url" text,
	"access_code" text,
	"initialized_at" timestamp with time zone,
	"init_error" text,
	"credit_until" timestamp with time zone NOT NULL,
	"last_checked_at" timestamp with time zone,
	"check_count" integer DEFAULT 0 NOT NULL,
	"last_verify_status" text,
	"paystack_id" bigint,
	"paystack_channel" text,
	"paystack_domain" text,
	"paid_kobo" integer,
	"paid_currency" text,
	"fees_kobo" integer,
	"paid_at" timestamp with time zone,
	"purchase_id" uuid,
	"credited_raffs" integer,
	"credited_at" timestamp with time zone,
	"settled_via" text,
	"flag_reason" text,
	"flag_detail" text,
	"flagged_at" timestamp with time zone,
	"resolution" text,
	"resolve_reason" text,
	"resolved_by_admin_id" uuid,
	"resolved_at" timestamp with time zone,
	"refunded_at" timestamp with time zone,
	"disputed_at" timestamp with time zone,
	"ip_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "notifications_dedupe_key";--> statement-breakpoint
ALTER TABLE "admin_password_resets" ALTER COLUMN "telegram_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_web_logins" ALTER COLUMN "code_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "telegram_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "purchases" ALTER COLUMN "telegram_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "telegram_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_password_resets" ADD COLUMN "method" text DEFAULT 'telegram' NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_password_resets" ADD COLUMN "ip_hash" text;--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD COLUMN "second_step" text;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "email_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "totp_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "totp_pending_secret_enc" text;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "totp_pending_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "totp_prompt_dismissals" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "enrol_allowed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_web_logins" ADD COLUMN "method" text DEFAULT 'telegram' NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_web_logins" ADD COLUMN "enrol_secret_enc" text;--> statement-breakpoint
ALTER TABLE "admin_web_logins" ADD COLUMN "sent_to" text;--> statement-breakpoint
ALTER TABLE "broadcasts" ADD COLUMN "channels" jsonb DEFAULT '["telegram"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "broadcasts" ADD COLUMN "sms_text" text;--> statement-breakpoint
ALTER TABLE "broadcasts" ADD COLUMN "email_subject" text;--> statement-breakpoint
ALTER TABLE "broadcasts" ADD COLUMN "claim_link" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "channel" text DEFAULT 'telegram' NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "destination" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "link" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "provider_message_id" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "units" integer;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "origin" text DEFAULT 'sales_site' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "device_label" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_unverified" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "password_hash" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "password_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "signup_channel" text DEFAULT 'telegram' NOT NULL;--> statement-breakpoint
ALTER TABLE "account_claim_tokens" ADD CONSTRAINT "account_claim_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_claim_tokens" ADD CONSTRAINT "account_claim_tokens_created_by_admin_id_admin_users_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_alerts" ADD CONSTRAINT "admin_alerts_acknowledged_by_admin_id_admin_users_id_fk" FOREIGN KEY ("acknowledged_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_recovery_codes" ADD CONSTRAINT "admin_recovery_codes_admin_id_admin_users_id_fk" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_roles" ADD CONSTRAINT "admin_roles_created_by_admin_id_admin_users_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_roles" ADD CONSTRAINT "admin_roles_updated_by_admin_id_admin_users_id_fk" FOREIGN KEY ("updated_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_admin_id_admin_users_id_fk" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "book_accounts" ADD CONSTRAINT "book_accounts_created_by_admin_id_admin_users_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "book_accounts" ADD CONSTRAINT "book_accounts_updated_by_admin_id_admin_users_id_fk" FOREIGN KEY ("updated_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "book_entries" ADD CONSTRAINT "book_entries_account_id_book_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "book_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "book_entries" ADD CONSTRAINT "book_entries_created_by_admin_id_admin_users_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "book_entries" ADD CONSTRAINT "book_entries_voided_by_admin_id_admin_users_id_fk" FOREIGN KEY ("voided_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_updated_by_admin_id_admin_users_id_fk" FOREIGN KEY ("updated_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_order_id_payment_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "payment_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_rate_id_rate_quotes_id_fk" FOREIGN KEY ("rate_id") REFERENCES "rate_quotes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_purchase_id_purchases_id_fk" FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_resolved_by_admin_id_admin_users_id_fk" FOREIGN KEY ("resolved_by_admin_id") REFERENCES "admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "account_claim_tokens_token_key" ON "account_claim_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "account_claim_tokens_user_idx" ON "account_claim_tokens" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "account_claim_tokens_notification_idx" ON "account_claim_tokens" USING btree ("notification_id") WHERE "account_claim_tokens"."notification_id" is not null;--> statement-breakpoint
CREATE INDEX "admin_alerts_open_idx" ON "admin_alerts" USING btree ("created_at") WHERE "admin_alerts"."acknowledged_at" is null;--> statement-breakpoint
CREATE INDEX "admin_alerts_created_idx" ON "admin_alerts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "admin_alerts_unqueued_idx" ON "admin_alerts" USING btree ("created_at") WHERE "admin_alerts"."deliveries_queued_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_alerts_dedupe_key" ON "admin_alerts" USING btree ("dedupe_key") WHERE "admin_alerts"."dedupe_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_recovery_codes_code_key" ON "admin_recovery_codes" USING btree ("admin_id","code_hash");--> statement-breakpoint
CREATE INDEX "admin_recovery_codes_admin_idx" ON "admin_recovery_codes" USING btree ("admin_id");--> statement-breakpoint
CREATE UNIQUE INDEX "admin_roles_name_key" ON "admin_roles" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "auth_challenges_destination_idx" ON "auth_challenges" USING btree ("destination","created_at");--> statement-breakpoint
CREATE INDEX "auth_challenges_ip_idx" ON "auth_challenges" USING btree ("ip_hash","created_at");--> statement-breakpoint
CREATE INDEX "auth_challenges_user_idx" ON "auth_challenges" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "auth_challenges_channel_idx" ON "auth_challenges" USING btree ("channel","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "book_accounts_name_key" ON "book_accounts" USING btree (lower("name")) WHERE "book_accounts"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "book_entries_idempotency_key" ON "book_entries" USING btree ("created_by_admin_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "book_entries_account_idx" ON "book_entries" USING btree ("account_id","occurred_on","created_at");--> statement-breakpoint
CREATE INDEX "book_entries_occurred_idx" ON "book_entries" USING btree ("occurred_on","created_at");--> statement-breakpoint
CREATE INDEX "book_entries_transfer_idx" ON "book_entries" USING btree ("transfer_group_id") WHERE "book_entries"."transfer_group_id" is not null;--> statement-breakpoint
CREATE INDEX "outbound_messages_due_idx" ON "outbound_messages" USING btree ("status","not_before");--> statement-breakpoint
CREATE INDEX "outbound_messages_created_idx" ON "outbound_messages" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "outbound_messages_purpose_idx" ON "outbound_messages" USING btree ("purpose","created_at");--> statement-breakpoint
CREATE INDEX "outbound_messages_user_idx" ON "outbound_messages" USING btree ("user_id") WHERE "outbound_messages"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "outbound_messages_alert_idx" ON "outbound_messages" USING btree ("alert_id") WHERE "outbound_messages"."alert_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_messages_dedupe_key" ON "outbound_messages" USING btree ("channel","dedupe_key") WHERE "outbound_messages"."dedupe_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_events_payload_hash_key" ON "payment_events" USING btree ("payload_hash");--> statement-breakpoint
CREATE INDEX "payment_events_reference_idx" ON "payment_events" USING btree ("reference","received_at");--> statement-breakpoint
CREATE INDEX "payment_events_order_idx" ON "payment_events" USING btree ("order_id") WHERE "payment_events"."order_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_reference_key" ON "payment_orders" USING btree ("reference");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_idempotency_key" ON "payment_orders" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "payment_orders_user_idx" ON "payment_orders" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_orders_status_idx" ON "payment_orders" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "payment_orders_reconcile_idx" ON "payment_orders" USING btree ("last_checked_at") WHERE "payment_orders"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_purchase_key" ON "payment_orders" USING btree ("purchase_id") WHERE "payment_orders"."purchase_id" is not null;--> statement-breakpoint
CREATE INDEX "notifications_channel_due_idx" ON "notifications" USING btree ("channel","status","not_before");--> statement-breakpoint
CREATE INDEX "notifications_inbox_idx" ON "notifications" USING btree ("user_id","created_at","id") WHERE "notifications"."channel" = 'inapp';--> statement-breakpoint
CREATE INDEX "notifications_unread_idx" ON "notifications" USING btree ("user_id") WHERE "notifications"."channel" = 'inapp' and "notifications"."read_at" is null;--> statement-breakpoint
CREATE INDEX "security_events_kind_idx" ON "security_events" USING btree ("kind","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_dedupe_key" ON "notifications" USING btree ("user_id","channel","dedupe_key") WHERE "notifications"."dedupe_key" is not null;--> statement-breakpoint
-- Hand-written below: the data move, the rules the schema file cannot express
-- (CHECKs, triggers) and the seed rows. Forward-only and additive: nothing is
-- dropped but the one index this migration replaces.

-- Emails typed into the old profile form were never verified, and from now on
-- users.email only ever holds a verified address (it is a sign-in name). The
-- old values are kept beside it, then the column is emptied, and only then does
-- the unique index go on: two legacy accounts that typed the same address
-- cannot block this migration, or a later sign-up with that address.
UPDATE "users" SET "email_unverified" = "email", "email" = NULL WHERE "email" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_key" ON "users" USING btree (lower("email")) WHERE "users"."email" is not null;
--> statement-breakpoint

-- Accounts -----------------------------------------------------------------
ALTER TABLE "users" ADD CONSTRAINT "users_signup_channel" CHECK ("signup_channel" IN ('telegram', 'phone', 'email'));
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_verified" CHECK ("email" IS NULL OR ("email_verified_at" IS NOT NULL AND "email" = lower("email")));
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_password" CHECK (("password_hash" IS NULL) = ("password_set_at" IS NULL) AND ("password_hash" IS NULL OR "password_hash" LIKE '$argon2id$%'));
--> statement-breakpoint
ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_purpose" CHECK ("purpose" IN ('signup', 'claim', 'claim_contact', 'reset', 'contact', 'admin_email'));
--> statement-breakpoint
ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_channel" CHECK ("channel" IN ('sms', 'email'));
--> statement-breakpoint
ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_counts" CHECK ("attempts" BETWEEN 0 AND 5 AND "send_count" BETWEEN 0 AND 3);
--> statement-breakpoint
-- Whose challenge it is: an admin's own-email change names the admin and no player; a contact change or a claim names the player
ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_owner" CHECK ((("purpose" = 'admin_email') = ("admin_id" IS NOT NULL)) AND ("admin_id" IS NULL OR "user_id" IS NULL) AND ("purpose" NOT IN ('contact', 'claim', 'claim_contact') OR "user_id" IS NOT NULL));
--> statement-breakpoint
CREATE TRIGGER auth_challenges_no_delete BEFORE DELETE ON auth_challenges
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
ALTER TABLE "account_claim_tokens" ADD CONSTRAINT "account_claim_tokens_source" CHECK ("source" IN ('bot', 'broadcast', 'admin'));
--> statement-breakpoint
CREATE TRIGGER account_claim_tokens_no_delete BEFORE DELETE ON account_claim_tokens
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint

-- Messaging ------------------------------------------------------------------
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_channel" CHECK ("channel" IN ('telegram', 'inapp', 'sms', 'email'));
--> statement-breakpoint
-- A row can only be sent where it is addressed: a chat id for the bot, a phone or an address for SMS and email
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_addressed" CHECK (("channel" <> 'telegram' OR "telegram_id" IS NOT NULL) AND ("channel" NOT IN ('sms', 'email') OR "destination" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "broadcasts" ADD CONSTRAINT "broadcasts_channels" CHECK (jsonb_typeof("channels") = 'array' AND jsonb_array_length("channels") BETWEEN 1 AND 4);
--> statement-breakpoint
-- A one-time account link is only ever put in a Telegram message (spec 8.3.1)
ALTER TABLE "broadcasts" ADD CONSTRAINT "broadcasts_claim_link" CHECK (NOT "claim_link" OR "channels" = '["telegram"]'::jsonb);
--> statement-breakpoint
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_channel" CHECK ("channel" IN ('sms', 'email', 'telegram'));
--> statement-breakpoint
ALTER TABLE "outbound_messages" ADD CONSTRAINT "outbound_messages_status" CHECK ("status" IN ('pending', 'sending', 'sent', 'failed', 'skipped') AND "attempts" >= 0);
--> statement-breakpoint
CREATE TRIGGER outbound_messages_no_delete BEFORE DELETE ON outbound_messages
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_key" CHECK ("key" IN ('paystack', 'termii', 'zeptomail'));
--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_shapes" CHECK (jsonb_typeof("config") = 'object' AND jsonb_typeof("secret_hints") = 'object' AND "consecutive_failures" >= 0);
--> statement-breakpoint
CREATE TRIGGER integrations_no_delete BEFORE DELETE ON integrations
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
ALTER TABLE "admin_alerts" ADD CONSTRAINT "admin_alerts_severity" CHECK ("severity" IN ('low', 'medium', 'high', 'critical'));
--> statement-breakpoint
ALTER TABLE "admin_alerts" ADD CONSTRAINT "admin_alerts_acknowledged" CHECK (("acknowledged_at" IS NULL) = ("acknowledged_by_admin_id" IS NULL));
--> statement-breakpoint
CREATE TRIGGER admin_alerts_no_delete BEFORE DELETE ON admin_alerts
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint

-- Payments -------------------------------------------------------------------
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_origin" CHECK ("origin" IN ('sales_site', 'in_app'));
--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_reference" CHECK ("reference" ~ '^rw_[0-9a-f]{32}$');
--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_method" CHECK ("method" IN ('transfer', 'card', 'other'));
--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_status" CHECK ("status" IN ('pending', 'paid', 'flagged', 'resolved_credited', 'resolved_refunded', 'failed', 'abandoned'));
--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_amounts" CHECK ("naira_kobo" > 0 AND "naira_kobo" % 100 = 0 AND "naira_per_raff_kobo" > 0 AND "base_raffs" > 0 AND "bonus_raffs" >= 0 AND "bonus_percent" BETWEEN 0 AND 15 AND "check_count" >= 0);
--> statement-breakpoint
-- Raffs exist for an order exactly when it is paid or an admin credited it: one purchases row, a time and an amount
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_credited" CHECK (("status" IN ('paid', 'resolved_credited')) = ("purchase_id" IS NOT NULL) AND ("purchase_id" IS NULL OR ("credited_at" IS NOT NULL AND "credited_raffs" > 0)));
--> statement-breakpoint
-- Flagged (now or before an admin resolved it) always says why
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_flagged" CHECK ("status" NOT IN ('flagged', 'resolved_credited', 'resolved_refunded') OR ("flag_reason" IS NOT NULL AND "flagged_at" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_resolved" CHECK (("status" IN ('resolved_credited', 'resolved_refunded')) = ("resolved_at" IS NOT NULL) AND ("resolved_at" IS NULL OR ("resolved_by_admin_id" IS NOT NULL AND "resolve_reason" IS NOT NULL AND "resolution" IS NOT NULL)) AND ("status" <> 'resolved_credited' OR "resolution" = 'credit') AND ("status" <> 'resolved_refunded' OR "resolution" = 'refunded'));
--> statement-breakpoint
CREATE TRIGGER payment_orders_no_delete BEFORE DELETE ON payment_orders
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER payment_events_append_only BEFORE UPDATE OR DELETE ON payment_events
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint

-- Admin ----------------------------------------------------------------------
ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_totp" CHECK (("totp_confirmed_at" IS NULL OR "totp_secret_enc" IS NOT NULL) AND "totp_prompt_dismissals" >= 0);
--> statement-breakpoint
ALTER TABLE "admin_password_resets" ADD CONSTRAINT "admin_password_resets_method" CHECK ("method" IN ('telegram', 'email') AND ("method" <> 'telegram' OR "telegram_id" IS NOT NULL));
--> statement-breakpoint
-- A code sent by email or Telegram has its hash; an authenticator step has none; an enrolment carries the secret offered
ALTER TABLE "admin_web_logins" ADD CONSTRAINT "admin_web_logins_method" CHECK ("method" IN ('totp', 'email', 'telegram', 'enrol') AND (("method" IN ('email', 'telegram')) = ("code_hash" IS NOT NULL)) AND ("method" <> 'enrol' OR "enrol_secret_enc" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "admin_roles" ADD CONSTRAINT "admin_roles_shape" CHECK ("key" ~ '^[a-z0-9_]{2,40}$' AND length(btrim("name")) > 0 AND jsonb_typeof("permissions") = 'array');
--> statement-breakpoint
CREATE TRIGGER admin_roles_no_delete BEFORE DELETE ON admin_roles
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER admin_recovery_codes_no_delete BEFORE DELETE ON admin_recovery_codes
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint

-- The Books ------------------------------------------------------------------
ALTER TABLE "book_accounts" ADD CONSTRAINT "book_accounts_kind" CHECK ("kind" IN ('bank', 'cash', 'wallet', 'processor', 'other'));
--> statement-breakpoint
ALTER TABLE "book_accounts" ADD CONSTRAINT "book_accounts_money" CHECK ("currency" = 'NGN' AND "opening_balance_kobo" BETWEEN -100000000000000 AND 100000000000000 AND length(btrim("name")) > 0);
--> statement-breakpoint
CREATE TRIGGER book_accounts_no_delete BEFORE DELETE ON book_accounts
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
ALTER TABLE "book_entries" ADD CONSTRAINT "book_entries_direction" CHECK ("direction" IN ('in', 'out'));
--> statement-breakpoint
ALTER TABLE "book_entries" ADD CONSTRAINT "book_entries_amount" CHECK ("amount_kobo" > 0 AND "amount_kobo" <= 100000000000000);
--> statement-breakpoint
-- Voided means all three: when, by whom and why
ALTER TABLE "book_entries" ADD CONSTRAINT "book_entries_void_complete" CHECK (("voided_at" IS NULL AND "voided_by_admin_id" IS NULL AND "void_reason" IS NULL) OR ("voided_at" IS NOT NULL AND "voided_by_admin_id" IS NOT NULL AND "void_reason" IS NOT NULL));
--> statement-breakpoint
-- A transfer leg is exactly an entry of category 'transfer' that names its pair
ALTER TABLE "book_entries" ADD CONSTRAINT "book_entries_transfer" CHECK (("category" = 'transfer') = ("transfer_group_id" IS NOT NULL));
--> statement-breakpoint
-- Entries are never edited or deleted. The one change allowed is voiding: the
-- three void columns, together, from null to a value, with every other column
-- untouched. The data-reset escape is here only so this trigger behaves like
-- the others; no reset clears the Books.
CREATE OR REPLACE FUNCTION book_entries_void_only() RETURNS trigger AS $$
BEGIN
  IF current_setting('raffwin.data_reset', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.voided_at IS NULL AND OLD.voided_by_admin_id IS NULL AND OLD.void_reason IS NULL
     AND NEW.voided_at IS NOT NULL AND NEW.voided_by_admin_id IS NOT NULL AND NEW.void_reason IS NOT NULL
     AND (to_jsonb(NEW) - 'voided_at' - 'voided_by_admin_id' - 'void_reason') = (to_jsonb(OLD) - 'voided_at' - 'voided_by_admin_id' - 'void_reason') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'book_entries can only be voided: % refused', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER book_entries_void_only BEFORE UPDATE OR DELETE ON book_entries
  FOR EACH ROW EXECUTE FUNCTION book_entries_void_only();
--> statement-breakpoint

-- Seed rows ------------------------------------------------------------------
-- One row per provider, switched off and empty: defaults for the non-secret
-- settings live in code (@raffwin/shared/messaging), keys are typed in by a super admin.
INSERT INTO "integrations" ("key") VALUES ('paystack'), ('termii'), ('zeptomail') ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
-- The five roles as admin/permissions.ts had them on 17 Dec 2026, plus the new
-- permissions: finance also gets payments.read, books.read, books.write and
-- alerts.receive; super_admin holds everything (code treats it so whatever this row says).
INSERT INTO "admin_roles" ("key", "name", "description", "permissions", "is_system") VALUES
  ('super_admin', 'Super admin', 'Everything, including admins, roles, integrations and resets. Cannot be edited.', '["overview.read","raffles.read","raffles.write","raffles.cancel.request","users.read","users.suspend","users.adjust.request","users.referrer.assign","settings.read","settings.limits.write","settings.rate.request","approvals.read","approvals.decide","security.read","audit.read","admins.manage","finance.read","finance.write","features.read","features.manage","messages.read","messages.send","engagement.write","vouchers.read","vouchers.write","users.delete","system.reset","users.tag","tags.manage","raffles.promo","analytics.read","roles.manage","integrations.manage","payments.read","payments.manage","books.read","books.write","alerts.receive","users.claim_link"]'::jsonb, true),
  ('raffle_manager', 'Raffle manager', 'Creates and runs raffles, tags players, reads analytics.', '["overview.read","raffles.read","users.read","settings.read","approvals.read","security.read","audit.read","features.read","messages.read","vouchers.read","raffles.write","raffles.cancel.request","users.tag","analytics.read"]'::jsonb, false),
  ('finance', 'Finance', 'Money: rate and sales requests, credits, approvals, the finance report, vouchers, payments and the Books.', '["overview.read","raffles.read","users.read","settings.read","approvals.read","security.read","audit.read","features.read","messages.read","vouchers.read","settings.rate.request","users.adjust.request","approvals.decide","finance.read","finance.write","vouchers.write","analytics.read","payments.read","books.read","books.write","alerts.receive"]'::jsonb, false),
  ('support', 'Support', 'Looks players up, suspends and reinstates them, tags them.', '["overview.read","raffles.read","users.read","settings.read","approvals.read","security.read","audit.read","features.read","messages.read","vouchers.read","users.suspend","users.tag"]'::jsonb, false),
  ('viewer', 'Viewer', 'Reads everything an admin may read; changes nothing.', '["overview.read","raffles.read","users.read","settings.read","approvals.read","security.read","audit.read","features.read","messages.read","vouchers.read"]'::jsonb, false)
ON CONFLICT ("key") DO NOTHING;
