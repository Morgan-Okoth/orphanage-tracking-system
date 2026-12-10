import { IntaSendProvider } from './intasend';
import { PaystackProvider } from './paystack';
import { resolveProviderName, type PaymentProvider } from './types';

export interface ProviderEnv {
  PAYMENT_PROVIDER?: string;
  INTASEND_SECRET_KEY?: string;
  INTASEND_PUBLISHABLE_KEY?: string;
  PAYSTACK_SECRET_KEY?: string;
  PAYSTACK_FALLBACK_EMAIL?: string;
}

/** Build the provider selected by PAYMENT_PROVIDER. Throws `<NAME>_NOT_CONFIGURED` if keys are missing. */
export function getPaymentProvider(env: ProviderEnv): PaymentProvider {
  if (resolveProviderName(env) === 'paystack') {
    return new PaystackProvider(env.PAYSTACK_SECRET_KEY ?? '', env.PAYSTACK_FALLBACK_EMAIL);
  }
  return new IntaSendProvider(env.INTASEND_SECRET_KEY ?? '', env.INTASEND_PUBLISHABLE_KEY ?? '');
}

export * from './types';
export { PaystackProvider } from './paystack';
export { IntaSendProvider } from './intasend';
