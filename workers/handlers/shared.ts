import { Context } from 'hono';
import { z } from 'zod';
import { getCurrentUser } from '../api/middleware/auth';
import { PayoutService } from '../services/payoutService';
import { selectPayoutProvider } from '../services/providers/payouts';
import { UserRole } from '../types';
import { DomainError } from '../utils/domainError';
import { currentTime } from '../utils/runtime';

/** "The admin": the role that already approves accounts, plus SUPERADMIN. */
export const ADMIN_ROLES = [UserRole.ADMIN_LEVEL_1, UserRole.SUPERADMIN];

export async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    raw = {};
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError('VALIDATION_ERROR', 400, 'Invalid input data', { issues: parsed.error.issues });
  }
  return parsed.data;
}

const LEGACY_USER_ERRORS: Record<string, [string, 400 | 404 | 409]> = {
  USER_NOT_FOUND: ['User not found', 404],
  NOT_A_STUDENT: ['Only students can be approved for allowances', 400],
  USER_NOT_ACTIVE: ['Account must be active first', 409],
  ALREADY_APPROVED: ['Student is already approved', 409],
};

/** Wrap a handler: DomainError -> its status and code; anything else -> 500 without details. */
export function handle(fn: (c: Context) => Promise<unknown>, successStatus: 200 | 201 = 200) {
  return async (c: Context) => {
    // Balances and payout states must never be cached by a browser, proxy or service worker.
    c.header('Cache-Control', 'no-store');
    try {
      const data = await fn(c);
      return c.json({ success: true, data }, successStatus);
    } catch (error) {
      if (error instanceof DomainError) {
        return c.json(
          { success: false, error: { code: error.code, message: error.message, details: error.details } },
          error.status
        );
      }
      if (error instanceof Error && LEGACY_USER_ERRORS[error.message]) {
        const [message, status] = LEGACY_USER_ERRORS[error.message];
        return c.json({ success: false, error: { code: error.message, message } }, status);
      }
      console.error('API error:', error instanceof Error ? error.message : error);
      return c.json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } }, 500);
    }
  };
}

export const me = (c: Context) => getCurrentUser(c).userId;

/** Real time, or the demo clock in the local demo only. */
export const now = (c: Context) => currentTime(c.env, c.req.url);

export const payoutService = (c: Context) => new PayoutService(c.env.DB, selectPayoutProvider(c.env, c.req.url));
