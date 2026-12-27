import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import {
  createAdminToken,
  createPaidReadyOrder,
  createTestApp,
  pingRider,
  seedActors,
} from './helpers.js';

describe('Bonus Features: Batching, Surge & Rate Limiting', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('batches 2 route-compatible orders onto a single rider with capacity 2', async () => {
    ctx = await createTestApp({ BATCHING_ENABLED: 'true' });
    const actors = await seedActors(ctx, {
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    await pingRider(ctx, rider, 12.9716, 77.5946);

    const o1 = await createPaidReadyOrder(ctx, {
      customerToken: actors.customers[0].token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
      pickup: { lat: 12.9716, lng: 77.5946 },
      dropoff: { lat: 12.98, lng: 77.6 },
    });

    await ctx.worker.processBatch();
    const offer1 = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      })
    ).json().offers[0];
    expect(offer1.order_id).toBe(o1.id);

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offer1.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    // Second order along almost the same route
    const o2 = await createPaidReadyOrder(ctx, {
      customerToken: actors.customers[1].token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
      pickup: { lat: 12.972, lng: 77.595 },
      dropoff: { lat: 12.981, lng: 77.601 },
    });

    await ctx.worker.processBatch();
    const offers2 = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      })
    ).json().offers;
    expect(offers2.length).toBe(1);
    expect(offers2[0].order_id).toBe(o2.id);
    expect(offers2[0].is_batched).toBe(true);
    expect(offers2[0].batch_order_id).toBe(o1.id);

    const accept2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offers2[0].offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(accept2.statusCode).toBe(200);
    expect(accept2.json().batch_id).toBeTruthy();

    const metrics = await ctx.store.getOpsMetrics();
    expect(metrics.batched_orders).toBe(2);
    expect(metrics.capacity_violations).toBe(0);
  });

  it('computes live zone surge multiplier when demand exceeds supply', async () => {
    ctx = await createTestApp({ SURGE_ENABLED: 'true' });
    const actors = await seedActors(ctx, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    const adminToken = await createAdminToken(ctx);
    await pingRider(ctx, actors.riders[0], 12.9716, 77.5946);

    for (let i = 0; i < 4; i++) {
      await createPaidReadyOrder(ctx, {
        customerToken: actors.customers[0].token,
        restaurantId: actors.restaurants[0].id,
        restaurantToken: actors.restaurants[0].token,
        pickup: { lat: 12.9716, lng: 77.5946 },
      });
    }

    const surgeRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/ops/surge',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(surgeRes.statusCode).toBe(200);
    const zones = surgeRes.json().zones;
    expect(zones.length).toBeGreaterThanOrEqual(1);
    expect(zones[0].surge_multiplier).toBeGreaterThan(1.0);
  });

  it('enforces sliding-window rate limiting and returns 429', async () => {
    ctx = await createTestApp({
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_WINDOW_SECONDS: '60',
      RATE_LIMIT_AUTH_MAX: '3',
    });

    for (let i = 0; i < 3; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'nobody@example.com', password: 'wrong' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['x-ratelimit-limit']).toBe('3');
    }

    const limited = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'nobody@example.com', password: 'wrong' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
