-- Migration: 0004_allowances_ledger_pin
-- Description: Phase 1. Student approval timestamp, withdrawal PIN, upkeep allowances,
--              append-only ledger, withdrawals, admin-editable allowance settings.
-- Additive only: no existing table is dropped or rewritten.
-- Money in the new tables is stored as integer cents (KSh x 100) to avoid float drift.

ALTER TABLE users ADD COLUMN approved_at INTEGER;
ALTER TABLE users ADD COLUMN pin_hash TEXT;
ALTER TABLE users ADD COLUMN pin_set_at INTEGER;
ALTER TABLE users ADD COLUMN pin_failed_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN pin_locked_until INTEGER;
ALTER TABLE users ADD COLUMN payout_phone TEXT;
ALTER TABLE users ADD COLUMN payout_phone_verified_at INTEGER;
ALTER TABLE users ADD COLUMN payout_phone_verified_by_id TEXT REFERENCES users(id);

-- No backfill of approved_at: existing students are NOT treated as approved for money.
-- The admin confirms each one explicitly (POST /api/v1/users/:id/confirm-approval).

CREATE TABLE IF NOT EXISTS allowance_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by_id TEXT REFERENCES users(id),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

INSERT OR IGNORE INTO allowance_settings (key, value) VALUES ('upkeep_monthly_cents', '600000');
INSERT OR IGNORE INTO allowance_settings (key, value) VALUES ('window_start_day', '6');
INSERT OR IGNORE INTO allowance_settings (key, value) VALUES ('window_end_day', '13');

CREATE TABLE IF NOT EXISTS allowances (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'UPKEEP' CHECK (kind IN ('UPKEEP')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'ENDED')),
  start_period TEXT NOT NULL,
  accrued_through TEXT,
  pause_reason TEXT,
  paused_by_id TEXT REFERENCES users(id),
  paused_at INTEGER,
  created_by_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

-- One live (active or paused) allowance per student.
CREATE UNIQUE INDEX IF NOT EXISTS allowances_one_live_per_student
  ON allowances(student_id) WHERE status IN ('ACTIVE', 'PAUSED');

CREATE TABLE IF NOT EXISTS allowance_withdrawals (
  id TEXT PRIMARY KEY,
  allowance_id TEXT NOT NULL REFERENCES allowances(id),
  student_id TEXT NOT NULL REFERENCES users(id),
  period TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  payout_phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'PROCESSING', 'PAID', 'FAILED', 'CANCELLED')),
  payout_reference TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

-- One withdrawal per allowance per month. A FAILED or CANCELLED one frees the month.
CREATE UNIQUE INDEX IF NOT EXISTS allowance_withdrawals_one_per_period
  ON allowance_withdrawals(allowance_id, period) WHERE status IN ('QUEUED', 'PROCESSING', 'PAID');
CREATE INDEX IF NOT EXISTS allowance_withdrawals_student_idx ON allowance_withdrawals(student_id);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES users(id),
  allowance_id TEXT NOT NULL REFERENCES allowances(id),
  entry_type TEXT NOT NULL CHECK (entry_type IN ('MONTHLY_CREDIT', 'WITHDRAWAL_DEBIT', 'WITHDRAWAL_REVERSAL')),
  direction TEXT NOT NULL CHECK (direction IN ('CREDIT', 'DEBIT')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  period TEXT,
  withdrawal_id TEXT REFERENCES allowance_withdrawals(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  note TEXT,
  created_by_id TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

CREATE INDEX IF NOT EXISTS ledger_entries_allowance_idx ON ledger_entries(allowance_id);
CREATE INDEX IF NOT EXISTS ledger_entries_student_idx ON ledger_entries(student_id);

-- The ledger is append-only. Corrections are new entries, never edits.
CREATE TRIGGER IF NOT EXISTS ledger_entries_no_update
BEFORE UPDATE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger entries are immutable');
END;

CREATE TRIGGER IF NOT EXISTS ledger_entries_no_delete
BEFORE DELETE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger entries are immutable');
END;
