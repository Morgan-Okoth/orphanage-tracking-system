import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware, requireRole } from '../api/middleware/auth';
import { DomainError } from '../utils/domainError';
import { DEMO_CLOCK_KEY, currentTime, isLocalDemo } from '../utils/runtime';
import { MOCK_PROVIDER_DDL } from '../services/providers/payouts';
import { nairobiPeriod, toNairobiDate } from '../utils/nairobiTime';
import { ADMIN_ROLES, body, handle, now, payoutService } from './shared';

// ─── Admin payouts: /api/v1/payouts ─────────────────────────────────────────

export const payoutRoutes = new Hono();
payoutRoutes.use('*', authMiddleware(), requireRole(...ADMIN_ROLES));

const statusSchema = z.enum(['QUEUED', 'AWAITING_FUNDS', 'PROCESSING', 'PAID', 'FAILED']);

payoutRoutes.get(
  '/',
  handle(async (c) => {
    const status = c.req.query('status');
    const parsed = status ? statusSchema.safeParse(status) : null;
    if (parsed && !parsed.success) throw new DomainError('VALIDATION_ERROR', 400, 'Unknown status');
    return payoutService(c).list({ status: parsed?.data, studentId: c.req.query('studentId') || undefined });
  })
);

payoutRoutes.get('/funding', handle((c) => payoutService(c).funding()));

/** Run the queue now (also runs on the daily cron). Never re-sends a PROCESSING payout. */
payoutRoutes.post('/process', handle(async (c) => payoutService(c).processPending(await now(c))));

/** Ask the provider what happened to a PROCESSING payout. Never sends. */
payoutRoutes.post('/:id/reconcile', handle(async (c) => payoutService(c).reconcile(c.req.param('id'), await now(c))));

// ─── Local demo only: /api/v1/demo ──────────────────────────────────────────

export const demoRoutes = new Hono();

/** Public, so the UI can show the SIMULATED banner. Says "demo: false" everywhere except the local demo. */
demoRoutes.get(
  '/status',
  handle(async (c) => {
    const demo = isLocalDemo(c.env, c.req.url);
    if (!demo) return { demo: false };
    const t = await currentTime(c.env, c.req.url);
    const d = toNairobiDate(t);
    return { demo: true, simulatedPayments: true, now: t.toISOString(), nairobiDay: d.day, period: nairobiPeriod(t) };
  })
);

const demoOnly = async (c: any, next: () => Promise<void>) => {
  if (!isLocalDemo(c.env, c.req.url)) {
    return c.json({ success: false, error: { code: 'NOT_FOUND', message: 'Endpoint not found' } }, 404);
  }
  await next();
};

const clockSchema = z.union([
  z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), time: z.string().regex(/^\d{2}:\d{2}$/).optional() }),
  z.object({ reset: z.literal(true) }),
]);

/** Move the demo clock to a Nairobi date (and time). Only exists in the local demo. */
demoRoutes.put(
  '/clock',
  demoOnly,
  authMiddleware(),
  requireRole(...ADMIN_ROLES),
  handle(async (c) => {
    const input = await body(c, clockSchema);
    if ('reset' in input) {
      await c.env.CACHE.delete(DEMO_CLOCK_KEY);
    } else {
      const target = new Date(`${input.date}T${input.time ?? '10:00'}:00+03:00`);
      if (Number.isNaN(target.getTime())) throw new DomainError('VALIDATION_ERROR', 400, 'Invalid date');
      await c.env.CACHE.put(DEMO_CLOCK_KEY, String(target.getTime() - Date.now()));
    }
    const t = await currentTime(c.env, c.req.url);
    return { now: t.toISOString(), nairobiDay: toNairobiDate(t).day, period: nairobiPeriod(t) };
  })
);

const floatSchema = z.object({ balanceKes: z.number().int().min(0).max(10_000_000) });

/** Set the simulated provider float, to show "awaiting funds". Only exists in the local demo. */
demoRoutes.put(
  '/float',
  demoOnly,
  authMiddleware(),
  requireRole(...ADMIN_ROLES),
  handle(async (c) => {
    const { balanceKes } = await body(c, floatSchema);
    for (const ddl of MOCK_PROVIDER_DDL) await c.env.DB.prepare(ddl).run();
    await c.env.DB.prepare('INSERT OR REPLACE INTO demo_mock_float (id, balance_cents) VALUES (1, ?)').bind(balanceKes * 100).run();
    return { balanceCents: balanceKes * 100, simulated: true };
  })
);
