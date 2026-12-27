import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { PostgresDataStore } from '../src/db/postgres-store.js';
import { hashPassword } from '../src/lib/auth.js';

const PG_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!PG_URL)('PostgreSQL Integration Tests (Real ACID, Locks & Migrations)', () => {
  let store: PostgresDataStore;

  beforeAll(async () => {
    store = new PostgresDataStore(PG_URL!);
    // Run migrations concurrently from two simulated API replicas to prove advisory lock safety
    await Promise.all([runMigrations(PG_URL!), runMigrations(PG_URL!)]);
    await store.init();
  });

  afterAll(async () => {
    await store?.close();
  });

  async function seedPgActors(riderCount: number, capacity = 2) {
    const tag = randomUUID().slice(0, 8);
    const pw = hashPassword('pg-test-pw');
    const customer = await store.createUser({
      email: `pg-cust-${tag}@tomato.test`,
      password_hash: pw,
      name: 'PG Customer',
      role: 'customer',
    });
    const restUser = await store.createUser({
      email: `pg-rest-${tag}@tomato.test`,
      password_hash: pw,
      name: 'PG Restaurant',
      role: 'restaurant',
    });
    const restaurant = await store.createRestaurant({
      owner_id: restUser.id,
      name: 'PG Kitchen',
      lat: 12.9716,
      lng: 77.5946,
      avg_prep_seconds: 420,
    });
    const riders = [];
    for (let i = 0; i < riderCount; i++) {
      const rUser = await store.createUser({
        email: `pg-rider-${tag}-${i}@tomato.test`,
        password_hash: pw,
        name: `PG Rider ${i}`,
        role: 'rider',
      });
      const r = await store.createRider({ user_id: rUser.id, name: `PG Rider ${i}`, capacity });
      await store.updateRiderLocation({
        rider_id: r.id,
        lat: 12.9716,
        lng: 77.5946,
        heading: 0,
        speed_kmh: 25,
        seen_at: new Date().toISOString(),
      });
      riders.push(r);
    }
    return { customer, restaurant, riders };
  }

  it('enforces idempotent order creation under concurrent inserts', async () => {
    const { customer, restaurant } = await seedPgActors(0);
    const key = `pg-idem-${randomUUID()}`;
    const hash = 'abc123';

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        store.createOrderIdempotent({
          customer_id: customer.id,
          restaurant_id: restaurant.id,
          items: [{ name: 'Idli', quantity: 2, unit_price: 60 }],
          subtotal: 120,
          surge_multiplier: 1,
          total: 120,
          pickup_lat: 12.9716,
          pickup_lng: 77.5946,
          dropoff_lat: 12.98,
          dropoff_lng: 77.6,
          idempotency_key: key,
          request_hash: hash,
          eta_seconds: 900,
        })
      )
    );

    const uniqueIds = new Set(results.map((r) => r.order.id));
    expect(uniqueIds.size).toBe(1);
    expect(results.filter((r) => r.created).length).toBe(1);
  });

  it('rejects payload-bound payment replay conflicts in PostgreSQL', async () => {
    const { customer, restaurant } = await seedPgActors(0);
    const o1 = (
      await store.createOrderIdempotent({
        customer_id: customer.id,
        restaurant_id: restaurant.id,
        items: [{ name: 'Dosa', quantity: 1, unit_price: 150 }],
        subtotal: 150,
        surge_multiplier: 1,
        total: 150,
        pickup_lat: 12.9716,
        pickup_lng: 77.5946,
        dropoff_lat: 12.98,
        dropoff_lng: 77.6,
        idempotency_key: `pg-pay-1-${randomUUID()}`,
        request_hash: 'h1',
        eta_seconds: 800,
      })
    ).order;
    const o2 = (
      await store.createOrderIdempotent({
        customer_id: customer.id,
        restaurant_id: restaurant.id,
        items: [{ name: 'Dosa', quantity: 1, unit_price: 150 }],
        subtotal: 150,
        surge_multiplier: 1,
        total: 150,
        pickup_lat: 12.9716,
        pickup_lng: 77.5946,
        dropoff_lat: 12.98,
        dropoff_lng: 77.6,
        idempotency_key: `pg-pay-2-${randomUUID()}`,
        request_hash: 'h2',
        eta_seconds: 800,
      })
    ).order;

    const eventId = `evt_pg_${randomUUID()}`;
    const raw1 = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: 150 },
    });

    const first = await store.processPaymentWebhook({
      event_id: eventId,
      event_type: 'payment.succeeded',
      order_id: o1.id,
      amount: 150,
      raw_payload: raw1,
      succeeded: true,
    });
    expect(first.duplicate).toBe(false);

    const dup = await store.processPaymentWebhook({
      event_id: eventId,
      event_type: 'payment.succeeded',
      order_id: o1.id,
      amount: 150,
      raw_payload: raw1,
      succeeded: true,
    });
    expect(dup.duplicate).toBe(true);

    const rawConflict = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: o2.id, amount: 150 },
    });
    await expect(
      store.processPaymentWebhook({
        event_id: eventId,
        event_type: 'payment.succeeded',
        order_id: o2.id,
        amount: 150,
        raw_payload: rawConflict,
        succeeded: true,
      })
    ).rejects.toThrow(/different payload/i);
  });

  it('prevents double offer acceptance and enforces rider capacity limits under Postgres row locks', async () => {
    const { customer, restaurant, riders } = await seedPgActors(1, 2);
    const rider = riders[0];

    const orders = [];
    for (let i = 0; i < 4; i++) {
      const o = (
        await store.createOrderIdempotent({
          customer_id: customer.id,
          restaurant_id: restaurant.id,
          items: [{ name: 'Combo', quantity: 1, unit_price: 200 }],
          subtotal: 200,
          surge_multiplier: 1,
          total: 200,
          pickup_lat: 12.9716,
          pickup_lng: 77.5946,
          dropoff_lat: 12.98,
          dropoff_lng: 77.6,
          idempotency_key: `pg-cap-${i}-${randomUUID()}`,
          request_hash: `hc-${i}`,
          eta_seconds: 800,
        })
      ).order;
      await store.processPaymentWebhook({
        event_id: `evt_cap_${i}_${randomUUID()}`,
        event_type: 'payment.succeeded',
        order_id: o.id,
        amount: 200,
        raw_payload: JSON.stringify({ id: `evt_${i}`, order_id: o.id, amount: 200 }),
        succeeded: true,
      });
      await store.transitionOrderStatus({
        order_id: o.id,
        to_status: 'READY',
        actor_id: restaurant.owner_id,
        actor_role: 'restaurant',
      });
      orders.push(o);
    }

    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const offers = await Promise.all(
      orders.map((o) =>
        store.createOfferAtomic({
          order_id: o.id,
          rider_id: rider.id,
          distance_km: 0.2,
          score: 0.2,
          is_batched: false,
          batch_order_id: null,
          surge_multiplier: 1,
          expires_at: expiresAt,
        })
      )
    );

    const cutoffIso = new Date(Date.now() - 60_000).toISOString();
    const settled = await Promise.allSettled(
      offers
        .filter((res) => res.offer !== null)
        .map((res) =>
          store.acceptOfferAtomic({
            rider_id: rider.id,
            offer_id: res.offer!.id,
            offline_cutoff_iso: cutoffIso,
          })
        )
    );

    expect(settled.filter((s) => s.status === 'fulfilled').length).toBe(2);

    const metrics = await store.getOpsMetrics();
    expect(metrics.double_assigned_orders).toBe(0);
    expect(metrics.capacity_violations).toBe(0);
  });
});
