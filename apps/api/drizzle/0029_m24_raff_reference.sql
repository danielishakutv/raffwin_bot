-- Top-up references are RAFF- and 32 upper-case hex from now on, so Raffle Win's
-- payments stand out on the Paystack account shared with another business.
-- Orders made before this keep rw_ and 32 lower-case hex: still ours, never made
-- again. The CHECK takes exactly these two forms and nothing else.
--
-- One ALTER TABLE statement: the old rule is dropped and the new one added
-- together (and the migrator runs every migration inside one transaction), so
-- there is no moment without a rule. The new CHECK is validated against every
-- row already there, which all match the legacy form.
--
-- payment_events.reference has no format rule (only events whose reference
-- passes isTopupReference are ever stored), and no trigger or index looks at the
-- format: nothing else changes.
ALTER TABLE "payment_orders"
  DROP CONSTRAINT "payment_orders_reference",
  ADD CONSTRAINT "payment_orders_reference" CHECK ("reference" ~ '^RAFF-[0-9A-F]{32}$' OR "reference" ~ '^rw_[0-9a-f]{32}$');
