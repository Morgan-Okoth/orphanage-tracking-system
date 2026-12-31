import { Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware, getCurrentUser, requireRole } from '../api/middleware/auth';
import { requestMeta } from '../services/auditService';
import { monthlyExport } from '../services/exportService';
import { SupportService } from '../services/supportService';
import { UserRole } from '../types';
import { DomainError } from '../utils/domainError';
import { nairobiPeriod } from '../utils/nairobiTime';
import { sanitizeText } from '../utils/validation';
import { ADMIN_ROLES, body, handle, me, now, payoutService } from './shared';
import type { Context } from 'hono';

/** Medical and fee requests, private documents, admin review queue, monthly export. */
const svc = (c: Context) => new SupportService(c.env.DB, c.env.DOCUMENTS_BUCKET);
const reason = z.string().trim().min(3).max(1000);

const schemas = {
  create: z.object({
    kind: z.enum(['MEDICAL', 'FEES']),
    amountKes: z.number().int().positive().max(200_000),
    reason: z.string().trim().min(10, 'Please explain the request').max(1000),
  }),
  approve: z.object({ note: z.string().trim().max(500).optional(), overCapNote: z.string().trim().min(5).max(500).optional() }),
  reject: z.object({ reason }),
  review: z.object({ decision: z.enum(['ACCEPTED', 'REJECTED']), note: z.string().trim().max(500).optional() }),
};

/** Send the payout right away if a provider is available; otherwise it stays queued. Never throws. */
async function tryPay(c: Context, payoutId: string) {
  const payouts = payoutService(c);
  try {
    const out = await payouts.process(payoutId, await now(c));
    return { payout: out.payout, payoutsDisabledReason: out.disabledReason ?? null };
  } catch (error) {
    console.error('Payout processing error:', error instanceof Error ? error.message : error);
    return { payout: await payouts.get(payoutId), payoutsDisabledReason: null };
  }
}

export const supportRoutes = new Hono();
supportRoutes.use('*', authMiddleware());

const student = requireRole(UserRole.STUDENT);
const admin = requireRole(...ADMIN_ROLES);

// ─── Student ────────────────────────────────────────────────────────────────

supportRoutes.get('/me', student, handle(async (c) => svc(c).listForStudent(me(c), await now(c))));

supportRoutes.post(
  '/me',
  student,
  handle(async (c) => {
    const input = await body(c, schemas.create);
    return svc(c).create(me(c), input.kind, input.amountKes * 100, sanitizeText(input.reason, 1000), requestMeta(c), await now(c));
  }, 201)
);

supportRoutes.post('/me/:id/cancel', student, handle(async (c) => svc(c).cancel(me(c), c.req.param('id'), requestMeta(c), await now(c))));

supportRoutes.post(
  '/me/:id/documents',
  student,
  handle(async (c) => {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      throw new DomainError('VALIDATION_ERROR', 400, 'Send the file as multipart form data');
    }
    const file = form.get('file') as unknown as File | string | null;
    const docType = form.get('docType');
    if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') throw new DomainError('VALIDATION_ERROR', 400, 'No file');
    if (docType !== 'STATEMENT' && docType !== 'RECEIPT') throw new DomainError('VALIDATION_ERROR', 400, 'docType must be STATEMENT or RECEIPT');
    if (file.size > 10 * 1024 * 1024) throw new DomainError('FILE_TOO_LARGE', 400, 'Files must be smaller than 10 MB');
    return svc(c).upload(
      me(c),
      c.req.param('id'),
      docType,
      { name: file.name, type: file.type, size: file.size, data: await file.arrayBuffer() },
      requestMeta(c),
      await now(c)
    );
  }, 201)
);

// ─── Private file download (owner or admin) ─────────────────────────────────

supportRoutes.get('/documents/:docId', async (c) => {
  try {
    const user = getCurrentUser(c);
    const isAdmin = (ADMIN_ROLES as string[]).includes(user.role);
    const file = await svc(c).download({ userId: user.userId, isAdmin }, c.req.param('docId'), requestMeta(c));
    return new Response(file.body, {
      headers: {
        'Content-Type': file.contentType,
        'Content-Disposition': `inline; filename="${file.fileName.replace(/"/g, '')}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      },
    });
  } catch (error) {
    if (error instanceof DomainError) {
      return c.json({ success: false, error: { code: error.code, message: error.message } }, error.status);
    }
    console.error('Document download error:', error instanceof Error ? error.message : error);
    return c.json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } }, 500);
  }
});

// ─── Admin ──────────────────────────────────────────────────────────────────

supportRoutes.get('/queue', admin, handle(async (c) => svc(c).reviewQueue(await now(c))));

supportRoutes.post(
  '/:id/approve',
  admin,
  handle(async (c) => {
    const input = await body(c, schemas.approve);
    const result = await svc(c).approve(
      me(c),
      c.req.param('id'),
      { note: input.note && sanitizeText(input.note, 500), overCapNote: input.overCapNote && sanitizeText(input.overCapNote, 500) },
      requestMeta(c),
      await now(c)
    );
    return { request: result.request, ...(await tryPay(c, result.payoutId)) };
  })
);

supportRoutes.post(
  '/:id/reject',
  admin,
  handle(async (c) => {
    const { reason: r } = await body(c, schemas.reject);
    return svc(c).reject(me(c), c.req.param('id'), sanitizeText(r, 1000), requestMeta(c), await now(c));
  })
);

supportRoutes.post(
  '/documents/:docId/review',
  admin,
  handle(async (c) => {
    const input = await body(c, schemas.review);
    return svc(c).reviewDocument(me(c), c.req.param('docId'), input.decision, input.note && sanitizeText(input.note, 500), requestMeta(c), await now(c));
  })
);

// ─── Monthly export: /api/v1/exports/monthly?month=YYYY-MM ──────────────────

export const exportRoutes = new Hono();
exportRoutes.use('*', authMiddleware(), admin);

exportRoutes.get('/monthly', async (c: Context) => {
  try {
    const month = c.req.query('month') || nairobiPeriod(await now(c));
    const out = await monthlyExport(c.env.DB, me(c), month, requestMeta(c));
    return new Response(out.csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="bethel-payments-${month}${out.simulated ? '-SIMULATED' : ''}.csv"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    if (error instanceof DomainError) {
      return c.json({ success: false, error: { code: error.code, message: error.message } }, error.status);
    }
    console.error('Export error:', error instanceof Error ? error.message : error);
    return c.json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } }, 500);
  }
});
