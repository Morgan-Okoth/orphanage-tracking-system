/**
 * Paystack provider (Kenya, KES).
 * Docs: https://paystack.com/docs/api/
 *  - Initialize:  POST /transaction/initialize   (amount in subunits, i.e. cents)
 *  - Recipient:   POST /transferrecipient        (type mobile_money, bank_code MPESA)
 *  - Transfer:    POST /transfer                 (source balance)
 */

import {
  GatewayAuthError,
  type CheckoutInput,
  type CheckoutResult,
  type PaymentProvider,
  type PayoutInput,
  type PayoutResult,
} from './types';

const BASE_URL = 'https://api.paystack.co';

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
}

export function toSubunits(amount: number): number {
  return Math.round(amount * 100);
}

/** 2547XXXXXXXX / +2547XXXXXXXX / 07XXXXXXXX -> 07XXXXXXXX (Paystack Kenya mobile money format) */
export function toLocalKenyanPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('254')) return `0${digits.slice(3)}`;
  if (digits.startsWith('0')) return digits;
  return `0${digits}`;
}

export class PaystackProvider implements PaymentProvider {
  readonly name = 'paystack' as const;

  constructor(
    private readonly secretKey: string,
    private readonly fallbackEmail = 'donations@bethelraysofhope.org',
  ) {
    if (!secretKey) throw new Error('PAYSTACK_NOT_CONFIGURED');
  }

  private async call<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    const response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (response.status === 401) {
      throw new GatewayAuthError();
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Paystack API error: ${response.status} - ${text}`);
    }

    const json = (await response.json()) as PaystackEnvelope<T>;
    if (!json.status) {
      throw new Error(`Paystack API error: ${json.message}`);
    }
    return json.data;
  }

  async createCheckout(input: CheckoutInput): Promise<CheckoutResult> {
    const data = await this.call<{ authorization_url: string; access_code: string; reference: string }>(
      '/transaction/initialize',
      'POST',
      {
        // Paystack requires an email; donors may leave it blank.
        email: input.email || this.fallbackEmail,
        amount: toSubunits(input.amount),
        currency: input.currency,
        reference: input.reference,
        callback_url: input.redirectUrl,
        metadata: { donor_name: input.name, comment: input.comment },
      },
    );

    if (!data.authorization_url) {
      throw new Error('CHECKOUT_URL_MISSING');
    }
    return { checkoutUrl: data.authorization_url, providerRef: data.reference };
  }

  /** Send KES to an M-Pesa number via Paystack Transfers. */
  async sendPayout(input: PayoutInput): Promise<PayoutResult> {
    const recipient = await this.call<{ recipient_code: string }>('/transferrecipient', 'POST', {
      type: 'mobile_money',
      name: input.name || 'Beneficiary',
      account_number: toLocalKenyanPhone(input.phone),
      bank_code: 'MPESA',
      currency: 'KES',
    });

    const transfer = await this.call<{ reference: string; transfer_code: string; status: string }>(
      '/transfer',
      'POST',
      {
        source: 'balance',
        amount: toSubunits(input.amount),
        currency: 'KES',
        recipient: recipient.recipient_code,
        reference: input.reference,
        reason: input.narrative,
      },
    );

    return { providerRef: transfer.reference || input.reference, status: transfer.status };
  }
}
