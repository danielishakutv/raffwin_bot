CREATE TABLE "player_days" (
	"user_id" uuid NOT NULL,
	"day" date NOT NULL,
	"visits" integer DEFAULT 1 NOT NULL,
	"pings" integer DEFAULT 1 NOT NULL,
	"events" integer DEFAULT 0 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "player_days_user_id_day_pk" PRIMARY KEY("user_id","day")
);
--> statement-breakpoint
CREATE TABLE "player_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref_id" uuid,
	"source" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "player_days" ADD CONSTRAINT "player_days_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "player_events" ADD CONSTRAINT "player_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "player_days_day_idx" ON "player_days" USING btree ("day");--> statement-breakpoint
CREATE INDEX "player_events_at_idx" ON "player_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "player_events_kind_ref_idx" ON "player_events" USING btree ("kind","ref_id");--> statement-breakpoint
CREATE INDEX "player_events_user_idx" ON "player_events" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "player_events" ADD CONSTRAINT "player_events_kind" CHECK ("kind" IN ('open', 'screen', 'raffle_view', 'enter_open', 'whatsapp_click', 'invite_share'));--> statement-breakpoint
ALTER TABLE "player_events" ADD CONSTRAINT "player_events_source" CHECK ("source" IS NULL OR length("source") <= 40);
