import { Context, Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware, getCurrentUser, requireRole } from '../api/middleware/auth';
import { AllowanceService } from '../services/allowanceService';
import { PinService } from '../services/pinService';
import { requestMeta } from '../services/auditService';
import { UserService } from '../services/userService';
import { UserRole } from '../types';
import { DomainError } from '../utils/domainError';
import { sanitizeText } from '../utils/validation';

/**
 * Phase 1 allowance API. No provider calls: a withdrawal is recorded as QUEUED
 * with a unique payout reference and nothing is sent until Phase 2.
 *
 * "The admin" is ADMIN_LEVEL_1 (with SUPERADMIN), the role that already approves accounts.
 */
const ADMIN_ROLES = [UserRole.ADMIN_LEVEL_1, UserRole.SUPERADMIN];

const pinSchema = z.string().regex(/^\d{4}$/, 'PIN must be exactly 4 digits');
const reasonSchema = z.string().trim().min(3, 'Reason is required').max(500);

const schemas = {
  setPin: z.object({ password: z.string().min(1).max(200), pin: pinSchema }),
  changePin: z.object({ currentPin: pinSchema, newPin: pinSchema }),
  withdraw: z.object({ pin: pinSchema }),
  payoutNumber: z.object({ phone: z.string().min(9).max(20), pin: pinSchema }),
  verifyPayout: z.object({ phone: z.string().min(9).max(20) }),
  reason: z.object({ reason: reasonSchema }),
  optionalReason: z.object({ reason: reasonSchema.optional() }),
  createAllowance: z.object({ studentId: z.string().min(1).max(100) }),
  settings: z
    .object({
      upkeepMonthlyKes: z.number().int().positive().max(100_000).optional(),
      windowStartDay: z.number().int().min(1).max(28).optional(),
      windowEndDay: z.number().int().min(1).max(28).optional(),
    })
    .refine((v) => Object.keys(v).length > 0, 'Provide at least one setting'),
};

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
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
function handle(fn: (c: Context) => Promise<unknown>, successStatus: 200 | 201 = 200) {
  return async (c: Context) => {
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
      console.error('Allowance API error:', error instanceof Error ? error.message : error);
      return c.json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } }, 500);
    }
  };
}

const svc = (c: Context) => new AllowanceService(c.env.DB);
const pins = (c: Context) => new PinService(c.env.DB);
const me = (c: Context) => getCurrentUser(c).userId;

const allowanceRoutes = new Hono();
allowanceRoutes.use('*', authMiddleware());

// ─── Student ────────────────────────────────────────────────────────────────

const student = requireRole(UserRole.STUDENT);

allowanceRoutes.get('/me', student, handle((c) => svc(c).getStudentSummary(me(c))));

allowanceRoutes.get(
  '/me/ledger',
  student,
  handle(async (c) => {
    const a = await svc(c).getLiveAllowanceForStudent(me(c));
    return a ? svc(c).getLedger(a.id) : [];
  })
);

allowanceRoutes.post(
  '/me/withdraw',
  student,
  handle(async (c) => {
    const { pin } = await body(c, schemas.withdraw);
    return svc(c).requestWithdrawal(me(c), pin, requestMeta(c));
  }, 201)
);

allowanceRoutes.put(
  '/me/payout-number',
  student,
  handle(async (c) => {
    const { phone, pin } = await body(c, schemas.payoutNumber);
    return svc(c).setPayoutNumber(me(c), phone, pin, requestMeta(c));
  })
);

allowanceRoutes.post(
  '/me/pin',
  student,
  handle(async (c) => {
    const { password, pin } = await body(c, schemas.setPin);
    await pins(c).setPin(me(c), password, pin, requestMeta(c));
    return { pinSet: true };
  }, 201)
);

allowanceRoutes.put(
  '/me/pin',
  student,
  handle(async (c) => {
    const { currentPin, newPin } = await body(c, schemas.changePin);
    await pins(c).changePin(me(c), currentPin, newPin, requestMeta(c));
    return { pinChanged: true };
  })
);

// ─── Admin ──────────────────────────────────────────────────────────────────

const admin = requireRole(...ADMIN_ROLES);

allowanceRoutes.get('/settings', admin, handle(async (c) => {
  const s = await svc(c).getSettings();
  return { ...s, upkeepMonthlyKes: s.upkeepMonthlyCents / 100 };
}));

allowanceRoutes.put(
  '/settings',
  admin,
  handle(async (c) => {
    const input = await body(c, schemas.settings);
    const s = await svc(c).updateSettings(
      me(c),
      {
        ...(input.upkeepMonthlyKes !== undefined && { upkeepMonthlyCents: input.upkeepMonthlyKes * 100 }),
        ...(input.windowStartDay !== undefined && { windowStartDay: input.windowStartDay }),
        ...(input.windowEndDay !== undefined && { windowEndDay: input.windowEndDay }),
      },
      requestMeta(c)
    );
    return { ...s, upkeepMonthlyKes: s.upkeepMonthlyCents / 100 };
  })
);

allowanceRoutes.get('/', admin, handle((c) => svc(c).listAllowances()));

allowanceRoutes.post(
  '/',
  admin,
  handle(async (c) => {
    const { studentId } = await body(c, schemas.createAllowance);
    return svc(c).createAllowance(me(c), studentId, requestMeta(c));
  }, 201)
);

allowanceRoutes.get('/students/:studentId', admin, handle((c) => svc(c).getStudentSummary(c.req.param('studentId'))));

allowanceRoutes.get(
  '/:id/ledger',
  admin,
  handle(async (c) => {
    await svc(c).getAllowance(c.req.param('id'));
    return svc(c).getLedger(c.req.param('id'));
  })
);

allowanceRoutes.post(
  '/:id/pause',
  admin,
  handle(async (c) => {
    const { reason } = await body(c, schemas.reason);
    return svc(c).pauseAllowance(me(c), c.req.param('id'), sanitizeText(reason, 500), requestMeta(c));
  })
);

allowanceRoutes.post(
  '/:id/resume',
  admin,
  handle(async (c) => {
    const { reason } = await body(c, schemas.optionalReason);
    return svc(c).resumeAllowance(me(c), c.req.param('id'), reason && sanitizeText(reason, 500), requestMeta(c));
  })
);

allowanceRoutes.post(
  '/students/:studentId/payout-number/verify',
  admin,
  handle(async (c) => {
    const { phone } = await body(c, schemas.verifyPayout);
    return svc(c).verifyPayoutNumber(me(c), c.req.param('studentId'), phone, requestMeta(c));
  })
);

allowanceRoutes.post(
  '/students/:studentId/payout-number/unverify',
  admin,
  handle(async (c) => {
    const { reason } = await body(c, schemas.reason);
    return svc(c).unverifyPayoutNumber(me(c), c.req.param('studentId'), sanitizeText(reason, 500), requestMeta(c));
  })
);

allowanceRoutes.post(
  '/students/:studentId/pin/reset',
  admin,
  handle(async (c) => {
    const { reason } = await body(c, schemas.reason);
    await pins(c).resetPin(me(c), c.req.param('studentId'), sanitizeText(reason, 500), requestMeta(c));
    return { pinReset: true };
  })
);

/**
 * Explicit approval for money of an already-ACTIVE student created before Phase 1.
 * Mounted under /api/v1/users/:id/confirm-approval by the router.
 */
export const confirmApproval = handle(async (c) => {
  return new UserService().confirmApproval(c.env.DB, c.req.param('id'), me(c), c);
});

export default allowanceRoutes;
