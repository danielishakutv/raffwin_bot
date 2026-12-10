CREATE TABLE "consolation_rewards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"raffle_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"user_id" uuid,
	"ticket" integer NOT NULL,
	"kind" text NOT NULL,
	"amount_naira" integer NOT NULL,
	"raffs" integer DEFAULT 0 NOT NULL,
	"phone" text,
	"status" text NOT NULL,
	"network" text,
	"sent_reference" text,
	"sent_note" text,
	"sent_by_admin_id" uuid,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "raffles" ADD COLUMN "mode" text DEFAULT 'classic' NOT NULL;--> statement-breakpoint
ALTER TABLE "raffles" ADD COLUMN "threshold" integer;--> statement-breakpoint
ALTER TABLE "raffles" ADD COLUMN "fallback" text DEFAULT 'refund' NOT NULL;--> statement-breakpoint
ALTER TABLE "raffles" ADD COLUMN "delivery_naira" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "raffles" ADD COLUMN "plan" jsonb;--> statement-breakpoint
ALTER TABLE "raffles" ADD COLUMN "outcome" jsonb;--> statement-breakpoint
ALTER TABLE "consolation_rewards" ADD CONSTRAINT "consolation_rewards_raffle_id_raffles_id_fk" FOREIGN KEY ("raffle_id") REFERENCES "raffles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "consolation_rewards" ADD CONSTRAINT "consolation_rewards_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "consolation_rewards_place_key" ON "consolation_rewards" USING btree ("raffle_id","position");--> statement-breakpoint
CREATE INDEX "consolation_rewards_status_idx" ON "consolation_rewards" USING btree ("status","created_at");--> statement-breakpoint
ALTER TABLE raffles ADD CONSTRAINT raffles_mode CHECK (mode IN ('classic', 'sell_out', 'dated'));
--> statement-breakpoint
ALTER TABLE raffles ADD CONSTRAINT raffles_fallback CHECK (fallback IN ('refund', 'airtime', 'data', 'raffs'));
--> statement-breakpoint
ALTER TABLE raffles ADD CONSTRAINT raffles_threshold CHECK (threshold IS NULL OR threshold >= 1);
--> statement-breakpoint
ALTER TABLE raffles ADD CONSTRAINT raffles_delivery CHECK (delivery_naira >= 0);
--> statement-breakpoint
-- At most 3 consolation winners per raffle (owner, 10 Dec)
ALTER TABLE consolation_rewards ADD CONSTRAINT consolation_rewards_position CHECK (position BETWEEN 1 AND 3);
--> statement-breakpoint
ALTER TABLE consolation_rewards ADD CONSTRAINT consolation_rewards_kind CHECK (kind IN ('airtime', 'data', 'raffs'));
--> statement-breakpoint
ALTER TABLE consolation_rewards ADD CONSTRAINT consolation_rewards_status CHECK (status IN ('pending', 'sent', 'credited') AND (status = 'credited') = (kind = 'raffs'));
--> statement-breakpoint
ALTER TABLE consolation_rewards ADD CONSTRAINT consolation_rewards_amount CHECK (amount_naira > 0 AND raffs >= 0 AND ticket >= 1);
--> statement-breakpoint
ALTER TABLE consolation_rewards ADD CONSTRAINT consolation_rewards_sent CHECK (status <> 'sent' OR (sent_at IS NOT NULL AND sent_by_admin_id IS NOT NULL));
--> statement-breakpoint
-- A reward is a money record: never deleted (except by the data reset, see 0018)
CREATE TRIGGER consolation_rewards_no_delete BEFORE DELETE ON consolation_rewards
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
