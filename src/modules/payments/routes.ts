import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import type { EventBus, GeoStore } from '../../infra/interface.js';
import { parseOrThrow, paymentWebhookSchema } from '../../lib/schemas.js';
import { estimateOrderEta } from '../tracking/eta.js';
import { verifyWebhookSignature } from './signature.js';

export interface PaymentModuleDeps {
  config: AppConfig;
  store: DataStore;
  geo: GeoStore;
  bus: EventBus;
}

export async function registerPaymentRoutes(
  app: FastifyInstance,
  deps: PaymentModuleDeps
): Promise<void> {
  const { config, store, geo, bus } = deps;

  app.post('/api/payments/webhook', async (req, reply) => {
    const rawBody =
      req.rawBody !== undefined
        ? req.rawBody
        : typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body ?? '');
    const sigHeader = req.headers['x-signature'];
    const headerValue = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

    // 1. Verify HMAC-SHA256 signature & replay tolerance window against EXACT raw body
    try {
      verifyWebhookSignature({
        header: headerValue,
        rawBody,
        secret: config.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: config.WEBHOOK_TOLERANCE_SECONDS,
      });
    } catch (err) {
      await store.recordAuditLog({
        action: 'payment.webhook_rejected',
        actor_id: 'payment-webhook',
        actor_role: 'system',
        target_type: 'payment_webhook',
        target_id: 'signature_invalid',
        metadata: { reason: err instanceof Error ? err.message : 'Invalid signature' },
        request_id: req.id,
        ip: req.ip,
      });
      throw err;
    }

    // 2. Parse & validate JSON payload
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return reply.code(400).send({
        error: {
          code: 'INVALID_JSON',
          message: 'Webhook body is not valid JSON',
          request_id: req.id,
        },
      });
    }

    const event = parseOrThrow(paymentWebhookSchema, parsedJson);
    const succeeded = event.type === 'payment.succeeded';

    // 3. Payload-bound idempotent processing + atomic PLACED -> ACCEPTED transition on success
    let result;
    try {
      result = await store.processPaymentWebhook({
        event_id: event.id,
        event_type: event.type,
        order_id: event.data.order_id,
        amount: event.data.amount,
        raw_payload: rawBody,
        succeeded,
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'PAYMENT_EVENT_CONFLICT') {
        await store.recordAuditLog({
          action: 'payment.webhook_conflict',
          actor_id: 'payment-webhook',
          actor_role: 'system',
          target_type: 'order',
          target_id: event.data.order_id,
          metadata: { event_id: event.id, event_type: event.type, amount: event.data.amount },
          request_id: req.id,
          ip: req.ip,
        });
      }
      throw err;
    }

    if (!result.duplicate) {
      await store.recordAuditLog({
        action: 'payment.webhook_processed',
        actor_id: 'payment-webhook',
        actor_role: 'system',
        target_type: 'order',
        target_id: result.order.id,
        metadata: {
          event_id: event.id,
          event_type: event.type,
          amount: event.data.amount,
          transitioned_to_accepted: result.transitioned_to_accepted,
        },
        request_id: req.id,
        ip: req.ip,
      });
    }

    if (!result.duplicate && result.transitioned_to_accepted) {
      const [riderLoc, restaurant] = await Promise.all([
        result.order.rider_id ? geo.getRiderLocation(result.order.rider_id) : Promise.resolve(null),
        store.getRestaurantById(result.order.restaurant_id),
      ]);
      const eta = estimateOrderEta(result.order, riderLoc, {
        prepSeconds: restaurant?.avg_prep_seconds,
      });
      await store.updateOrderEtaAndDelay(
        result.order.id,
        eta.eta_seconds,
        result.order.delay_reason
      );

      await bus.publishOrderEvent({
        type: 'status',
        order_id: result.order.id,
        timestamp: new Date().toISOString(),
        data: {
          status: result.order.status,
          payment_status: result.order.payment_status,
          event_id: event.id,
          eta_seconds: eta.eta_seconds,
          eta_at: eta.eta_at,
          phase: eta.phase,
        },
      });
    }

    return reply.code(200).send({
      received: true,
      duplicate: result.duplicate,
      event_id: event.id,
      order_id: result.order.id,
      status: result.order.status,
      payment_status: result.payment_status,
      transitioned_to_accepted: result.transitioned_to_accepted,
    });
  });
}
