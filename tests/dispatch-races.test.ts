import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { createPaidReadyOrder, createTestApp, pingRider, seedActors } from './helpers.js';

describe('Async Dispatch & Concurrency Races (M4 & G1)', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('prevents double assignment under 20 concurrent accept attempts for the same order', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, {
      riders: 10,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    for (const r of actors.riders) {
      await pingRider(ctx, r, 12.9716, 77.5946);
    }

    const order = await createPaidReadyOrder(ctx, {
      customerToken: actors.customers[0].token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
    });

    // Create 10 competing offers directly in store to simulate extreme parallel race
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const offerResults = await Promise.all(
      actors.riders.map(async (r) => {
        const res = await ctx.store.createOfferAtomic({
          order_id: order.id,
          rider_id: r.id,
          distance_km: 0.2,
          score: 0.2,
          is_batched: false,
          batch_order_id: null,
          surge_multiplier: 1,
          expires_at: expiresAt,
        });
        return { rider: r, offer: res.offer };
      })
    );

    // Ensure at least one offer was created (our atomic store also guards against duplicate pending offers!)
    const createdOffers = offerResults.filter((x) => x.offer !== null);
    expect(createdOffers.length).toBeGreaterThanOrEqual(1);

    // Fire 20 parallel accept requests: 10 from the offered rider racing itself + 10 from other riders
    const primary = createdOffers[0]!;
    const attempts = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const targetRider = i < 10 ? primary.rider : actors.riders[i % actors.riders.length]!;
        return ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${targetRider.id}/offers/${primary.offer!.id}/accept`,
          headers: { authorization: `Bearer ${targetRider.token}` },
        });
      })
    );

    const successes = attempts.filter((r) => r.statusCode === 200);
    expect(successes.length).toBe(1);

    const metrics = await ctx.store.getOpsMetrics();
    expect(metrics.double_assigned_orders).toBe(0);
    expect(metrics.capacity_violations).toBe(0);
  });

  it('never exceeds rider carrying capacity under parallel accept attempts', async () => {
    ctx = await createTestApp({ BATCHING_ENABLED: 'true' });
    const actors = await seedActors(ctx, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    await pingRider(ctx, rider, 12.9716, 77.5946);

    // Create 5 orders and issue offers for all 5
    const orders = [];
    for (let i = 0; i < 5; i++) {
      const o = await createPaidReadyOrder(ctx, {
        customerToken: actors.customers[0].token,
        restaurantId: actors.restaurants[0].id,
        restaurantToken: actors.restaurants[0].token,
      });
      orders.push(o);
    }

    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const createdOffers = await Promise.all(
      orders.map((o) =>
        ctx.store.createOfferAtomic({
          order_id: o.id,
          rider_id: rider.id,
          distance_km: 0.1,
          score: 0.1,
          is_batched: false,
          batch_order_id: null,
          surge_multiplier: 1,
          expires_at: expiresAt,
        })
      )
    );

    // Accept all 5 concurrently -> strictly at most 2 (rider_capacity) succeed!
    const responses = await Promise.all(
      createdOffers
        .filter((c) => c.offer !== null)
        .map((c) =>
          ctx.app.inject({
            method: 'POST',
            url: `/api/riders/${rider.id}/offers/${c.offer!.id}/accept`,
            headers: { authorization: `Bearer ${rider.token}` },
          })
        )
    );

    const okCount = responses.filter((r) => r.statusCode === 200).length;
    expect(okCount).toBe(2);

    const metrics = await ctx.store.getOpsMetrics();
    expect(metrics.capacity_violations).toBe(0);
    expect(metrics.double_assigned_orders).toBe(0);
  });

  it('moves expired offers to the next nearest rider after 30s timeout', async () => {
    ctx = await createTestApp({ DISPATCH_OFFER_TTL_SECONDS: '1' });
    const actors = await seedActors(ctx, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    const [r1, r2] = actors.riders;
    await pingRider(ctx, r1, 12.9716, 77.5946); // closer
    await pingRider(ctx, r2, 12.974, 77.597); // slightly farther

    const order = await createPaidReadyOrder(ctx, {
      customerToken: actors.customers[0].token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
    });

    await ctx.worker.processBatch();
    const r1Offers = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${r1.id}/offers`,
        headers: { authorization: `Bearer ${r1.token}` },
      })
    ).json().offers;
    expect(r1Offers.length).toBe(1);
    expect(r1Offers[0].order_id).toBe(order.id);

    // Wait for 1s offer TTL to expire
    await new Promise((res) => setTimeout(res, 1150));

    // Next worker run expires r1's offer and moves to r2
    await ctx.worker.processBatch();
    const r2Offers = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${r2.id}/offers`,
        headers: { authorization: `Bearer ${r2.token}` },
      })
    ).json().offers;
    expect(r2Offers.length).toBe(1);
    expect(r2Offers[0].order_id).toBe(order.id);
  });

  it('handles 50 concurrent READY orders with 15 riders and zero double assignment', async () => {
    ctx = await createTestApp({ DISPATCH_POLL_INTERVAL_MS: '50' });
    const actors = await seedActors(ctx, {
      riders: 15,
      restaurants: 3,
      customers: 10,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    await Promise.all(
      actors.riders.map((r, i) => pingRider(ctx, r, 12.9716 + i * 0.0005, 77.5946 + i * 0.0005))
    );

    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        createPaidReadyOrder(ctx, {
          customerToken: actors.customers[i % actors.customers.length].token,
          restaurantId: actors.restaurants[i % actors.restaurants.length].id,
          restaurantToken: actors.restaurants[i % actors.restaurants.length].token,
        })
      )
    );

    // Run 3 parallel dispatch batches competing on the queue
    await Promise.all([
      ctx.worker.processBatch(),
      ctx.worker.processBatch(),
      ctx.worker.processBatch(),
    ]);

    const acceptedByOrder = new Map<string, string>();
    await Promise.all(
      actors.riders.map(async (r) => {
        const res = await ctx.app.inject({
          method: 'GET',
          url: `/api/riders/${r.id}/offers`,
          headers: { authorization: `Bearer ${r.token}` },
        });
        for (const o of res.json().offers as Array<{ offer_id: string; order_id: string }>) {
          const acc = await ctx.app.inject({
            method: 'POST',
            url: `/api/riders/${r.id}/offers/${o.offer_id}/accept`,
            headers: { authorization: `Bearer ${r.token}` },
          });
          if (acc.statusCode === 200) {
            expect(acceptedByOrder.has(o.order_id)).toBe(false);
            acceptedByOrder.set(o.order_id, r.id);
          }
        }
      })
    );

    expect(acceptedByOrder.size).toBeGreaterThan(0);
    const metrics = await ctx.store.getOpsMetrics();
    expect(metrics.double_assigned_orders).toBe(0);
    expect(metrics.capacity_violations).toBe(0);
  });
});
