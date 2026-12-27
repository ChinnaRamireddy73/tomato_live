import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { createTestApp, pingRider, seedActors, signWebhook } from './helpers.js';

describe('Order State Machine & Idempotency (M2)', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('deduplicates orders on matching Idempotency-Key and rejects reused key with different payload', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 1, restaurants: 1, customers: 1 });
    const restId = actors.restaurants[0].id;
    const custToken = actors.customers[0].token;

    const first = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}`, 'idempotency-key': 'idem-123' },
      payload: {
        restaurant_id: restId,
        items: [{ name: 'Paneer Roll', quantity: 2, unit_price: 150 }],
      },
    });
    expect(first.statusCode).toBe(201);
    const o1 = first.json();
    expect(o1.id).toBeTruthy();
    expect(o1.status).toBe('PLACED');
    expect(o1.total).toBe(300);

    // Exact replay returns the same order ID with 200
    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}`, 'idempotency-key': 'idem-123' },
      payload: {
        restaurant_id: restId,
        items: [{ name: 'Paneer Roll', quantity: 2, unit_price: 150 }],
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.json().id).toBe(o1.id);

    // Same key with different payload -> 409 conflict
    const mismatch = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}`, 'idempotency-key': 'idem-123' },
      payload: {
        restaurant_id: restId,
        items: [{ name: 'Different Dish', quantity: 1, unit_price: 500 }],
      },
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects illegal transitions and enforces unpaid acceptance block + full lifecycle', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 1, restaurants: 1, customers: 1 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];
    const rider = actors.riders[0];
    await pingRider(ctx, rider, 12.9716, 77.5946);

    const created = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'life-1' },
        payload: {
          restaurant_id: rest.id,
          items: [{ name: 'Thali', quantity: 1, unit_price: 250 }],
        },
      })
    ).json();

    // Cannot skip PLACED -> READY
    const skipRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(skipRes.statusCode).toBe(409);
    expect(skipRes.json().error.code).toBe('INVALID_TRANSITION');

    // Cannot accept before payment succeeds (M6)
    const unpaidAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Pay via webhook -> auto-ACCEPTED
    const raw = JSON.stringify({
      id: 'evt_life_1',
      type: 'payment.succeeded',
      data: { order_id: created.id, amount: created.total },
    });
    const payRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw) },
      payload: raw,
    });
    expect(payRes.statusCode).toBe(200);
    expect(payRes.json().status).toBe('ACCEPTED');

    // ACCEPTED -> READY
    const readyRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().status).toBe('READY');

    // Customer cannot cancel once READY
    const custCancel = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(custCancel.statusCode).toBe(403);

    // Dispatch & accept
    await ctx.worker.processBatch();
    const offers = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      })
    ).json().offers;
    expect(offers.length).toBe(1);

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    // READY -> PICKED_UP -> DELIVERED
    const picked = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(picked.statusCode).toBe(200);
    expect(picked.json().status).toBe('PICKED_UP');

    const delivered = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().status).toBe('DELIVERED');

    // Terminal state rejects further transitions
    const afterTerminal = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(afterTerminal.statusCode).toBe(409);
    expect(afterTerminal.json().error.code).toBe('INVALID_TRANSITION');
  });
});
