-- 002_production_hardening.sql
-- Adds payload-bound payment deduplication, audit logging, refunds/partial cancellations,
-- and configurable restaurant prep times for dynamic ETA calculation.

ALTER TABLE payment_events
  ADD COLUMN IF NOT EXISTS payload_hash TEXT;

-- Backfill payload_hash for any pre-existing rows using pgcrypto digest()
UPDATE payment_events
  SET payload_hash = encode(digest(raw_payload, 'sha256'), 'hex')
  WHERE payload_hash IS NULL;

ALTER TABLE payment_events
  ALTER COLUMN payload_hash SET NOT NULL;

ALTER TABLE restaurants
  ADD COLUMN IF NOT EXISTS avg_prep_seconds INTEGER NOT NULL DEFAULT 600
  CHECK (avg_prep_seconds BETWEEN 60 AND 7200);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS refund_amount NUMERIC(12, 2) NOT NULL DEFAULT 0
  CHECK (refund_amount >= 0);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cancellation_fee NUMERIC(12, 2) NOT NULL DEFAULT 0
  CHECK (cancellation_fee >= 0);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cancelled_items JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  request_id TEXT,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_target ON audit_logs(target_type, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);
