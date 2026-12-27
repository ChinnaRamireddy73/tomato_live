import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import type { TrackingEvent } from '../src/types/domain.js';
import { createPaidReadyOrder, createTestApp, pingRider, seedActors } from './helpers.js';

describe('Realtime SSE Tracking & Dynamic ETA (M5)', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('streams snapshot, rider_assigned, location with updated ETA, and status events', async () => {
    ctx = await createTestApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 3000;
    const baseUrl = `http://127.0.0.1:${port}`;

    const actors = await seedActors(ctx, {
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    const rider = actors.riders[0];
    const owner = actors.customers[0];
    const stranger = actors.customers[1];

    await pingRider(ctx, rider, 12.9716, 77.5946);
    const order = await createPaidReadyOrder(ctx, {
      customerToken: owner.token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
      pickup: { lat: 12.9716, lng: 77.5946 },
      dropoff: { lat: 12.99, lng: 77.61 },
    });

    // Stranger cannot subscribe
    const unauthRes = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { Authorization: `Bearer ${stranger.token}` },
    });
    expect(unauthRes.status).toBe(403);

    // JWT in query string MUST be rejected
    const jwtQueryRes = await fetch(`${baseUrl}/api/orders/${order.id}/track?token=${owner.token}`);
    expect(jwtQueryRes.status).toBe(401);

    // Issue short-lived single-use opaque tracking ticket
    const ticketRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/track-ticket`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(ticketRes.statusCode).toBe(201);
    const { ticket } = ticketRes.json() as { ticket: string };
    expect(ticket).toBeTruthy();

    // Owner subscribes via SSE using single-use ticket
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/orders/${order.id}/track?ticket=${ticket}`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    // Ticket replay must fail (single-use)
    const replayRes = await fetch(`${baseUrl}/api/orders/${order.id}/track?ticket=${ticket}`);
    expect(replayRes.status).toBe(401);

    const received: TrackingEvent[] = [];
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const pump = (async () => {
      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) received.push(JSON.parse(dataLine.slice(6)));
          }
        }
      } catch {
        // Expected on abort
      }
    })();

    // Give snapshot time to arrive
    await new Promise((r) => setTimeout(r, 80));

    // Dispatch, accept, move rider closer, pick up, move closer again
    await ctx.worker.processBatch();
    const offer = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      })
    ).json().offers[0];

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'PICKED_UP' },
    });

    await pingRider(ctx, rider, 12.978, 77.6, 30);
    await pingRider(ctx, rider, 12.987, 77.608, 30);

    await new Promise((r) => setTimeout(r, 150));
    controller.abort();
    await pump;

    const types = received.map((e) => e.type);
    expect(types).toContain('snapshot');
    expect(types).toContain('rider_assigned');
    expect(types).toContain('status');
    expect(types).toContain('location');

    // ETA should decrease as rider approaches dropoff!
    const locEvents = received.filter((e) => e.type === 'location');
    expect(locEvents.length).toBeGreaterThanOrEqual(2);
    const firstEta = Number(locEvents[0].data.eta_seconds);
    const lastEta = Number(locEvents[locEvents.length - 1].data.eta_seconds);
    expect(lastEta).toBeLessThan(firstEta);
  });
});
