/**
 * Step 6: apply 0004 and 0005 to a local D1 that already holds data created under 0001-0003,
 * and prove nothing is lost or changed. Synthetic data only.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Miniflare } from 'miniflare';
import { applyMigrationFile, startD1 } from './d1Harness';

let mf: Miniflare;
let db: D1Database;

const OLD_ACTIONS = [
  'USER_LOGIN', 'USER_LOGIN_FAILED', 'USER_LOGOUT', 'USER_CREATED', 'USER_APPROVED', 'USER_DEACTIVATED',
  'REQUEST_CREATED', 'REQUEST_STATUS_CHANGED', 'DOCUMENT_UPLOADED', 'DOCUMENT_ACCESSED',
  'PAYMENT_INITIATED', 'PAYMENT_COMPLETED', 'PAYMENT_FAILED', 'COMMENT_ADDED', 'REPORT_GENERATED',
];
const AUDIT_ROWS = 600;
const STUDENTS = 31;

const all = async (sql: string) => (await db.prepare(sql).all()).results as any[];
const n = async (sql: string) => ((await db.prepare(sql).first<{ n: number }>())?.n ?? 0);

let before: { users: any[]; audit: any[]; requests: any[]; transactions: any[]; notifications: any[]; donations: any[] };

beforeAll(async () => {
  ({ mf, db } = await startD1('phase1-migration', [
    '0001_initial_schema.sql',
    '0002_notifications_read_at.sql',
    '0002_donations_table.sql',
    '0003_add_superadmin_role.sql',
  ], ['OLD']));

  const stmts: D1PreparedStatement[] = [];
  const userSql = `INSERT INTO users (id, email, phone, password_hash, role, first_name, last_name, account_status, created_at, updated_at, last_login_at, approved_by_id)
                   VALUES (?, ?, ?, 'hash', ?, ?, 'Old', ?, ?, ?, ?, ?)`;
  stmts.push(db.prepare(userSql).bind('admin-1', 'admin@example.com', '+254700000001', 'ADMIN_LEVEL_1', 'Admin', 'ACTIVE', 1_690_000_000, 1_690_000_000, 1_700_000_000, null));
  stmts.push(db.prepare(userSql).bind('super-1', 'super@example.com', '+254700000002', 'SUPERADMIN', 'Super', 'ACTIVE', 1_690_000_000, 1_690_000_000, null, null));
  for (let i = 0; i < STUDENTS; i++) {
    // Mix: approved via the old flow, admin-created, never approved, pending, deactivated.
    const status = i === 29 ? 'PENDING' : i === 30 ? 'DEACTIVATED' : 'ACTIVE';
    const approvedBy = i % 3 === 0 ? null : 'admin-1';
    stmts.push(
      db.prepare(userSql).bind(`stu-${i}`, `stu${i}@example.com`, `+2547100000${String(i).padStart(2, '0')}`, 'STUDENT', `S${i}`, status,
        1_695_000_000 + i, 1_696_000_000 + i, i % 2 ? 1_700_000_000 + i : null, approvedBy)
    );
  }
  for (let i = 0; i < 40; i++) {
    stmts.push(
      db.prepare(`INSERT INTO requests (id, student_id, type, amount, reason, status, submitted_at) VALUES (?, ?, 'SCHOOL_FEES', ?, 'fees', ?, ?)`)
        .bind(`req-${i}`, `stu-${i % STUDENTS}`, 1000 + i * 10.5, i % 2 ? 'PAID' : 'SUBMITTED', 1_697_000_000 + i)
    );
  }
  for (let i = 0; i < 20; i++) {
    stmts.push(
      db.prepare(`INSERT INTO transactions (id, request_id, amount, currency, mpesa_transaction_id, phone_number, status, initiated_at, metadata)
                  VALUES (?, ?, ?, 'KES', ?, '254712345678', 'completed', ?, '{"k":1}')`)
        .bind(`txn-${i}`, `req-${i * 2 + 1}`, 1000 + i, `trk-${i}`, 1_698_000_000 + i)
    );
  }
  for (let i = 0; i < AUDIT_ROWS; i++) {
    stmts.push(
      db.prepare(`INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
                  VALUES (?, ?, ?, 'Thing', ?, ?, ?, ?, ?)`)
        .bind(
          `aud-${String(i).padStart(4, '0')}`,
          i % 7 === 0 ? null : i % 2 ? 'admin-1' : `stu-${i % STUDENTS}`,
          OLD_ACTIONS[i % OLD_ACTIONS.length],
          i % 5 === 0 ? null : `res-${i}`,
          JSON.stringify({ i, note: "quote ' and unicode ✓" }),
          i % 11 === 0 ? 'system' : `10.0.0.${i % 255}`,
          i % 4 === 0 ? null : 'Mozilla/5.0',
          1_699_000_000 + i
        )
    );
  }
  stmts.push(db.prepare(`INSERT INTO notifications (id, user_id, type, channel, message, created_at, read_at) VALUES ('n-1', 'stu-1', 'X', 'email', 'hi', 1, 2)`));
  stmts.push(db.prepare(`INSERT INTO donations (id, request_reference_id, amount, donor_name) VALUES ('d-1', 'ref-1', 500, 'Donor')`));
  for (let i = 0; i < stmts.length; i += 25) await db.batch(stmts.slice(i, i + 25));

  before = {
    users: await all('SELECT * FROM users ORDER BY id'),
    audit: await all('SELECT * FROM audit_logs ORDER BY id'),
    requests: await all('SELECT * FROM requests ORDER BY id'),
    transactions: await all('SELECT * FROM transactions ORDER BY id'),
    notifications: await all('SELECT * FROM notifications ORDER BY id'),
    donations: await all('SELECT * FROM donations ORDER BY id'),
  };

  await applyMigrationFile(db, '0004_allowances_ledger_pin.sql');
  await applyMigrationFile(db, '0005_audit_logs_actions.sql');
  await applyMigrationFile(db, '0006_payouts_support.sql');
}, 120_000);

afterAll(async () => mf?.dispose());

describe('0004 + 0005 on a database with existing rows', () => {
  it('the seed really used the old schema (old CHECK rejects USER_REJECTED)', async () => {
    // Prove the pre-0005 constraint was in force, on a second database in the same Miniflare instance.
    const old = (await mf.getD1Database('OLD')) as unknown as D1Database;
    for (const f of ['0001_initial_schema.sql', '0002_notifications_read_at.sql', '0002_donations_table.sql', '0003_add_superadmin_role.sql']) {
      await applyMigrationFile(old, f);
    }
    await expect(
      old.prepare(`INSERT INTO audit_logs (id, action, resource_type, ip_address) VALUES ('x', 'USER_REJECTED', 'User', 'ip')`).run()
    ).rejects.toThrow(/CHECK/);
  });

  it('0005 keeps every audit row, byte for byte', async () => {
    const after = await all('SELECT * FROM audit_logs ORDER BY id');
    expect(before.audit).toHaveLength(AUDIT_ROWS);
    expect(after).toHaveLength(AUDIT_ROWS);
    expect(after).toEqual(before.audit);
  });

  it('audit_logs keeps its index and now accepts the new and previously rejected actions', async () => {
    const idx = await all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_logs'");
    expect(idx.map((r) => r.name)).toContain('audit_logs_timestamp_idx');
    for (const action of ['USER_REJECTED', 'USER_REACTIVATED', 'USER_UPDATED', 'DISPUTE_RAISED', 'PIN_LOCKED', 'WITHDRAWAL_REQUESTED', 'PAYOUT_NUMBER_VERIFIED']) {
      await db.prepare(`INSERT INTO audit_logs (id, action, resource_type, ip_address) VALUES (?, ?, 'T', 'ip')`).bind(`new-${action}`, action).run();
    }
    await expect(
      db.prepare(`INSERT INTO audit_logs (id, action, resource_type, ip_address) VALUES ('bad', 'NOT_AN_ACTION', 'T', 'ip')`).run()
    ).rejects.toThrow(/CHECK/);
    await expect(
      db.prepare(`INSERT INTO audit_logs (id, user_id, action, resource_type, ip_address) VALUES ('fk', 'no-such-user', 'USER_LOGIN', 'T', 'ip')`).run()
    ).rejects.toThrow(/FOREIGN KEY/);
    await db.prepare("DELETE FROM audit_logs WHERE id LIKE 'new-%'").run();
  });

  it('0004 keeps every user row and adds only empty new columns', async () => {
    const after = await all('SELECT * FROM users ORDER BY id');
    expect(after).toHaveLength(before.users.length);
    const NEW_COLS = ['approved_at', 'pin_hash', 'pin_set_at', 'pin_failed_attempts', 'pin_locked_until',
      'payout_phone', 'payout_phone_verified_at', 'payout_phone_verified_by_id'];
    after.forEach((row, i) => {
      const old = Object.fromEntries(Object.entries(row).filter(([k]) => !NEW_COLS.includes(k)));
      expect(old).toEqual(before.users[i]);
      expect(row.approved_at).toBeNull();
      expect(row.pin_hash).toBeNull();
      expect(row.pin_failed_attempts).toBe(0);
      expect(row.payout_phone).toBeNull();
    });
  });

  it('step 7: no existing student is approved for money by the migration', async () => {
    expect(await n("SELECT COUNT(*) n FROM users WHERE role = 'STUDENT' AND approved_at IS NOT NULL")).toBe(0);
    // Even students approved under the old flow (approved_by_id set) need the explicit confirmation.
    expect(await n("SELECT COUNT(*) n FROM users WHERE role = 'STUDENT' AND approved_by_id IS NOT NULL")).toBeGreaterThan(0);
  });

  it('other tables are untouched', async () => {
    expect(await all('SELECT * FROM requests ORDER BY id')).toEqual(before.requests);
    expect(await all('SELECT * FROM transactions ORDER BY id')).toEqual(before.transactions);
    expect(await all('SELECT * FROM notifications ORDER BY id')).toEqual(before.notifications);
    expect(await all('SELECT * FROM donations ORDER BY id')).toEqual(before.donations);
  });

  it('new tables exist, are empty, and default settings are seeded', async () => {
    for (const t of ['allowances', 'allowance_withdrawals', 'ledger_entries', 'payouts', 'support_requests', 'support_documents']) {
      expect(await n(`SELECT COUNT(*) n FROM ${t}`)).toBe(0);
    }
    const settings = await all('SELECT key, value FROM allowance_settings ORDER BY key');
    expect(settings).toEqual([
      { key: 'medical_monthly_cap_cents', value: '400000' },
      { key: 'medical_receipt_days', value: '7' },
      { key: 'upkeep_monthly_cents', value: '600000' },
      { key: 'window_end_day', value: '13' },
      { key: 'window_start_day', value: '6' },
    ]);
    const triggers = await all("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name");
    expect(triggers.map((r) => r.name)).toEqual(['ledger_entries_no_delete', 'ledger_entries_no_update']);
  });
});
