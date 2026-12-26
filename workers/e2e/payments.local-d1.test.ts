/**
 * Phase 0 verification against a REAL local D1 database (Miniflare / workerd),
 * not mocks. The project's own migrations create the schema, and the real
 * PaymentService, NotificationService, audit logging, router and JWT auth run
 * on top of it. Only the payment provider (never called by these paths) and the
 * queue producers are stubbed.
 *
 * No network calls, no real money, no production data.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { Miniflare } from 'miniflare';
import fs from 'fs';
import path from 'path';
import { Hono } from 'hono';

import { router } from '../api/router';
import { AuthService } from '../services/authService';
import { PaymentService } from '../services/paymentService';
import { aggregateStats } from '../services/publicStatsService';
import { UserRole } from '../types';

const JWT_SECRET = 'local-d1-test-secret-key-minimum-32-characters-long';
const PAYSTACK_TEST_KEY = 'sk_test_local_only_not_a_real_key';
const MIGRATIONS = [
  '0001_initial_schema.sql',
  '0002_notifications_read_at.sql',
  '0002_donations_table.sql',
  '0003_add_superadmin_role.sql',
];

let mf: Miniflare;
let db: D1Database;

const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function statementsOf(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function applyMigrations() {
  for (const file of MIGRATIONS) {
    const sql = fs.readFileSync(path.resolve(__dirname, '../db/migrations', file), 'utf8');
    for (const statement of statementsOf(sql)) {
      await db.prepare(statement).run();
    }
  }
}

async function resetData() {
  for (const table of [
    'notifications',
    'audit_logs',
    'status_changes',
    'comments',
    'document_access',
    'documents',
    'transactions',
    'requests',
    'donations',
    'public_statistics',
    'users',
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
}

async function one<T = any>(sql: string, ...binds: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...binds).first()) as T | null;
}
async function count(sql: string, ...binds: unknown[]): Promise<number> {
  const row = await one<{ n: number }>(sql, ...binds);
  return row?.n ?? 0;
}

async function seedUser(id: string, role: UserRole, status = 'ACTIVE') {
  await db
    .prepare(
      `INSERT INTO users (id, email, phone, password_hash, role, first_name, last_name, account_status)
       VALUES (?, ?, ?, 'x', ?, ?, 'Tester', ?)`,
    )
    .bind(id, `${id}@example.com`, `+2547${Math.floor(10000000 + Math.random() * 89999999)}`, role, id, status)
    .run();
}

async function seedRequest(id: string, studentId: string, status = 'VERIFIED', amount = 5000) {
  await db
    .prepare(
      `INSERT INTO requests (id, student_id, type, amount, reason, status, submitted_at)
       VALUES (?, ?, 'SCHOOL_FEES', ?, 'fees', ?, ?)`,
    )
    .bind(id, studentId, amount, status, now())
    .run();
}

async function seedTransaction(id: string, requestId: string, trackingId: string, status = 'pending', amount = 5000) {
  await db
    .prepare(
      `INSERT INTO transactions (id, request_id, amount, currency, mpesa_transaction_id, phone_number, status, initiated_at, metadata)
       VALUES (?, ?, ?, 'KES', ?, '254712345678', ?, ?, '{}')`,
    )
    .bind(id, requestId, amount, trackingId, status, now(), )
    .run();
}

/** student-1 owns req-1, which has a pending payout txn-1 tracked as `trk-1`. */
async function seedPendingPayout() {
  await seedUser('student-1', UserRole.STUDENT);
  await seedRequest('req-1', 'student-1');
  await seedTransaction('txn-1', 'req-1', 'trk-1');
}

function makeEnv() {
  const kv = { put: vi.fn(), get: vi.fn().mockResolvedValue(null), delete: vi.fn() };
  return {
    DB: db,
    SESSIONS: kv,
    CACHE: kv,
    JWT_SECRET,
    PAYMENT_PROVIDER: 'paystack',
    PAYSTACK_SECRET_KEY: PAYSTACK_TEST_KEY,
    INTASEND_WEBHOOK_CHALLENGE: 'challenge',
    EMAIL_QUEUE: { send: vi.fn() },
    SMS_QUEUE: { send: vi.fn() },
    ENVIRONMENT: 'test',
  };
}

function makeCtx() {
  return { env: makeEnv(), req: { header: () => undefined } } as any;
}

function makeApp() {
  const env = makeEnv();
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as any).env = env;
    await next();
  });
  app.route('/', router);
  return app;
}

function bearer(userId: string, role: UserRole) {
  const token = new AuthService(JWT_SECRET, makeEnv().SESSIONS as any).generateAccessToken(
    userId,
    `${userId}@example.com`,
    role,
  );
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

const successCallback = (trackingId = 'trk-1') => ({
  tracking_id: trackingId,
  status: 'SUCCESSFUL',
  status_code: 'TS100',
  transactions: [{ status: 'SUCCESSFUL', status_code: 'TS100', provider_reference: 'RCPT123' }],
});
const failureCallback = (trackingId = 'trk-1') => ({
  tracking_id: trackingId,
  status: 'FAILED',
  status_code: 'TS200',
  transactions: [{ status: 'FAILED', status_code: 'TS200', status_description: 'Insufficient funds' }],
});

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: 'phase0-local-db' },
  });
  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  await applyMigrations();
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

beforeEach(async () => {
  await resetData();
  vi.restoreAllMocks();
});

// ─── 0. Sanity: this really is D1 reporting row counts ──────────────────────

describe('local D1 sanity', () => {
  it('has the migrated tables', async () => {
    const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const names = (tables.results as any[]).map((r) => r.name);
    for (const t of ['users', 'requests', 'transactions', 'audit_logs', 'notifications', 'donations']) {
      expect(names).toContain(t);
    }
  });

  it('reports meta.changes = 1 then 0 for a repeated conditional UPDATE', async () => {
    await seedPendingPayout();
    const first = await db.prepare("UPDATE transactions SET status='completed' WHERE id='txn-1' AND status='pending'").run();
    const second = await db.prepare("UPDATE transactions SET status='completed' WHERE id='txn-1' AND status='pending'").run();
    expect(first.meta.changes).toBe(1);
    expect(second.meta.changes).toBe(0);
  });
});

// ─── 1. Duplicate and simultaneous webhooks (service level) ─────────────────

describe('webhooks on real D1: duplicates and races', () => {
  async function snapshot() {
    return {
      tx: await one<any>('SELECT * FROM transactions WHERE id = ?', 'txn-1'),
      req: await one<any>('SELECT * FROM requests WHERE id = ?', 'req-1'),
      notifications: await count('SELECT COUNT(*) n FROM notifications'),
      completedAudits: await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'PAYMENT_COMPLETED'"),
      failedAudits: await count("SELECT COUNT(*) n FROM audit_logs WHERE action = 'PAYMENT_FAILED'"),
    };
  }

  it('a single success webhook settles the payout once', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());

    await svc.handleCallback(successCallback(), makeCtx());

    const s = await snapshot();
    expect(s.tx.status).toBe('completed');
    expect(s.tx.completed_at).toBeGreaterThan(0);
    expect(s.tx.mpesa_receipt_number).toBe('RCPT123');
    expect(s.req.status).toBe('PAID');
    expect(s.req.paid_at).toBeGreaterThan(0);
    expect(s.notifications).toBe(2); // one email + one SMS
    expect(s.completedAudits).toBe(1);
  });

  it('a repeated success webhook changes nothing (timestamps, notifications, audit)', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());

    await svc.handleCallback(successCallback(), makeCtx());
    const before = await snapshot();

    await sleep(1200); // timestamps are in whole seconds
    await svc.handleCallback(successCallback(), makeCtx());
    await svc.handleCallback(successCallback(), makeCtx());
    const after = await snapshot();

    expect(after.tx.completed_at).toBe(before.tx.completed_at);
    expect(after.req.paid_at).toBe(before.req.paid_at);
    expect(after.notifications).toBe(2);
    expect(after.completedAudits).toBe(1);
  });

  it('10 simultaneous identical success webhooks settle exactly once', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => svc.handleCallback(successCallback(), makeCtx())),
    );

    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(0);
    const s = await snapshot();
    expect(s.tx.status).toBe('completed');
    expect(s.req.status).toBe('PAID');
    expect(s.notifications).toBe(2);
    expect(s.completedAudits).toBe(1);
    expect(s.failedAudits).toBe(0);
  });

  it('10 simultaneous identical failure webhooks record one failure and leave the request VERIFIED', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());

    await Promise.all(Array.from({ length: 10 }, () => svc.handleCallback(failureCallback(), makeCtx())));

    const s = await snapshot();
    expect(s.tx.status).toBe('failed');
    expect(s.tx.failure_reason).toBe('Insufficient funds');
    expect(s.req.status).toBe('VERIFIED');
    expect(s.failedAudits).toBe(1);
    expect(s.completedAudits).toBe(0);
    expect(s.notifications).toBe(0);
  });

  it('conflicting simultaneous success and failure webhooks end in exactly one consistent outcome', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());

    const calls = [
      ...Array.from({ length: 6 }, () => svc.handleCallback(successCallback(), makeCtx())),
      ...Array.from({ length: 6 }, () => svc.handleCallback(failureCallback(), makeCtx())),
    ];
    await Promise.all(calls);

    const s = await snapshot();
    expect(['completed', 'failed']).toContain(s.tx.status);
    expect(s.completedAudits + s.failedAudits).toBe(1);
    if (s.tx.status === 'completed') {
      expect(s.req.status).toBe('PAID');
      expect(s.notifications).toBe(2);
      expect(s.completedAudits).toBe(1);
    } else {
      expect(s.req.status).toBe('VERIFIED');
      expect(s.notifications).toBe(0);
      expect(s.failedAudits).toBe(1);
    }
  });

  it('a late failure webhook cannot downgrade a completed payout', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());
    await svc.handleCallback(successCallback(), makeCtx());

    await svc.handleCallback(failureCallback(), makeCtx());

    const s = await snapshot();
    expect(s.tx.status).toBe('completed');
    expect(s.tx.failure_reason).toBeNull();
    expect(s.req.status).toBe('PAID');
    expect(s.failedAudits).toBe(0);
  });

  it('a late success webhook cannot resurrect a failed payout', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());
    await svc.handleCallback(failureCallback(), makeCtx());

    await svc.handleCallback(successCallback(), makeCtx());

    const s = await snapshot();
    expect(s.tx.status).toBe('failed');
    expect(s.req.status).toBe('VERIFIED');
    expect(s.completedAudits).toBe(0);
    expect(s.notifications).toBe(0);
  });

  it('an unknown tracking id changes nothing', async () => {
    await seedPendingPayout();
    const svc = new PaymentService(db, makeEnv());

    await svc.handleCallback(successCallback('does-not-exist'), makeCtx());

    const s = await snapshot();
    expect(s.tx.status).toBe('pending');
    expect(s.notifications).toBe(0);
  });
});

// ─── 2. Paystack webhook route: signature + duplicates, end to end ──────────

describe('Paystack webhook route on real D1', () => {
  async function sign(body: string, key = PAYSTACK_TEST_KEY) {
    const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body));
    return Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  async function post(app: Hono, event: object, signatureKey = PAYSTACK_TEST_KEY) {
    const body = JSON.stringify(event);
    return app.request('/api/v1/payments/paystack/webhook', {
      method: 'POST',
      headers: { 'x-paystack-signature': await sign(body, signatureKey), 'Content-Type': 'application/json' },
      body,
    });
  }
  const transferSuccess = { event: 'transfer.success', data: { reference: 'trk-1', transfer_code: 'TRF_abc', status: 'success' } };

  it('rejects a bad signature with 401 and changes nothing', async () => {
    await seedPendingPayout();
    const res = await post(makeApp(), transferSuccess, 'sk_test_wrong_key');
    expect(res.status).toBe(401);
    expect((await one<any>("SELECT status FROM transactions WHERE id='txn-1'"))!.status).toBe('pending');
  });

  it('rejects a missing signature with 401', async () => {
    await seedPendingPayout();
    const res = await makeApp().request('/api/v1/payments/paystack/webhook', {
      method: 'POST',
      body: JSON.stringify(transferSuccess),
    });
    expect(res.status).toBe(401);
  });

  it('settles on a signed transfer.success, and 8 simultaneous deliveries still settle once', async () => {
    await seedPendingPayout();
    const app = makeApp();

    const responses = await Promise.all(Array.from({ length: 8 }, () => post(app, transferSuccess)));

    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect((await one<any>("SELECT status, mpesa_receipt_number r FROM transactions WHERE id='txn-1'"))).toMatchObject({
      status: 'completed',
      r: 'TRF_abc',
    });
    expect((await one<any>("SELECT status FROM requests WHERE id='req-1'"))!.status).toBe('PAID');
    expect(await count('SELECT COUNT(*) n FROM notifications')).toBe(2);
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action='PAYMENT_COMPLETED'")).toBe(1);
  });

  it('transfer.failed after transfer.success is ignored; transfer.reversed too', async () => {
    await seedPendingPayout();
    const app = makeApp();
    await post(app, transferSuccess);

    await post(app, { event: 'transfer.failed', data: { reference: 'trk-1', reason: 'late' } });
    await post(app, { event: 'transfer.reversed', data: { reference: 'trk-1', reason: 'reversed' } });

    expect((await one<any>("SELECT status FROM transactions WHERE id='txn-1'"))!.status).toBe('completed');
    expect(await count("SELECT COUNT(*) n FROM audit_logs WHERE action='PAYMENT_FAILED'")).toBe(0);
  });
});

// ─── 3. Old payout endpoint is disabled (real router, real auth, real D1) ───

describe('POST /payments/initiate is disabled', () => {
  const body = JSON.stringify({ requestId: 'req-1', phoneNumber: '+254712345678', amount: 5000 });

  for (const role of [UserRole.ADMIN_LEVEL_1, UserRole.SUPERADMIN]) {
    it(`${role} gets 410, no transaction row is created, and nothing leaves the machine`, async () => {
      await seedUser('student-1', UserRole.STUDENT);
      await seedRequest('req-1', 'student-1', 'VERIFIED');
      await seedUser('staff-1', role);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const res = await makeApp().request('/api/v1/payments/initiate', {
        method: 'POST',
        headers: bearer('staff-1', role),
        body,
      });

      expect(res.status).toBe(410);
      expect(((await res.json()) as any).error.code).toBe('PAYOUT_ENDPOINT_DISABLED');
      expect(await count('SELECT COUNT(*) n FROM transactions')).toBe(0);
      expect((await one<any>("SELECT status FROM requests WHERE id='req-1'"))!.status).toBe('VERIFIED');
      expect(fetchSpy).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });
  }

  it('students get 403 and anonymous callers 401', async () => {
    await seedUser('student-1', UserRole.STUDENT);
    const asStudent = await makeApp().request('/api/v1/payments/initiate', { method: 'POST', headers: bearer('student-1', UserRole.STUDENT), body });
    const anonymous = await makeApp().request('/api/v1/payments/initiate', { method: 'POST', body });
    expect(asStudent.status).toBe(403);
    expect(anonymous.status).toBe(401);
  });
});

// ─── 4. A student cannot read another student's payment ─────────────────────

describe('payment read access on real D1', () => {
  beforeEach(async () => {
    await seedUser('student-1', UserRole.STUDENT);
    await seedUser('student-2', UserRole.STUDENT);
    await seedUser('admin-1', UserRole.ADMIN_LEVEL_1);
    await seedUser('auditor-1', UserRole.ADMIN_LEVEL_2);
    await seedUser('super-1', UserRole.SUPERADMIN);
    await seedRequest('req-1', 'student-1');
    await seedTransaction('txn-1', 'req-1', 'trk-1', 'completed');
  });

  const get = (path: string, userId?: string, role?: UserRole) =>
    makeApp().request(path, { headers: userId ? bearer(userId, role!) : {} });

  it('the owner can read their payment by id and by request id', async () => {
    const byId = await get('/api/v1/payments/txn-1', 'student-1', UserRole.STUDENT);
    const byRequest = await get('/api/v1/payments/request/req-1', 'student-1', UserRole.STUDENT);
    expect(byId.status).toBe(200);
    expect(((await byId.json()) as any).data.id).toBe('txn-1');
    expect(byRequest.status).toBe(200);
  });

  it("another student gets 404 for both lookups and sees no payment data", async () => {
    const byId = await get('/api/v1/payments/txn-1', 'student-2', UserRole.STUDENT);
    const byRequest = await get('/api/v1/payments/request/req-1', 'student-2', UserRole.STUDENT);

    for (const res of [byId, byRequest]) {
      expect(res.status).toBe(404);
      const text = JSON.stringify(await res.json());
      expect(text).not.toContain('254712345678');
      expect(text).not.toContain('5000');
      expect(text).not.toContain('txn-1');
    }
  });

  it('the denial is indistinguishable from a payment that does not exist', async () => {
    const forbidden = await get('/api/v1/payments/txn-1', 'student-2', UserRole.STUDENT);
    const missing = await get('/api/v1/payments/no-such-payment', 'student-2', UserRole.STUDENT);
    expect(forbidden.status).toBe(missing.status);
    expect(await forbidden.json()).toEqual(await missing.json());
  });

  for (const [id, role] of [
    ['admin-1', UserRole.ADMIN_LEVEL_1],
    ['auditor-1', UserRole.ADMIN_LEVEL_2],
    ['super-1', UserRole.SUPERADMIN],
  ] as const) {
    it(`${role} can read any payment`, async () => {
      const res = await get('/api/v1/payments/txn-1', id, role);
      expect(res.status).toBe(200);
    });
  }

  it('anonymous callers get 401', async () => {
    expect((await get('/api/v1/payments/txn-1')).status).toBe(401);
    expect((await get('/api/v1/payments/request/req-1')).status).toBe(401);
  });

  it('a student cannot list all payments', async () => {
    const res = await get('/api/v1/payments', 'student-1', UserRole.STUDENT);
    expect(res.status).toBe(403);
  });
});

// ─── 5. Public statistics on real D1 ────────────────────────────────────────

describe('public statistics on real D1', () => {
  it('received = completed donations, disbursed = completed payouts', async () => {
    await seedUser('student-1', UserRole.STUDENT);
    await seedRequest('req-1', 'student-1', 'PAID', 300);
    await seedRequest('req-2', 'student-1', 'VERIFIED', 200);
    await seedTransaction('txn-1', 'req-1', 'trk-1', 'completed', 300);
    await seedTransaction('txn-2', 'req-2', 'trk-2', 'pending', 200);

    const add = (id: string, amount: number, status: string) =>
      db
        .prepare(
          `INSERT INTO donations (id, request_reference_id, amount, currency, donor_name, status, initiated_at)
           VALUES (?, ?, ?, 'KES', 'Donor', ?, ?)`,
        )
        .bind(id, `donation-${id}`, amount, status, now())
        .run();
    await add('d1', 1000, 'completed');
    await add('d2', 500, 'completed');
    await add('d3', 700, 'pending');
    await add('d4', 900, 'failed');

    const stats = await aggregateStats(db);

    expect(stats.totalReceived).toBe(1500);
    expect(stats.totalDisbursed).toBe(300);
    expect(stats.requestsApproved).toBe(1);

    const row = await one<any>('SELECT total_received r, total_disbursed d FROM public_statistics');
    expect(row).toEqual({ r: 1500, d: 300 });
  });

  it('is zero on an empty database', async () => {
    const stats = await aggregateStats(db);
    expect(stats.totalReceived).toBe(0);
    expect(stats.totalDisbursed).toBe(0);
  });
});
