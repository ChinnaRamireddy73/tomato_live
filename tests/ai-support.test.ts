import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { createAdminToken, createPaidReadyOrder, createTestApp, seedActors } from './helpers.js';

describe('AI Support & Delay Classification (M7)', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('answers "where is my order?" and "why is it late?" from real tool calls without inventing statuses', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 0, restaurants: 1, customers: 1 });
    const adminToken = await createAdminToken(ctx);

    const order = await createPaidReadyOrder(ctx, {
      customerToken: actors.customers[0].token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
    });

    const askRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        order_id: order.id,
        question: 'Where is my order and why is it late?',
      },
    });
    expect(askRes.statusCode).toBe(200);
    const body = askRes.json();
    expect(body.grounded).toBe(true);
    expect(body.facts.status).toBe('READY');
    expect(body.answer).toContain('READY');
    expect(body.tool_calls.map((t: { tool: string }) => t.tool)).toEqual([
      'get_order_status',
      'get_order_tracking',
      'get_dispatch_info',
      'classify_delay_reason',
    ]);
    expect(body.delay_classification.category).toBeTruthy();

    // Admin ops delay endpoint aggregates active order delay classifications
    const opsRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/ops/delays',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(opsRes.statusCode).toBe(200);
    expect(opsRes.json().total_active_orders).toBe(1);
    expect(opsRes.json().orders[0].order_id).toBe(order.id);
  });

  it('classifies unpaid PLACED orders as PAYMENT_PENDING', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 0, restaurants: 1, customers: 1 });
    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${actors.customers[0].token}`,
          'idempotency-key': 'ai-unpaid',
        },
        payload: {
          restaurant_id: actors.restaurants[0].id,
          items: [{ name: 'Idli', quantity: 2, unit_price: 80 }],
        },
      })
    ).json();

    const askRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { order_id: order.id, question: 'Why is my order not accepted yet?' },
    });
    expect(askRes.statusCode).toBe(200);
    expect(askRes.json().facts.status).toBe('PLACED');
    expect(askRes.json().delay_classification.category).toBe('PAYMENT_PENDING');
  });
});
