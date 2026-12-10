/**
 * IntaSend provider (hosted checkout link).
 * Payouts (send-money) remain in PaymentService.
 */

import {
  GatewayAuthError,
  type CheckoutInput,
  type CheckoutResult,
  type PaymentProvider,
} from './types';

interface IntaSendCheckoutResponse {
  tracking_id?: string;
  checkout_url?: string;
  transactions?: Array<{ transaction_id?: string }>;
  [key: string]: unknown;
}

export class IntaSendProvider implements PaymentProvider {
  readonly name = 'intasend' as const;

  constructor(
    private readonly secretKey: string,
    private readonly publishableKey: string,
  ) {
    if (!secretKey || !publishableKey) throw new Error('INTASEND_NOT_CONFIGURED');
  }

  async createCheckout(input: CheckoutInput): Promise<CheckoutResult> {
    const nameParts = input.name.split(' ');

    const response = await fetch('https://api.intasend.com/api/v1/checkout/', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        public_key: this.publishableKey,
        amount: Math.round(input.amount * 100) / 100,
        currency: input.currency,
        email: input.email || undefined,
        first_name: nameParts[0] || 'Supporter',
        last_name: nameParts.slice(1).join(' ') || '',
        country: 'KE',
        comment: input.comment,
        api_ref: input.reference,
        redirect_url: input.redirectUrl,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('IntaSend API error response:', errorText);
      if (
        response.status === 401 ||
        errorText.includes('authentication_failed') ||
        errorText.includes('Session expired')
      ) {
        throw new GatewayAuthError();
      }
      throw new Error(`IntaSend API error: ${response.status} - ${errorText}`);
    }

    const data = (await response.json()) as IntaSendCheckoutResponse;
    if (!data.checkout_url) {
      throw new Error('CHECKOUT_URL_MISSING');
    }
    return {
      checkoutUrl: data.checkout_url,
      providerRef: data.tracking_id || data.transactions?.[0]?.transaction_id,
    };
  }
}
