import bcrypt from 'bcryptjs';
import { AuditAction } from '../types';
import { DomainError, RequestMeta } from '../utils/domainError';
import { auditBestEffort, auditStatement } from './auditService';

/**
 * Withdrawal PIN: 4 digits, hashed with PBKDF2-SHA256 (WebCrypto, 100k iterations,
 * random 16-byte salt). Locks for LOCK_SECONDS after MAX_ATTEMPTS consecutive wrong PINs.
 * A short PIN is only as strong as the lockout; the hash just keeps it out of plain sight.
 */
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_SECONDS = 30 * 60;
const PBKDF2_ITERATIONS = 100_000; // Workers' WebCrypto maximum
const HASH_PREFIX = 'pbkdf2-sha256';

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => new Uint8Array(hex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));

async function derive(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPin(pin: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(pin, salt, PBKDF2_ITERATIONS);
  return `${HASH_PREFIX}$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(hash)}`;
}

export async function verifyPinHash(pin: string, stored: string): Promise<boolean> {
  const [prefix, iter, saltHex, hashHex] = stored.split('$');
  if (prefix !== HASH_PREFIX || !iter || !saltHex || !hashHex) return false;
  const actual = await derive(pin, fromHex(saltHex), Number(iter));
  const expected = fromHex(hashHex);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

/** Throws PIN_FORMAT or PIN_TOO_SIMPLE. */
export function assertPinFormat(pin: unknown): asserts pin is string {
  if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
    throw new DomainError('PIN_FORMAT', 400, 'PIN must be exactly 4 digits');
  }
  const ascending = '0123456789';
  const descending = '9876543210';
  if (/^(\d)\1{3}$/.test(pin) || ascending.includes(pin) || descending.includes(pin)) {
    throw new DomainError('PIN_TOO_SIMPLE', 400, 'Choose a PIN that is not a repeated or sequential number');
  }
}

interface PinRow {
  id: string;
  password_hash: string;
  pin_hash: string | null;
  pin_failed_attempts: number;
  pin_locked_until: number | null;
}

const nowSec = (now: Date) => Math.floor(now.getTime() / 1000);

export class PinService {
  constructor(private readonly db: D1Database) {}

  private async load(userId: string): Promise<PinRow> {
    const row = await this.db
      .prepare('SELECT id, password_hash, pin_hash, pin_failed_attempts, pin_locked_until FROM users WHERE id = ?')
      .bind(userId)
      .first<PinRow>();
    if (!row) throw new DomainError('USER_NOT_FOUND', 404, 'User not found');
    return row;
  }

  /** First-time PIN. Requires the account password. */
  async setPin(userId: string, password: string, pin: string, meta: RequestMeta, now = new Date()): Promise<void> {
    assertPinFormat(pin);
    const row = await this.load(userId);
    if (row.pin_hash) throw new DomainError('PIN_ALREADY_SET', 409, 'A PIN is already set. Use change PIN instead.');
    if (typeof password !== 'string' || !(await bcrypt.compare(password, row.password_hash))) {
      throw new DomainError('INVALID_PASSWORD', 401, 'Password is incorrect');
    }
    const hash = await hashPin(pin);
    const [update] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE users SET pin_hash = ?, pin_set_at = ?, pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = ?
           WHERE id = ? AND pin_hash IS NULL`
        )
        .bind(hash, nowSec(now), nowSec(now), userId),
      // Audit only if the update applied (guards a double-tap race).
      this.db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'PIN_SET', 'User', ?, '{}', ?, ?, ? WHERE changes() = 1`
        )
        .bind(crypto.randomUUID(), userId, userId, meta.ipAddress, meta.userAgent, nowSec(now)),
    ]);
    if (update.meta.changes !== 1) throw new DomainError('PIN_ALREADY_SET', 409, 'A PIN is already set.');
  }

  /** Change PIN. Requires the current PIN (counts toward lockout). */
  async changePin(userId: string, currentPin: string, newPin: string, meta: RequestMeta, now = new Date()): Promise<void> {
    assertPinFormat(newPin);
    await this.checkPin(userId, currentPin, meta, now);
    const hash = await hashPin(newPin);
    await this.db.batch([
      this.db
        .prepare('UPDATE users SET pin_hash = ?, pin_set_at = ?, updated_at = ? WHERE id = ?')
        .bind(hash, nowSec(now), nowSec(now), userId),
      auditStatement(this.db, userId, AuditAction.PIN_CHANGED, 'User', userId, {}, meta, nowSec(now)),
    ]);
  }

  /** Admin clears the PIN and any lock. The student then sets a new PIN with their password. */
  async resetPin(adminId: string, userId: string, reason: string, meta: RequestMeta, now = new Date()): Promise<void> {
    await this.load(userId);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE users SET pin_hash = NULL, pin_set_at = NULL, pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = ?
           WHERE id = ?`
        )
        .bind(nowSec(now), userId),
      auditStatement(this.db, adminId, AuditAction.PIN_RESET, 'User', userId, { reason }, meta, nowSec(now)),
    ]);
  }

  /**
   * Verify a PIN with lockout. Throws PIN_NOT_SET, PIN_LOCKED or PIN_INVALID.
   * Failed attempts are counted with a single atomic UPDATE, so parallel wrong
   * guesses cannot slip past the limit.
   */
  async checkPin(userId: string, pin: string, meta: RequestMeta, now = new Date()): Promise<void> {
    const row = await this.load(userId);
    const t = nowSec(now);
    if (!row.pin_hash) throw new DomainError('PIN_NOT_SET', 403, 'Set a withdrawal PIN first');
    if (row.pin_locked_until && row.pin_locked_until > t) {
      throw new DomainError('PIN_LOCKED', 423, 'Too many wrong PINs. Try later or ask the admin to reset your PIN.', {
        lockedUntil: new Date(row.pin_locked_until * 1000).toISOString(),
      });
    }

    const ok = typeof pin === 'string' && /^\d{4}$/.test(pin) && (await verifyPinHash(pin, row.pin_hash));
    if (ok) {
      if (row.pin_failed_attempts !== 0 || row.pin_locked_until) {
        await this.db
          .prepare('UPDATE users SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = ?')
          .bind(userId)
          .run();
      }
      return;
    }

    // An expired lock starts a fresh count. Otherwise add one; lock on reaching the limit.
    const updated = await this.db
      .prepare(
        `UPDATE users SET
           pin_failed_attempts = CASE WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= ?1 THEN 1
                                      ELSE pin_failed_attempts + 1 END,
           pin_locked_until = CASE WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= ?1 THEN NULL
                                   WHEN pin_failed_attempts + 1 >= ?2 THEN ?3
                                   ELSE pin_locked_until END
         WHERE id = ?4
         RETURNING pin_failed_attempts AS attempts, pin_locked_until AS lockedUntil`
      )
      .bind(t, PIN_MAX_ATTEMPTS, t + PIN_LOCK_SECONDS, userId)
      .first<{ attempts: number; lockedUntil: number | null }>();

    const attempts = updated?.attempts ?? PIN_MAX_ATTEMPTS;
    const locked = !!updated?.lockedUntil && updated.lockedUntil > t;
    await auditBestEffort(
      this.db,
      userId,
      locked ? AuditAction.PIN_LOCKED : AuditAction.PIN_FAILED,
      'User',
      userId,
      { attempts },
      meta
    );
    if (locked) {
      throw new DomainError('PIN_LOCKED', 423, 'Too many wrong PINs. Try later or ask the admin to reset your PIN.', {
        lockedUntil: new Date(updated!.lockedUntil! * 1000).toISOString(),
      });
    }
    throw new DomainError('PIN_INVALID', 401, 'Wrong PIN', {
      attemptsRemaining: Math.max(0, PIN_MAX_ATTEMPTS - attempts),
    });
  }
}
