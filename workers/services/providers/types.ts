/**
 * Payment provider abstraction.
 * The active provider is chosen with the PAYMENT_PROVIDER env var
 * ('paystack' | 'intasend'; defaults to 'intasend').
 */

export type ProviderName = 'intasend' | 'paystack';

export interface CheckoutInput {
  /** Our own unique reference, e.g. `donation-<uuid>` */
  reference: string;
  /** Major units (KES) */
  amount: number;
  currency: 'KES';
  email?: string;
  name: string;
  redirectUrl: string;
  comment: string;
}

export interface CheckoutResult {
  checkoutUrl: string;
  /** Provider-side id, when the provider returns one at creation time */
  providerRef?: string;
}

export interface PayoutInput {
  /** Our own unique reference (36-char uuid) */
  reference: string;
  /** Major units (KES) */
  amount: number;
  /** Kenyan phone in 2547XXXXXXXX format */
  phone: string;
  name: string;
  narrative: string;
}

export interface PayoutResult {
  /** The id later webhooks use to find the transaction */
  providerRef: string;
  status: string;
}

export interface PaymentProvider {
  readonly name: ProviderName;
  createCheckout(input: CheckoutInput): Promise<CheckoutResult>;
}

/** Thrown when the gateway rejects our credentials (HTTP 401). */
export class GatewayAuthError extends Error {
  constructor(message = 'PAYMENT_GATEWAY_AUTH') {
    super(message);
    this.name = 'GatewayAuthError';
  }
}

export function resolveProviderName(env: { PAYMENT_PROVIDER?: string }): ProviderName {
  return env.PAYMENT_PROVIDER?.toLowerCase() === 'paystack' ? 'paystack' : 'intasend';
}
