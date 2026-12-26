-- 014_determination_deductions.sql — deductions stated by determinations, and transfers or retirements that a holder signs.
-- 1. Baseline and leakage determinations carry the amount that an assessment must deduct.
-- Before this they were text only, so an accepted leakage or baseline finding changed no quantity. Additive: existing rows stay as they
-- are, and an accepted determination without an amount now blocks issuance until a new version states it.
BEGIN;
ALTER TABLE project_determinations ADD COLUMN IF NOT EXISTS baseline_tco2e_ha_yr NUMERIC(10,4) CHECK (baseline_tco2e_ha_yr IS NULL OR baseline_tco2e_ha_yr >= 0);
ALTER TABLE project_determinations ADD COLUMN IF NOT EXISTS leakage_percent NUMERIC(5,2) CHECK (leakage_percent IS NULL OR (leakage_percent >= 0 AND leakage_percent <= 100));

-- 2. A movement the holder was asked to sign in their own wallet. Stored before the wallet is asked, so a signed transaction is found on-chain by its
--    reference and recorded even if the browser never reports it, and asking again returns the same reference, which the contract executes only once.
CREATE TABLE IF NOT EXISTS wallet_requests (
  ref VARCHAR(66) PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('TRANSFERRED','RETIRED')),
  credit_id INTEGER NOT NULL REFERENCES carbon_credits(id) ON DELETE CASCADE,
  actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checked_at TIMESTAMPTZ,
  recorded_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_wallet_requests_open ON wallet_requests (checked_at NULLS FIRST) WHERE recorded_at IS NULL;
COMMIT;
