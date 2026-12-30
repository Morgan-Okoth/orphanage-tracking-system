import { AuditAction } from '../types';
import { DomainError, RequestMeta } from '../utils/domainError';
import { isInWindow, nairobiPeriod, periodsBetween, nextPeriod, previousPeriod } from '../utils/nairobiTime';
import { auditBestEffort, auditStatement } from './auditService';
import { PinService } from './pinService';
import { PayoutService } from './payoutService';

/**
 * Upkeep allowances, money is integer cents (KSh x 100).
 *
 * Rules enforced here:
 * - Only students who are ACTIVE and explicitly approved (approved_at and approved_by_id set) take part.
 * - One live (ACTIVE or PAUSED) allowance per student (unique partial index).
 * - Each month an ACTIVE allowance is credited the configured amount once (idempotency key).
 *   A month that starts while the allowance is PAUSED is not credited. Resuming credits the current month.
 * - One withdrawal per month, inside the Nairobi window, taking the whole balance (carry-over included).
 *   Balance check, withdrawal row, ledger debit and audit row commit in one D1 batch (one transaction).
 * - Withdrawal needs a correct PIN and an admin-verified payout number.
 * - No provider calls here. A withdrawal is QUEUED for the Phase 2 payout worker.
 */

export interface AllowanceSettings {
  upkeepMonthlyCents: number;
  windowStartDay: number;
  windowEndDay: number;
}

export interface AllowanceRow {
  id: string;
  student_id: string;
  kind: string;
  status: 'ACTIVE' | 'PAUSED' | 'ENDED';
  start_period: string;
  accrued_through: string | null;
  pause_reason: string | null;
  paused_by_id: string | null;
  paused_at: number | null;
  created_by_id: string;
  created_at: number;
  updated_at: number;
}

interface StudentRow {
  id: string;
  role: string;
  account_status: string;
  approved_at: number | null;
  approved_by_id: string | null;
  payout_phone: string | null;
  payout_phone_verified_at: number | null;
  pin_hash: string | null;
  pin_locked_until: number | null;
}

export const MAX_MONTHLY_CENTS = 10_000_000; // KSh 100,000 sanity ceiling for the admin setting
const LIVE_WITHDRAWAL_STATUSES = "('QUEUED', 'PROCESSING', 'PAID')";
const BALANCE_SQL = `COALESCE(SUM(CASE direction WHEN 'CREDIT' THEN amount_cents ELSE -amount_cents END), 0)`;

const nowSec = (now: Date) => Math.floor(now.getTime() / 1000);

/** Normalise a Kenyan mobile number to 2547XXXXXXXX / 2541XXXXXXXX. Throws on anything else. */
export function normalizeKenyanMobile(input: unknown): string {
  if (typeof input !== 'string') throw new DomainError('INVALID_PHONE', 400, 'Phone number is required');
  const digits = input.replace(/[\s-]/g, '').replace(/^\+/, '');
  let local: string | null = null;
  if (/^254[17]\d{8}$/.test(digits)) local = digits.slice(3);
  else if (/^0[17]\d{8}$/.test(digits)) local = digits.slice(1);
  else if (/^[17]\d{8}$/.test(digits)) local = digits;
  if (!local) throw new DomainError('INVALID_PHONE', 400, 'Use a Kenyan mobile number, e.g. 0712345678');
  return `254${local}`;
}

export class AllowanceService {
  private readonly pins: PinService;

  constructor(private readonly db: D1Database) {
    this.pins = new PinService(db);
  }

  // ─── Settings ──────────────────────────────────────────────────────────────

  async getSettings(): Promise<AllowanceSettings> {
    const rows = await this.db.prepare('SELECT key, value FROM allowance_settings').all<{ key: string; value: string }>();
    const map = new Map((rows.results ?? []).map((r) => [r.key, Number(r.value)]));
    return {
      upkeepMonthlyCents: map.get('upkeep_monthly_cents') ?? 600_000,
      windowStartDay: map.get('window_start_day') ?? 6,
      windowEndDay: map.get('window_end_day') ?? 13,
    };
  }

  async updateSettings(
    adminId: string,
    patch: Partial<AllowanceSettings>,
    meta: RequestMeta,
    now = new Date()
  ): Promise<AllowanceSettings> {
    const before = await this.getSettings();
    const next = { ...before, ...patch };
    const isInt = (n: number) => Number.isInteger(n);
    if (!isInt(next.upkeepMonthlyCents) || next.upkeepMonthlyCents <= 0 || next.upkeepMonthlyCents > MAX_MONTHLY_CENTS) {
      throw new DomainError('INVALID_SETTINGS', 400, 'Monthly amount must be a positive whole number of cents up to KSh 100,000');
    }
    if (!isInt(next.windowStartDay) || !isInt(next.windowEndDay) || next.windowStartDay < 1 || next.windowEndDay > 28 || next.windowStartDay > next.windowEndDay) {
      throw new DomainError('INVALID_SETTINGS', 400, 'Window days must be whole numbers with 1 <= start <= end <= 28');
    }
    const t = nowSec(now);
    const upsert = (key: string, value: number) =>
      this.db
        .prepare(
          `INSERT INTO allowance_settings (key, value, updated_by_id, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by_id = excluded.updated_by_id, updated_at = excluded.updated_at`
        )
        .bind(key, String(value), adminId, t);
    await this.db.batch([
      upsert('upkeep_monthly_cents', next.upkeepMonthlyCents),
      upsert('window_start_day', next.windowStartDay),
      upsert('window_end_day', next.windowEndDay),
      auditStatement(this.db, adminId, AuditAction.ALLOWANCE_SETTINGS_CHANGED, 'AllowanceSettings', null, { before, after: next }, meta, t),
    ]);
    return next;
  }

  // ─── Eligibility ───────────────────────────────────────────────────────────

  private async loadStudent(studentId: string): Promise<StudentRow> {
    const row = await this.db
      .prepare(
        `SELECT id, role, account_status, approved_at, approved_by_id, payout_phone, payout_phone_verified_at,
                pin_hash, pin_locked_until
         FROM users WHERE id = ?`
      )
      .bind(studentId)
      .first<StudentRow>();
    if (!row) throw new DomainError('STUDENT_NOT_FOUND', 404, 'Student not found');
    return row;
  }

  /** Throws unless the user is a STUDENT, ACTIVE and explicitly approved by an admin. */
  async assertEligibleStudent(studentId: string): Promise<StudentRow> {
    const s = await this.loadStudent(studentId);
    if (s.role !== 'STUDENT') throw new DomainError('NOT_A_STUDENT', 400, 'Allowances are for students only');
    if (s.account_status !== 'ACTIVE') throw new DomainError('ACCOUNT_NOT_ACTIVE', 403, 'Student account is not active');
    if (!s.approved_at || !s.approved_by_id) {
      throw new DomainError('NOT_APPROVED', 403, 'Student has not been approved by the admin');
    }
    return s;
  }

  // ─── Allowances ────────────────────────────────────────────────────────────

  async getAllowance(allowanceId: string): Promise<AllowanceRow> {
    const row = await this.db.prepare('SELECT * FROM allowances WHERE id = ?').bind(allowanceId).first<AllowanceRow>();
    if (!row) throw new DomainError('ALLOWANCE_NOT_FOUND', 404, 'Allowance not found');
    return row;
  }

  async getLiveAllowanceForStudent(studentId: string): Promise<AllowanceRow | null> {
    return this.db
      .prepare("SELECT * FROM allowances WHERE student_id = ? AND status IN ('ACTIVE', 'PAUSED')")
      .bind(studentId)
      .first<AllowanceRow>();
  }

  async createAllowance(adminId: string, studentId: string, meta: RequestMeta, now = new Date()): Promise<AllowanceRow> {
    await this.assertEligibleStudent(studentId);
    const id = crypto.randomUUID();
    const t = nowSec(now);
    try {
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO allowances (id, student_id, kind, status, start_period, created_by_id, created_at, updated_at)
             VALUES (?, ?, 'UPKEEP', 'ACTIVE', ?, ?, ?, ?)`
          )
          .bind(id, studentId, nairobiPeriod(now), adminId, t, t),
        auditStatement(this.db, adminId, AuditAction.ALLOWANCE_CREATED, 'Allowance', id, { studentId }, meta, t),
      ]);
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        throw new DomainError('ALLOWANCE_EXISTS', 409, 'This student already has an allowance');
      }
      throw error;
    }
    await this.accrue(id, now);
    return this.getAllowance(id);
  }

  async pauseAllowance(adminId: string, allowanceId: string, reason: string, meta: RequestMeta, now = new Date()) {
    if (typeof reason !== 'string' || reason.trim().length < 3) {
      throw new DomainError('REASON_REQUIRED', 400, 'A reason is required to pause an allowance');
    }
    await this.getAllowance(allowanceId);
    // Credit the month in progress first: it started while the allowance was active.
    await this.accrue(allowanceId, now);
    const t = nowSec(now);
    const [update] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE allowances SET status = 'PAUSED', pause_reason = ?, paused_by_id = ?, paused_at = ?, updated_at = ?
           WHERE id = ? AND status = 'ACTIVE'`
        )
        .bind(reason.trim(), adminId, t, t, allowanceId),
      this.db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'ALLOWANCE_PAUSED', 'Allowance', ?, ?, ?, ?, ? WHERE changes() = 1`
        )
        .bind(crypto.randomUUID(), adminId, allowanceId, JSON.stringify({ reason: reason.trim() }), meta.ipAddress, meta.userAgent, t),
    ]);
    if (update.meta.changes !== 1) throw new DomainError('ALLOWANCE_NOT_ACTIVE', 409, 'Only an active allowance can be paused');
    return this.getAllowance(allowanceId);
  }

  async resumeAllowance(adminId: string, allowanceId: string, reason: string | undefined, meta: RequestMeta, now = new Date()) {
    await this.getAllowance(allowanceId);
    const t = nowSec(now);
    const skipThrough = previousPeriod(nairobiPeriod(now));
    const [update] = await this.db.batch([
      // Months that began while paused are skipped; the current month is credited by accrue() below.
      this.db
        .prepare(
          `UPDATE allowances SET status = 'ACTIVE', pause_reason = NULL, paused_by_id = NULL, paused_at = NULL, updated_at = ?,
             accrued_through = CASE WHEN accrued_through IS NULL OR accrued_through < ? THEN ? ELSE accrued_through END
           WHERE id = ? AND status = 'PAUSED'`
        )
        .bind(t, skipThrough, skipThrough, allowanceId),
      this.db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'ALLOWANCE_RESUMED', 'Allowance', ?, ?, ?, ?, ? WHERE changes() = 1`
        )
        .bind(crypto.randomUUID(), adminId, allowanceId, JSON.stringify({ reason: reason ?? null }), meta.ipAddress, meta.userAgent, t),
    ]);
    if (update.meta.changes !== 1) throw new DomainError('ALLOWANCE_NOT_PAUSED', 409, 'Only a paused allowance can be resumed');
    await this.accrue(allowanceId, now);
    return this.getAllowance(allowanceId);
  }

  /**
   * Credit every not-yet-credited month up to the current Nairobi month. Idempotent:
   * each credit has a unique key, so repeated or concurrent runs credit a month once.
   * Returns the number of months credited by this call.
   */
  async accrue(allowanceId: string, now = new Date()): Promise<number> {
    const a = await this.getAllowance(allowanceId);
    if (a.status !== 'ACTIVE') return 0;
    const current = nairobiPeriod(now);
    const from = a.accrued_through ? nextPeriod(a.accrued_through) : a.start_period;
    const periods = periodsBetween(from, current);
    if (periods.length === 0) return 0;

    const { upkeepMonthlyCents } = await this.getSettings();
    const t = nowSec(now);
    const credits = periods.map((p) =>
      this.db
        .prepare(
          `INSERT INTO ledger_entries (id, student_id, allowance_id, entry_type, direction, amount_cents, period, idempotency_key, created_at)
           SELECT ?, student_id, id, 'MONTHLY_CREDIT', 'CREDIT', ?, ?, ?, ? FROM allowances WHERE id = ? AND status = 'ACTIVE'
           ON CONFLICT(idempotency_key) DO NOTHING`
        )
        .bind(crypto.randomUUID(), upkeepMonthlyCents, p, `credit:${allowanceId}:${p}`, t, allowanceId)
    );
    const results = await this.db.batch([
      ...credits,
      this.db
        .prepare(
          `UPDATE allowances SET accrued_through = ?, updated_at = ?
           WHERE id = ? AND status = 'ACTIVE' AND (accrued_through IS NULL OR accrued_through < ?)`
        )
        .bind(current, t, allowanceId, current),
    ]);
    return results.slice(0, credits.length).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  }

  /** Run accrual for every active allowance (daily cron). */
  async accrueAll(now = new Date()): Promise<{ allowances: number; monthsCredited: number }> {
    const rows = await this.db.prepare("SELECT id FROM allowances WHERE status = 'ACTIVE'").all<{ id: string }>();
    let monthsCredited = 0;
    for (const { id } of rows.results ?? []) {
      try {
        monthsCredited += await this.accrue(id, now);
      } catch (error) {
        console.error('[ACCRUAL] failed for allowance', id, error);
      }
    }
    return { allowances: rows.results?.length ?? 0, monthsCredited };
  }

  async getBalanceCents(allowanceId: string): Promise<number> {
    const row = await this.db
      .prepare(`SELECT ${BALANCE_SQL} AS balance FROM ledger_entries WHERE allowance_id = ?`)
      .bind(allowanceId)
      .first<{ balance: number }>();
    return row?.balance ?? 0;
  }

  async getLedger(allowanceId: string) {
    const rows = await this.db
      .prepare(
        `SELECT id, entry_type, direction, amount_cents, period, withdrawal_id, note, created_at
         FROM ledger_entries WHERE allowance_id = ? ORDER BY created_at, rowid`
      )
      .bind(allowanceId)
      .all();
    return rows.results ?? [];
  }

  async getWithdrawalForPeriod(allowanceId: string, period: string) {
    return this.db
      .prepare(
        `SELECT id, period, amount_cents, status, payout_reference, created_at FROM allowance_withdrawals
         WHERE allowance_id = ? AND period = ? AND status IN ${LIVE_WITHDRAWAL_STATUSES}`
      )
      .bind(allowanceId, period)
      .first<{ id: string; period: string; amount_cents: number; status: string; payout_reference: string; created_at: number }>();
  }

  async listAllowances() {
    const rows = await this.db
      .prepare(
        `SELECT a.id, a.student_id, a.status, a.start_period, a.accrued_through, a.pause_reason, a.paused_at,
                u.first_name, u.last_name,
                (SELECT ${BALANCE_SQL} FROM ledger_entries l WHERE l.allowance_id = a.id) AS balance_cents
         FROM allowances a JOIN users u ON u.id = a.student_id
         WHERE a.status IN ('ACTIVE', 'PAUSED') ORDER BY u.last_name, u.first_name`
      )
      .all();
    return rows.results ?? [];
  }

  /** All students with what the admin needs to act on: approval, PIN, payout number, allowance, balance. */
  async listStudents(now = new Date()) {
    const rows = await this.db
      .prepare(
        `SELECT u.id, u.first_name, u.last_name, u.email, u.account_status,
                u.approved_at, u.payout_phone, u.payout_phone_verified_at,
                (u.pin_hash IS NOT NULL) AS pin_set,
                (u.pin_locked_until IS NOT NULL AND u.pin_locked_until > ?) AS pin_locked,
                a.id AS allowance_id, a.status AS allowance_status, a.pause_reason,
                (SELECT ${BALANCE_SQL} FROM ledger_entries l WHERE l.allowance_id = a.id) AS balance_cents
         FROM users u
         LEFT JOIN allowances a ON a.student_id = u.id AND a.status IN ('ACTIVE', 'PAUSED')
         WHERE u.role = 'STUDENT'
         ORDER BY u.last_name, u.first_name`
      )
      .bind(nowSec(now))
      .all<Record<string, unknown>>();
    return (rows.results ?? []).map((r) => ({
      ...r,
      approved: r.account_status === 'ACTIVE' && !!r.approved_at,
      payout_verified: !!r.payout_phone && !!r.payout_phone_verified_at,
      pin_set: !!r.pin_set,
      pin_locked: !!r.pin_locked,
      balance_cents: r.allowance_id ? Number(r.balance_cents ?? 0) : null,
    }));
  }

  /** What the student sees. Runs accrual first (idempotent) so the balance is current. */
  async getStudentSummary(studentId: string, now = new Date()) {
    const student = await this.loadStudent(studentId);
    const settings = await this.getSettings();
    const allowance = await this.getLiveAllowanceForStudent(studentId);
    if (allowance) await this.accrue(allowance.id, now);
    const period = nairobiPeriod(now);
    const balanceCents = allowance ? await this.getBalanceCents(allowance.id) : 0;
    const thisMonth = allowance ? await this.getWithdrawalForPeriod(allowance.id, period) : null;
    const inWindow = isInWindow(now, settings.windowStartDay, settings.windowEndDay);
    const approved = student.account_status === 'ACTIVE' && !!student.approved_at && !!student.approved_by_id;
    const payoutVerified = !!student.payout_phone && !!student.payout_phone_verified_at;
    const pinLocked = !!student.pin_locked_until && student.pin_locked_until > nowSec(now);
    return {
      approved,
      allowance: allowance
        ? { id: allowance.id, status: allowance.status, pauseReason: allowance.pause_reason, startPeriod: allowance.start_period }
        : null,
      balanceCents,
      period,
      window: { startDay: settings.windowStartDay, endDay: settings.windowEndDay, open: inWindow },
      withdrawalThisMonth: thisMonth,
      payoutNumber: { phone: student.payout_phone, verified: payoutVerified },
      pin: { set: !!student.pin_hash, locked: pinLocked },
      canWithdraw:
        approved && allowance?.status === 'ACTIVE' && inWindow && !thisMonth && balanceCents > 0 &&
        payoutVerified && !!student.pin_hash && !pinLocked,
    };
  }

  // ─── Withdrawal ────────────────────────────────────────────────────────────

  private async deny(studentId: string, code: string, meta: RequestMeta, extra: Record<string, unknown> = {}) {
    await auditBestEffort(this.db, studentId, AuditAction.WITHDRAWAL_DENIED, 'Allowance', null, { code, ...extra }, meta);
  }

  /**
   * Withdraw the whole available balance for this month. Never calls a provider.
   * Returns the QUEUED withdrawal. Throws DomainError on any rule failure.
   */
  async requestWithdrawal(studentId: string, pin: string, meta: RequestMeta, now = new Date()) {
    const fail = async (err: DomainError): Promise<never> => {
      await this.deny(studentId, err.code, meta, err.details);
      throw err;
    };

    try {
      await this.assertEligibleStudent(studentId);
    } catch (e) {
      if (e instanceof DomainError) await fail(e);
      throw e;
    }
    const allowance = await this.getLiveAllowanceForStudent(studentId);
    if (!allowance) await fail(new DomainError('NO_ALLOWANCE', 404, 'You do not have an allowance'));
    if (allowance!.status !== 'ACTIVE') {
      await fail(new DomainError('ALLOWANCE_PAUSED', 403, 'Your allowance is paused', { reason: allowance!.pause_reason }));
    }

    const settings = await this.getSettings();
    if (!isInWindow(now, settings.windowStartDay, settings.windowEndDay)) {
      await fail(
        new DomainError('OUTSIDE_WINDOW', 403, `Withdrawals are open from day ${settings.windowStartDay} to day ${settings.windowEndDay} of the month`, {
          startDay: settings.windowStartDay,
          endDay: settings.windowEndDay,
        })
      );
    }

    const student = await this.loadStudent(studentId);
    if (!student.payout_phone || !student.payout_phone_verified_at) {
      await fail(new DomainError('PAYOUT_NUMBER_NOT_VERIFIED', 403, 'Your payout number must be verified by the admin first'));
    }

    const period = nairobiPeriod(now);
    const existing = await this.getWithdrawalForPeriod(allowance!.id, period);
    if (existing) {
      throw new DomainError('ALREADY_WITHDRAWN', 409, 'You have already withdrawn this month', { withdrawal: existing });
    }

    // Counts toward lockout and audits its own failures.
    await this.pins.checkPin(studentId, pin, meta, now);

    await this.accrue(allowance!.id, now);

    const id = crypto.randomUUID();
    const payoutId = crypto.randomUUID();
    const payoutReference = `upk-${id}`; // generated once; a retry must reuse it, never mint a new one
    const t = nowSec(now);

    let inserted: D1Result;
    try {
      [inserted] = await this.db.batch([
        // Balance, eligibility and state are re-checked inside the write itself.
        this.db
          .prepare(
            `INSERT INTO allowance_withdrawals (id, allowance_id, student_id, period, amount_cents, payout_phone, status, payout_reference, created_at, updated_at)
             SELECT ?1, a.id, a.student_id, ?2, bal.b, u.payout_phone, 'QUEUED', ?3, ?4, ?4
             FROM allowances a
             JOIN users u ON u.id = a.student_id
             JOIN (SELECT ${BALANCE_SQL} AS b FROM ledger_entries WHERE allowance_id = ?5) bal
             WHERE a.id = ?5 AND a.status = 'ACTIVE'
               AND u.role = 'STUDENT' AND u.account_status = 'ACTIVE'
               AND u.approved_at IS NOT NULL AND u.approved_by_id IS NOT NULL
               AND u.payout_phone IS NOT NULL AND u.payout_phone_verified_at IS NOT NULL
               AND bal.b > 0`
          )
          .bind(id, period, payoutReference, t, allowance!.id),
        this.db
          .prepare(
            `INSERT INTO ledger_entries (id, student_id, allowance_id, entry_type, direction, amount_cents, period, withdrawal_id, idempotency_key, created_by_id, created_at)
             SELECT ?, student_id, allowance_id, 'WITHDRAWAL_DEBIT', 'DEBIT', amount_cents, period, id, 'debit:' || id, student_id, ?
             FROM allowance_withdrawals WHERE id = ?`
          )
          .bind(crypto.randomUUID(), t, id),
        this.db
          .prepare(
            `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
             SELECT ?, student_id, 'WITHDRAWAL_REQUESTED', 'AllowanceWithdrawal', id,
                    json_object('amountCents', amount_cents, 'period', period, 'payoutReference', payout_reference), ?, ?, ?
             FROM allowance_withdrawals WHERE id = ?`
          )
          .bind(crypto.randomUUID(), meta.ipAddress, meta.userAgent, t, id),
        // Queued for payout in the same transaction. No admin approval for upkeep.
        PayoutService.queueForWithdrawal(this.db, payoutId, id, t),
      ]);
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        const again = await this.getWithdrawalForPeriod(allowance!.id, period);
        throw new DomainError('ALREADY_WITHDRAWN', 409, 'You have already withdrawn this month', { withdrawal: again });
      }
      throw error;
    }

    if (inserted.meta.changes !== 1) {
      // A parallel tap may have won the race and emptied the balance.
      const winner = await this.getWithdrawalForPeriod(allowance!.id, period);
      if (winner) throw new DomainError('ALREADY_WITHDRAWN', 409, 'You have already withdrawn this month', { withdrawal: winner });
      const balance = await this.getBalanceCents(allowance!.id);
      if (balance <= 0) await fail(new DomainError('NOTHING_TO_WITHDRAW', 409, 'There is no balance to withdraw'));
      await fail(new DomainError('STATE_CHANGED', 409, 'Your account changed while processing. Please try again.'));
    }

    return this.db
      .prepare(
        `SELECT w.id, w.period, w.amount_cents, w.status, w.payout_reference, w.payout_phone, w.created_at,
                p.id AS payout_id, p.status AS payout_status
         FROM allowance_withdrawals w LEFT JOIN payouts p ON p.kind = 'UPKEEP' AND p.source_id = w.id
         WHERE w.id = ?`
      )
      .bind(id)
      .first<{ id: string; payout_id: string; amount_cents: number; status: string; period: string }>();
  }

  /** Withdrawal history with payout state, newest first. */
  async listWithdrawals(studentId: string) {
    const rows = await this.db
      .prepare(
        `SELECT w.id, w.period, w.amount_cents, w.status, w.payout_reference, w.created_at, w.updated_at,
                p.status AS payout_status, p.simulated, p.paid_at, p.last_error
         FROM allowance_withdrawals w
         LEFT JOIN payouts p ON p.kind = 'UPKEEP' AND p.source_id = w.id
         WHERE w.student_id = ? ORDER BY w.created_at DESC, w.rowid DESC`
      )
      .bind(studentId)
      .all();
    return rows.results ?? [];
  }

  // ─── Payout number ─────────────────────────────────────────────────────────

  /** Student sets or changes the payout number (needs PIN). A new number needs admin verification. */
  async setPayoutNumber(studentId: string, phone: string, pin: string, meta: RequestMeta, now = new Date()) {
    const normalized = normalizeKenyanMobile(phone);
    const student = await this.loadStudent(studentId);
    if (student.role !== 'STUDENT') throw new DomainError('NOT_A_STUDENT', 400, 'Only students have payout numbers');
    await this.pins.checkPin(studentId, pin, meta, now);
    if (student.payout_phone === normalized) {
      return { phone: normalized, verified: !!student.payout_phone_verified_at };
    }
    const t = nowSec(now);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE users SET payout_phone = ?, payout_phone_verified_at = NULL, payout_phone_verified_by_id = NULL, updated_at = ?
           WHERE id = ?`
        )
        .bind(normalized, t, studentId),
      auditStatement(this.db, studentId, AuditAction.PAYOUT_NUMBER_SET, 'User', studentId, {
        previous: maskPhone(student.payout_phone),
        next: maskPhone(normalized),
      }, meta, t),
    ]);
    return { phone: normalized, verified: false };
  }

  /**
   * Admin confirms the number (e.g. by calling the student). The admin must send the number
   * they confirmed, so a change made in the meantime cannot be verified by mistake.
   */
  async verifyPayoutNumber(adminId: string, studentId: string, confirmedPhone: string, meta: RequestMeta, now = new Date()) {
    const normalized = normalizeKenyanMobile(confirmedPhone);
    await this.loadStudent(studentId);
    const t = nowSec(now);
    const [update] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE users SET payout_phone_verified_at = ?, payout_phone_verified_by_id = ?, updated_at = ?
           WHERE id = ? AND role = 'STUDENT' AND payout_phone = ?`
        )
        .bind(t, adminId, t, studentId, normalized),
      this.db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'PAYOUT_NUMBER_VERIFIED', 'User', ?, ?, ?, ?, ? WHERE changes() = 1`
        )
        .bind(crypto.randomUUID(), adminId, studentId, JSON.stringify({ phone: maskPhone(normalized) }), meta.ipAddress, meta.userAgent, t),
    ]);
    if (update.meta.changes !== 1) {
      throw new DomainError('PAYOUT_NUMBER_MISMATCH', 409, 'That is not the payout number on file for this student');
    }
    return { phone: normalized, verified: true };
  }

  /** Admin withdraws verification; the number must be verified again before any withdrawal. */
  async unverifyPayoutNumber(adminId: string, studentId: string, reason: string, meta: RequestMeta, now = new Date()) {
    if (typeof reason !== 'string' || reason.trim().length < 3) {
      throw new DomainError('REASON_REQUIRED', 400, 'A reason is required');
    }
    await this.loadStudent(studentId);
    const t = nowSec(now);
    await this.db.batch([
      this.db
        .prepare(
          'UPDATE users SET payout_phone_verified_at = NULL, payout_phone_verified_by_id = NULL, updated_at = ? WHERE id = ?'
        )
        .bind(t, studentId),
      auditStatement(this.db, adminId, AuditAction.PAYOUT_NUMBER_UNVERIFIED, 'User', studentId, { reason: reason.trim() }, meta, t),
    ]);
    return { verified: false };
  }
}

/** Audit rows keep only the last 3 digits of a phone number. */
export function maskPhone(phone: string | null): string | null {
  return phone ? `${'*'.repeat(Math.max(0, phone.length - 3))}${phone.slice(-3)}` : null;
}
