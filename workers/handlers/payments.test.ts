/**
 * Phase 0 tests for the payment routes:
 *  - POST /payments/initiate is disabled (410) and can never reach a provider
 *  - GET /payments/:id and /payments/request/:requestId pass the caller to the
 *    service so students only see their own payments
 *
 * Uses the real router and real JWTs; PaymentService is mocked so no database
 * or payment provider is involved.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const serviceCalls = {
  constructed: 0,
  initiatePayment: vi.fn(),
  getPaymentById: vi.fn(),
  getPaymentByRequestId: vi.fn(),
};

vi.mock('../services/paymentService', () => {
  class PaymentService {
    constructor() {
      serviceCalls.constructed += 1;
    }
    initiatePayment = (...args: unknown[]) => serviceCalls.initiatePayment(...args);
    getPaymentById = (...args: unknown[]) => serviceCalls.getPaymentById(...args);
    getPaymentByRequestId = (...args: unknown[]) => serviceCalls.getPaymentByRequestId(...args);
  }
  return { PaymentService };
});

import { router } from '../api/router';
import { AuthService } from '../services/authService';
import { UserRole } from '../types';

const JWT_SECRET = 'test-secret-key-for-payment-tests-minimum-32-chars';

function makeEnv() {
  return {
    DB: {},
    SESSIONS: { put: vi.fn(), get: vi.fn().mockResolvedValue(null), delete: vi.fn() },
    CACHE: { put: vi.fn(), get: vi.fn().mockResolvedValue(null) },
    JWT_SECRET,
    ENVIRONMENT: 'test',
  };
}

function makeApp() {
  const env = makeEnv();
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as any).env = env;
    await next();
  });
  app.route('/', router);
  return app;
}

function tokenFor(userId: string, role: UserRole): string {
  return new AuthService(JWT_SECRET, makeEnv().SESSIONS as any).generateAccessToken(
    userId,
    `${userId}@example.com`,
    role,
  );
}

function authed(userId: string, role: UserRole, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tokenFor(userId, role)}`,
      ...(init.headers as Record<string, string> | undefined),
    },
  };
}

const validInitiateBody = JSON.stringify({
  requestId: '11111111-1111-4111-8111-111111111111',
  phoneNumber: '+254712345678',
  amount: 5000,
});

beforeEach(() => {
  serviceCalls.constructed = 0;
  serviceCalls.initiatePayment.mockReset();
  serviceCalls.getPaymentById.mockReset();
  serviceCalls.getPaymentByRequestId.mockReset();
});

describe('POST /api/v1/payments/initiate (disabled)', () => {
  it('still requires authentication', async () => {
    const res = await makeApp().request('/api/v1/payments/initiate', { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('rejects students with 403', async () => {
    const res = await makeApp().request(
      '/api/v1/payments/initiate',
      authed('student-1', UserRole.STUDENT, { method: 'POST', body: validInitiateBody }),
    );
    expect(res.status).toBe(403);
  });

  for (const role of [UserRole.ADMIN_LEVEL_1, UserRole.SUPERADMIN]) {
    it(`returns 410 for ${role} and never touches PaymentService or the network`, async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const res = await makeApp().request(
        '/api/v1/payments/initiate',
        authed('admin-1', role, { method: 'POST', body: validInitiateBody }),
      );

      expect(res.status).toBe(410);
      const body = (await res.json()) as any;
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('PAYOUT_ENDPOINT_DISABLED');
      expect(serviceCalls.constructed).toBe(0);
      expect(serviceCalls.initiatePayment).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      vi.unstubAllGlobals();
    });
  }

  it('returns 410 even when the body is invalid or empty', async () => {
    const res = await makeApp().request(
      '/api/v1/payments/initiate',
      authed('admin-1', UserRole.ADMIN_LEVEL_1, { method: 'POST', body: '{}' }),
    );
    expect(res.status).toBe(410);
    expect(serviceCalls.constructed).toBe(0);
  });
});

describe('GET /api/v1/payments/:id', () => {
  it('requires authentication', async () => {
    const res = await makeApp().request('/api/v1/payments/txn-1');
    expect(res.status).toBe(401);
    expect(serviceCalls.getPaymentById).not.toHaveBeenCalled();
  });

  it('passes the caller (id and role) to the service', async () => {
    serviceCalls.getPaymentById.mockResolvedValue({ id: 'txn-1' });

    const res = await makeApp().request(
      '/api/v1/payments/txn-1',
      authed('student-1', UserRole.STUDENT),
    );

    expect(res.status).toBe(200);
    expect(serviceCalls.getPaymentById).toHaveBeenCalledWith('txn-1', {
      userId: 'student-1',
      role: UserRole.STUDENT,
    });
  });

  it('returns 404 when the service says the caller may not see it', async () => {
    serviceCalls.getPaymentById.mockRejectedValue(new Error('TRANSACTION_NOT_FOUND'));

    const res = await makeApp().request(
      '/api/v1/payments/txn-of-someone-else',
      authed('student-2', UserRole.STUDENT),
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe('TRANSACTION_NOT_FOUND');
  });
});

describe('GET /api/v1/payments/request/:requestId', () => {
  it('requires authentication', async () => {
    const res = await makeApp().request('/api/v1/payments/request/req-1');
    expect(res.status).toBe(401);
    expect(serviceCalls.getPaymentByRequestId).not.toHaveBeenCalled();
  });

  it('passes the caller (id and role) to the service', async () => {
    serviceCalls.getPaymentByRequestId.mockResolvedValue({ id: 'txn-1' });

    const res = await makeApp().request(
      '/api/v1/payments/request/req-1',
      authed('admin-1', UserRole.ADMIN_LEVEL_2),
    );

    expect(res.status).toBe(200);
    expect(serviceCalls.getPaymentByRequestId).toHaveBeenCalledWith('req-1', {
      userId: 'admin-1',
      role: UserRole.ADMIN_LEVEL_2,
    });
  });

  it('returns 404 when the service says the caller may not see it', async () => {
    serviceCalls.getPaymentByRequestId.mockRejectedValue(new Error('TRANSACTION_NOT_FOUND'));

    const res = await makeApp().request(
      '/api/v1/payments/request/req-of-someone-else',
      authed('student-2', UserRole.STUDENT),
    );

    expect(res.status).toBe(404);
  });
});
