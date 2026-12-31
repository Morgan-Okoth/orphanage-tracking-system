import { AuditAction } from '../types';
import { DomainError, RequestMeta } from '../utils/domainError';
import { isValidPeriod } from '../utils/nairobiTime';
import { auditBestEffort } from './auditService';

const NAIROBI = 3 * 3600;

/** Unix-second bounds of a Nairobi calendar month. */
export function periodBounds(period: string): [number, number] {
  const [y, m] = period.split('-').map(Number);
  const start = Date.UTC(y, m - 1, 1) / 1000 - NAIROBI;
  const end = Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) / 1000 - NAIROBI;
  return [start, end];
}

/** CSV cell: quoted, and spreadsheet formulas neutralised. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

const kes = (c: number | null) => (c === null || c === undefined ? '' : (c / 100).toFixed(2));
const iso = (t: number | null) => (t ? new Date((t + NAIROBI) * 1000).toISOString().replace('T', ' ').slice(0, 16) : '');

/**
 * Every payout created in the month (upkeep, medical, fees) with its outcome, plus the receipt state
 * for medical and fee payments. Simulated rows are labelled so they are never read as real money.
 */
export async function monthlyExport(db: D1Database, adminId: string, period: string, meta: RequestMeta) {
  if (!isValidPeriod(period)) throw new DomainError('VALIDATION_ERROR', 400, 'Month must look like 2027-02');
  const [from, to] = periodBounds(period);
  const rows = await db
    .prepare(
      `SELECT p.created_at, p.paid_at, p.kind, p.amount_cents, p.fee_cents, p.status, p.simulated, p.reference, p.attempts, p.last_error,
              u.first_name, u.last_name, r.reason, r.receipt_status, r.receipt_due_at, r.over_cap_note
       FROM payouts p
       JOIN users u ON u.id = p.student_id
       LEFT JOIN support_requests r ON r.id = p.source_id AND p.kind IN ('MEDICAL', 'FEES')
       WHERE p.created_at >= ? AND p.created_at < ?
       ORDER BY p.created_at, p.rowid`
    )
    .bind(from, to)
    .all<Record<string, any>>();
  const list = rows.results ?? [];
  const header = [
    'Requested (Nairobi)', 'Paid (Nairobi)', 'Student', 'Type', 'Amount KES', 'Transfer fee KES', 'Status', 'Simulated',
    'Reference', 'Attempts', 'Reason', 'Receipt', 'Receipt due (Nairobi)', 'Over-limit approval note', 'Last error',
  ];
  const lines = [header.map(csvCell).join(',')];
  let paidCents = 0;
  let feeCents = 0;
  let simulated = 0;
  for (const r of list) {
    if (r.status === 'PAID') {
      paidCents += r.amount_cents;
      feeCents += r.fee_cents ?? 0;
    }
    if (r.simulated) simulated++;
    lines.push(
      [
        iso(r.created_at), iso(r.paid_at), `${r.first_name} ${r.last_name}`, String(r.kind).toLowerCase(), kes(r.amount_cents), kes(r.fee_cents),
        r.status, r.simulated ? 'SIMULATED - not real money' : 'no', r.reference, r.attempts, r.reason ?? '',
        r.receipt_status && r.receipt_status !== 'NOT_DUE' ? String(r.receipt_status).toLowerCase() : '', iso(r.receipt_due_at),
        r.over_cap_note ?? '', r.last_error ?? '',
      ].map(csvCell).join(',')
    );
  }
  lines.push('');
  lines.push([csvCell('Total paid KES'), csvCell(kes(paidCents))].join(','));
  lines.push([csvCell('Total transfer fees KES'), csvCell(kes(feeCents))].join(','));
  if (simulated) lines.push(csvCell(`${simulated} row(s) are SIMULATED by the local demo. No real money moved.`));

  await auditBestEffort(db, adminId, AuditAction.EXPORT_GENERATED, 'MonthlyExport', period, { rows: list.length, simulated }, meta);
  return { csv: '\uFEFF' + lines.join('\r\n') + '\r\n', rows: list.length, simulated };
}
