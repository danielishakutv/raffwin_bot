-- Photo sets (11 Dec): every photo of the prize, cover first. image_url and
-- image_style keep copying the first one, for lists and older code.
ALTER TABLE "raffles" ADD COLUMN "images" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "raffles" SET "images" = jsonb_build_array(jsonb_build_object('url', "image_url", 'style', "image_style")) WHERE "image_url" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "raffles" ADD CONSTRAINT "raffles_images" CHECK (jsonb_typeof("images") = 'array' AND jsonb_array_length("images") <= 6);
