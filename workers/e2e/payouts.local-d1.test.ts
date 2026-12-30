/**
 * Payout boundary and mock provider on a real local D1.
 * Covers: demo guard, SIMULATED marking, double taps, timeout (never resent), awaiting funds,
 * failure reversal, demo clock. No network: any fetch fails the test.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { Miniflare } from 'miniflare';
import { Hono } from 'hono';
import { router } from '../api/router';
import { AuthService } from '../services/authService';
import { AllowanceService } from '../services/allowanceService';
import { PayoutService } from '../services/payoutService';
import { PinService } from '../services/pinService';
import { MOCK_FEE_CENTS, selectPayoutProvider } from '../services/providers/payouts';
import { isLocalDemo } from '../utils/runtime';
import { UserRole } from '../types';
import { DEMO_ENV, META, TEST_PASSWORD, installMockProvider, mockFloat, nairobi, resetAll, seedUser, startD1 } from './d1Harness';

const JWT_SECRET = 'payouts-local-d1-test-secret-minimum-32-chars';
const PIN = '4826';
let mf: Miniflare;
let db: D1Database;

beforeAll(async () => {
  ({ mf, db } = await startD1('payouts'));
}, 60_000);
afterAll(async () => mf?.dispose());
beforeEach(async () => {
  await resetAll(db);
  await installMockProvider(db, 10_000_000); // KSh 100,000 simulated float
  await seedUser(db, 'admin-1', { role: 'ADMIN_LEVEL_1' });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (i) => {
    throw new Error(`Unexpected network call: ${String(i)}`);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const one = <T = any>(sql: string, ...b: unknown[]) => db.prepare(sql).bind(...b).first<T>();
const count = async (sql: string, ...b: unknown[]) => (await one<{ n: number }>(sql, ...b))?.n ?? 0;

async function ready(id: string, phone: string, start: Date) {
  const svc = new AllowanceService(db);
  await seedUser(db, id);
  await new PinService(db).setPin(id, TEST_PASSWORD, PIN, META, start);
  await svc.setPayoutNumber(id, phone, PIN, META, start);
  await svc.verifyPayoutNumber('admin-1', id, phone, META, start);
  return svc.createAllowance('admin-1', id, META, start);
}

const demoPayouts = () => new PayoutService(db, selectPayoutProvider({ DB: db, ...DEMO_ENV }));

// ─── Guard ──────────────────────────────────────────────────────────────────

describe('mock can never run outside the local demo', () => {
  const cases: Array<[string, Record<string, string | undefined>, string | undefined, boolean]> = [
    ['local demo', { DEMO_MODE: 'local', ENVIRONMENT: 'development' }, 'http://localhost:8787/x', true],
    ['127.0.0.1', { DEMO_MODE: 'local' }, 'http://127.0.0.1:8787/x', true],
    ['no DEMO_MODE (default deploy)', { ENVIRONMENT: 'development' }, 'http://localhost:8787/x', false],
    ['DEMO_MODE wrong value', { DEMO_MODE: 'true' }, 'http://localhost:8787/x', false],
    ['production env', { DEMO_MODE: 'local', ENVIRONMENT: 'production' }, 'http://localhost:8787/x', false],
    ['live Paystack key present', { DEMO_MODE: 'local', PAYSTACK_SECRET_KEY: 'sk_live_x' }, 'http://localhost:8787/x', false],
    ['public host', { DEMO_MODE: 'local' }, 'https://financial-transparency-api.morgan-ent.workers.dev/x', false],
    ['workers.dev lookalike', { DEMO_MODE: 'local' }, 'https://localhost.evil.example/x', false],
  ];
  for (const [name, env, url, expected] of cases) {
    it(`${name}: ${expected ? 'allowed' : 'refused'}`, () => {
      expect(isLocalDemo(env, url)).toBe(expected);
      const sel = selectPayoutProvider({ DB: db, ...env }, url);
      expect(!!sel.provider).toBe(expected);
    });
  }

  it('any non-mock provider (e.g. paystack) is disabled: integration not built', () => {
    const sel = selectPayoutProvider({ DB: db, DEMO_MODE: 'local', PAYOUT_PROVIDER: 'paystack' }, 'http://localhost/x');
    expect(sel.provider).toBeNull();
    expect(sel.disabledReason).toBe('PROVIDER_NOT_INTEGRATED');
  });

  it('wrangler.toml never enables the demo', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const toml = fs.readFileSync(path.resolve(__dirname, '../wrangler.toml'), 'utf8');
    expect(toml).not.toMatch(/DEMO_MODE/);
    expect(toml).not.toMatch(/PAYOUT_PROVIDER\s*=\s*"mock"/);
  });

  it('a disabled provider leaves the payout QUEUED and the float untouched', async () => {
    await ready('s1', '0712345678', nairobi(2027, 2, 1));
    const w: any = await new AllowanceService(db).requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8));
    const prod = new PayoutService(db, selectPayoutProvider({ DB: db, ENVIRONMENT: 'production' }));
    const out = await prod.process(w.payout_id);
    expect(out.payout.status).toBe('QUEUED');
    expect(out.disabledReason).toBe('MOCK_NOT_ALLOWED');
    expect(await prod.processPending()).toMatchObject({ disabled: true });
    expect(await mockFloat(db)).toBe(10_000_000);
  });
});

// ─── Mock payouts ───────────────────────────────────────────────────────────

describe('mock payouts (SIMULATED)', () => {
  it('pays once, marks simulated, organisation pays the fee', async () => {
    await ready('s1', '0712345678', nairobi(2027, 2, 1));
    const w: any = await new AllowanceService(db).requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8));
    const out = await demoPayouts().process(w.payout_id, nairobi(2027, 2, 8));
    expect(out.payout).toMatchObject({ status: 'PAID', simulated: 1, provider: 'mock', fee_cents: MOCK_FEE_CENTS, amount_cents: 600_000 });
    expect(out.payout.provider_ref).toMatch(/^SIM-/);
    expect(await mockFloat(db)).toBe(10_000_000 - 600_000 - MOCK_FEE_CENTS);
    expect((await one<any>('SELECT status FROM allowance_withdrawals WHERE id = ?', w.id)).status).toBe('PAID');
    // Processing again does nothing.
    await demoPayouts().process(w.payout_id);
    await demoPayouts().processPending();
    expect(await mockFloat(db)).toBe(10_000_000 - 600_000 - MOCK_FEE_CENTS);
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'PAYOUT_PAID'")).toBe(1);
  });

  it('15 concurrent process calls for one payout pay exactly once', async () => {
    await ready('s1', '0712345678', nairobi(2027, 2, 1));
    const w: any = await new AllowanceService(db).requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8));
    await Promise.all(Array.from({ length: 15 }, () => demoPayouts().process(w.payout_id)));
    expect(await count('SELECT COUNT(*) n FROM demo_mock_transfers')).toBe(1);
    expect(await mockFloat(db)).toBe(10_000_000 - 600_000 - MOCK_FEE_CENTS);
    expect((await one<any>('SELECT status, attempts FROM payouts WHERE id = ?', w.payout_id))).toMatchObject({ status: 'PAID', attempts: 1 });
  });

  it('timeout stays PROCESSING, is never resent, and a status check settles it', async () => {
    await ready('s1', '0711119999', nairobi(2027, 2, 1)); // mock: transfer made, response lost
    const w: any = await new AllowanceService(db).requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8));
    const first = await demoPayouts().process(w.payout_id);
    expect(first.payout.status).toBe('PROCESSING');
    expect(first.payout.last_error).toMatch(/never resent/);
    // Retrying process() must not send again.
    await demoPayouts().process(w.payout_id);
    expect(await count('SELECT COUNT(*) n FROM demo_mock_transfers')).toBe(1);
    expect((await one<any>('SELECT attempts FROM payouts WHERE id = ?', w.payout_id)).attempts).toBe(1);
    // The queue run reconciles it.
    await demoPayouts().processPending();
    expect((await one<any>('SELECT status FROM payouts WHERE id = ?', w.payout_id)).status).toBe('PAID');
    expect(await mockFloat(db)).toBe(10_000_000 - 600_000 - MOCK_FEE_CENTS);
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'PAYOUT_UNCERTAIN'")).toBe(1);
  });

  it('low float: AWAITING_FUNDS, nothing sent; topped up, it pays', async () => {
    await installMockProvider(db, 500_000); // KSh 5,000 < 6,000 + fee
    await ready('s1', '0712345678', nairobi(2027, 2, 1));
    const w: any = await new AllowanceService(db).requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8));
    const out = await demoPayouts().process(w.payout_id);
    expect(out.payout.status).toBe('AWAITING_FUNDS');
    expect(await count('SELECT COUNT(*) n FROM demo_mock_transfers')).toBe(0);
    const funding = await demoPayouts().funding();
    expect(funding).toMatchObject({ level: 'SHORTFALL', awaitingFundsCount: 1, simulated: true });
    expect(funding.shortfallNowCents).toBe(600_000 + MOCK_FEE_CENTS - 500_000);

    await db.prepare('UPDATE demo_mock_float SET balance_cents = 1000000 WHERE id = 1').run();
    expect((await demoPayouts().processPending()).paid).toBe(1);
    expect((await one<any>('SELECT status FROM payouts WHERE id = ?', w.payout_id)).status).toBe('PAID');
  });

  it('failed payout returns the money to the balance, once; the student can withdraw again', async () => {
    const a = await ready('s1', '0711110000', nairobi(2027, 2, 1)); // mock: invalid account
    const svc = new AllowanceService(db);
    const w: any = await svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 8));
    const out = await demoPayouts().process(w.payout_id);
    expect(out.payout.status).toBe('FAILED');
    expect(await svc.getBalanceCents(a.id)).toBe(600_000);
    await demoPayouts().processPending();
    expect(await count("SELECT COUNT(*) n FROM ledger_entries WHERE entry_type = 'WITHDRAWAL_REVERSAL'")).toBe(1);
    expect(await mockFloat(db)).toBe(10_000_000);
    // The month is free again (withdrawal FAILED), so after fixing the number a new withdrawal works.
    await svc.setPayoutNumber('s1', '0712345678', PIN, META, nairobi(2027, 2, 8));
    await svc.verifyPayoutNumber('admin-1', 's1', '0712345678', META, nairobi(2027, 2, 8));
    const w2: any = await svc.requestWithdrawal('s1', PIN, META, nairobi(2027, 2, 9));
    expect(w2.amount_cents).toBe(600_000);
    expect(w2.payout_id).not.toBe(w.payout_id);
    expect((await demoPayouts().process(w2.payout_id)).payout.status).toBe('PAID');
  });

  it('funding warning: LOW when this month’s upkeep would exceed the float', async () => {
    await installMockProvider(db, 1_000_000); // KSh 10,000
    await ready('s1', '0712345678', nairobi(2027, 2, 1));
    await ready('s2', '0798765432', nairobi(2027, 2, 1));
    const f = await demoPayouts().funding();
    expect(f.upkeepStudentsWithBalance).toBe(2);
    expect(f.level).toBe('LOW');
    expect(f.shortfallMonthCents).toBe(2 * (600_000 + MOCK_FEE_CENTS) - 1_000_000);
  });
});

// ─── HTTP in the local demo ─────────────────────────────────────────────────

function kv() {
  const m = new Map<string, string>();
  return {
    get: vi.fn(async (k: string) => m.get(k) ?? null),
    put: vi.fn(async (k: string, v: string) => void m.set(k, v)),
    delete: vi.fn(async (k: string) => void m.delete(k)),
  };
}

function makeApp(extra: Record<string, unknown> = {}) {
  const store = kv();
  const env = { DB: db, SESSIONS: store, CACHE: undefined as any, DEMO_CACHE: store, JWT_SECRET, ENVIRONMENT: 'development', ...extra };
  // CACHE drives the rate limiter too; give the demo clock its own KV but keep the limiter off.
  env.CACHE = { ...store, get: async (k: string, type?: string) => (k.startsWith('ratelimit:') ? null : store.get(k)) } as any;
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as any).env = env;
    await next();
  });
  app.route('/', router);
  return app;
}

const token = (id: string, role: UserRole) => new AuthService(JWT_SECRET, {} as any).generateAccessToken(id, `${id}@example.com`, role);
async function call(app: Hono, method: string, p: string, as: [string, UserRole] | null, body?: unknown, host = 'http://localhost') {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (as) headers.Authorization = `Bearer ${token(...as)}`;
  const res = await app.request(`${host}/api/v1${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const ADMIN: [string, UserRole] = ['admin-1', UserRole.ADMIN_LEVEL_1];

describe('demo routes over HTTP', () => {
  it('demo clock lets the window be shown on any real day; withdrawal is paid SIMULATED', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nairobi(2027, 2, 20, 10)); // real day outside the window
    const app = makeApp({ DEMO_MODE: 'local' });
    await ready('s1', '0712345678', nairobi(2027, 2, 1));

    const closed = await call(app, 'POST', '/allowances/me/withdraw', ['s1', UserRole.STUDENT], { pin: PIN });
    expect(closed.json.error.code).toBe('OUTSIDE_WINDOW');

    const clock = await call(app, 'PUT', '/demo/clock', ADMIN, { date: '2027-02-08', time: '09:30' });
    expect(clock.status).toBe(200);
    expect(clock.json.data.nairobiDay).toBe(8);
    expect((await call(app, 'GET', '/demo/status', null)).json.data).toMatchObject({ demo: true, simulatedPayments: true, nairobiDay: 8 });

    const w = await call(app, 'POST', '/allowances/me/withdraw', ['s1', UserRole.STUDENT], { pin: PIN });
    expect(w.status).toBe(201);
    expect(w.json.data.payout).toMatchObject({ status: 'PAID', simulated: 1 });

    const hist = await call(app, 'GET', '/allowances/me/withdrawals', ['s1', UserRole.STUDENT]);
    expect(hist.json.data[0]).toMatchObject({ payout_status: 'PAID', simulated: 1 });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('outside the demo the demo endpoints do not exist and status says demo: false', async () => {
    const app = makeApp(); // no DEMO_MODE
    expect((await call(app, 'GET', '/demo/status', null)).json.data).toEqual({ demo: false });
    expect((await call(app, 'PUT', '/demo/clock', ADMIN, { date: '2027-02-08' })).status).toBe(404);
    expect((await call(app, 'PUT', '/demo/float', ADMIN, { balanceKes: 1 })).status).toBe(404);
    // Even with DEMO_MODE, a public host is refused.
    const pub = makeApp({ DEMO_MODE: 'local' });
    const host = 'https://financial-transparency-api.morgan-ent.workers.dev';
    expect((await call(pub, 'PUT', '/demo/clock', ADMIN, { date: '2027-02-08' }, host)).status).toBe(404);
    expect((await call(pub, 'GET', '/demo/status', null, undefined, host)).json.data).toEqual({ demo: false });
  });

  it('students cannot touch the clock, float or payout queue', async () => {
    const app = makeApp({ DEMO_MODE: 'local' });
    await seedUser(db, 's1');
    const S: [string, UserRole] = ['s1', UserRole.STUDENT];
    expect((await call(app, 'PUT', '/demo/clock', S, { date: '2027-02-08' })).status).toBe(403);
    expect((await call(app, 'PUT', '/demo/float', S, { balanceKes: 1 })).status).toBe(403);
    expect((await call(app, 'POST', '/payouts/process', S)).status).toBe(403);
    expect((await call(app, 'GET', '/payouts/funding', S)).status).toBe(403);
  });

  it('admin funding endpoint reports simulated float and level', async () => {
    const app = makeApp({ DEMO_MODE: 'local' });
    const f = await call(app, 'GET', '/payouts/funding', ADMIN);
    expect(f.json.data).toMatchObject({ provider: 'mock', simulated: true, level: 'OK' });
    const prod = makeApp();
    expect((await call(prod, 'GET', '/payouts/funding', ADMIN)).json.data).toMatchObject({ provider: null, level: 'DISABLED', payoutsDisabledReason: 'MOCK_NOT_ALLOWED' });
  });
});
