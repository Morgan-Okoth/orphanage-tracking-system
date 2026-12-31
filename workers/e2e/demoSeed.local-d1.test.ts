/**
 * The demo seed loads into a migrated local D1 and each demo student behaves as described.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Miniflare } from 'miniflare';
import bcrypt from 'bcryptjs';
// @ts-expect-error plain .mjs module without types
import { buildSeedSql, DEMO_DDL, DEMO_PASSWORD, DEMO_PIN, DEMO_STUDENTS } from '../scripts/demoSeed.mjs';
import { AllowanceService } from '../services/allowanceService';
import { PayoutService } from '../services/payoutService';
import { PinService } from '../services/pinService';
import { SupportService } from '../services/supportService';
import { MOCK_PROVIDER_DDL, selectPayoutProvider } from '../services/providers/payouts';
import { DomainError } from '../utils/domainError';
import { DEMO_ENV, META, nairobi, splitStatements, startD1 } from './d1Harness';

let mf: Miniflare;
let db: D1Database;
const T = nairobi(2027, 3, 8, 10); // inside the window

beforeAll(async () => {
  ({ mf, db } = await startD1('demo-seed'));
  for (const s of splitStatements([...DEMO_DDL, await buildSeedSql(T)].join('\n'))) await db.prepare(s).run();
}, 60_000);
afterAll(async () => mf?.dispose());

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};
const svc = () => new AllowanceService(db);
const payouts = () => new PayoutService(db, selectPayoutProvider({ DB: db, ...DEMO_ENV }));

describe('demo seed', () => {
  it('mock DDL in the seed matches the provider', () => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/;$/, '').trim();
    expect(DEMO_DDL.map(norm)).toEqual(MOCK_PROVIDER_DDL.map(norm));
  });

  it('only made-up accounts on reserved example domains', async () => {
    const rows = (await db.prepare('SELECT email FROM users').all<{ email: string }>()).results;
    expect(rows.length).toBe(DEMO_STUDENTS.length + 1);
    for (const r of rows) expect(r.email).toMatch(/@([a-z]+\.)?demo\.example$/);
  });

  it('demo password and PIN work', async () => {
    const u = await db.prepare("SELECT password_hash FROM users WHERE id = 'demo-amina'").first<{ password_hash: string }>();
    expect(await bcrypt.compare(DEMO_PASSWORD, u!.password_hash)).toBe(true);
    expect(await code(new PinService(db).checkPin('demo-amina', DEMO_PIN, META, T))).toBe('OK');
  });

  it('each student is in the advertised state', async () => {
    const list = await svc().listStudents(T);
    const by = Object.fromEntries(list.map((s: any) => [s.id, s]));
    expect(by['demo-cynthia']).toMatchObject({ account_status: 'PENDING', approved: false });
    expect(by['demo-david']).toMatchObject({ account_status: 'ACTIVE', approved: false });
    expect(by['demo-brian']).toMatchObject({ approved: true, payout_verified: false, allowance_id: null });
    expect(by['demo-esther']).toMatchObject({ allowance_status: 'PAUSED' });
    expect((await svc().getStudentSummary('demo-amina', T)).balanceCents).toBe(1_200_000); // carry-over + this month
    expect((await svc().getStudentSummary('demo-hassan', T)).balanceCents).toBe(600_000);
    expect(await svc().listWithdrawals('demo-hassan')).toHaveLength(1);
  });

  it('scenarios: Amina paid, Felix fails and is refunded, Grace times out then settles, Esther refused', async () => {
    const a: any = await svc().requestWithdrawal('demo-amina', DEMO_PIN, META, T);
    expect((await payouts().process(a.payout_id, T)).payout).toMatchObject({ status: 'PAID', simulated: 1, amount_cents: 1_200_000 });

    const f: any = await svc().requestWithdrawal('demo-felix', DEMO_PIN, META, T);
    expect((await payouts().process(f.payout_id, T)).payout.status).toBe('FAILED');
    expect((await svc().getStudentSummary('demo-felix', T)).balanceCents).toBe(600_000);

    const g: any = await svc().requestWithdrawal('demo-grace', DEMO_PIN, META, T);
    expect((await payouts().process(g.payout_id, T)).payout.status).toBe('PROCESSING');
    await payouts().processPending(T);
    expect((await payouts().get(g.payout_id)).status).toBe('PAID');

    expect(await code(svc().requestWithdrawal('demo-esther', DEMO_PIN, META, T))).toBe('ALLOWANCE_PAUSED');
    expect(await code(svc().requestWithdrawal('demo-david', DEMO_PIN, META, T))).toBe('NOT_APPROVED');
  });

  it('Part B scenarios: overdue receipt first, Brian approvable, Esther needs over-limit approval, Hassan fee blocked', async () => {
    const support = new SupportService(db);
    const q = await support.reviewQueue(T);
    expect(q.items[0]).toMatchObject({ type: 'RECEIPT_OVERDUE', id: 'demo-med-amina' });
    expect(q.items.find((i: any) => i.id === 'demo-med-esther')).toMatchObject({ type: 'REQUEST', over_cap_now: true });
    expect(await code(support.approve('demo-admin', 'demo-med-esther', {}, META, T))).toBe('OVER_CAP_APPROVAL_REQUIRED');
    expect(await code(support.create('demo-hassan', 'FEES', 1_000_000, 'Term 2 school fees, Form 3', META, T))).toBe('FEE_RECEIPT_REQUIRED');
  });
});
