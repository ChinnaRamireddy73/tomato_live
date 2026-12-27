import type { FastifyInstance } from 'fastify';
import type { DataStore } from '../../db/interface.js';
import { createAuthGuard, JwtService } from '../../lib/auth.js';
import { Errors } from '../../lib/errors.js';
import { parseOrThrow, supportAskSchema } from '../../lib/schemas.js';
import { canViewOrder } from '../orders/routes.js';
import { SupportAiService } from './ai-service.js';

export interface SupportModuleDeps {
  store: DataStore;
  jwt: JwtService;
  supportAi: SupportAiService;
}

export async function registerSupportRoutes(
  app: FastifyInstance,
  deps: SupportModuleDeps
): Promise<void> {
  const { store, jwt, supportAi } = deps;

  app.post('/api/support/ask', { preHandler: createAuthGuard(jwt) }, async (req, reply) => {
    const principal = req.principal!;
    const body = parseOrThrow(supportAskSchema, req.body);

    const order = body.order_id
      ? await store.getOrderById(body.order_id)
      : await store.getLatestOrderForCustomer(principal.sub);

    if (!order) {
      throw Errors.notFound('Order not found');
    }

    const allowed = await canViewOrder(principal, order, store);
    if (!allowed) {
      throw Errors.forbidden('You do not have permission to query support for this order');
    }

    const result = await supportAi.answer(order, body.question);
    return reply.send(result);
  });
}
