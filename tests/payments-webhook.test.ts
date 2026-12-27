import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { createTestApp, seedActors, signWebhook } from './helpers.js';

describe('Payment Webhook Security & Idempotency (M6)', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('rejects forged signatures, tampered raw bodies, stale timestamps, and handles duplicate event IDs idempotently', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 1, restaurants: 1, customers: 1 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'pay-test-1' },
        payload: {
          restaurant_id: rest.id,
          items: [{ name: 'Pizza', quantity: 1, unit_price: 499 }],
        },
      })
    ).json();

    const rawBody = JSON.stringify({
      id: 'evt_unique_100',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });

    // 1. Missing signature -> 401
    const missingSig = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    });
    expect(missingSig.statusCode).toBe(401);

    // 2. Wrong secret (forged) -> 401
    const forged = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody, { secret: 'wrong_secret' }),
      },
      payload: rawBody,
    });
    expect(forged.statusCode).toBe(401);

    // 3. Tampered raw body (extra whitespace changes HMAC!) -> 401
    const tampered = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody),
      },
      payload: `${rawBody} `,
    });
    expect(tampered.statusCode).toBe(401);

    // 4. Replayed old timestamp (> 300s) -> 401
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const staleReplay = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody, { timestamp: oldTs }),
      },
      payload: rawBody,
    });
    expect(staleReplay.statusCode).toBe(401);

    // 5. Valid webhook -> 200 and order ACCEPTED
    const valid = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody),
      },
      payload: rawBody,
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json().duplicate).toBe(false);
    expect(valid.json().status).toBe('ACCEPTED');
    expect(valid.json().payment_status).toBe('PAID');

    // 6. Duplicate event_id within tolerance -> 200 idempotent replay (no double transition)
    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody),
      },
      payload: rawBody,
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);
    expect(dup.json().transitioned_to_accepted).toBe(false);
  });

  it('rejects amount mismatch on payment.succeeded', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 0, restaurants: 1, customers: 1 });
    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${actors.customers[0].token}`,
          'idempotency-key': 'pay-amt-1',
        },
        payload: {
          restaurant_id: actors.restaurants[0].id,
          items: [{ name: 'Burger', quantity: 1, unit_price: 200 }],
        },
      })
    ).json();

    const rawBody = JSON.stringify({
      id: 'evt_amt_mismatch',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 1 },
    });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(rawBody) },
      payload: rawBody,
    });
    expect(res.statusCode).toBe(400);
  });
});
