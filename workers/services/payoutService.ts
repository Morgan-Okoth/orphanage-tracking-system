import { DomainError } from '../utils/domainError';
import { PayoutTimeoutError, type ProviderSelection, type PayoutProvider } from './providers/payouts';

/**
 * Payout queue for every kind of payment (upkeep, medical, fees).
 *
 * State machine (each transition is one conditional UPDATE, so concurrent workers cannot both act):
 *   QUEUED -> AWAITING_FUNDS      float too low (checked before sending; nothing sent)
 *   QUEUED | AWAITING_FUNDS -> PROCESSING   claimed by exactly one worker, then sent once
 *   PROCESSING -> PAID | FAILED   provider answer, or later status check
 *   PROCESSING stays PROCESSING   timeout / unknown outcome: never re-sent, only status-checked
 *   PROCESSING -> AWAITING_FUNDS  only when the provider says it rejected for lack of funds (nothing sent)
 * A FAILED upkeep payout returns the money to the student's balance (ledger reversal).
 */
export type PayoutStatus = 'QUEUED' | 'AWAITING_FUNDS' | 'PROCESSING' | 'PAID' | 'FAILED';

export interface PayoutRow {
  id: string;
  kind: 'UPKEEP' | 'MEDICAL' | 'FEES';
  source_id: string;
  student_id: string;
  amount_cents: number;
  fee_cents: number | null;
  phone: string;
  reference: string;
  status: PayoutStatus;
  provider: string | null;
  simulated: number;
  provider_ref: string | null;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
  paid_at: number | null;
}

export interface ProcessOutcome {
  payout: PayoutRow;
  disabledReason?: string;
}

const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const RECEIPT_DAYS = 7;

function auditSql(action: string, extraWhere = 'changes() = 1') {
  return `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
          SELECT ?, NULL, '${action}', 'Payout', id,
                 json_object('kind', kind, 'amountCents', amount_cents, 'reference', reference, 'simulated', simulated, 'note', ?),
                 'system', 'payout-worker', ?
          FROM payouts WHERE id = ? AND ${extraWhere}`;
}

export class PayoutService {
  constructor(private readonly db: D1Database, private readonly selection: ProviderSelection) {}

  get provider(): PayoutProvider | null {
    return this.selection.provider;
  }

  /** Statement that queues the payout for a withdrawal created earlier in the same batch. */
  static queueForWithdrawal(db: D1Database, payoutId: string, withdrawalId: string, t: number): D1PreparedStatement {
    return db
      .prepare(
        `INSERT INTO payouts (id, kind, source_id, student_id, amount_cents, phone, reference, status, created_at, updated_at)
         SELECT ?, 'UPKEEP', id, student_id, amount_cents, payout_phone, payout_reference, 'QUEUED', ?, ?
         FROM allowance_withdrawals WHERE id = ?`
      )
      .bind(payoutId, t, t, withdrawalId);
  }

  async get(id: string): Promise<PayoutRow> {
    const row = await this.db.prepare('SELECT * FROM payouts WHERE id = ?').bind(id).first<PayoutRow>();
    if (!row) throw new DomainError('PAYOUT_NOT_FOUND', 404, 'Payout not found');
    return row;
  }

  // ─── Transitions ──────────────────────────────────────────────────────────

  private paidStatements(id: string, providerRef: string | undefined, t: number): D1PreparedStatement[] {
    const db = this.db;
    return [
      db
        .prepare(
          `UPDATE payouts SET status = 'PAID', paid_at = ?, provider_ref = COALESCE(?, provider_ref), last_error = NULL, updated_at = ?
           WHERE id = ? AND status = 'PROCESSING'`
        )
        .bind(t, providerRef ?? null, t, id),
      db.prepare(auditSql('PAYOUT_PAID')).bind(crypto.randomUUID(), null, t, id),
      db
        .prepare(
          `UPDATE allowance_withdrawals SET status = 'PAID', updated_at = ?
           WHERE id = (SELECT source_id FROM payouts WHERE id = ? AND kind = 'UPKEEP' AND status = 'PAID')
             AND status IN ('QUEUED', 'PROCESSING')`
        )
        .bind(t, id),
      db
        .prepare(
          `UPDATE support_requests SET status = 'PAID', paid_at = ?1, updated_at = ?1, receipt_status = 'DUE',
             receipt_due_at = CASE kind WHEN 'MEDICAL' THEN ?1 + ${RECEIPT_DAYS * 86400} ELSE NULL END
           WHERE id = (SELECT source_id FROM payouts WHERE id = ?2 AND kind IN ('MEDICAL', 'FEES') AND status = 'PAID')
             AND status = 'APPROVED'`
        )
        .bind(t, id),
    ];
  }

  private failedStatements(id: string, reason: string, t: number): D1PreparedStatement[] {
    const db = this.db;
    return [
      db
        .prepare(`UPDATE payouts SET status = 'FAILED', last_error = ?, updated_at = ? WHERE id = ? AND status = 'PROCESSING'`)
        .bind(reason, t, id),
      db.prepare(auditSql('PAYOUT_FAILED')).bind(crypto.randomUUID(), reason, t, id),
      db
        .prepare(
          `UPDATE allowance_withdrawals SET status = 'FAILED', updated_at = ?
           WHERE id = (SELECT source_id FROM payouts WHERE id = ? AND kind = 'UPKEEP' AND status = 'FAILED')
             AND status IN ('QUEUED', 'PROCESSING')`
        )
        .bind(t, id),
      // Money goes back to the balance. The key makes the reversal happen once.
      db
        .prepare(
          `INSERT INTO ledger_entries (id, student_id, allowance_id, entry_type, direction, amount_cents, period, withdrawal_id, idempotency_key, note, created_at)
           SELECT ?, w.student_id, w.allowance_id, 'WITHDRAWAL_REVERSAL', 'CREDIT', w.amount_cents, w.period, w.id,
                  'reversal:' || w.id, 'Payout failed; amount returned to balance', ?
           FROM allowance_withdrawals w
           WHERE w.id = (SELECT source_id FROM payouts WHERE id = ? AND kind = 'UPKEEP' AND status = 'FAILED') AND w.status = 'FAILED'
           ON CONFLICT(idempotency_key) DO NOTHING`
        )
        .bind(crypto.randomUUID(), t, id),
      db
        .prepare(
          `UPDATE support_requests SET status = 'PAYOUT_FAILED', updated_at = ?
           WHERE id = (SELECT source_id FROM payouts WHERE id = ? AND kind IN ('MEDICAL', 'FEES') AND status = 'FAILED')
             AND status = 'APPROVED'`
        )
        .bind(t, id),
    ];
  }

  private async markAwaitingFunds(id: string, fromProcessing: boolean, note: string, t: number) {
    const from = fromProcessing ? `('PROCESSING')` : `('QUEUED')`;
    await this.db.batch([
      this.db
        .prepare(`UPDATE payouts SET status = 'AWAITING_FUNDS', last_error = ?, updated_at = ? WHERE id = ? AND status IN ${from}`)
        .bind(note, t, id),
      this.db.prepare(auditSql('PAYOUT_AWAITING_FUNDS')).bind(crypto.randomUUID(), note, t, id),
      this.db
        .prepare(
          `UPDATE allowance_withdrawals SET status = 'QUEUED', updated_at = ?
           WHERE id = (SELECT source_id FROM payouts WHERE id = ? AND kind = 'UPKEEP' AND status = 'AWAITING_FUNDS')
             AND status = 'PROCESSING'`
        )
        .bind(t, id),
    ]);
  }

  /**
   * Try to pay one payout. Safe to call any number of times, concurrently.
   * Never sends a payout that is already PROCESSING, PAID or FAILED.
   */
  async process(id: string, now = new Date()): Promise<ProcessOutcome> {
    let payout = await this.get(id);
    const provider = this.selection.provider;
    if (!provider) return { payout, disabledReason: this.selection.disabledReason };
    if (payout.status !== 'QUEUED' && payout.status !== 'AWAITING_FUNDS') return { payout };

    const t = sec(now);
    const fee = provider.feeCents(payout.amount_cents);
    const balance = await provider.getBalanceCents();
    if (balance < payout.amount_cents + fee) {
      await this.markAwaitingFunds(id, false, 'Waiting for funds', t);
      return { payout: await this.get(id) };
    }

    const [claim] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE payouts SET status = 'PROCESSING', attempts = attempts + 1, sent_at = ?, provider = ?, simulated = ?,
             fee_cents = ?, last_error = NULL, updated_at = ?
           WHERE id = ? AND status IN ('QUEUED', 'AWAITING_FUNDS')`
        )
        .bind(t, provider.name, provider.simulated ? 1 : 0, fee, t, id),
      this.db.prepare(auditSql('PAYOUT_SENT')).bind(crypto.randomUUID(), null, t, id),
      this.db
        .prepare(
          `UPDATE allowance_withdrawals SET status = 'PROCESSING', updated_at = ?
           WHERE id = (SELECT source_id FROM payouts WHERE id = ? AND kind = 'UPKEEP' AND status = 'PROCESSING') AND status = 'QUEUED'`
        )
        .bind(t, id),
    ]);
    if (claim.meta.changes !== 1) return { payout: await this.get(id) }; // another worker has it

    payout = await this.get(id);
    try {
      const result = await provider.sendPayout({
        reference: payout.reference,
        amountCents: payout.amount_cents,
        phone: payout.phone,
        narrative: `Bethel ${payout.kind.toLowerCase()} ${payout.reference.slice(-8)}`,
      });
      if (result.status === 'SUCCESS') await this.db.batch(this.paidStatements(id, result.providerRef, t));
      else if (result.status === 'FAILED') await this.db.batch(this.failedStatements(id, result.failureReason ?? 'Payout failed', t));
      else if (result.status === 'INSUFFICIENT_FUNDS') await this.markAwaitingFunds(id, true, 'Provider reported insufficient funds', t);
      else {
        await this.db
          .prepare(`UPDATE payouts SET provider_ref = COALESCE(?, provider_ref), updated_at = ? WHERE id = ? AND status = 'PROCESSING'`)
          .bind(result.providerRef ?? null, t, id)
          .run();
      }
    } catch (error) {
      // Outcome unknown. Do NOT resend. A status check settles it later.
      const note = error instanceof PayoutTimeoutError ? 'Timeout: outcome unknown, checking status (never resent)' : 'Send error: outcome unknown, checking status (never resent)';
      await this.db.batch([
        this.db.prepare(`UPDATE payouts SET last_error = ?, updated_at = ? WHERE id = ? AND status = 'PROCESSING'`).bind(note, t, id),
        this.db.prepare(auditSql('PAYOUT_UNCERTAIN', "status = 'PROCESSING'")).bind(crypto.randomUUID(), note, t, id),
      ]);
    }
    return { payout: await this.get(id) };
  }

  /** Ask the provider what happened to a PROCESSING payout. Never sends. */
  async reconcile(id: string, now = new Date()): Promise<ProcessOutcome> {
    const payout = await this.get(id);
    const provider = this.selection.provider;
    if (!provider) return { payout, disabledReason: this.selection.disabledReason };
    if (payout.status !== 'PROCESSING') return { payout };
    const t = sec(now);
    const status = await provider.getPayoutStatus(payout.reference);
    if (status.status === 'SUCCESS') await this.db.batch(this.paidStatements(id, status.providerRef, t));
    else if (status.status === 'FAILED') await this.db.batch(this.failedStatements(id, status.failureReason ?? 'Payout failed', t));
    else if (status.status === 'NOT_FOUND') {
      await this.db
        .prepare(`UPDATE payouts SET last_error = ?, updated_at = ? WHERE id = ? AND status = 'PROCESSING'`)
        .bind('Provider has no record yet. Left as processing for manual review; not resent.', t, id)
        .run();
    }
    return { payout: await this.get(id) };
  }

  /** Oldest first. Each payout re-checks the float, so smaller later payouts can still go out. */
  async processPending(now = new Date(), limit = 100) {
    const counts = { paid: 0, awaitingFunds: 0, processing: 0, failed: 0, disabled: false };
    if (!this.selection.provider) return { ...counts, disabled: true, disabledReason: this.selection.disabledReason };
    const processing = await this.db
      .prepare(`SELECT id FROM payouts WHERE status = 'PROCESSING' ORDER BY created_at, rowid LIMIT ?`)
      .bind(limit)
      .all<{ id: string }>();
    for (const { id } of processing.results ?? []) await this.reconcile(id, now);
    const rows = await this.db
      .prepare(`SELECT id FROM payouts WHERE status IN ('QUEUED', 'AWAITING_FUNDS') ORDER BY created_at, rowid LIMIT ?`)
      .bind(limit)
      .all<{ id: string }>();
    for (const { id } of rows.results ?? []) {
      const { payout } = await this.process(id, now);
      if (payout.status === 'PAID') counts.paid++;
      else if (payout.status === 'AWAITING_FUNDS') counts.awaitingFunds++;
      else if (payout.status === 'PROCESSING') counts.processing++;
      else if (payout.status === 'FAILED') counts.failed++;
    }
    return counts;
  }

  // ─── Reads ────────────────────────────────────────────────────────────────

  async list(filter: { status?: PayoutStatus; studentId?: string } = {}) {
    const where: string[] = [];
    const binds: unknown[] = [];
    if (filter.status) {
      where.push('p.status = ?');
      binds.push(filter.status);
    }
    if (filter.studentId) {
      where.push('p.student_id = ?');
      binds.push(filter.studentId);
    }
    const rows = await this.db
      .prepare(
        `SELECT p.id, p.kind, p.source_id, p.student_id, p.amount_cents, p.fee_cents, p.reference, p.status, p.simulated,
                p.attempts, p.last_error, p.created_at, p.sent_at, p.paid_at, u.first_name, u.last_name
         FROM payouts p JOIN users u ON u.id = p.student_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY p.created_at DESC, p.rowid DESC LIMIT 200`
      )
      .bind(...binds)
      .all();
    return rows.results ?? [];
  }

  /**
   * What the organisation owes versus what it holds. "This month" adds every active
   * allowance's current balance, because each student may withdraw all of it in the window.
   */
  async funding() {
    const provider = this.selection.provider;
    const fee = (amount: number) => (provider ? provider.feeCents(amount) : 0);
    const balanceCents = provider ? await provider.getBalanceCents() : null;

    const queued = await this.db
      .prepare(`SELECT amount_cents FROM payouts WHERE status IN ('QUEUED', 'AWAITING_FUNDS')`)
      .all<{ amount_cents: number }>();
    const queuedCents = (queued.results ?? []).reduce((s, r) => s + r.amount_cents + fee(r.amount_cents), 0);
    const awaiting = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM payouts WHERE status = 'AWAITING_FUNDS'`)
      .first<{ n: number }>();
    const processing = await this.db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM payouts WHERE status = 'PROCESSING'`)
      .first<{ n: number; s: number }>();
    const upkeep = await this.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(b), 0) AS s FROM (
           SELECT COALESCE(SUM(CASE l.direction WHEN 'CREDIT' THEN l.amount_cents ELSE -l.amount_cents END), 0) AS b
           FROM allowances a LEFT JOIN ledger_entries l ON l.allowance_id = a.id
           WHERE a.status = 'ACTIVE' GROUP BY a.id) WHERE b > 0`
      )
      .first<{ n: number; s: number }>();
    const pendingSupport = await this.db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS s FROM support_requests WHERE status = 'SUBMITTED'`)
      .first<{ n: number; s: number }>();

    const upkeepCents = (upkeep?.s ?? 0) + (upkeep?.n ?? 0) * fee(0);
    const shortfallNowCents = balanceCents === null ? null : Math.max(0, queuedCents - balanceCents);
    const shortfallMonthCents = balanceCents === null ? null : Math.max(0, queuedCents + upkeepCents - balanceCents);
    const level = !provider ? 'DISABLED' : shortfallNowCents! > 0 ? 'SHORTFALL' : shortfallMonthCents! > 0 ? 'LOW' : 'OK';

    return {
      provider: provider?.name ?? null,
      simulated: provider?.simulated ?? false,
      payoutsDisabledReason: this.selection.disabledReason ?? null,
      balanceCents,
      queuedCents,
      awaitingFundsCount: awaiting?.n ?? 0,
      processingCount: processing?.n ?? 0,
      upkeepDueThisMonthCents: upkeepCents,
      upkeepStudentsWithBalance: upkeep?.n ?? 0,
      pendingSupportCents: pendingSupport?.s ?? 0,
      pendingSupportCount: pendingSupport?.n ?? 0,
      shortfallNowCents,
      shortfallMonthCents,
      level,
    };
  }
}
