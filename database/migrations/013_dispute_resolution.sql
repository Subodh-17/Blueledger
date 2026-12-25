-- 013_dispute_resolution.sql — an upheld dispute can be closed once credits have been cancelled for it.
-- Before this, cancelling part of a batch left the remaining credits on hold with no way out.
BEGIN;
ALTER TABLE credit_disputes DROP CONSTRAINT IF EXISTS credit_disputes_status_check;
ALTER TABLE credit_disputes ADD CONSTRAINT credit_disputes_status_check CHECK (status IN ('OPEN','UNDER_REVIEW','UPHELD','DISMISSED','WITHDRAWN','RESOLVED'));
ALTER TABLE credit_dispute_events DROP CONSTRAINT IF EXISTS credit_dispute_events_event_type_check;
ALTER TABLE credit_dispute_events ADD CONSTRAINT credit_dispute_events_event_type_check CHECK (event_type IN ('RAISED','REVIEW_STARTED','UPHELD','DISMISSED','WITHDRAWN','RESOLVED'));

CREATE OR REPLACE FUNCTION credit_disputes_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'disputes cannot be deleted'; END IF;
  IF NEW.credit_id <> OLD.credit_id OR NEW.record_id <> OLD.record_id OR NEW.raised_by <> OLD.raised_by OR NEW.reason <> OLD.reason OR NEW.category <> OLD.category
     OR NEW.calculation_id IS DISTINCT FROM OLD.calculation_id THEN RAISE EXCEPTION 'the content of a dispute cannot be changed'; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'OPEN' AND NEW.status IN ('UNDER_REVIEW','WITHDRAWN'))
    OR (OLD.status = 'UNDER_REVIEW' AND NEW.status IN ('UPHELD','DISMISSED','WITHDRAWN'))
    OR (OLD.status = 'UPHELD' AND NEW.status = 'RESOLVED' AND EXISTS (SELECT 1 FROM credit_cancellations WHERE dispute_id = OLD.id))) THEN
    RAISE EXCEPTION 'invalid dispute status change % -> %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
COMMIT;
