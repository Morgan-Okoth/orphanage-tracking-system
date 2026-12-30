import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware, requireRole } from '../api/middleware/auth';
import { AllowanceService } from '../services/allowanceService';
import { PinService } from '../services/pinService';
import { requestMeta } from '../services/auditService';
import { UserService } from '../services/userService';
import { UserRole } from '../types';
import { sanitizeText } from '../utils/validation';
import { ADMIN_ROLES, body, handle, me, now, payoutService } from './shared';
import type { Context } from 'hono';

/**
 * Upkeep allowance API. A withdrawal is queued for payout in the same transaction and,
 * if a payout provider is available, sent straight away. Upkeep never needs admin approval.
 * Outside the local demo no provider is available (Paystack is not integrated), so payouts stay QUEUED.
 */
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

const svc = (c: Context) => new AllowanceService(c.env.DB);
const pins = (c: Context) => new PinService(c.env.DB);

const allowanceRoutes = new Hono();
allowanceRoutes.use('*', authMiddleware());

// ─── Student ────────────────────────────────────────────────────────────────

const student = requireRole(UserRole.STUDENT);

allowanceRoutes.get('/me', student, handle(async (c) => svc(c).getStudentSummary(me(c), await now(c))));

allowanceRoutes.get(
  '/me/ledger',
  student,
  handle(async (c) => {
    const a = await svc(c).getLiveAllowanceForStudent(me(c));
    return a ? svc(c).getLedger(a.id) : [];
  })
);

allowanceRoutes.get('/me/withdrawals', student, handle((c) => svc(c).listWithdrawals(me(c))));

allowanceRoutes.post(
  '/me/withdraw',
  student,
  handle(async (c) => {
    const { pin } = await body(c, schemas.withdraw);
    const t = await now(c);
    const withdrawal = await svc(c).requestWithdrawal(me(c), pin, requestMeta(c), t);
    // The withdrawal is already committed. Sending is best effort: on any error the
    // payout stays queued or processing and the worker picks it up. Never resent blindly.
    const payouts = payoutService(c);
    let payout = null;
    let payoutsDisabledReason: string | null = null;
    try {
      const outcome = await payouts.process(withdrawal!.payout_id, t);
      payout = outcome.payout;
      payoutsDisabledReason = outcome.disabledReason ?? null;
    } catch (error) {
      console.error('Payout processing error:', error instanceof Error ? error.message : error);
      payout = await payouts.get(withdrawal!.payout_id);
    }
    return { withdrawal, payout, payoutsDisabledReason };
  }, 201)
);

allowanceRoutes.put(
  '/me/payout-number',
  student,
  handle(async (c) => {
    const { phone, pin } = await body(c, schemas.payoutNumber);
    return svc(c).setPayoutNumber(me(c), phone, pin, requestMeta(c), await now(c));
  })
);

allowanceRoutes.post(
  '/me/pin',
  student,
  handle(async (c) => {
    const { password, pin } = await body(c, schemas.setPin);
    await pins(c).setPin(me(c), password, pin, requestMeta(c), await now(c));
    return { pinSet: true };
  }, 201)
);

allowanceRoutes.put(
  '/me/pin',
  student,
  handle(async (c) => {
    const { currentPin, newPin } = await body(c, schemas.changePin);
    await pins(c).changePin(me(c), currentPin, newPin, requestMeta(c), await now(c));
    return { pinChanged: true };
  })
);

// ─── Admin ──────────────────────────────────────────────────────────────────

const admin = requireRole(...ADMIN_ROLES);

allowanceRoutes.get(
  '/settings',
  admin,
  handle(async (c) => {
    const s = await svc(c).getSettings();
    return { ...s, upkeepMonthlyKes: s.upkeepMonthlyCents / 100 };
  })
);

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
      requestMeta(c),
      await now(c)
    );
    return { ...s, upkeepMonthlyKes: s.upkeepMonthlyCents / 100 };
  })
);

allowanceRoutes.get('/', admin, handle((c) => svc(c).listAllowances()));

allowanceRoutes.get('/students', admin, handle(async (c) => svc(c).listStudents(await now(c))));

allowanceRoutes.post(
  '/',
  admin,
  handle(async (c) => {
    const { studentId } = await body(c, schemas.createAllowance);
    return svc(c).createAllowance(me(c), studentId, requestMeta(c), await now(c));
  }, 201)
);

allowanceRoutes.get(
  '/students/:studentId',
  admin,
  handle(async (c) => svc(c).getStudentSummary(c.req.param('studentId'), await now(c)))
);

allowanceRoutes.get('/students/:studentId/withdrawals', admin, handle((c) => svc(c).listWithdrawals(c.req.param('studentId'))));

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
    return svc(c).pauseAllowance(me(c), c.req.param('id'), sanitizeText(reason, 500), requestMeta(c), await now(c));
  })
);

allowanceRoutes.post(
  '/:id/resume',
  admin,
  handle(async (c) => {
    const { reason } = await body(c, schemas.optionalReason);
    return svc(c).resumeAllowance(me(c), c.req.param('id'), reason && sanitizeText(reason, 500), requestMeta(c), await now(c));
  })
);

allowanceRoutes.post(
  '/students/:studentId/payout-number/verify',
  admin,
  handle(async (c) => {
    const { phone } = await body(c, schemas.verifyPayout);
    return svc(c).verifyPayoutNumber(me(c), c.req.param('studentId'), phone, requestMeta(c), await now(c));
  })
);

allowanceRoutes.post(
  '/students/:studentId/payout-number/unverify',
  admin,
  handle(async (c) => {
    const { reason } = await body(c, schemas.reason);
    return svc(c).unverifyPayoutNumber(me(c), c.req.param('studentId'), sanitizeText(reason, 500), requestMeta(c), await now(c));
  })
);

allowanceRoutes.post(
  '/students/:studentId/pin/reset',
  admin,
  handle(async (c) => {
    const { reason } = await body(c, schemas.reason);
    await pins(c).resetPin(me(c), c.req.param('studentId'), sanitizeText(reason, 500), requestMeta(c), await now(c));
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
