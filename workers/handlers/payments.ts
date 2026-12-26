import { Context } from 'hono';
import { PaymentService } from '../services/paymentService';
import { ApiResponse } from '../types';
import { isValidIntaSendChallenge } from '../utils/webhookAuth';
import { isDonationEvent, processDonationEvent } from './donations';

/**
 * Payment handlers
 * Handles payment initiation, callback processing, and payment queries
 */
export const paymentHandlers = {
  /**
   * POST /api/v1/payments/initiate
   *
   * DISABLED (Phase 0). Per-request admin payouts are replaced by allowance
   * withdrawals. This endpoint never reaches PaymentService, so it cannot call
   * a payment provider or send money. It answers 410 Gone for every caller.
   */
  async initiatePayment(c: Context): Promise<Response> {
    return c.json<ApiResponse>({
      success: false,
      error: {
        code: 'PAYOUT_ENDPOINT_DISABLED',
        message:
          'Per-request payouts have been disabled. Payments are now made through student allowance withdrawals.',
      },
    }, 410);
  },

  /**
   * POST /api/v1/payments/webhook
   * Handle IntaSend callback webhook
   * Requirements: 7.2, 7.3, 7.4, 7.6
   */
  async handleWebhook(c: Context): Promise<Response> {
    try {
      const callbackData = await c.req.json();

      // Authenticate: IntaSend sends the dashboard-configured challenge in every event.
      if (!isValidIntaSendChallenge(callbackData?.challenge, c.env.INTASEND_WEBHOOK_CHALLENGE)) {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'INVALID_WEBHOOK_CHALLENGE',
            message: 'Webhook challenge validation failed',
          },
        }, 401);
      }

      // Donation events share this webhook URL (IntaSend allows one per account).
      if (await isDonationEvent(c.env.DB, callbackData)) {
        await processDonationEvent(c.env.DB, callbackData);
        return c.json<ApiResponse>({ success: true, message: 'Donation processed' }, 200);
      }

      // Validate callback structure
      if (!callbackData.tracking_id) {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'INVALID_CALLBACK',
            message: 'Invalid callback data structure',
          },
        }, 400);
      }

      const paymentService = new PaymentService(c.env.DB, c.env);
      await paymentService.handleCallback(callbackData, c);

      return c.json<ApiResponse>({
        success: true,
        message: 'Callback processed successfully',
      }, 200);
    } catch (error) {
      console.error('Webhook processing error:', error);

      if (error instanceof Error && error.message === 'INVALID_WEBHOOK_CHALLENGE') {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'INVALID_WEBHOOK_CHALLENGE',
            message: 'Webhook challenge validation failed',
          },
        }, 401);
      }

      return c.json<ApiResponse>({
        success: false,
        error: {
          code: 'WEBHOOK_PROCESSING_FAILED',
          message: 'Failed to process webhook',
        },
      }, 500);
    }
  },

  /**
   * GET /api/v1/payments/:id
   * Get payment details by transaction ID
   * Requirements: 7.3
   */
  async getPaymentById(c: Context): Promise<Response> {
    try {
      const transactionId = c.req.param('id');

      if (!transactionId) {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'INVALID_TRANSACTION_ID',
            message: 'Transaction ID is required',
          },
        }, 400);
      }

      const user = c.get('user');
      if (!user) {
        return c.json<ApiResponse>({
          success: false,
          error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
        }, 401);
      }

      const paymentService = new PaymentService(c.env.DB, c.env);
      const payment = await paymentService.getPaymentById(transactionId, {
        userId: user.userId,
        role: user.role,
      });

      return c.json<ApiResponse>({
        success: true,
        data: payment,
      }, 200);
    } catch (error) {
      console.error('Get payment error:', error);

      if (error instanceof Error && error.message === 'TRANSACTION_NOT_FOUND') {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'TRANSACTION_NOT_FOUND',
            message: 'Transaction not found',
          },
        }, 404);
      }

      return c.json<ApiResponse>({
        success: false,
        error: {
          code: 'GET_PAYMENT_FAILED',
          message: 'Failed to retrieve payment details',
        },
      }, 500);
    }
  },

  /**
   * GET /api/v1/payments/request/:requestId
   * Get payment for a specific request
   * Requirements: 7.3
   */
  async getPaymentByRequestId(c: Context): Promise<Response> {
    try {
      const requestId = c.req.param('requestId');

      if (!requestId) {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'INVALID_REQUEST_ID',
            message: 'Request ID is required',
          },
        }, 400);
      }

      const user = c.get('user');
      if (!user) {
        return c.json<ApiResponse>({
          success: false,
          error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
        }, 401);
      }

      const paymentService = new PaymentService(c.env.DB, c.env);
      const payment = await paymentService.getPaymentByRequestId(requestId, {
        userId: user.userId,
        role: user.role,
      });

      return c.json<ApiResponse>({
        success: true,
        data: payment,
      }, 200);
    } catch (error) {
      console.error('Get payment by request error:', error);

      if (error instanceof Error && error.message === 'TRANSACTION_NOT_FOUND') {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'TRANSACTION_NOT_FOUND',
            message: 'No payment found for this request',
          },
        }, 404);
      }

      return c.json<ApiResponse>({
        success: false,
        error: {
          code: 'GET_PAYMENT_FAILED',
          message: 'Failed to retrieve payment details',
        },
      }, 500);
    }
  },

  /**
   * GET /api/v1/payments
   * List all payments (admin only)
   * Requirements: 7.3
   */
  async listPayments(c: Context): Promise<Response> {
    try {
      const page = parseInt(c.req.query('page') || '1', 10);
      const limit = parseInt(c.req.query('limit') || '50', 10);

      if (page < 1 || limit < 1 || limit > 100) {
        return c.json<ApiResponse>({
          success: false,
          error: {
            code: 'INVALID_PAGINATION',
            message: 'Invalid pagination parameters',
          },
        }, 400);
      }

      const paymentService = new PaymentService(c.env.DB, c.env);
      const result = await paymentService.listPayments(page, limit);

      return c.json<ApiResponse>({
        success: true,
        data: result,
      }, 200);
    } catch (error) {
      console.error('List payments error:', error);

      return c.json<ApiResponse>({
        success: false,
        error: {
          code: 'LIST_PAYMENTS_FAILED',
          message: 'Failed to retrieve payments',
        },
      }, 500);
    }
  },
};
