import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PaystackProvider, toLocalKenyanPhone, toSubunits } from './paystack';
import { getPaymentProvider, GatewayAuthError } from './index';
import { verifyPaystackSignature } from '../../utils/webhookAuth';
import { handlePaystackWebhook } from '../../handlers/paystackWebhook';

async function sign(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function ok(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ status: true, message: 'ok', data }) };
}

describe('helpers', () => {
  it('converts to subunits without float drift', () => {
    expect(toSubunits(10.1)).toBe(1010);
    expect(toSubunits(1500)).toBe(150000);
  });

  it('converts Kenyan phones to local format', () => {
    expect(toLocalKenyanPhone('254712345678')).toBe('0712345678');
    expect(toLocalKenyanPhone('+254712345678')).toBe('0712345678');
    expect(toLocalKenyanPhone('0712345678')).toBe('0712345678');
  });
});

describe('getPaymentProvider', () => {
  it('defaults to intasend and requires its keys', () => {
    expect(() => getPaymentProvider({})).toThrow('INTASEND_NOT_CONFIGURED');
    expect(getPaymentProvider({ INTASEND_SECRET_KEY: 's', INTASEND_PUBLISHABLE_KEY: 'p' }).name).toBe('intasend');
  });

  it('selects paystack when configured', () => {
    expect(getPaymentProvider({ PAYMENT_PROVIDER: 'paystack', PAYSTACK_SECRET_KEY: 'sk' }).name).toBe('paystack');
    expect(() => getPaymentProvider({ PAYMENT_PROVIDER: 'paystack' })).toThrow('PAYSTACK_NOT_CONFIGURED');
  });
});

describe('PaystackProvider', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('initializes a transaction in subunits with a fallback email', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      ok({ authorization_url: 'https://checkout.paystack.com/abc', access_code: 'abc', reference: 'donation-1' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await new PaystackProvider('sk_test').createCheckout({
      reference: 'donation-1',
      amount: 250,
      currency: 'KES',
      name: 'Jane Doe',
      redirectUrl: 'https://site/donate',
      comment: 'c',
    });

    expect(result.checkoutUrl).toBe('https://checkout.paystack.com/abc');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.paystack.co/transaction/initialize');
    expect(init.headers.Authorization).toBe('Bearer sk_test');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      amount: 25000,
      currency: 'KES',
      reference: 'donation-1',
      callback_url: 'https://site/donate',
    });
    expect(body.email).toContain('@');
  });

  it('maps 401 to GatewayAuthError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'no' }));
    await expect(
      new PaystackProvider('bad').createCheckout({
        reference: 'r', amount: 10, currency: 'KES', name: 'n', redirectUrl: 'u', comment: 'c',
      }),
    ).rejects.toBeInstanceOf(GatewayAuthError);
  });

  it('creates an M-Pesa recipient then a transfer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ recipient_code: 'RCP_1' }))
      .mockResolvedValueOnce(ok({ reference: 'ref-1', transfer_code: 'TRF_1', status: 'pending' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await new PaystackProvider('sk_test').sendPayout({
      reference: 'ref-1', amount: 1500, phone: '254712345678', name: 'Student', narrative: 'Payout',
    });

    expect(result).toEqual({ providerRef: 'ref-1', status: 'pending' });
    const recipient = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(recipient).toMatchObject({ type: 'mobile_money', bank_code: 'MPESA', account_number: '0712345678', currency: 'KES' });
    const transfer = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(transfer).toMatchObject({ source: 'balance', amount: 150000, recipient: 'RCP_1', reference: 'ref-1' });
  });
});

describe('verifyPaystackSignature', () => {
  it('accepts a correct signature and rejects wrong, missing or unconfigured', async () => {
    const body = '{"event":"charge.success"}';
    const sig = await sign(body, 'sk');
    expect(await verifyPaystackSignature(body, sig, 'sk')).toBe(true);
    expect(await verifyPaystackSignature(body, sig, 'other')).toBe(false);
    expect(await verifyPaystackSignature(body + ' ', sig, 'sk')).toBe(false);
    expect(await verifyPaystackSignature(body, undefined, 'sk')).toBe(false);
    expect(await verifyPaystackSignature(body, sig, undefined)).toBe(false);
  });
});

describe('handlePaystackWebhook', () => {
  function makeCtx(raw: string, signature: string | undefined, db: any) {
    return {
      env: { PAYSTACK_SECRET_KEY: 'sk', PAYMENT_PROVIDER: 'paystack', DB: db },
      req: {
        text: async () => raw,
        header: (name: string) => (name.toLowerCase() === 'x-paystack-signature' ? signature : undefined),
      },
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
    } as any;
  }

  function makeDb(donation: unknown, calls: Array<{ sql: string; args: unknown[] }>) {
    return {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          calls.push({ sql, args });
          return {
            first: async () =>
              sql.includes('FROM donations WHERE request_reference_id')
                ? donation
                : sql.includes('FROM donations WHERE intasend_tracking_id')
                  ? { id: 'd1', status: 'pending' }
                  : null,
            run: async () => ({ success: true }),
          };
        },
      }),
    };
  }

  it('rejects an invalid signature', async () => {
    const res = await handlePaystackWebhook(makeCtx('{}', 'bad', makeDb(null, [])));
    expect(res.status).toBe(401);
  });

  it('completes a donation when signature, amount and currency match', async () => {
    const raw = JSON.stringify({
      event: 'charge.success',
      data: { reference: 'donation-1', amount: 25000, currency: 'KES', customer: { email: 'a@b.co' } },
    });
    const calls: Array<{ sql: string; args: unknown[] }> = [];
    const res = await handlePaystackWebhook(
      makeCtx(raw, await sign(raw, 'sk'), makeDb({ amount: 250, currency: 'KES' }, calls)),
    );
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.sql.startsWith('UPDATE donations SET status = ?, completed_at'))).toBe(true);
  });

  it('does not complete a donation when the amount differs', async () => {
    const raw = JSON.stringify({
      event: 'charge.success',
      data: { reference: 'donation-1', amount: 100, currency: 'KES' },
    });
    const calls: Array<{ sql: string; args: unknown[] }> = [];
    const res = await handlePaystackWebhook(
      makeCtx(raw, await sign(raw, 'sk'), makeDb({ amount: 250, currency: 'KES' }, calls)),
    );
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.sql.startsWith('UPDATE donations') || c.sql.startsWith('INSERT'))).toBe(false);
  });
});
