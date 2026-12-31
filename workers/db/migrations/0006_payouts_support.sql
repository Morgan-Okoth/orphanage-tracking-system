-- Migration: 0006_payouts_support
-- Description: Payout queue (all kinds), medical and fee requests, private support documents.
-- Additive only. Money is integer cents.

CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('UPKEEP', 'MEDICAL', 'FEES')),
  source_id TEXT NOT NULL,
  student_id TEXT NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  fee_cents INTEGER,
  phone TEXT NOT NULL,
  reference TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN ('QUEUED', 'AWAITING_FUNDS', 'PROCESSING', 'PAID', 'FAILED')),
  provider TEXT,
  simulated INTEGER NOT NULL DEFAULT 0 CHECK (simulated IN (0, 1)),
  provider_ref TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  sent_at INTEGER,
  paid_at INTEGER
);

-- One live payout per source. A FAILED payout frees the source for a new attempt with a new reference.
CREATE UNIQUE INDEX IF NOT EXISTS payouts_one_live_per_source ON payouts(kind, source_id) WHERE status != 'FAILED';
CREATE INDEX IF NOT EXISTS payouts_status_idx ON payouts(status, created_at);
CREATE INDEX IF NOT EXISTS payouts_student_idx ON payouts(student_id);

CREATE TABLE IF NOT EXISTS support_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('MEDICAL', 'FEES')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  reason TEXT NOT NULL,
  period TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SUBMITTED'
    CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED', 'PAID', 'PAYOUT_FAILED', 'CANCELLED')),
  over_cap INTEGER NOT NULL DEFAULT 0 CHECK (over_cap IN (0, 1)),
  over_cap_note TEXT,
  over_cap_approved_by_id TEXT REFERENCES users(id),
  over_cap_approved_at INTEGER,
  decided_by_id TEXT REFERENCES users(id),
  decided_at INTEGER,
  decision_note TEXT,
  paid_at INTEGER,
  receipt_status TEXT NOT NULL DEFAULT 'NOT_DUE'
    CHECK (receipt_status IN ('NOT_DUE', 'DUE', 'SUBMITTED', 'ACCEPTED', 'REJECTED')),
  receipt_due_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

CREATE INDEX IF NOT EXISTS support_requests_student_idx ON support_requests(student_id, kind, period);
CREATE INDEX IF NOT EXISTS support_requests_status_idx ON support_requests(status);

CREATE TABLE IF NOT EXISTS support_documents (
  id TEXT PRIMARY KEY,
  support_request_id TEXT NOT NULL REFERENCES support_requests(id),
  student_id TEXT NOT NULL REFERENCES users(id),
  doc_type TEXT NOT NULL CHECK (doc_type IN ('STATEMENT', 'RECEIPT')),
  r2_key TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  duplicate_of_id TEXT REFERENCES support_documents(id),
  review_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (review_status IN ('PENDING', 'ACCEPTED', 'REJECTED')),
  review_note TEXT,
  reviewed_by_id TEXT REFERENCES users(id),
  reviewed_at INTEGER,
  uploaded_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

CREATE INDEX IF NOT EXISTS support_documents_request_idx ON support_documents(support_request_id);
CREATE INDEX IF NOT EXISTS support_documents_sha_idx ON support_documents(sha256);

-- Medical cap (KSh 4,000 a month) and receipt deadline (7 days after payment).
INSERT OR IGNORE INTO allowance_settings (key, value) VALUES ('medical_monthly_cap_cents', '400000');
INSERT OR IGNORE INTO allowance_settings (key, value) VALUES ('medical_receipt_days', '7');
