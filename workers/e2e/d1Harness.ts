/**
 * Shared harness for Phase 1 tests on a REAL local D1 (Miniflare / workerd).
 * Applies the project's migrations in order. No network, no provider, no production data.
 */
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import { Miniflare } from 'miniflare';

export const ALL_MIGRATIONS = [
  '0001_initial_schema.sql',
  '0002_notifications_read_at.sql',
  '0002_donations_table.sql',
  '0003_add_superadmin_role.sql',
  '0004_allowances_ledger_pin.sql',
  '0005_audit_logs_actions.sql',
  '0006_payouts_support.sql',
];

/** Split a migration file into statements, keeping CREATE TRIGGER ... END; blocks whole. */
export function splitStatements(sql: string): string[] {
  const lines = sql.split('\n').filter((l) => !l.trim().startsWith('--'));
  const out: string[] = [];
  let buf = '';
  for (const line of lines) {
    buf += line + '\n';
    const trimmed = buf.trim();
    const inTrigger = /^CREATE\s+TRIGGER/i.test(trimmed);
    if (inTrigger ? /END;\s*$/i.test(trimmed) : trimmed.endsWith(';')) {
      out.push(trimmed.replace(/;\s*$/, ''));
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

export async function applyMigrationFile(db: D1Database, file: string) {
  const sql = fs.readFileSync(path.resolve(__dirname, '../db/migrations', file), 'utf8');
  for (const statement of splitStatements(sql)) {
    await db.prepare(statement).run();
  }
}

export async function startD1(name: string, migrations = ALL_MIGRATIONS, extraDatabases: string[] = []) {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: name, ...Object.fromEntries(extraDatabases.map((d) => [d, `${name}-${d.toLowerCase()}`])) },
    r2Buckets: { DOCUMENTS_BUCKET: `${name}-documents` },
  });
  const db = (await mf.getD1Database('DB')) as unknown as D1Database;
  for (const file of migrations) await applyMigrationFile(db, file);
  return { mf, db };
}

export const TEST_PASSWORD = 'correct-horse-battery';
let passwordHashCache: string | null = null;
export async function testPasswordHash() {
  passwordHashCache ??= await bcrypt.hash(TEST_PASSWORD, 4);
  return passwordHashCache;
}

let phoneCounter = 0;
export async function seedUser(
  db: D1Database,
  id: string,
  opts: { role?: string; status?: string; approved?: boolean; approvedBy?: string | null } = {}
) {
  const role = opts.role ?? 'STUDENT';
  const status = opts.status ?? 'ACTIVE';
  const approved = opts.approved ?? true;
  phoneCounter += 1;
  await db
    .prepare(
      `INSERT INTO users (id, email, phone, password_hash, role, first_name, last_name, account_status, approved_by_id, approved_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Tester', ?, ?, ?)`
    )
    .bind(
      id,
      `${id}@example.com`,
      `+2547${String(10000000 + phoneCounter).slice(-8)}`,
      await testPasswordHash(),
      role,
      id,
      status,
      approved ? opts.approvedBy ?? 'admin-1' : null,
      approved ? 1_700_000_000 : null
    )
    .run();
}

export async function resetAll(db: D1Database) {
  // ledger_entries is append-only by trigger; drop and recreate the triggers around the wipe.
  await db.prepare('DROP TRIGGER IF EXISTS ledger_entries_no_delete').run();
  for (const t of [
    'support_documents', 'support_requests', 'payouts',
    'ledger_entries', 'allowance_withdrawals', 'allowances', 'allowance_settings',
    'notifications', 'audit_logs', 'status_changes', 'comments', 'document_access', 'documents',
    'transactions', 'requests', 'donations', 'public_statistics', 'users',
  ]) {
    await db.prepare(`DELETE FROM ${t}`).run();
  }
  await db
    .prepare(
      `CREATE TRIGGER ledger_entries_no_delete BEFORE DELETE ON ledger_entries
       BEGIN SELECT RAISE(ABORT, 'ledger entries are immutable'); END`
    )
    .run();
  for (const [k, v] of [['upkeep_monthly_cents', '600000'], ['window_start_day', '6'], ['window_end_day', '13']]) {
    await db.prepare('INSERT INTO allowance_settings (key, value) VALUES (?, ?)').bind(k, v).run();
  }
}

/** A UTC instant for a given Nairobi wall-clock time (Nairobi = UTC+3). */
export function nairobi(y: number, m: number, d: number, hh = 12, mm = 0, ss = 0): Date {
  return new Date(Date.UTC(y, m - 1, d, hh - 3, mm, ss));
}

export const META = { ipAddress: '127.0.0.1', userAgent: 'vitest' };

/** Create (or reset) the demo-only mock provider tables with the given float. */
export async function installMockProvider(db: D1Database, floatCents: number) {
  const { MOCK_PROVIDER_DDL } = await import('../services/providers/payouts');
  for (const ddl of MOCK_PROVIDER_DDL) await db.prepare(ddl).run();
  await db.prepare('DELETE FROM demo_mock_transfers').run();
  await db.prepare('INSERT OR REPLACE INTO demo_mock_float (id, balance_cents) VALUES (1, ?)').bind(floatCents).run();
}

export async function mockFloat(db: D1Database): Promise<number> {
  return (await db.prepare('SELECT balance_cents FROM demo_mock_float WHERE id = 1').first<{ balance_cents: number }>())?.balance_cents ?? 0;
}

/** Env that the payout selector accepts as a local demo (tests have no request URL). */
export const DEMO_ENV = { DEMO_MODE: 'local', ENVIRONMENT: 'test' };
