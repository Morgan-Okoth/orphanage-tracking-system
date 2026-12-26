import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RequestStatus, RequestType } from '../types';

// ─── Mock drizzle so PaymentService uses our mock db directly ─────────────────

const mockDb = {
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
};

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(() => mockDb),
}));

// Mock audit service
vi.mock('./auditService', () => ({
  auditLog: vi.fn().mockResolvedValue(undefined),
}));

// Mock notification service
vi.mock('./notificationService', () => {
  const NotificationService = vi.fn(function (this: any) {
    this.queueEmail = vi.fn().mockResolvedValue(undefined);
    this.queueSMS = vi.fn().mockResolvedValue(undefined);
  });
  return { NotificationService };
});

// Import after mocks are set up
import { PaymentService } from './paymentService';
import { auditLog } from './auditService';
import { UserRole } from '../types';

const ADMIN_VIEWER = { userId: 'admin-1', role: UserRole.ADMIN_LEVEL_1 };

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRequest(overrides: Partial<any> = {}) {
  return {
    id: 'req-1',
    studentId: 'student-1',
    type: RequestType.SCHOOL_FEES,
    amount: 5000,
    reason: 'School fees for term 2',
    status: RequestStatus.VERIFIED,
    submittedAt: new Date(),
    reviewedAt: new Date(),
    verifiedAt: new Date(),
    paidAt: null,
    archivedAt: null,
    rejectionReason: null,
    flagReason: null,
    ...overrides,
  };
}

function makeStudent(overrides: Partial<any> = {}) {
  return {
    id: 'student-1',
    email: 'student@example.com',
    phone: '+254712345678',
    firstName: 'Jane',
    lastName: 'Doe',
    role: 'STUDENT',
    accountStatus: 'ACTIVE',
    ...overrides,
  };
}

function makeTransaction(overrides: Partial<any> = {}) {
  return {
    id: 'txn-1',
    requestId: 'req-1',
    amount: 5000,
    currency: 'KES',
    mpesaTransactionId: 'ws_CO_123456',
    mpesaReceiptNumber: null,
    phoneNumber: '+254712345678',
    status: 'pending',
    initiatedAt: new Date(),
    completedAt: null,
    failureReason: null,
    metadata: JSON.stringify({ merchantRequestId: 'MR-123', checkoutRequestId: 'ws_CO_123456' }),
    ...overrides,
  };
}

/** Build a minimal Hono-like Context mock */
function makeContext(envOverrides: Record<string, any> = {}) {
  return {
    env: {
      DB: {} as D1Database,
      INTASEND_SECRET_KEY: 'test-intasend-secret-key',
      INTASEND_CALLBACK_URL: 'https://example.com/callback',
      INTASEND_WEBHOOK_CHALLENGE: 'test-challenge',
      INTASEND_DEVICE_ID: 'test-device-id',
      ...envOverrides,
    },
    req: {
      header: vi.fn().mockReturnValue('127.0.0.1'),
    },
  } as any;
}

/** Build a mock IntaSend initiate payout response */
function makeIntaSendResponse(overrides: Partial<any> = {}) {
  return {
    tracking_id: 'INT-TRACK-123456',
    status: 'PENDING',
    status_code: 'TS000',
    transactions: [
      {
        transaction_id: 'TXN-123456',
        request_reference_id: 'req-1',
        account: '+254712345678',
        amount: 5000,
        status: 'PENDING',
        status_code: 'TS000',
      },
    ],
    ...overrides,
  };
}

/** Build a successful IntaSend webhook callback */
function makeSuccessCallback(trackingId = 'ws_CO_123456') {
  return {
    tracking_id: trackingId,
    status: 'SUCCESSFUL',
    status_code: 'TS100',
    transactions: [
      {
        transaction_id: 'TXN-123456',
        request_reference_id: 'req-1',
        provider_reference: 'NLJ7RT61SV',
        account: '+254712345678',
        amount: 5000,
        status: 'SUCCESSFUL',
        status_code: 'TS100',
      },
    ],
  };
}

/** Build a failed IntaSend webhook callback */
function makeFailureCallback(trackingId = 'ws_CO_123456') {
  return {
    tracking_id: trackingId,
    status: 'FAILED',
    status_code: 'TS200',
    transactions: [
      {
        transaction_id: 'TXN-123456',
        request_reference_id: 'req-1',
        account: '+254712345678',
        amount: 5000,
        status: 'FAILED',
        status_code: 'TS200',
        status_description: 'Request cancelled by user',
      },
    ],
  };
}

// ─── Mock DB chain helpers ────────────────────────────────────────────────────

function makeQueryTerminal(value: any) {
  const arr = value === null ? [] : Array.isArray(value) ? value : [value];
  const terminal: any = {
    get: vi.fn().mockResolvedValue(value),
    all: vi.fn().mockResolvedValue(arr),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnValue({
      all: vi.fn().mockResolvedValue(arr),
    }),
  };
  return terminal;
}

function setupSelectReturning(value: any) {
  mockDb.select.mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue(makeQueryTerminal(value)),
      orderBy: vi.fn().mockReturnValue({
        all: vi.fn().mockResolvedValue(value === null ? [] : Array.isArray(value) ? value : [value]),
      }),
    }),
  });
}

function setupSelectSequence(values: any[]) {
  let callCount = 0;
  mockDb.select.mockImplementation(() => {
    const idx = callCount++;
    const value = values[idx] ?? null;
    const arr = value === null ? [] : Array.isArray(value) ? value : [value];
    const terminal: any = {
      get: vi.fn().mockResolvedValue(value),
      all: vi.fn().mockResolvedValue(arr),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnValue({
        all: vi.fn().mockResolvedValue(arr),
      }),
    };
    return {
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue(terminal),
        orderBy: vi.fn().mockReturnValue({
          all: vi.fn().mockResolvedValue(arr),
        }),
      }),
    };
  });
}

function setupInsertOk() {
  mockDb.insert.mockReturnValue({
    values: vi.fn().mockReturnValue({ run: vi.fn().mockResolvedValue(undefined) }),
  });
}

const UPDATE_OK = { success: true, meta: { changes: 1 } };
const UPDATE_NO_ROWS = { success: true, meta: { changes: 0 } };

function setupUpdateOk() {
  mockDb.update.mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(UPDATE_OK),
    }),
  });
}

/** Mock global fetch for IntaSend API calls */
function mockIntaSendFetch(response: any) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => response,
    text: async () => JSON.stringify(response),
  })));
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('PaymentService', () => {
  let service: PaymentService;
  let ctx: ReturnType<typeof makeContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    ctx = makeContext();
    service = new PaymentService({} as D1Database, ctx.env);
  });

  // ─── 1. Payment initiation - VERIFIED request ─────────────────────────────
  // Requirements: 7.1, 7.5

  describe('initiatePayment - VERIFIED request', () => {
    it('should initiate payment successfully for a VERIFIED request', async () => {
      const request = makeRequest({ status: RequestStatus.VERIFIED });
      const student = makeStudent();

      // Sequence: fetch request → check existing transaction (none) → fetch student
      setupSelectSequence([request, null, student]);
      setupInsertOk();

      mockIntaSendFetch(makeIntaSendResponse());

      const result = await service.initiatePayment('req-1', '+254712345678', 'admin-1', ctx);

      expect(result).toBeDefined();
      expect(result.status).toBe('pending');
      expect(result.amount).toBe(5000);
      expect(result.intasendTrackingId).toBe('INT-TRACK-123456');
      expect(mockDb.insert).toHaveBeenCalled();
    });

    it('should store a transaction record with pending status after initiation', async () => {
      const request = makeRequest({ status: RequestStatus.VERIFIED });
      const student = makeStudent();

      setupSelectSequence([request, null, student]);

      let capturedValues: any;
      mockDb.insert.mockReturnValue({
        values: vi.fn().mockImplementation((data: any) => {
          capturedValues = data;
          return { run: vi.fn().mockResolvedValue(undefined) };
        }),
      });

      mockIntaSendFetch(makeIntaSendResponse());

      await service.initiatePayment('req-1', '+254712345678', 'admin-1', ctx);

      expect(capturedValues).toBeDefined();
      expect(capturedValues.status).toBe('pending');
      expect(capturedValues.requestId).toBe('req-1');
      expect(capturedValues.amount).toBe(5000);
    });

    it('should call IntaSend API during payment initiation', async () => {
      const request = makeRequest({ status: RequestStatus.VERIFIED });
      const student = makeStudent();

      setupSelectSequence([request, null, student]);
      setupInsertOk();

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => makeIntaSendResponse(),
      });
      vi.stubGlobal('fetch', fetchMock);

      await service.initiatePayment('req-1', '+254712345678', 'admin-1', ctx);

      // fetch called for IntaSend API
      expect(fetchMock).toHaveBeenCalled();
      const callUrl = fetchMock.mock.calls[0][0] as string;
      expect(callUrl).toContain('intasend.com');
    });
  });

  // ─── 2. Payment rejection for non-VERIFIED requests ──────────────────────
  // Requirements: 7.5

  describe('initiatePayment - non-VERIFIED request rejection', () => {
    const nonVerifiedStatuses = [
      RequestStatus.SUBMITTED,
      RequestStatus.APPROVED,
      RequestStatus.PAID,
    ];

    for (const status of nonVerifiedStatuses) {
      it(`should reject payment initiation for request with status ${status}`, async () => {
        const request = makeRequest({ status });
        setupSelectReturning(request);

        await expect(
          service.initiatePayment('req-1', '+254712345678', 'admin-1', ctx)
        ).rejects.toThrow('REQUEST_NOT_VERIFIED');
      });
    }

    it('should throw REQUEST_NOT_FOUND for a non-existent request', async () => {
      setupSelectReturning(null);

      await expect(
        service.initiatePayment('non-existent', '+254712345678', 'admin-1', ctx)
      ).rejects.toThrow('REQUEST_NOT_FOUND');
    });
  });

  // ─── 3. Successful M-Pesa callback handling ───────────────────────────────
  // Requirements: 7.2, 7.3

  describe('handleCallback - successful payment', () => {
    it('should update transaction status to completed on success callback', async () => {
      const transaction = makeTransaction();

      setupSelectReturning(transaction);
      setupUpdateOk();

      // Additional selects for notification (request + student)
      setupSelectSequence([transaction, makeRequest({ status: RequestStatus.PAID }), makeStudent()]);
      setupUpdateOk();

      await service.handleCallback(makeSuccessCallback(), ctx);

      expect(mockDb.update).toHaveBeenCalled();
      const updateSetCall = mockDb.update.mock.results[0].value.set.mock.calls[0][0];
      expect(updateSetCall.status).toBe('completed');
    });

    it('should update request status to PAID on success callback', async () => {
      const transaction = makeTransaction();
      const request = makeRequest({ status: RequestStatus.VERIFIED });
      const student = makeStudent();

      setupSelectSequence([transaction, request, student]);

      // Capture each update call's set arguments separately
      const setCalls: any[] = [];
      mockDb.update.mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          setCalls.push(data);
          return { where: vi.fn().mockResolvedValue(UPDATE_OK) };
        }),
      });

      await service.handleCallback(makeSuccessCallback(), ctx);

      // update called at least twice: once for transaction, once for request
      expect(mockDb.update).toHaveBeenCalledTimes(2);
      // Second set call is for the request update
      const requestUpdate = setCalls[1];
      expect(requestUpdate.status).toBe(RequestStatus.PAID);
      expect(requestUpdate.paidAt).toBeDefined();
    });

    it('should store the M-Pesa receipt number on successful callback', async () => {
      const transaction = makeTransaction();
      const request = makeRequest();
      const student = makeStudent();

      setupSelectSequence([transaction, request, student]);
      setupUpdateOk();

      await service.handleCallback(makeSuccessCallback(), ctx);

      const txnUpdateSetCall = mockDb.update.mock.results[0].value.set.mock.calls[0][0];
      expect(txnUpdateSetCall.mpesaReceiptNumber).toBe('NLJ7RT61SV');
    });

    it('should do nothing if transaction is not found for the checkout request ID', async () => {
      setupSelectReturning(null);

      // Should not throw, just log and return
      await expect(service.handleCallback(makeSuccessCallback('unknown-id'), ctx)).resolves.toBeUndefined();
      expect(mockDb.update).not.toHaveBeenCalled();
    });
  });

  // ─── 4. Failed M-Pesa callback handling ──────────────────────────────────
  // Requirements: 7.4

  describe('handleCallback - failed payment', () => {
    it('should update transaction status to failed on failure callback', async () => {
      const transaction = makeTransaction();
      setupSelectReturning(transaction);
      setupUpdateOk();

      await service.handleCallback(makeFailureCallback(), ctx);

      expect(mockDb.update).toHaveBeenCalled();
      const updateSetCall = mockDb.update.mock.results[0].value.set.mock.calls[0][0];
      expect(updateSetCall.status).toBe('failed');
    });

    it('should store the failure reason from M-Pesa on failed callback', async () => {
      const transaction = makeTransaction();
      setupSelectReturning(transaction);
      setupUpdateOk();

      await service.handleCallback(makeFailureCallback(), ctx);

      const updateSetCall = mockDb.update.mock.results[0].value.set.mock.calls[0][0];
      expect(updateSetCall.failureReason).toBe('Request cancelled by user');
    });

    it('should NOT update request status to PAID on failure callback', async () => {
      const transaction = makeTransaction();
      setupSelectReturning(transaction);
      setupUpdateOk();

      await service.handleCallback(makeFailureCallback(), ctx);

      // Only one update call (for transaction), not for request
      expect(mockDb.update).toHaveBeenCalledTimes(1);
    });

    it('should keep request in VERIFIED status after failed payment', async () => {
      const transaction = makeTransaction();
      setupSelectReturning(transaction);
      setupUpdateOk();

      await service.handleCallback(makeFailureCallback(), ctx);

      // Verify no request update was made (request stays VERIFIED)
      const updateCalls = mockDb.update.mock.calls;
      expect(updateCalls).toHaveLength(1);
      // The single update is for the transaction table, not requests
      const updateSetCall = mockDb.update.mock.results[0].value.set.mock.calls[0][0];
      expect(updateSetCall.status).toBe('failed');
      expect(updateSetCall).not.toHaveProperty('paidAt');
    });
  });

  // ─── 5. Payment query - get payment by transaction ID ────────────────────
  // Requirements: 7.3

  describe('getPaymentById', () => {
    it('should return payment details for a valid transaction ID', async () => {
      const transaction = makeTransaction({ status: 'completed', mpesaReceiptNumber: 'NLJ7RT61SV' });
      setupSelectReturning(transaction);

      const result = await service.getPaymentById('txn-1', ADMIN_VIEWER);

      expect(result).toBeDefined();
      expect(result.id).toBe('txn-1');
      expect(result.requestId).toBe('req-1');
      expect(result.amount).toBe(5000);
      expect(result.currency).toBe('KES');
      expect(result.status).toBe('completed');
      expect(result.providerReference).toBe('NLJ7RT61SV');
    });

    it('should throw TRANSACTION_NOT_FOUND for a non-existent transaction ID', async () => {
      setupSelectReturning(null);

      await expect(service.getPaymentById('non-existent', ADMIN_VIEWER)).rejects.toThrow('TRANSACTION_NOT_FOUND');
    });

    it('should return all required transaction fields', async () => {
      const transaction = makeTransaction();
      setupSelectReturning(transaction);

      const result = await service.getPaymentById('txn-1', ADMIN_VIEWER);

      expect(result).toHaveProperty('id');
      expect(result).toHaveProperty('requestId');
      expect(result).toHaveProperty('amount');
      expect(result).toHaveProperty('currency');
      expect(result).toHaveProperty('intasendTrackingId');
      expect(result).toHaveProperty('phoneNumber');
      expect(result).toHaveProperty('status');
      expect(result).toHaveProperty('initiatedAt');
    });
  });

  // ─── 6. Duplicate payment prevention ─────────────────────────────────────
  // Requirements: 7.1, 7.5

  describe('initiatePayment - duplicate prevention', () => {
    it('should reject payment initiation if a transaction already exists for the request', async () => {
      const request = makeRequest({ status: RequestStatus.VERIFIED });
      const existingTransaction = makeTransaction({ status: 'pending' });

      // Sequence: fetch request → find existing transaction
      setupSelectSequence([request, existingTransaction]);

      await expect(
        service.initiatePayment('req-1', '+254712345678', 'admin-1', ctx)
      ).rejects.toThrow('PAYMENT_ALREADY_EXISTS');
    });

    it('should reject payment initiation for a request that is already PAID', async () => {
      const paidRequest = makeRequest({ status: RequestStatus.PAID });
      setupSelectReturning(paidRequest);

      await expect(
        service.initiatePayment('req-1', '+254712345678', 'admin-1', ctx)
      ).rejects.toThrow('REQUEST_NOT_VERIFIED');
    });

    it('should not call M-Pesa API when duplicate payment is detected', async () => {
      const request = makeRequest({ status: RequestStatus.VERIFIED });
      const existingTransaction = makeTransaction({ status: 'completed' });

      setupSelectSequence([request, existingTransaction]);

      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        service.initiatePayment('req-1', '+254712345678', 'admin-1', ctx)
      ).rejects.toThrow('PAYMENT_ALREADY_EXISTS');

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

// ─── Phase 0: duplicate / replayed / late webhooks ───────────────────────────

/** Collect every bound parameter value inside a drizzle SQL condition. */
function collectParams(node: any, out: unknown[] = []): unknown[] {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    node.forEach((n) => collectParams(n, out));
    return out;
  }
  if (typeof node === 'object') {
    if ('queryChunks' in node) collectParams(node.queryChunks, out);
    else if ('value' in node && !Array.isArray(node.value)) out.push(node.value);
    else if ('value' in node) collectParams(node.value, out);
  }
  return out;
}

describe('PaymentService - duplicate and replayed webhooks (Phase 0)', () => {
  let service: PaymentService;
  let ctx: ReturnType<typeof makeContext>;
  let queueEmail: ReturnType<typeof vi.fn>;
  let queueSMS: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    ctx = makeContext();
    service = new PaymentService({} as D1Database, ctx.env);
    queueEmail = (service as any).notificationService.queueEmail;
    queueSMS = (service as any).notificationService.queueSMS;
  });

  function expectNothingHappened() {
    expect(mockDb.update).not.toHaveBeenCalled();
    expect(queueEmail).not.toHaveBeenCalled();
    expect(queueSMS).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  }

  it('ignores a success webhook for a transaction that is already completed', async () => {
    setupSelectReturning(makeTransaction({ status: 'completed' }));
    setupUpdateOk();

    await expect(service.handleCallback(makeSuccessCallback(), ctx)).resolves.toBeUndefined();

    expectNothingHappened();
  });

  it('ignores a failure webhook for a transaction that is already completed (no downgrade)', async () => {
    setupSelectReturning(makeTransaction({ status: 'completed' }));
    setupUpdateOk();

    await service.handleCallback(makeFailureCallback(), ctx);

    expectNothingHappened();
  });

  it('ignores a success webhook for a transaction that already failed', async () => {
    setupSelectReturning(makeTransaction({ status: 'failed' }));
    setupUpdateOk();

    await service.handleCallback(makeSuccessCallback(), ctx);

    expectNothingHappened();
  });

  it('ignores a repeated failure webhook (no second audit row)', async () => {
    setupSelectReturning(makeTransaction({ status: 'failed' }));
    setupUpdateOk();

    await service.handleCallback(makeFailureCallback(), ctx);

    expectNothingHappened();
  });

  it('settles once when the same success webhook is delivered twice', async () => {
    const pending = makeTransaction({ status: 'pending' });
    const completed = makeTransaction({ status: 'completed' });

    // Delivery 1 sees pending (+ request + student for the notification).
    // Delivery 2 sees the settled row.
    setupSelectSequence([pending, makeRequest(), makeStudent(), completed]);
    setupUpdateOk();

    await service.handleCallback(makeSuccessCallback(), ctx);
    await service.handleCallback(makeSuccessCallback(), ctx);

    expect(mockDb.update).toHaveBeenCalledTimes(2); // transaction + request, delivery 1 only
    expect(queueEmail).toHaveBeenCalledTimes(1);
    expect(queueSMS).toHaveBeenCalledTimes(1);
    expect(auditLog).toHaveBeenCalledTimes(1);
  });

  it('only moves a transaction out of pending (conditional UPDATE) on success', async () => {
    setupSelectSequence([makeTransaction(), makeRequest(), makeStudent()]);
    const whereSpy = vi.fn().mockResolvedValue(UPDATE_OK);
    mockDb.update.mockReturnValue({ set: vi.fn().mockReturnValue({ where: whereSpy }) });

    await service.handleCallback(makeSuccessCallback(), ctx);

    const transactionWhere = whereSpy.mock.calls[0][0];
    const params = collectParams(transactionWhere);
    expect(params).toContain('txn-1');
    expect(params).toContain('pending');
  });

  it('only moves a transaction out of pending (conditional UPDATE) on failure', async () => {
    setupSelectReturning(makeTransaction());
    const whereSpy = vi.fn().mockResolvedValue(UPDATE_OK);
    mockDb.update.mockReturnValue({ set: vi.fn().mockReturnValue({ where: whereSpy }) });

    await service.handleCallback(makeFailureCallback(), ctx);

    const params = collectParams(whereSpy.mock.calls[0][0]);
    expect(params).toContain('txn-1');
    expect(params).toContain('pending');
  });

  it('does nothing further when a concurrent webhook wins the success update (0 rows changed)', async () => {
    setupSelectSequence([makeTransaction(), makeRequest(), makeStudent()]);
    mockDb.update.mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(UPDATE_NO_ROWS) }),
    });

    await service.handleCallback(makeSuccessCallback(), ctx);

    expect(mockDb.update).toHaveBeenCalledTimes(1); // transaction attempt only; request is not touched
    expect(queueEmail).not.toHaveBeenCalled();
    expect(queueSMS).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('does nothing further when a concurrent webhook wins the failure update (0 rows changed)', async () => {
    setupSelectReturning(makeTransaction());
    mockDb.update.mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(UPDATE_NO_ROWS) }),
    });

    await service.handleCallback(makeFailureCallback(), ctx);

    expect(mockDb.update).toHaveBeenCalledTimes(1);
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('fails loudly (so the provider retries) if the driver result has no change count', async () => {
    setupSelectSequence([makeTransaction(), makeRequest(), makeStudent()]);
    mockDb.update.mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    });

    await expect(service.handleCallback(makeSuccessCallback(), ctx)).rejects.toThrow(
      'UNEXPECTED_D1_UPDATE_RESULT',
    );
    expect(queueEmail).not.toHaveBeenCalled();
  });

  it('settlePayout (Paystack path) is also ignored once the transaction is settled', async () => {
    setupSelectReturning(makeTransaction({ status: 'completed' }));
    setupUpdateOk();

    await service.settlePayout('ws_CO_123456', { success: true, raw: {} }, ctx);
    await service.settlePayout(
      'ws_CO_123456',
      { success: false, failureReason: 'late reversal', raw: {} },
      ctx,
    );

    expectNothingHappened();
  });
});

// ─── Phase 0: payment read access ─────────────────────────────────────────────

describe('PaymentService - payment read access (Phase 0)', () => {
  let service: PaymentService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new PaymentService({} as D1Database, makeContext().env);
  });

  const owner = { userId: 'student-1', role: UserRole.STUDENT };
  const otherStudent = { userId: 'student-2', role: UserRole.STUDENT };

  it('lets a student read the payment for their own request (by id)', async () => {
    setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'student-1' })]);

    const result = await service.getPaymentById('txn-1', owner);

    expect(result.id).toBe('txn-1');
  });

  it('lets a student read the payment for their own request (by request id)', async () => {
    setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'student-1' })]);

    const result = await service.getPaymentByRequestId('req-1', owner);

    expect(result.requestId).toBe('req-1');
  });

  it("refuses another student's payment with TRANSACTION_NOT_FOUND (by id)", async () => {
    setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'student-1' })]);

    await expect(service.getPaymentById('txn-1', otherStudent)).rejects.toThrow('TRANSACTION_NOT_FOUND');
  });

  it("refuses another student's payment with TRANSACTION_NOT_FOUND (by request id)", async () => {
    setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'student-1' })]);

    await expect(service.getPaymentByRequestId('req-1', otherStudent)).rejects.toThrow(
      'TRANSACTION_NOT_FOUND',
    );
  });

  it('refuses a student when the request behind the payment cannot be found', async () => {
    setupSelectSequence([makeTransaction(), null]);

    await expect(service.getPaymentById('txn-1', owner)).rejects.toThrow('TRANSACTION_NOT_FOUND');
  });

  it('gives a non-owner the same error as a missing payment (existence is not revealed)', async () => {
    setupSelectSequence([null]);
    const missing = await service.getPaymentById('nope', otherStudent).catch((e: Error) => e.message);

    setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'student-1' })]);
    const forbidden = await service.getPaymentById('txn-1', otherStudent).catch((e: Error) => e.message);

    expect(forbidden).toBe(missing);
  });

  for (const role of [UserRole.ADMIN_LEVEL_1, UserRole.ADMIN_LEVEL_2, UserRole.SUPERADMIN]) {
    it(`lets ${role} read any payment`, async () => {
      setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'someone-else' })]);

      const result = await service.getPaymentById('txn-1', { userId: 'staff-1', role });

      expect(result.id).toBe('txn-1');
    });
  }

  it('refuses an unknown or missing role', async () => {
    setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'student-1' })]);
    await expect(
      service.getPaymentById('txn-1', { userId: 'student-1', role: 'AUDITOR' }),
    ).rejects.toThrow('TRANSACTION_NOT_FOUND');

    setupSelectSequence([makeTransaction(), makeRequest({ studentId: 'student-1' })]);
    await expect(
      service.getPaymentByRequestId('req-1', { userId: 'student-1', role: undefined as any }),
    ).rejects.toThrow('TRANSACTION_NOT_FOUND');
  });
});
