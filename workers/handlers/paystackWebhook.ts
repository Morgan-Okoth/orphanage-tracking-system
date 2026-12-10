/**
 * Paystack webhook (donations + payouts).
 *
 * POST /api/v1/payments/paystack/webhook
 * Authenticated by the `x-paystack-signature` header (HMAC-SHA512 of the raw body).
 * Always answers 200 for a valid signature unless processing fails, so Paystack
 * only retries when we actually want it to.
 */

import type { Context } from 'hono';
import { PaymentService } from '../services/paymentService';
import { processDonationEvent } from './donations';
import { verifyPaystackSignature } from '../utils/webhookAuth';

interface PaystackEvent {
  event?: string;
  data?: {
    reference?: string;
    transfer_code?: string;
    amount?: number;
    currency?: string;
    status?: string;
    reason?: string;
    gateway_response?: string;
    customer?: { email?: string };
    metadata?: { donor_name?: string } | null;
  };
}

export async function handlePaystackWebhook(c: Context): Promise<Response> {
  const raw = await c.req.text();

  const valid = await verifyPaystackSignature(
    raw,
    c.req.header('x-paystack-signature'),
    c.env.PAYSTACK_SECRET_KEY,
  );
  if (!valid) {
    return c.json({ success: false, error: { code: 'INVALID_SIGNATURE', message: 'Invalid signature' } }, 401);
  }

  let event: PaystackEvent;
  try {
    event = JSON.parse(raw);
  } catch {
    return c.json({ success: false, error: { code: 'INVALID_JSON', message: 'Invalid JSON' } }, 400);
  }

  const data = event.data;
  const reference = data?.reference;
  if (!data || !reference) {
    return c.json({ success: true, message: 'Ignored' });
  }

  try {
    switch (event.event) {
      case 'charge.success': {
        if (!reference.startsWith('donation-')) break;

        // Only complete a donation we created, and only for the amount we asked for.
        const donation = await c.env.DB.prepare(
          'SELECT amount, currency FROM donations WHERE request_reference_id = ?'
        ).bind(reference).first() as { amount: number; currency: string } | null;

        if (
          !donation ||
          Math.round(donation.amount * 100) !== data.amount ||
          donation.currency !== data.currency
        ) {
          console.error('Paystack charge.success does not match a pending donation', {
            reference,
            amount: data.amount,
            currency: data.currency,
          });
          break;
        }

        await processDonationEvent(c.env.DB, {
          tracking_id: reference,
          api_ref: reference,
          status: 'Successful',
          transactions: [
            {
              status: 'Successful',
              amount: (data.amount ?? 0) / 100,
              email: data.customer?.email,
              name: data.metadata?.donor_name,
            },
          ],
          provider: 'paystack',
          paystack: event,
        });
        break;
      }

      case 'transfer.success':
      case 'transfer.failed':
      case 'transfer.reversed': {
        const success = event.event === 'transfer.success';
        const service = new PaymentService(c.env.DB, c.env);
        await service.settlePayout(
          reference,
          {
            success,
            providerReference: data.transfer_code,
            failureReason: success ? undefined : data.reason || `Paystack ${event.event}`,
            raw: event,
          },
          c,
        );
        break;
      }

      default:
        break;
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Paystack webhook error:', error);
    return c.json({ success: false, error: { code: 'WEBHOOK_PROCESSING_FAILED', message: 'Failed to process webhook' } }, 500);
  }
}
