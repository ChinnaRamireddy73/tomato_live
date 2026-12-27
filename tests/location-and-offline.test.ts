import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { createPaidReadyOrder, createTestApp, pingRider, seedActors } from './helpers.js';

describe('Rider Location Store & 60s Offline Detection (M3)', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('marks riders silent for > 60s offline and re-dispatches their pending offers to the next nearest rider', async () => {
    ctx = await createTestApp({ RIDER_OFFLINE_SECONDS: '60' });
    const actors = await seedActors(ctx, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });

    const [riderNear, riderFar] = actors.riders;
    // RiderNear is closer to restaurant
    await pingRider(ctx, riderNear, 12.9717, 77.5947);
    await pingRider(ctx, riderFar, 12.98, 77.6);

    const order = await createPaidReadyOrder(ctx, {
      customerToken: actors.customers[0].token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
    });

    // First dispatch goes to nearest rider
    await ctx.worker.processBatch();
    const nearOffers = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${riderNear.id}/offers`,
        headers: { authorization: `Bearer ${riderNear.token}` },
      })
    ).json().offers;
    expect(nearOffers.length).toBe(1);
    expect(nearOffers[0].order_id).toBe(order.id);

    // Simulate riderNear going silent for 75 seconds (> 60s threshold)
    const staleIso = new Date(Date.now() - 75_000).toISOString();
    await ctx.geo.upsertRiderLocation(
      {
        rider_id: riderNear.id,
        lat: 12.9717,
        lng: 77.5947,
        heading: null,
        speed_kmh: null,
        accuracy_m: null,
        updated_at: staleIso,
      },
      60
    );

    const offlineIds = await ctx.worker.sweepOfflineRiders();
    expect(offlineIds).toContain(riderNear.id);

    const nearRiderDb = await ctx.store.getRiderById(riderNear.id);
    expect(nearRiderDb?.is_online).toBe(false);

    // Next dispatch re-offers to riderFar
    await ctx.worker.processBatch();
    const farOffers = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${riderFar.id}/offers`,
        headers: { authorization: `Bearer ${riderFar.token}` },
      })
    ).json().offers;
    expect(farOffers.length).toBe(1);
    expect(farOffers[0].order_id).toBe(order.id);
  });
});
