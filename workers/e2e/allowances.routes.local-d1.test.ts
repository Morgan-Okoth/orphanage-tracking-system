/**
 * Phase 1 HTTP routes on a real local D1, through the real router, JWT auth and handlers.
 * The provider is never configured; any outbound fetch fails the test.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { Miniflare } from 'miniflare';
import { Hono } from 'hono';
import { router } from '../api/router';
import { AuthService } from '../services/authService';
import { PIN_MAX_ATTEMPTS } from '../services/pinService';
import { UserRole } from '../types';
import { TEST_PASSWORD, nairobi, resetAll, seedUser, startD1 } from './d1Harness';

const JWT_SECRET = 'phase1-local-d1-test-secret-minimum-32-chars';
const PIN = '4826';

let mf: Miniflare;
let db: D1Database;

beforeAll(async () => {
  ({ mf, db } = await startD1('phase1-routes'));
}, 60_000);
afterAll(async () => mf?.dispose());

beforeEach(async () => {
  await resetAll(db);
  await seedUser(db, 'admin-1', { role: 'ADMIN_LEVEL_1' });
  await seedUser(db, 'auditor-1', { role: 'ADMIN_LEVEL_2' });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    throw new Error(`Unexpected network call: ${String(input)}`);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeApp() {
  const kv = { put: vi.fn(), get: vi.fn().mockResolvedValue(null), delete: vi.fn() };
  const env = { DB: db, SESSIONS: kv, CACHE: kv, JWT_SECRET, ENVIRONMENT: 'test', EMAIL_QUEUE: { send: vi.fn() }, SMS_QUEUE: { send: vi.fn() } };
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as any).env = env;
    await next();
  });
  app.route('/', router);
  return app;
}

const token = (id: string, role: UserRole) =>
  new AuthService(JWT_SECRET, {} as any).generateAccessToken(id, `${id}@example.com`, role);

async function call(app: Hono, method: string, path: string, as: [string, UserRole] | null, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (as) headers.Authorization = `Bearer ${token(...as)}`;
  const res = await app.request(`/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

const ADMIN: [string, UserRole] = ['admin-1', UserRole.ADMIN_LEVEL_1];
const AUDITOR: [string, UserRole] = ['auditor-1', UserRole.ADMIN_LEVEL_2];
const S = (id: string): [string, UserRole] => [id, UserRole.STUDENT];

/** Drive a student to ready-to-withdraw purely through the API. */
async function onboard(app: Hono, id: string, phone = '0712345678') {
  expect((await call(app, 'POST', '/allowances/me/pin', S(id), { password: TEST_PASSWORD, pin: PIN })).status).toBe(201);
  expect((await call(app, 'PUT', '/allowances/me/payout-number', S(id), { phone, pin: PIN })).status).toBe(200);
  expect((await call(app, 'POST', `/allowances/students/${id}/payout-number/verify`, ADMIN, { phone })).status).toBe(200);
  const created = await call(app, 'POST', '/allowances', ADMIN, { studentId: id });
  expect(created.status).toBe(201);
  return created.json.data.id as string;
}

describe('student withdrawal over HTTP', () => {
  it('full happy path: summary, withdraw, ledger, audit; no network calls', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 8, 10));
    const app = makeApp();
    await seedUser(db, 's1');
    await onboard(app, 's1');

    const before = await call(app, 'GET', '/allowances/me', S('s1'));
    expect(before.status).toBe(200);
    expect(before.json.data).toMatchObject({ approved: true, balanceCents: 600_000, canWithdraw: true, pin: { set: true, locked: false } });

    const w = await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN });
    expect(w.status).toBe(201);
    expect(w.json.data.withdrawal).toMatchObject({ amount_cents: 600_000, status: 'QUEUED' });
    // Not the local demo: no provider, nothing is sent, the payout just waits.
    expect(w.json.data.payout.status).toBe('QUEUED');
    expect(w.json.data.payoutsDisabledReason).toBe('MOCK_NOT_ALLOWED');

    const after = await call(app, 'GET', '/allowances/me', S('s1'));
    expect(after.json.data.balanceCents).toBe(0);
    expect(after.json.data.canWithdraw).toBe(false);
    expect(after.json.data.withdrawalThisMonth.id).toBe(w.json.data.withdrawal.id);

    const ledger = await call(app, 'GET', '/allowances/me/ledger', S('s1'));
    expect(ledger.json.data.map((e: any) => e.entry_type)).toEqual(['MONTHLY_CREDIT', 'WITHDRAWAL_DEBIT']);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('double tap and 15 parallel taps produce one withdrawal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 8, 10));
    const app = makeApp();
    await seedUser(db, 's1');
    await onboard(app, 's1');
    const results = await Promise.all(
      Array.from({ length: 15 }, () => call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN }))
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(14);
    const n = await db.prepare('SELECT COUNT(*) n FROM allowance_withdrawals').first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it('window edges over HTTP (Nairobi 5th 23:59:59 closed, 6th 00:00 open)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 1, 10));
    const app = makeApp();
    await seedUser(db, 's1');
    await onboard(app, 's1');
    vi.setSystemTime(nairobi(2027, 2, 5, 23, 59, 59));
    const closed = await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN });
    expect(closed.status).toBe(403);
    expect(closed.json.error.code).toBe('OUTSIDE_WINDOW');
    vi.setSystemTime(nairobi(2027, 2, 6, 0, 0, 0));
    expect((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN })).status).toBe(201);
  });

  it('month rollover: a new month allows a new withdrawal of the new credit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 8, 10));
    const app = makeApp();
    await seedUser(db, 's1');
    await onboard(app, 's1');
    expect((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN })).status).toBe(201);
    vi.setSystemTime(nairobi(2027, 3, 6, 0, 0, 1));
    const w = await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN });
    expect(w.status).toBe(201);
    expect(w.json.data.withdrawal.amount_cents).toBe(600_000);
    expect(w.json.data.withdrawal.period).toBe('2027-03');
  });

  it('unapproved, pending and paused students are refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 8, 10));
    const app = makeApp();

    await seedUser(db, 'legacy', { approved: false }); // ACTIVE but never explicitly approved
    const create = await call(app, 'POST', '/allowances', ADMIN, { studentId: 'legacy' });
    expect(create.status).toBe(403);
    expect(create.json.error.code).toBe('NOT_APPROVED');

    await seedUser(db, 'pending', { status: 'PENDING', approved: false });
    expect((await call(app, 'POST', '/allowances', ADMIN, { studentId: 'pending' })).json.error.code).toBe('ACCOUNT_NOT_ACTIVE');

    await seedUser(db, 's1');
    const id = await onboard(app, 's1');
    expect((await call(app, 'POST', `/allowances/${id}/pause`, ADMIN, {})).status).toBe(400); // reason required
    expect((await call(app, 'POST', `/allowances/${id}/pause`, ADMIN, { reason: 'term break review' })).status).toBe(200);
    const paused = await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN });
    expect(paused.status).toBe(403);
    expect(paused.json.error.code).toBe('ALLOWANCE_PAUSED');
    expect(paused.json.error.details.reason).toBe('term break review');
    expect((await call(app, 'POST', `/allowances/${id}/resume`, ADMIN, {})).status).toBe(200);
    expect((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN })).status).toBe(201);
  });

  it('PIN lockout over HTTP and admin reset', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 8, 10));
    const app = makeApp();
    await seedUser(db, 's1');
    await onboard(app, 's1');
    const codes: string[] = [];
    for (let i = 0; i < PIN_MAX_ATTEMPTS; i++) {
      codes.push((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: '9999' })).json.error.code);
    }
    expect(codes.slice(0, -1).every((c) => c === 'PIN_INVALID')).toBe(true);
    expect(codes[codes.length - 1]).toBe('PIN_LOCKED');
    const locked = await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN });
    expect(locked.status).toBe(423);

    expect((await call(app, 'POST', '/allowances/students/s1/pin/reset', ADMIN, { reason: 'forgot' })).status).toBe(200);
    expect((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN })).json.error.code).toBe('PIN_NOT_SET');
    expect((await call(app, 'POST', '/allowances/me/pin', S('s1'), { password: TEST_PASSWORD, pin: '5937' })).status).toBe(201);
    expect((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: '5937' })).status).toBe(201);
  });

  it('changing the payout number requires re-verification', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 8, 10));
    const app = makeApp();
    await seedUser(db, 's1');
    await onboard(app, 's1');
    expect((await call(app, 'PUT', '/allowances/me/payout-number', S('s1'), { phone: '0798765432', pin: PIN })).json.data.verified).toBe(false);
    expect((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN })).json.error.code).toBe('PAYOUT_NUMBER_NOT_VERIFIED');
    expect((await call(app, 'POST', '/allowances/students/s1/payout-number/verify', ADMIN, { phone: '0712345678' })).status).toBe(409);
    expect((await call(app, 'POST', '/allowances/students/s1/payout-number/verify', ADMIN, { phone: '0798765432' })).status).toBe(200);
    expect((await call(app, 'POST', '/allowances/students/s1/payout-number/unverify', ADMIN, { reason: 'number disputed' })).status).toBe(200);
    expect((await call(app, 'POST', '/allowances/me/withdraw', S('s1'), { pin: PIN })).json.error.code).toBe('PAYOUT_NUMBER_NOT_VERIFIED');
    const audit = await db.prepare("SELECT metadata FROM audit_logs WHERE action = 'PAYOUT_NUMBER_SET' ORDER BY timestamp DESC").first<{ metadata: string }>();
    expect(audit?.metadata).not.toContain('798765432'); // masked
  });
});

describe('admin settings and approval over HTTP', () => {
  it('admin changes amount and window; audit row written', async () => {
    const app = makeApp();
    const r = await call(app, 'PUT', '/allowances/settings', ADMIN, { upkeepMonthlyKes: 6500, windowStartDay: 5, windowEndDay: 12 });
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ upkeepMonthlyCents: 650_000, upkeepMonthlyKes: 6500, windowStartDay: 5, windowEndDay: 12 });
    expect((await call(app, 'PUT', '/allowances/settings', ADMIN, { windowStartDay: 20, windowEndDay: 10 })).status).toBe(400);
    expect((await call(app, 'PUT', '/allowances/settings', ADMIN, { upkeepMonthlyKes: 6000.5 })).status).toBe(400);
    const n = await db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action = 'ALLOWANCE_SETTINGS_CHANGED'").first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it('confirm-approval explicitly approves a legacy ACTIVE student, once', async () => {
    const app = makeApp();
    await seedUser(db, 'legacy', { approved: false });
    const r = await call(app, 'POST', '/users/legacy/confirm-approval', ADMIN);
    expect(r.status).toBe(200);
    expect(r.json.data.approvedAt).toBeTruthy();
    expect(r.json.data.approvedById).toBe('admin-1');
    expect((await call(app, 'POST', '/users/legacy/confirm-approval', ADMIN)).json.error.code).toBe('ALREADY_APPROVED');
    expect((await call(app, 'POST', '/users/admin-1/confirm-approval', ADMIN)).json.error.code).toBe('NOT_A_STUDENT');
    expect((await call(app, 'POST', '/allowances', ADMIN, { studentId: 'legacy' })).status).toBe(201);
  });

  it('enforces roles: students cannot use admin routes, auditors cannot change money', async () => {
    const app = makeApp();
    await seedUser(db, 's1');
    expect((await call(app, 'PUT', '/allowances/settings', S('s1'), { upkeepMonthlyKes: 99999 })).status).toBe(403);
    expect((await call(app, 'POST', '/allowances', S('s1'), { studentId: 's1' })).status).toBe(403);
    expect((await call(app, 'POST', '/users/s1/confirm-approval', S('s1'))).status).toBe(403);
    expect((await call(app, 'POST', '/allowances/students/s1/payout-number/verify', S('s1'), { phone: '0712345678' })).status).toBe(403);
    expect((await call(app, 'PUT', '/allowances/settings', AUDITOR, { upkeepMonthlyKes: 1 })).status).toBe(403);
    expect((await call(app, 'POST', '/allowances/me/withdraw', ADMIN, { pin: PIN })).status).toBe(403);
    expect((await call(app, 'GET', '/allowances/me', null)).status).toBe(401);
  });
});

describe('pinHash is never returned', () => {
  it('no user-facing endpoint leaks pin_hash, pinHash or the hash value', async () => {
    const app = makeApp();
    await seedUser(db, 's1');
    expect((await call(app, 'POST', '/allowances/me/pin', S('s1'), { password: TEST_PASSWORD, pin: PIN })).status).toBe(201);
    const stored = (await db.prepare('SELECT pin_hash FROM users WHERE id = ?').bind('s1').first<{ pin_hash: string }>())!.pin_hash;
    expect(stored).toMatch(/^pbkdf2-sha256\$/);

    const login = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 's1@example.com', password: TEST_PASSWORD }),
    });
    const responses = [
      await login.text(),
      (await call(app, 'GET', '/users', ADMIN)).text,
      (await call(app, 'GET', '/users/s1', ADMIN)).text,
      (await call(app, 'GET', '/users/s1', S('s1'))).text,
      (await call(app, 'GET', '/users/pending', ADMIN)).text,
      (await call(app, 'GET', '/auth/me', S('s1'))).text,
      (await call(app, 'PATCH', '/users/s1', ADMIN, { firstName: 'Renamed' })).text,
      (await call(app, 'POST', '/users/s1/confirm-approval', ADMIN)).text,
      (await call(app, 'GET', '/allowances/me', S('s1'))).text,
      (await call(app, 'GET', '/allowances/students/s1', ADMIN)).text,
      (await call(app, 'GET', '/allowances', ADMIN)).text,
    ];
    expect(login.status).toBe(200);
    for (const text of responses) {
      expect(text).not.toMatch(/pin_?hash/i);
      expect(text).not.toContain(stored);
      expect(text).not.toMatch(/password_?hash/i);
    }
    const one = JSON.parse(responses[2]).data;
    expect(one.hasPin).toBe(true);
  });
});
