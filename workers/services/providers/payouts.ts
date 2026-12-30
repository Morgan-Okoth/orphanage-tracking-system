import { isLocalDemo, type RuntimeEnv } from '../../utils/runtime';

/**
 * Payout provider boundary. Every payout goes through this interface.
 * Phase 3-4 ships only the mock. The Paystack payout adapter is Phase 2 and is
 * deliberately not wired here: asking for it returns "disabled".
 */
export type SendStatus = 'SUCCESS' | 'PENDING' | 'FAILED' | 'INSUFFICIENT_FUNDS';

export interface PayoutRequest {
  /** Our unique reference. Re-sending the same reference must never pay twice. */
  reference: string;
  amountCents: number;
  /** 2547XXXXXXXX / 2541XXXXXXXX */
  phone: string;
  narrative: string;
}

export interface SendResult {
  status: SendStatus;
  providerRef?: string;
  failureReason?: string;
}

export interface StatusResult {
  status: 'SUCCESS' | 'PENDING' | 'FAILED' | 'NOT_FOUND';
  providerRef?: string;
  failureReason?: string;
}

export interface PayoutProvider {
  readonly name: string;
  /** True for the mock. Every payout it makes is stored and shown as SIMULATED. */
  readonly simulated: boolean;
  /** Money available to pay out, in cents. */
  getBalanceCents(): Promise<number>;
  /** Transfer fee the organisation pays on top of the amount, in cents. */
  feeCents(amountCents: number): number;
  /** May throw on timeout or network error; the caller then leaves the payout PROCESSING. */
  sendPayout(req: PayoutRequest): Promise<SendResult>;
  getPayoutStatus(reference: string): Promise<StatusResult>;
}

export class PayoutTimeoutError extends Error {
  constructor() {
    super('PAYOUT_TIMEOUT');
    this.name = 'PayoutTimeoutError';
  }
}

export const MOCK_FEE_CENTS = 2_000; // simulated flat KSh 20 per transfer

/**
 * Mock provider backed by two demo-only D1 tables (created by the demo seed or by tests,
 * never by a migration): demo_mock_float (one row) and demo_mock_transfers.
 *
 * Behaviour by payout phone, so failures can be shown in the demo:
 *  - ending in 0000: FAILED ("invalid account")
 *  - ending in 9999: the transfer is made but the response is "lost" (timeout)
 *  - anything else: SUCCESS
 * The float is debited atomically and a reference can only ever be paid once.
 */
export class MockPayoutProvider implements PayoutProvider {
  readonly name = 'mock';
  readonly simulated = true;

  constructor(private readonly db: D1Database) {}

  async getBalanceCents(): Promise<number> {
    const row = await this.db.prepare('SELECT balance_cents FROM demo_mock_float WHERE id = 1').first<{ balance_cents: number }>();
    return row?.balance_cents ?? 0;
  }

  feeCents(): number {
    return MOCK_FEE_CENTS;
  }

  async sendPayout(req: PayoutRequest): Promise<SendResult> {
    const existing = await this.getPayoutStatus(req.reference);
    if (existing.status !== 'NOT_FOUND') {
      return { status: existing.status === 'FAILED' ? 'FAILED' : existing.status, providerRef: existing.providerRef, failureReason: existing.failureReason };
    }
    const providerRef = `SIM-${req.reference.slice(-12).toUpperCase()}`;
    const now = Math.floor(Date.now() / 1000);

    if (req.phone.endsWith('0000')) {
      await this.db
        .prepare(
          `INSERT INTO demo_mock_transfers (reference, amount_cents, fee_cents, phone, status, provider_ref, failure_reason, created_at)
           VALUES (?, ?, 0, ?, 'FAILED', ?, 'Simulated: invalid mobile money account', ?) ON CONFLICT(reference) DO NOTHING`
        )
        .bind(req.reference, req.amountCents, req.phone, providerRef, now)
        .run();
      return { status: 'FAILED', providerRef, failureReason: 'Simulated: invalid mobile money account' };
    }

    const total = req.amountCents + MOCK_FEE_CENTS;
    // Claim the reference first, then debit only if this call claimed it. One D1 batch = one
    // transaction, so a reference can be debited once even under concurrent sends.
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO demo_mock_transfers (reference, amount_cents, fee_cents, phone, status, provider_ref, created_at)
           VALUES (?, ?, ?, ?, 'CLAIMED', ?, ?) ON CONFLICT(reference) DO NOTHING`
        )
        .bind(req.reference, req.amountCents, MOCK_FEE_CENTS, req.phone, providerRef, now),
      this.db
        .prepare(
          `UPDATE demo_mock_float SET balance_cents = balance_cents - ?1
           WHERE id = 1 AND balance_cents >= ?1
             AND EXISTS (SELECT 1 FROM demo_mock_transfers WHERE reference = ?2 AND status = 'CLAIMED')`
        )
        .bind(total, req.reference),
      this.db
        .prepare(
          `UPDATE demo_mock_transfers SET status = CASE WHEN changes() = 1 THEN 'SUCCESS' ELSE 'INSUFFICIENT' END
           WHERE reference = ? AND status = 'CLAIMED'`
        )
        .bind(req.reference),
      this.db.prepare(`DELETE FROM demo_mock_transfers WHERE reference = ? AND status = 'INSUFFICIENT'`).bind(req.reference),
    ]);
    const after = await this.getPayoutStatus(req.reference);
    if (after.status === 'NOT_FOUND') return { status: 'INSUFFICIENT_FUNDS', failureReason: 'Simulated float too low' };
    if (after.status === 'FAILED') return { status: 'FAILED', providerRef, failureReason: after.failureReason };

    if (req.phone.endsWith('9999')) throw new PayoutTimeoutError();
    return { status: 'SUCCESS', providerRef };
  }

  async getPayoutStatus(reference: string): Promise<StatusResult> {
    const row = await this.db
      .prepare('SELECT status, provider_ref, failure_reason FROM demo_mock_transfers WHERE reference = ?')
      .bind(reference)
      .first<{ status: 'SUCCESS' | 'FAILED'; provider_ref: string; failure_reason: string | null }>();
    if (!row || row.status === ('CLAIMED' as string)) return { status: row ? 'PENDING' : 'NOT_FOUND' };
    return { status: row.status, providerRef: row.provider_ref, failureReason: row.failure_reason ?? undefined };
  }
}

/** Demo-only tables for the mock. Not a migration; never created in production. */
export const MOCK_PROVIDER_DDL = [
  `CREATE TABLE IF NOT EXISTS demo_mock_float (id INTEGER PRIMARY KEY CHECK (id = 1), balance_cents INTEGER NOT NULL CHECK (balance_cents >= 0))`,
  `CREATE TABLE IF NOT EXISTS demo_mock_transfers (
     reference TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL, fee_cents INTEGER NOT NULL, phone TEXT NOT NULL,
     status TEXT NOT NULL, provider_ref TEXT, failure_reason TEXT, created_at INTEGER NOT NULL)`,
];

export interface PayoutProviderEnv extends RuntimeEnv {
  DB: D1Database;
  PAYOUT_PROVIDER?: string;
}

export type ProviderSelection =
  | { provider: PayoutProvider; disabledReason?: undefined }
  | { provider: null; disabledReason: 'MOCK_NOT_ALLOWED' | 'PROVIDER_NOT_INTEGRATED' };

/**
 * Pick the payout provider.
 *  - mock (default): only in the local demo or tests (see isLocalDemo). Anywhere else payouts are disabled.
 *  - anything else (e.g. paystack): disabled until the Phase 2 integration exists.
 * Disabled means payouts stay queued; nothing is ever marked as sent.
 */
export function selectPayoutProvider(env: PayoutProviderEnv, requestUrl?: string): ProviderSelection {
  const name = (env.PAYOUT_PROVIDER ?? 'mock').toLowerCase();
  if (name !== 'mock') return { provider: null, disabledReason: 'PROVIDER_NOT_INTEGRATED' };
  if (!isLocalDemo(env, requestUrl)) return { provider: null, disabledReason: 'MOCK_NOT_ALLOWED' };
  return { provider: new MockPayoutProvider(env.DB) };
}
