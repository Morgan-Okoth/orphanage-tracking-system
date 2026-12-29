/**
 * Phase 1 services on a real local D1: accrual, atomic withdrawal, pause/resume, PIN.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Miniflare } from 'miniflare';
import { AllowanceService } from '../services/allowanceService';
import { PinService, PIN_MAX_ATTEMPTS, PIN_LOCK_SECONDS, hashPin, verifyPinHash } from '../services/pinService';
import { DomainError } from '../utils/domainError';
import { META, TEST_PASSWORD, nairobi, resetAll, seedUser, startD1 } from './d1Harness';

let mf: Miniflare;
let db: D1Database;
let svc: AllowanceService;
let pins: PinService;

const PIN = '4826';

beforeAll(async () => {
  ({ mf, db } = await startD1('phase1-services'));
  svc = new AllowanceService(db);
  pins = new PinService(db);
}, 60_000);
afterAll(async () => mf?.dispose());
beforeEach(async () => {
  await resetAll(db);
  await seedUser(db, 'admin-1', { role: 'ADMIN_LEVEL_1' });
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
}
const one = <T = any>(sql: string, ...b: unknown[]) => db.prepare(sql).bind(...b).first<T>();
const count = async (sql: string, ...b: unknown[]) => (await one<{ n: number }>(sql, ...b))?.n ?? 0;

/** Approved student with PIN, verified payout number and an allowance started at `start`. */
async function readyStudent(id: string, start: Date) {
  await seedUser(db, id);
  await pins.setPin(id, TEST_PASSWORD, PIN, META, start);
  await svc.setPayoutNumber(id, '0712345678', PIN, META, start);
  await svc.verifyPayoutNumber('admin-1', id, '254712345678', META, start);
  return svc.createAllowance('admin-1', id, META, start);
}

// ─── Accrual ────────────────────────────────────────────────────────────────

describe('monthly accrual', () => {
  it('credits the start month on creation and is idempotent', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 2));
    expect(await svc.getBalanceCents(a.id)).toBe(600_000);
    expect(await svc.accrue(a.id, nairobi(2027, 1, 20))).toBe(0);
    await Promise.all(Array.from({ length: 10 }, () => svc.accrue(a.id, nairobi(2027, 1, 25))));
    expect(await svc.getBalanceCents(a.id)).toBe(600_000);
  });

  it('rolls over at Nairobi midnight, not UTC midnight', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 15));
    // 31 Jan 23:59:59 Nairobi is still January.
    expect(await svc.accrue(a.id, nairobi(2027, 1, 31, 23, 59, 59))).toBe(0);
    // 1 Feb 00:00 Nairobi is 31 Jan 21:00 UTC; February is credited.
    expect(await svc.accrue(a.id, nairobi(2027, 2, 1, 0, 0, 0))).toBe(1);
    expect(await svc.getBalanceCents(a.id)).toBe(1_200_000);
  });

  it('catches up missed months across a year boundary, each once', async () => {
    const a = await readyStudent('s1', nairobi(2026, 11, 20));
    expect(await svc.accrue(a.id, nairobi(2027, 2, 3))).toBe(3); // Dec, Jan, Feb
    expect(await svc.getBalanceCents(a.id)).toBe(4 * 600_000);
    const periods = (await db.prepare("SELECT period FROM ledger_entries WHERE entry_type='MONTHLY_CREDIT' ORDER BY period").all()).results.map((r: any) => r.period);
    expect(periods).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });

  it('uses the admin-set amount for months credited after the change', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 2));
    await svc.updateSettings('admin-1', { upkeepMonthlyCents: 700_000 }, META);
    await svc.accrue(a.id, nairobi(2027, 2, 1));
    expect(await svc.getBalanceCents(a.id)).toBe(1_300_000);
  });

  it('accrueAll credits every active allowance and skips paused ones', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 2));
    const b = await readyStudent('s2', nairobi(2027, 1, 2));
    await svc.pauseAllowance('admin-1', b.id, 'left school', META, nairobi(2027, 1, 3));
    const r = await svc.accrueAll(nairobi(2027, 2, 1, 2));
    expect(r).toEqual({ allowances: 1, monthsCredited: 1 });
    expect(await svc.getBalanceCents(a.id)).toBe(1_200_000);
    expect(await svc.getBalanceCents(b.id)).toBe(600_000);
  });

  it('the ledger is append-only', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 2));
    await expect(db.prepare('UPDATE ledger_entries SET amount_cents = 1 WHERE allowance_id = ?').bind(a.id).run()).rejects.toThrow(/immutable/);
    await expect(db.prepare('DELETE FROM ledger_entries WHERE allowance_id = ?').bind(a.id).run()).rejects.toThrow(/immutable/);
  });
});

// ─── Eligibility and one-allowance rule ─────────────────────────────────────

describe('eligibility', () => {
  it('refuses allowances for unapproved, inactive or non-student users', async () => {
    await seedUser(db, 'unapproved', { approved: false });
    await seedUser(db, 'pending', { status: 'PENDING', approved: false });
    await seedUser(db, 'deact', { status: 'DEACTIVATED' });
    await seedUser(db, 'admin-2', { role: 'ADMIN_LEVEL_2' });
    expect(await code(svc.createAllowance('admin-1', 'unapproved', META))).toBe('NOT_APPROVED');
    expect(await code(svc.createAllowance('admin-1', 'pending', META))).toBe('ACCOUNT_NOT_ACTIVE');
    expect(await code(svc.createAllowance('admin-1', 'deact', META))).toBe('ACCOUNT_NOT_ACTIVE');
    expect(await code(svc.createAllowance('admin-1', 'admin-2', META))).toBe('NOT_A_STUDENT');
    expect(await code(svc.createAllowance('admin-1', 'nobody', META))).toBe('STUDENT_NOT_FOUND');
  });

  it('allows only one live allowance per student, even under concurrency', async () => {
    await seedUser(db, 's1');
    const results = await Promise.all(Array.from({ length: 6 }, () => code(svc.createAllowance('admin-1', 's1', META))));
    expect(results.filter((r) => r === 'OK')).toHaveLength(1);
    expect(results.filter((r) => r === 'ALLOWANCE_EXISTS')).toHaveLength(5);
    expect(await count('SELECT COUNT(*) n FROM allowances WHERE student_id = ?', 's1')).toBe(1);
  });
});

// ─── Withdrawal ─────────────────────────────────────────────────────────────

describe('withdrawal', () => {
  it('takes the whole balance including carry-over, once per month', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 20)); // after Jan window
    const w = await svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 6, 9)) as any;
    expect(w.amount_cents).toBe(1_200_000); // Jan carry-over + Feb
    expect(w.status).toBe('QUEUED');
    expect(w.payout_phone).toBe('254712345678');
    expect(w.payout_reference).toMatch(/^upk-[0-9a-f-]{36}$/);
    expect(await svc.getBalanceCents(a.id)).toBe(0);
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 7)))).toBe('ALREADY_WITHDRAWN');
    // Next month: a fresh credit, a fresh withdrawal.
    const w2 = await svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 3, 10)) as any;
    expect(w2.amount_cents).toBe(600_000);
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'WITHDRAWAL_REQUESTED'")).toBe(2);
  });

  it('20 simultaneous taps create exactly one withdrawal and one debit', async () => {
    const a = await readyStudent('s1', nairobi(2027, 2, 1));
    const results = await Promise.all(
      Array.from({ length: 20 }, () => code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8))))
    );
    expect(results.filter((r) => r !== 'OK' && r !== 'ALREADY_WITHDRAWN')).toEqual([]);
    expect(results.filter((r) => r === 'OK')).toHaveLength(1);
    expect(await count('SELECT COUNT(*) n FROM allowance_withdrawals')).toBe(1);
    expect(await count("SELECT COUNT(*) n FROM ledger_entries WHERE entry_type = 'WITHDRAWAL_DEBIT'")).toBe(1);
    expect(await svc.getBalanceCents(a.id)).toBe(0);
    expect(await count('SELECT COUNT(DISTINCT payout_reference) n FROM allowance_withdrawals')).toBe(1);
  });

  it('enforces the window edges in Nairobi time', async () => {
    await readyStudent('s1', nairobi(2027, 2, 1));
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 5, 23, 59, 59)))).toBe('OUTSIDE_WINDOW');
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 14, 0, 0, 0)))).toBe('OUTSIDE_WINDOW');
    // 6th 00:00 Nairobi = 5th 21:00 UTC: open.
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 6, 0, 0, 0)))).toBe('OK');
    await seedUser(db, 's2');
    await pins.setPin('s2', TEST_PASSWORD, PIN, META);
    await svc.setPayoutNumber('s2', '0798765432', PIN, META);
    await svc.verifyPayoutNumber('admin-1', 's2', '0798765432', META);
    await svc.createAllowance('admin-1', 's2', META, nairobi(2027, 2, 1));
    expect(await code(svc.requestWithdrawal('s2', PIN, META, nairobi(2027, 2, 13, 23, 59, 59)))).toBe('OK');
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'WITHDRAWAL_DENIED'")).toBe(2);
  });

  it('honours an admin-changed window', async () => {
    await readyStudent('s1', nairobi(2027, 2, 1));
    await svc.updateSettings('admin-1', { windowStartDay: 1, windowEndDay: 3 }, META);
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 6)))).toBe('OUTSIDE_WINDOW');
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 3)))).toBe('OK');
  });

  it('rejects unapproved, deactivated and paused students', async () => {
    const a = await readyStudent('s1', nairobi(2027, 2, 1));
    await svc.pauseAllowance('admin-1', a.id, 'under review', META, nairobi(2027, 2, 2));
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8)))).toBe('ALLOWANCE_PAUSED');

    await readyStudent('s2', nairobi(2027, 2, 1));
    await db.prepare("UPDATE users SET account_status = 'DEACTIVATED' WHERE id = 's2'").run();
    expect(await code(svc.requestWithdrawal('s2', PIN, META, nairobi(2027, 2, 8)))).toBe('ACCOUNT_NOT_ACTIVE');

    await readyStudent('s3', nairobi(2027, 2, 1));
    await db.prepare("UPDATE users SET approved_at = NULL WHERE id = 's3'").run();
    expect(await code(svc.requestWithdrawal('s3', PIN, META, nairobi(2027, 2, 8)))).toBe('NOT_APPROVED');

    expect(await count('SELECT COUNT(*) n FROM allowance_withdrawals')).toBe(0);
  });

  it('requires a verified payout number, and a changed number needs re-verification', async () => {
    await readyStudent('s1', nairobi(2027, 2, 1));
    await svc.setPayoutNumber('s1', '+254 798 765 432', PIN, META);
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8)))).toBe('PAYOUT_NUMBER_NOT_VERIFIED');
    // Admin must confirm the exact number on file.
    expect(await code(svc.verifyPayoutNumber('admin-1', 's1', '0712345678', META))).toBe('PAYOUT_NUMBER_MISMATCH');
    await svc.verifyPayoutNumber('admin-1', 's1', '0798765432', META);
    // Admin can withdraw verification.
    await svc.unverifyPayoutNumber('admin-1', 's1', 'student reported lost SIM', META);
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8)))).toBe('PAYOUT_NUMBER_NOT_VERIFIED');
    await svc.verifyPayoutNumber('admin-1', 's1', '254798765432', META);
    const w = (await svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8))) as any;
    expect(w.payout_phone).toBe('254798765432');
  });

  it('rejects a wrong PIN without creating anything', async () => {
    await readyStudent('s1', nairobi(2027, 2, 1));
    expect(await code(svc.requestWithdrawal('s1', '9999', META, nairobi(2027, 2, 8)))).toBe('PIN_INVALID');
    expect(await count('SELECT COUNT(*) n FROM allowance_withdrawals')).toBe(0);
  });

  it('an ENDED allowance frees the student for a new one with its own balance', async () => {
    const a = await readyStudent('s1', nairobi(2027, 2, 1));
    await db.prepare("UPDATE allowances SET status = 'ENDED' WHERE id = ?").bind(a.id).run();
    const b = await svc.createAllowance('admin-1', 's1', META, nairobi(2027, 2, 1));
    expect(await svc.getBalanceCents(b.id)).toBe(600_000);
    const w = (await svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8))) as any;
    expect(w.amount_cents).toBe(600_000);
    expect(await svc.getBalanceCents(a.id)).toBe(600_000); // old allowance untouched
  });
});

// ─── Pause / resume ─────────────────────────────────────────────────────────

describe('pause and resume', () => {
  it('needs a reason, skips months that start while paused, credits the resume month', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 2));
    expect(await code(svc.pauseAllowance('admin-1', a.id, '', META))).toBe('REASON_REQUIRED');
    await svc.pauseAllowance('admin-1', a.id, 'fees dispute', META, nairobi(2027, 1, 20));
    expect(await code(svc.pauseAllowance('admin-1', a.id, 'again', META))).toBe('ALLOWANCE_NOT_ACTIVE');
    const paused = await svc.getAllowance(a.id);
    expect(paused.status).toBe('PAUSED');
    expect(paused.pause_reason).toBe('fees dispute');

    await svc.accrueAll(nairobi(2027, 2, 15)); // February while paused: not credited
    await svc.resumeAllowance('admin-1', a.id, 'resolved', META, nairobi(2027, 3, 4));
    expect(await code(svc.resumeAllowance('admin-1', a.id, 'x', META))).toBe('ALLOWANCE_NOT_PAUSED');
    const periods = (await db.prepare('SELECT period FROM ledger_entries WHERE allowance_id = ? ORDER BY period').bind(a.id).all()).results.map((r: any) => r.period);
    expect(periods).toEqual(['2027-01', '2027-03']);
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action IN ('ALLOWANCE_PAUSED','ALLOWANCE_RESUMED')")).toBe(2);
  });

  it('pausing and resuming in the same month does not double-credit', async () => {
    const a = await readyStudent('s1', nairobi(2027, 1, 2));
    await svc.pauseAllowance('admin-1', a.id, 'check', META, nairobi(2027, 1, 3));
    await svc.resumeAllowance('admin-1', a.id, undefined, META, nairobi(2027, 1, 4));
    expect(await svc.getBalanceCents(a.id)).toBe(600_000);
  });
});

// ─── Settings ───────────────────────────────────────────────────────────────

describe('settings', () => {
  it('validates and audits changes', async () => {
    expect(await code(svc.updateSettings('admin-1', { upkeepMonthlyCents: 0 }, META))).toBe('INVALID_SETTINGS');
    expect(await code(svc.updateSettings('admin-1', { upkeepMonthlyCents: 600_000.5 }, META))).toBe('INVALID_SETTINGS');
    expect(await code(svc.updateSettings('admin-1', { windowStartDay: 14, windowEndDay: 13 }, META))).toBe('INVALID_SETTINGS');
    expect(await code(svc.updateSettings('admin-1', { windowEndDay: 31 }, META))).toBe('INVALID_SETTINGS');
    await svc.updateSettings('admin-1', { upkeepMonthlyCents: 650_000 }, META);
    expect((await svc.getSettings()).upkeepMonthlyCents).toBe(650_000);
    const row = await one<any>("SELECT metadata FROM audit_logs WHERE action = 'ALLOWANCE_SETTINGS_CHANGED'");
    expect(JSON.parse(row.metadata).before.upkeepMonthlyCents).toBe(600_000);
  });
});

// ─── PIN ────────────────────────────────────────────────────────────────────

describe('PIN', () => {
  it('hashes with a random salt and verifies', async () => {
    const h1 = await hashPin(PIN);
    const h2 = await hashPin(PIN);
    expect(h1).not.toBe(h2);
    expect(h1).not.toContain(PIN);
    expect(await verifyPinHash(PIN, h1)).toBe(true);
    expect(await verifyPinHash('4827', h1)).toBe(false);
  });

  it('set needs the password and a non-trivial 4-digit PIN; only once', async () => {
    await seedUser(db, 's1');
    expect(await code(pins.setPin('s1', 'wrong-password', PIN, META))).toBe('INVALID_PASSWORD');
    expect(await code(pins.setPin('s1', TEST_PASSWORD, '12345', META))).toBe('PIN_FORMAT');
    expect(await code(pins.setPin('s1', TEST_PASSWORD, '1111', META))).toBe('PIN_TOO_SIMPLE');
    expect(await code(pins.setPin('s1', TEST_PASSWORD, '1234', META))).toBe('PIN_TOO_SIMPLE');
    expect(await code(pins.setPin('s1', TEST_PASSWORD, PIN, META))).toBe('OK');
    expect(await code(pins.setPin('s1', TEST_PASSWORD, '5937', META))).toBe('PIN_ALREADY_SET');
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'PIN_SET'")).toBe(1);
  });

  it('change needs the current PIN', async () => {
    await seedUser(db, 's1');
    await pins.setPin('s1', TEST_PASSWORD, PIN, META);
    expect(await code(pins.changePin('s1', '0000', '5937', META))).toBe('PIN_INVALID');
    await pins.changePin('s1', PIN, '5937', META);
    expect(await code(pins.checkPin('s1', PIN, META))).toBe('PIN_INVALID');
    expect(await code(pins.checkPin('s1', '5937', META))).toBe('OK');
  });

  it(`locks after ${PIN_MAX_ATTEMPTS} wrong PINs, even if sent in parallel; correct PIN is refused while locked`, async () => {
    await seedUser(db, 's1');
    const t0 = nairobi(2027, 2, 8, 10);
    await pins.setPin('s1', TEST_PASSWORD, PIN, META, t0);
    const results = await Promise.all(Array.from({ length: 12 }, () => code(pins.checkPin('s1', '9999', META, t0))));
    expect(results.every((r) => r === 'PIN_INVALID' || r === 'PIN_LOCKED')).toBe(true);
    const row = await one<any>('SELECT pin_failed_attempts, pin_locked_until FROM users WHERE id = ?', 's1');
    expect(row.pin_locked_until).toBeGreaterThan(0);
    expect(await code(pins.checkPin('s1', PIN, META, t0))).toBe('PIN_LOCKED');
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'PIN_LOCKED'")).toBeGreaterThanOrEqual(1);

    // After the lock expires the correct PIN works and the counter resets.
    const later = new Date(t0.getTime() + (PIN_LOCK_SECONDS + 1) * 1000);
    expect(await code(pins.checkPin('s1', PIN, META, later))).toBe('OK');
    expect((await one<any>('SELECT pin_failed_attempts FROM users WHERE id = ?', 's1')).pin_failed_attempts).toBe(0);
  });

  it('counts down remaining attempts and a correct PIN resets the count', async () => {
    await seedUser(db, 's1');
    await pins.setPin('s1', TEST_PASSWORD, PIN, META);
    try {
      await pins.checkPin('s1', '9999', META);
    } catch (e) {
      expect((e as DomainError).details?.attemptsRemaining).toBe(PIN_MAX_ATTEMPTS - 1);
    }
    await pins.checkPin('s1', PIN, META);
    expect((await one<any>('SELECT pin_failed_attempts FROM users WHERE id = ?', 's1')).pin_failed_attempts).toBe(0);
  });

  it('admin reset clears PIN and lock; student sets a new one with the password', async () => {
    await seedUser(db, 's1');
    await pins.setPin('s1', TEST_PASSWORD, PIN, META);
    for (let i = 0; i < PIN_MAX_ATTEMPTS; i++) await code(pins.checkPin('s1', '9999', META));
    expect(await code(pins.checkPin('s1', PIN, META))).toBe('PIN_LOCKED');
    await pins.resetPin('admin-1', 's1', 'student forgot PIN', META);
    expect(await code(pins.checkPin('s1', PIN, META))).toBe('PIN_NOT_SET');
    await pins.setPin('s1', TEST_PASSWORD, '5937', META);
    expect(await code(pins.checkPin('s1', '5937', META))).toBe('OK');
    const audit = await one<any>("SELECT user_id, metadata FROM audit_logs WHERE action = 'PIN_RESET'");
    expect(audit.user_id).toBe('admin-1');
  });

  it('a locked PIN blocks withdrawal', async () => {
    await readyStudent('s1', nairobi(2027, 2, 1));
    for (let i = 0; i < PIN_MAX_ATTEMPTS; i++) await code(pins.checkPin('s1', '9999', META, nairobi(2027, 2, 8)));
    expect(await code(svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8)))).toBe('PIN_LOCKED');
    expect(await count('SELECT COUNT(*) n FROM allowance_withdrawals')).toBe(0);
  });
});
