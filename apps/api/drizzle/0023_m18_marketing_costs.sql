CREATE TABLE "marketing_costs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"raffle_id" uuid NOT NULL,
	"amount_naira" integer NOT NULL,
	"cost_naira" integer NOT NULL,
	"income_naira" integer NOT NULL,
	"sold" integer NOT NULL,
	"reason" text NOT NULL,
	"approved_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "marketing_costs" ADD CONSTRAINT "marketing_costs_raffle_id_raffles_id_fk" FOREIGN KEY ("raffle_id") REFERENCES "raffles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "marketing_costs_raffle_key" ON "marketing_costs" USING btree ("raffle_id");--> statement-breakpoint
CREATE INDEX "marketing_costs_created_idx" ON "marketing_costs" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "marketing_costs" ADD CONSTRAINT "marketing_costs_amount" CHECK ("amount_naira" > 0 AND "cost_naira" >= 0 AND "income_naira" >= 0 AND "sold" >= 0);--> statement-breakpoint
-- A money record: never edited or deleted (except by the data reset, see 0018)
CREATE TRIGGER marketing_costs_no_update_delete BEFORE UPDATE OR DELETE ON marketing_costs
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
