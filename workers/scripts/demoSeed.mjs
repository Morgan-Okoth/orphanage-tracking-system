// Demo seed: made-up students, made-up money. LOCAL DEMO ONLY.
// Builds one SQL script for the local demo database. Nothing here is real data,
// and the shared demo password and PIN are printed on screen on purpose.
import bcrypt from 'bcryptjs';
import { webcrypto } from 'node:crypto';

export const DEMO_PASSWORD = 'DemoPass2027!';
export const DEMO_PIN = '1357';
export const DEMO_FLOAT_KES = 50_000;

const NAIROBI_MS = 3 * 60 * 60 * 1000;
const UPKEEP = 600_000; // cents

function nairobiPeriod(d) {
  const l = new Date(d.getTime() + NAIROBI_MS);
  return `${l.getUTCFullYear()}-${String(l.getUTCMonth() + 1).padStart(2, '0')}`;
}
function prevPeriod(p) {
  const [y, m] = p.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

/** Same format as services/pinService.ts hashPin (PBKDF2-SHA256, 100k iterations). */
async function hashPin(pin) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await webcrypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, key, 256)
  );
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `pbkdf2-sha256$100000$${hex(salt)}$${hex(bits)}`;
}

const q = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const row = (table, obj) =>
  `INSERT INTO ${table} (${Object.keys(obj).join(', ')}) VALUES (${Object.values(obj).map(q).join(', ')});`;

/**
 * The students and what each one demonstrates. Phone numbers are fictional and are
 * only ever "sent" to the mock. Endings 0000 and 9999 trigger simulated failure and timeout.
 */
export const DEMO_STUDENTS = [
  { id: 'demo-amina', first: 'Amina', last: 'Wanjiru', phone: '254712000101', state: 'ready-carryover', note: 'Ready to withdraw; has last month’s money carried over' },
  { id: 'demo-brian', first: 'Brian', last: 'Otieno', phone: '254712000102', state: 'number-unverified', note: 'Admin must verify payout number, then create allowance' },
  { id: 'demo-cynthia', first: 'Cynthia', last: 'Achieng', phone: '254712000103', state: 'pending', note: 'New registration waiting for admin approval' },
  { id: 'demo-david', first: 'David', last: 'Kiptoo', phone: '254712000104', state: 'legacy', note: 'Old account: admin must confirm approval once' },
  { id: 'demo-esther', first: 'Esther', last: 'Njeri', phone: '254712000105', state: 'paused', note: 'Allowance paused with a reason' },
  { id: 'demo-felix', first: 'Felix', last: 'Mutua', phone: '254712340000', state: 'ready', note: 'Payout will FAIL (simulated); money returns to balance' },
  { id: 'demo-grace', first: 'Grace', last: 'Chebet', phone: '254712349999', state: 'ready', note: 'Payout TIMES OUT (simulated); stays processing, then settles' },
  { id: 'demo-hassan', first: 'Hassan', last: 'Abdi', phone: '254712000108', state: 'paid-last-month', note: 'Has a paid withdrawal from last month in history' },
];

export const DEMO_ADMIN = { id: 'demo-admin', email: 'admin@demo.example', first: 'Demo', last: 'Admin' };
export const studentEmail = (s) => `${s.first.toLowerCase()}@students.demo.example`;

/** Build the seed SQL. `now` decides the current month. Run against a freshly migrated database. */
export async function buildSeedSql(now = new Date()) {
  const t = Math.floor(now.getTime() / 1000);
  const period = nairobiPeriod(now);
  const last = prevPeriod(period);
  const lastMonthT = t - 25 * 86400;
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const pinHash = await hashPin(DEMO_PIN);
  const out = ['-- LOCAL DEMO SEED. Made-up people and money.'];

  out.push(
    row('users', {
      id: DEMO_ADMIN.id, email: DEMO_ADMIN.email, phone: '+254700000001', password_hash: passwordHash, role: 'ADMIN_LEVEL_1',
      first_name: DEMO_ADMIN.first, last_name: DEMO_ADMIN.last, account_status: 'ACTIVE', approved_at: t, created_at: t, updated_at: t,
    })
  );

  for (const [i, s] of DEMO_STUDENTS.entries()) {
    const approvedNow = !['pending', 'legacy'].includes(s.state);
    const hasPin = !['pending'].includes(s.state);
    const numberVerified = !['pending', 'number-unverified', 'legacy'].includes(s.state);
    out.push(
      row('users', {
        id: s.id, email: studentEmail(s), phone: `+2547000001${String(i).padStart(2, '0')}`, password_hash: passwordHash, role: 'STUDENT',
        first_name: s.first, last_name: s.last,
        account_status: s.state === 'pending' ? 'PENDING' : 'ACTIVE',
        approved_by_id: s.state === 'pending' ? null : DEMO_ADMIN.id,
        approved_at: approvedNow ? t - 40 * 86400 : null,
        pin_hash: hasPin ? pinHash : null, pin_set_at: hasPin ? t : null,
        payout_phone: s.state === 'pending' ? null : s.phone,
        payout_phone_verified_at: numberVerified ? t : null,
        payout_phone_verified_by_id: numberVerified ? DEMO_ADMIN.id : null,
        created_at: t - 60 * 86400, updated_at: t,
      })
    );

    if (!['ready', 'ready-carryover', 'paused', 'paid-last-month'].includes(s.state)) continue;
    const allowanceId = `${s.id}-upkeep`;
    const start = s.state === 'ready' ? period : last;
    out.push(
      row('allowances', {
        id: allowanceId, student_id: s.id, kind: 'UPKEEP', status: s.state === 'paused' ? 'PAUSED' : 'ACTIVE',
        start_period: start, accrued_through: start,
        pause_reason: s.state === 'paused' ? 'Term break: living at home this month' : null,
        paused_by_id: s.state === 'paused' ? DEMO_ADMIN.id : null, paused_at: s.state === 'paused' ? t : null,
        created_by_id: DEMO_ADMIN.id, created_at: lastMonthT, updated_at: t,
      })
    );
    out.push(
      row('ledger_entries', {
        id: `${allowanceId}-c-${start}`, student_id: s.id, allowance_id: allowanceId, entry_type: 'MONTHLY_CREDIT', direction: 'CREDIT',
        amount_cents: UPKEEP, period: start, idempotency_key: `credit:${allowanceId}:${start}`, created_at: lastMonthT,
      })
    );

    if (s.state === 'paid-last-month') {
      const wid = `${s.id}-w-${last}`;
      out.push(
        row('allowance_withdrawals', {
          id: wid, allowance_id: allowanceId, student_id: s.id, period: last, amount_cents: UPKEEP, payout_phone: s.phone,
          status: 'PAID', payout_reference: `upk-${wid}`, created_at: lastMonthT + 3600, updated_at: lastMonthT + 3700,
        }),
        row('ledger_entries', {
          id: `${wid}-debit`, student_id: s.id, allowance_id: allowanceId, entry_type: 'WITHDRAWAL_DEBIT', direction: 'DEBIT',
          amount_cents: UPKEEP, period: last, withdrawal_id: wid, idempotency_key: `debit:${wid}`, created_by_id: s.id, created_at: lastMonthT + 3600,
        }),
        row('payouts', {
          id: `${wid}-payout`, kind: 'UPKEEP', source_id: wid, student_id: s.id, amount_cents: UPKEEP, fee_cents: 2000, phone: s.phone,
          reference: `upk-${wid}`, status: 'PAID', provider: 'mock', simulated: 1, provider_ref: `SIM-${wid.slice(-12).toUpperCase()}`,
          attempts: 1, created_at: lastMonthT + 3600, updated_at: lastMonthT + 3700, sent_at: lastMonthT + 3600, paid_at: lastMonthT + 3700,
        }),
        row('demo_mock_transfers', {
          reference: `upk-${wid}`, amount_cents: UPKEEP, fee_cents: 2000, phone: s.phone, status: 'SUCCESS',
          provider_ref: `SIM-${wid.slice(-12).toUpperCase()}`, created_at: lastMonthT + 3600,
        })
      );
    }
  }

  out.push(row('demo_mock_float', { id: 1, balance_cents: DEMO_FLOAT_KES * 100 }));

  // ─── Part B: medical and fee requests ─────────────────────────────────────
  const support = (id, studentId, kind, cents, reason, status, extra = {}) =>
    row('support_requests', {
      id, student_id: studentId, kind, amount_cents: cents, reason, period: extra.period ?? period, status,
      over_cap: extra.over_cap ?? 0, paid_at: extra.paid_at ?? null, receipt_status: extra.receipt_status ?? 'NOT_DUE',
      receipt_due_at: extra.receipt_due_at ?? null, decided_by_id: status === 'SUBMITTED' ? null : DEMO_ADMIN.id,
      decided_at: status === 'SUBMITTED' ? null : extra.paid_at ?? t, created_at: extra.created_at ?? t - 3600, updated_at: t,
    });
  const paidPayout = (sid, studentId, kind, cents, phone, at) => {
    const ref = `${kind === 'MEDICAL' ? 'med' : 'fee'}-${sid}`;
    return [
      row('payouts', {
        id: `${sid}-payout`, kind, source_id: sid, student_id: studentId, amount_cents: cents, fee_cents: 2000, phone, reference: ref,
        status: 'PAID', provider: 'mock', simulated: 1, provider_ref: `SIM-${sid.slice(-12).toUpperCase()}`, attempts: 1,
        created_at: at, updated_at: at, sent_at: at, paid_at: at,
      }),
      row('demo_mock_transfers', { reference: ref, amount_cents: cents, fee_cents: 2000, phone, status: 'SUCCESS', provider_ref: `SIM-${sid.slice(-12).toUpperCase()}`, created_at: at }),
    ];
  };
  // Amina: medical paid 40 days ago, receipt never uploaded -> overdue (first in the admin queue).
  const aminaPaid = t - 40 * 86400;
  out.push(
    support('demo-med-amina', 'demo-amina', 'MEDICAL', 200_000, 'Clinic visit and antibiotics for a chest infection', 'PAID', {
      period: nairobiPeriod(new Date(aminaPaid * 1000)), paid_at: aminaPaid, receipt_status: 'DUE', receipt_due_at: aminaPaid + 7 * 86400, created_at: aminaPaid - 3600,
    }),
    ...paidPayout('demo-med-amina', 'demo-amina', 'MEDICAL', 200_000, '254712000101', aminaPaid)
  );
  // Hassan: term fees paid 35 days ago; receipt still due, so a new fee request is blocked.
  const hassanPaid = t - 35 * 86400;
  out.push(
    support('demo-fee-hassan', 'demo-hassan', 'FEES', 1_500_000, 'Term 1 school fees, Form 3', 'PAID', {
      period: nairobiPeriod(new Date(hassanPaid * 1000)), paid_at: hassanPaid, receipt_status: 'DUE', created_at: hassanPaid - 3600,
    }),
    ...paidPayout('demo-fee-hassan', 'demo-hassan', 'FEES', 1_500_000, '254712000108', hassanPaid)
  );
  // Brian: medical waiting for approval, within the KSh 4,000 limit.
  out.push(support('demo-med-brian', 'demo-brian', 'MEDICAL', 350_000, 'Dental treatment for a broken tooth', 'SUBMITTED'));
  // Esther: medical over the monthly limit -> needs a separate over-limit approval.
  out.push(support('demo-med-esther', 'demo-esther', 'MEDICAL', 500_000, 'Hospital admission for malaria, two nights', 'SUBMITTED', { over_cap: 1 }));

  return out.join('\n') + '\n';
}

/** Mock provider tables. Kept in sync with MOCK_PROVIDER_DDL in services/providers/payouts.ts (a test checks this). */
export const DEMO_DDL = [
  'CREATE TABLE IF NOT EXISTS demo_mock_float (id INTEGER PRIMARY KEY CHECK (id = 1), balance_cents INTEGER NOT NULL CHECK (balance_cents >= 0));',
  `CREATE TABLE IF NOT EXISTS demo_mock_transfers (
     reference TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL, fee_cents INTEGER NOT NULL, phone TEXT NOT NULL,
     status TEXT NOT NULL, provider_ref TEXT, failure_reason TEXT, created_at INTEGER NOT NULL);`,
];
