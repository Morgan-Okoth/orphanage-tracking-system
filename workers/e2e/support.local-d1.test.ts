/**
 * Part B on a real local D1 + local R2: medical and fee requests, private receipts with
 * duplicate flag, review queue order, payouts (mock, SIMULATED), monthly export.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { Miniflare } from 'miniflare';
import { Hono } from 'hono';
import { router } from '../api/router';
import { AuthService } from '../services/authService';
import { AllowanceService } from '../services/allowanceService';
import { PayoutService } from '../services/payoutService';
import { PinService } from '../services/pinService';
import { SupportService } from '../services/supportService';
import { csvCell, monthlyExport } from '../services/exportService';
import { selectPayoutProvider } from '../services/providers/payouts';
import { DomainError } from '../utils/domainError';
import { UserRole } from '../types';
import { DEMO_ENV, META, TEST_PASSWORD, installMockProvider, nairobi, resetAll, seedUser, startD1 } from './d1Harness';

const JWT_SECRET = 'support-local-d1-test-secret-minimum-32-chars';
let mf: Miniflare;
let db: D1Database;
let bucket: R2Bucket;

beforeAll(async () => {
  ({ mf, db } = await startD1('support'));
  bucket = (await mf.getR2Bucket('DOCUMENTS_BUCKET')) as unknown as R2Bucket;
}, 60_000);
afterAll(async () => mf?.dispose());
beforeEach(async () => {
  await resetAll(db);
  await installMockProvider(db, 10_000_000);
  await seedUser(db, 'admin-1', { role: 'ADMIN_LEVEL_1' });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (i) => {
    throw new Error(`Unexpected network call: ${String(i)}`);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const T = nairobi(2027, 3, 10, 10);
const svc = () => new SupportService(db, bucket);
const payouts = () => new PayoutService(db, selectPayoutProvider({ DB: db, ...DEMO_ENV }));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};
const one = <T = any>(sql: string, ...b: unknown[]) => db.prepare(sql).bind(...b).first<T>();

const PDF = (tag: string) => new TextEncoder().encode(`%PDF-1.4\n% ${tag}\n%%EOF`).buffer as ArrayBuffer;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).buffer as ArrayBuffer;
const file = (data: ArrayBuffer, type = 'application/pdf', name = 'receipt.pdf') => ({ name, type, size: data.byteLength, data });

async function student(id: string, verified = true) {
  await seedUser(db, id);
  if (verified) {
    const a = new AllowanceService(db);
    await new PinService(db).setPin(id, TEST_PASSWORD, '4826', META);
    await a.setPayoutNumber(id, '0712345678', '4826', META);
    await a.verifyPayoutNumber('admin-1', id, '0712345678', META);
  }
}

async function approveAndPay(id: string, opts = {}) {
  const r = await svc().approve('admin-1', id, opts, META, T);
  return (await payouts().process(r.payoutId, T)).payout;
}

// ─── Medical ────────────────────────────────────────────────────────────────

describe('medical requests', () => {
  it('needs an approved student and a reason', async () => {
    await seedUser(db, 'legacy', { approved: false });
    await student('s1');
    expect(await code(svc().create('legacy', 'MEDICAL', 100_000, 'clinic visit for malaria', META, T))).toBe('NOT_APPROVED');
    expect(await code(svc().create('s1', 'MEDICAL', 100_000, 'short', META, T))).toBe('REASON_REQUIRED');
    expect(await code(svc().create('s1', 'MEDICAL', 0, 'clinic visit for malaria', META, T))).toBe('INVALID_AMOUNT');
  });

  it('admin approval pays the student (SIMULATED) and makes the receipt due in 7 days', async () => {
    await student('s1');
    const r = await svc().create('s1', 'MEDICAL', 250_000, 'clinic visit for malaria', META, T);
    expect(r.over_cap).toBe(0);
    const p = await approveAndPay(r.id);
    expect(p).toMatchObject({ status: 'PAID', simulated: 1, kind: 'MEDICAL', amount_cents: 250_000 });
    const after = await svc().get(r.id);
    expect(after.status).toBe('PAID');
    expect(after.receipt_status).toBe('DUE');
    expect(after.receipt_due_at! - after.paid_at!).toBe(7 * 86400);
  });

  it('KSh 4,000 monthly cap: over-cap needs a separate recorded approval', async () => {
    await student('s1');
    const a = await svc().create('s1', 'MEDICAL', 300_000, 'first clinic visit this month', META, T);
    await approveAndPay(a.id);
    const b = await svc().create('s1', 'MEDICAL', 150_000, 'follow-up visit and medicine', META, T);
    expect(b.over_cap).toBe(1);
    expect(await code(svc().approve('admin-1', b.id, {}, META, T))).toBe('OVER_CAP_APPROVAL_REQUIRED');
    const ok = await svc().approve('admin-1', b.id, { overCapNote: 'Doctor letter seen; serious case' }, META, T);
    expect(ok.request).toMatchObject({ status: 'APPROVED', over_cap_note: 'Doctor letter seen; serious case', over_cap_approved_by_id: 'admin-1' });
    // Next month starts fresh.
    const c = await svc().create('s1', 'MEDICAL', 400_000, 'new month clinic visit', META, nairobi(2027, 4, 2));
    expect(c.over_cap).toBe(0);
  });

  it('exactly KSh 4,000 is within the cap', async () => {
    await student('s1');
    const a = await svc().create('s1', 'MEDICAL', 400_000, 'clinic visit, full amount', META, T);
    expect(a.over_cap).toBe(0);
    expect(await code(svc().approve('admin-1', a.id, {}, META, T))).toBe('OK');
  });

  it('two approvals at once cannot both fit under the cap', async () => {
    await student('s1');
    const a = await svc().create('s1', 'MEDICAL', 300_000, 'clinic visit number one', META, T);
    const b = await svc().create('s1', 'MEDICAL', 300_000, 'clinic visit number two', META, T);
    const results = await Promise.all([code(svc().approve('admin-1', a.id, {}, META, T)), code(svc().approve('admin-1', b.id, {}, META, T))]);
    expect(results.sort()).toEqual(['OK', 'OVER_CAP_APPROVAL_REQUIRED']);
    expect((await one<{ n: number }>("SELECT COUNT(*) n FROM payouts WHERE kind = 'MEDICAL'"))!.n).toBe(1);
  });

  it('double-tap approval queues one payout', async () => {
    await student('s1');
    const a = await svc().create('s1', 'MEDICAL', 100_000, 'clinic visit for flu', META, T);
    const results = await Promise.all(Array.from({ length: 8 }, () => code(svc().approve('admin-1', a.id, {}, META, T))));
    expect(results.filter((r) => r === 'OK')).toHaveLength(1);
    expect((await one<{ n: number }>("SELECT COUNT(*) n FROM payouts WHERE source_id = ?", a.id))!.n).toBe(1);
  });

  it('approval needs a verified payout number; rejection needs a reason', async () => {
    await student('s1', false);
    const a = await svc().create('s1', 'MEDICAL', 100_000, 'clinic visit for flu', META, T);
    expect(await code(svc().approve('admin-1', a.id, {}, META, T))).toBe('PAYOUT_NUMBER_NOT_VERIFIED');
    expect(await code(svc().reject('admin-1', a.id, '', META, T))).toBe('REASON_REQUIRED');
    expect((await svc().reject('admin-1', a.id, 'Please use the school clinic', META, T)).status).toBe('REJECTED');
  });

  it('low funds: approved medical waits for funds, nothing sent', async () => {
    await installMockProvider(db, 1_000);
    await student('s1');
    const a = await svc().create('s1', 'MEDICAL', 100_000, 'clinic visit for flu', META, T);
    expect((await approveAndPay(a.id)).status).toBe('AWAITING_FUNDS');
    expect((await svc().get(a.id)).status).toBe('APPROVED');
  });
});

// ─── Fees ───────────────────────────────────────────────────────────────────

describe('fee requests', () => {
  it('statement required; paid to student; next fee blocked until receipt, approved only once receipt accepted', async () => {
    await student('s1');
    const f1 = await svc().create('s1', 'FEES', 1_500_000, 'Term 1 fees, Form 3', META, T);
    expect(await code(svc().approve('admin-1', f1.id, {}, META, T))).toBe('STATEMENT_REQUIRED');
    await svc().upload('s1', f1.id, 'STATEMENT', file(PDF('statement-1'), 'application/pdf', 'statement.pdf'), META, T);
    expect((await approveAndPay(f1.id)).status).toBe('PAID');
    const paid = await svc().get(f1.id);
    expect(paid.receipt_status).toBe('DUE');
    expect(paid.receipt_due_at).toBeNull();

    expect(await code(svc().create('s1', 'FEES', 1_500_000, 'Term 2 fees, Form 3', META, T))).toBe('FEE_RECEIPT_REQUIRED');
    const rec = await svc().upload('s1', f1.id, 'RECEIPT', file(PDF('receipt-1')), META, T);
    expect((await svc().get(f1.id)).receipt_status).toBe('SUBMITTED');

    const f2 = await svc().create('s1', 'FEES', 1_500_000, 'Term 2 fees, Form 3', META, T);
    await svc().upload('s1', f2.id, 'STATEMENT', file(PDF('statement-2')), META, T);
    expect(await code(svc().approve('admin-1', f2.id, {}, META, T))).toBe('PREVIOUS_FEE_RECEIPT');
    await svc().reviewDocument('admin-1', rec.id, 'ACCEPTED', undefined, META, T);
    expect((await svc().get(f1.id)).receipt_status).toBe('ACCEPTED');
    expect(await code(svc().approve('admin-1', f2.id, {}, META, T))).toBe('OK');
  });

  it('only one fee request in progress at a time', async () => {
    await student('s1');
    await svc().create('s1', 'FEES', 1_000_000, 'Term 1 fees, Form 3', META, T);
    expect(await code(svc().create('s1', 'FEES', 1_000_000, 'Term 1 fees again', META, T))).toBe('FEE_RECEIPT_REQUIRED');
  });
});

// ─── Receipts ───────────────────────────────────────────────────────────────

describe('receipts', () => {
  it('validates type by content, size, stage and owner', async () => {
    await student('s1');
    await student('s2');
    const a = await svc().create('s1', 'MEDICAL', 100_000, 'clinic visit for flu', META, T);
    expect(await code(svc().upload('s1', a.id, 'RECEIPT', file(PDF('x')), META, T))).toBe('WRONG_STAGE');
    await approveAndPay(a.id);
    expect(await code(svc().upload('s2', a.id, 'RECEIPT', file(PDF('x')), META, T))).toBe('REQUEST_NOT_FOUND');
    const fake = new TextEncoder().encode('<html>not a pdf</html>').buffer as ArrayBuffer;
    expect(await code(svc().upload('s1', a.id, 'RECEIPT', file(fake), META, T))).toBe('FILE_TYPE');
    expect(await code(svc().upload('s1', a.id, 'RECEIPT', file(PNG, 'application/pdf'), META, T))).toBe('FILE_TYPE');
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set([0x25, 0x50, 0x44, 0x46]);
    expect(await code(svc().upload('s1', a.id, 'RECEIPT', file(big.buffer as ArrayBuffer), META, T))).toBe('FILE_TOO_LARGE');
    expect(await code(svc().upload('s1', a.id, 'RECEIPT', file(PNG, 'image/png', 'photo.png'), META, T))).toBe('OK');
  });

  it('flags a duplicate file, even from another student', async () => {
    await student('s1');
    await student('s2');
    const a = await svc().create('s1', 'MEDICAL', 100_000, 'clinic visit for flu', META, T);
    const b = await svc().create('s2', 'MEDICAL', 100_000, 'clinic visit for flu', META, T);
    await approveAndPay(a.id);
    await approveAndPay(b.id);
    const first = await svc().upload('s1', a.id, 'RECEIPT', file(PDF('same')), META, T);
    const second = await svc().upload('s2', b.id, 'RECEIPT', file(PDF('same')), META, T);
    expect(first.duplicate).toBe(false);
    expect(second).toMatchObject({ duplicate: true, duplicateOfId: first.id });
    const q = await svc().reviewQueue(T);
    const dupItem = q.items.find((i: any) => i.id === second.id);
    expect(dupItem).toMatchObject({ type: 'DOCUMENT', duplicate: true, duplicate_other_student: true });
  });

  it('rejected receipt stays owed; review queue puts overdue receipts first', async () => {
    await student('s1');
    await student('s2');
    const old = await svc().create('s1', 'MEDICAL', 100_000, 'clinic visit last week', META, nairobi(2027, 3, 1));
    await svc().approve('admin-1', old.id, {}, META, nairobi(2027, 3, 1));
    await payouts().processPending(nairobi(2027, 3, 1)); // paid on the 1st, due on the 8th
    const fresh = await svc().create('s2', 'MEDICAL', 100_000, 'clinic visit today', META, T);
    const rec = await svc().upload('s1', old.id, 'RECEIPT', file(PDF('blurry')), META, T);
    await svc().reviewDocument('admin-1', rec.id, 'REJECTED', 'Photo is unreadable', META, T);
    expect((await svc().get(old.id)).receipt_status).toBe('REJECTED');

    const q = await svc().reviewQueue(T);
    expect(q.items[0]).toMatchObject({ type: 'RECEIPT_OVERDUE', id: old.id });
    expect(q.items.some((i: any) => i.type === 'REQUEST' && i.id === fresh.id)).toBe(true);
    expect(q.counts.overdueReceipts).toBe(1);
    const mine = await svc().listForStudent('s1', T);
    expect(mine.requests[0]).toMatchObject({ receipt_overdue: true, receipt_status: 'REJECTED' });
  });
});

// ─── Export ─────────────────────────────────────────────────────────────────

describe('monthly export', () => {
  it('lists the month’s payouts, labels SIMULATED, neutralises formulas', async () => {
    await student('s1');
    const a = await svc().create('s1', 'MEDICAL', 250_000, '=HYPERLINK("http://x") clinic', META, T);
    await approveAndPay(a.id);
    const out = await monthlyExport(db, 'admin-1', '2027-03', META);
    expect(out.rows).toBe(1);
    expect(out.csv).toContain('SIMULATED - not real money');
    expect(out.csv).toContain('"2500.00"');
    expect(out.csv).toContain(`"'=HYPERLINK`);
    expect((await monthlyExport(db, 'admin-1', '2027-04', META)).rows).toBe(0);
    expect(csvCell('-1+2')).toBe(`"'-1+2"`);
    expect((await one<{ n: number }>("SELECT COUNT(*) n FROM audit_logs WHERE action = 'EXPORT_GENERATED'"))!.n).toBe(2);
  });
});

// ─── HTTP: privacy of documents ─────────────────────────────────────────────

function makeApp() {
  const kv = { get: vi.fn(async () => null), put: vi.fn(), delete: vi.fn() };
  const env = { DB: db, DOCUMENTS_BUCKET: bucket, SESSIONS: kv, CACHE: undefined, JWT_SECRET, ENVIRONMENT: 'test' };
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as any).env = env;
    await next();
  });
  app.route('/', router);
  return app;
}
const token = (id: string, role: UserRole) => new AuthService(JWT_SECRET, {} as any).generateAccessToken(id, `${id}@example.com`, role);
const auth = (id: string, role: UserRole) => ({ Authorization: `Bearer ${token(id, role)}` });

describe('documents over HTTP', () => {
  it('owner and admin can read, another student cannot; responses are not cacheable', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T);
    await student('s1');
    await student('s2');
    const app = makeApp();
    const created = await app.request('/api/v1/support/me', {
      method: 'POST',
      headers: { ...auth('s1', UserRole.STUDENT), 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'FEES', amountKes: 15000, reason: 'Term 1 fees, Form 3' }),
    });
    expect(created.status).toBe(201);
    const reqId = (await created.json()).data.id;

    const form = new FormData();
    form.set('docType', 'STATEMENT');
    form.set('file', new File([PDF('statement-http')], 'statement.pdf', { type: 'application/pdf' }));
    const up = await app.request(`/api/v1/support/me/${reqId}/documents`, { method: 'POST', headers: auth('s1', UserRole.STUDENT), body: form });
    expect(up.status).toBe(201);
    const docId = (await up.json()).data.id;

    const own = await app.request(`/api/v1/support/documents/${docId}`, { headers: auth('s1', UserRole.STUDENT) });
    expect(own.status).toBe(200);
    expect(own.headers.get('cache-control')).toBe('private, no-store');
    expect(await own.text()).toContain('statement-http');
    expect((await app.request(`/api/v1/support/documents/${docId}`, { headers: auth('admin-1', UserRole.ADMIN_LEVEL_1) })).status).toBe(200);
    expect((await app.request(`/api/v1/support/documents/${docId}`, { headers: auth('s2', UserRole.STUDENT) })).status).toBe(404);
    expect((await app.request(`/api/v1/support/documents/${docId}`)).status).toBe(401);

    const key = (await one<{ r2_key: string }>('SELECT r2_key FROM support_documents WHERE id = ?', docId))!.r2_key;
    expect(key).not.toContain('statement');

    expect((await app.request('/api/v1/support/queue', { headers: auth('s1', UserRole.STUDENT) })).status).toBe(403);
    const exp = await app.request('/api/v1/exports/monthly?month=2027-03', { headers: auth('admin-1', UserRole.ADMIN_LEVEL_1) });
    expect(exp.status).toBe(200);
    expect(exp.headers.get('content-type')).toContain('text/csv');
    expect((await app.request('/api/v1/exports/monthly?month=2027-03', { headers: auth('s1', UserRole.STUDENT) })).status).toBe(403);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
