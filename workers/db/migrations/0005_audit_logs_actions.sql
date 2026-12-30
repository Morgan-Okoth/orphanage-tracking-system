-- Migration: 0005_audit_logs_actions
-- Description: Widen the audit_logs.action CHECK. The 0001 list rejects actions the code already
--              writes (USER_REJECTED, USER_UPDATED, USER_REACTIVATED, DISPUTE_*), and Phase 1 adds more.
-- REBUILDS audit_logs (copy, drop, rename). BACK UP THE DATABASE BEFORE APPLYING.
-- Verify afterwards: row count of audit_logs equals the count before.

PRAGMA foreign_keys=OFF;

CREATE TABLE audit_logs_new (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN (
    'USER_LOGIN', 'USER_LOGIN_FAILED', 'USER_LOGOUT', 'USER_CREATED', 'USER_APPROVED',
    'USER_REJECTED', 'USER_DEACTIVATED', 'USER_REACTIVATED', 'USER_UPDATED',
    'REQUEST_CREATED', 'REQUEST_STATUS_CHANGED', 'DOCUMENT_UPLOADED', 'DOCUMENT_ACCESSED',
    'PAYMENT_INITIATED', 'PAYMENT_COMPLETED', 'PAYMENT_FAILED',
    'DISPUTE_RAISED', 'DISPUTE_RESOLVED', 'COMMENT_ADDED', 'REPORT_GENERATED',
    'PIN_SET', 'PIN_CHANGED', 'PIN_RESET', 'PIN_FAILED', 'PIN_LOCKED',
    'ALLOWANCE_CREATED', 'ALLOWANCE_PAUSED', 'ALLOWANCE_RESUMED', 'ALLOWANCE_SETTINGS_CHANGED',
    'WITHDRAWAL_REQUESTED', 'WITHDRAWAL_DENIED',
    'PAYOUT_NUMBER_SET', 'PAYOUT_NUMBER_VERIFIED', 'PAYOUT_NUMBER_UNVERIFIED',
    'PAYOUT_QUEUED', 'PAYOUT_AWAITING_FUNDS', 'PAYOUT_SENT', 'PAYOUT_PAID', 'PAYOUT_FAILED', 'PAYOUT_UNCERTAIN',
    'SUPPORT_REQUESTED', 'SUPPORT_APPROVED', 'SUPPORT_REJECTED', 'SUPPORT_CANCELLED',
    'SUPPORT_DOCUMENT_UPLOADED', 'SUPPORT_DOCUMENT_ACCESSED', 'RECEIPT_ACCEPTED', 'RECEIPT_REJECTED',
    'EXPORT_GENERATED'
  )),
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  metadata TEXT,
  ip_address TEXT NOT NULL,
  user_agent TEXT,
  timestamp INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

INSERT INTO audit_logs_new (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
SELECT id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp FROM audit_logs;

DROP TABLE audit_logs;
ALTER TABLE audit_logs_new RENAME TO audit_logs;

CREATE INDEX IF NOT EXISTS audit_logs_timestamp_idx ON audit_logs(timestamp);

PRAGMA foreign_keys=ON;
