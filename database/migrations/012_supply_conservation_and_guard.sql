-- 012_supply_conservation_and_guard.sql — enforce supply conservation (retired + cancelled <= issued) on carbon_credits.
BEGIN;

ALTER TABLE carbon_credits DROP CONSTRAINT IF EXISTS credits_supply_conservation_chk;
ALTER TABLE carbon_credits ADD CONSTRAINT credits_supply_conservation_chk
  CHECK (retired_tonnes >= 0 AND COALESCE(cancelled_tonnes, 0) >= 0 AND retired_tonnes + COALESCE(cancelled_tonnes, 0) <= amount_tonnes);

COMMIT;
