import { createHmac, randomUUID } from 'node:crypto';
import { interpolateLatLng, offsetLatLng } from '../src/lib/geo.js';

interface SimConfig {
  baseUrl: string;
  riders: number;
  restaurants: number;
  orders: number;
  capacity: number;
  webhookSecret: string;
  pingIntervalMs: number;
  center: { lat: number; lng: number };
}

function parseArgs(): SimConfig {
  const args = process.argv.slice(2);
  const get = (flag: string, fallback: string) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  return {
    baseUrl: get('--base-url', process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
    riders: Number(get('--riders', '100')),
    restaurants: Number(get('--restaurants', '10')),
    orders: Number(get('--orders', '200')),
    capacity: Number(get('--capacity', '2')),
    webhookSecret: get(
      '--webhook-secret',
      process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test'
    ),
    pingIntervalMs: Number(get('--ping-ms', '5000')),
    center: { lat: 12.9716, lng: 77.5946 },
  };
}

interface SimRider {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  assignedOrderIds: Set<string>;
}

interface SimOrder {
  id: string;
  total: number;
  restaurantId: string;
  restaurantToken: string;
  customerToken: string;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  riderId?: string;
  riderToken?: string;
  readyAtMs?: number;
  assignedAtMs?: number;
  pickedUp?: boolean;
  delivered?: boolean;
  progress: number;
}

async function apiJson<T>(
  baseUrl: string,
  path: string,
  init: RequestInit & { token?: string; idempotencyKey?: string; rawBody?: string } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    ...((init.headers as Record<string, string>) || {}),
  };
  const body = init.rawBody ?? init.body;
  if (body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;

  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers,
    body,
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`${init.method || 'GET'} ${path} failed (${res.status}): ${txt}`);
  }
  return (await res.json()) as T;
}

function signWebhook(secret: string, rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

async function main() {
  const cfg = parseArgs();
  console.log(
    `Tomato Live Simulator: ${cfg.riders} riders, ${cfg.restaurants} restaurants, ${cfg.orders} orders -> ${cfg.baseUrl}`
  );
  const startedAt = Date.now();

  // 1. Seed actors via exact eval hook
  const actors = await apiJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>(cfg.baseUrl, '/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: Math.min(cfg.orders, 100),
      near: cfg.center,
      rider_capacity: cfg.capacity,
    }),
  });

  const riders: SimRider[] = actors.riders.map((r, i) => {
    const angle = (i * 2 * Math.PI) / actors.riders.length;
    const distM = 200 + (i % 10) * 180;
    const pos = offsetLatLng(cfg.center, Math.sin(angle) * distM, Math.cos(angle) * distM);
    return { ...r, lat: pos.lat, lng: pos.lng, assignedOrderIds: new Set() };
  });

  // 2. Push initial GPS pings for all riders so they go online immediately
  await Promise.all(
    riders.map((r) =>
      apiJson(cfg.baseUrl, `/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 24, heading: 90 }),
      })
    )
  );
  console.log(`All ${riders.length} riders are online and pinging.`);

  // 3. Create orders, sign payment webhooks, and mark them READY in waves
  const orders = new Map<string, SimOrder>();
  const dispatchLatenciesMs: number[] = [];
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let sseEventsReceived = 0;

  const waveSize = 20;
  for (let i = 0; i < cfg.orders; i += waveSize) {
    const batch = Array.from({ length: Math.min(waveSize, cfg.orders - i) }, (_, k) => i + k);
    await Promise.all(
      batch.map(async (idx) => {
        const rest = actors.restaurants[idx % actors.restaurants.length];
        const cust = actors.customers[idx % actors.customers.length];
        const pickup = offsetLatLng(cfg.center, (idx % 5) * 80, (idx % 7) * 80);
        const dropoff = offsetLatLng(pickup, 600 + (idx % 12) * 150, 500 + (idx % 10) * 160);

        const created = await apiJson<{ id: string; total: number }>(cfg.baseUrl, '/api/orders', {
          method: 'POST',
          token: cust.token,
          idempotencyKey: `sim-${randomUUID()}`,
          body: JSON.stringify({
            restaurant_id: rest.id,
            items: [{ name: 'Masala Dosa Combo', quantity: 1, unit_price: 249 }],
            pickup_location: pickup,
            dropoff_location: dropoff,
          }),
        });

        // Pay via signed webhook
        const payload = JSON.stringify({
          id: `evt_sim_${randomUUID()}`,
          type: 'payment.succeeded',
          data: { order_id: created.id, amount: created.total },
        });
        await apiJson(cfg.baseUrl, '/api/payments/webhook', {
          method: 'POST',
          rawBody: payload,
          headers: { 'X-Signature': signWebhook(cfg.webhookSecret, payload) },
        });

        // Mark READY to trigger async dispatch queue
        const readyAtMs = Date.now();
        await apiJson(cfg.baseUrl, `/api/orders/${created.id}/status`, {
          method: 'POST',
          token: rest.token,
          body: JSON.stringify({ status: 'READY' }),
        });

        orders.set(created.id, {
          id: created.id,
          total: created.total,
          restaurantId: rest.id,
          restaurantToken: rest.token,
          customerToken: cust.token,
          pickup,
          dropoff,
          readyAtMs,
          progress: 0,
        });
      })
    );
  }
  console.log(`Created, paid, and marked READY ${orders.size} orders.`);

  // 4. Open 3 sample SSE tracking listeners to verify live tracking stream
  const sampleOrderIds = Array.from(orders.keys()).slice(0, 3);
  const sseAbort = new AbortController();
  for (const oid of sampleOrderIds) {
    const o = orders.get(oid)!;
    void (async () => {
      try {
        const res = await fetch(`${cfg.baseUrl}/api/orders/${oid}/track`, {
          headers: { Authorization: `Bearer ${o.customerToken}` },
          signal: sseAbort.signal,
        });
        const reader = res.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        while (!sseAbort.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          const matches = chunk.match(/^event:/gm);
          if (matches) sseEventsReceived += matches.length;
        }
      } catch {
        // Expected on abort
      }
    })();
  }

  // 5. Simulation loop: poll offers, accept, move riders toward pickup/dropoff, deliver
  const maxDurationMs = 180_000;
  let tick = 0;
  while (Date.now() - startedAt < maxDurationMs) {
    tick++;
    const remaining = Array.from(orders.values()).filter((o) => !o.delivered);
    if (remaining.length === 0) break;

    await Promise.all(
      riders.map(async (r) => {
        // Poll and accept offers if rider has capacity
        if (r.assignedOrderIds.size < r.capacity) {
          const offersRes = await apiJson<{
            offers: Array<{ offer_id: string; order_id: string }>;
          }>(cfg.baseUrl, `/api/riders/${r.id}/offers`, { token: r.token });
          for (const offer of offersRes.offers) {
            try {
              await apiJson(cfg.baseUrl, `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
                method: 'POST',
                token: r.token,
              });
              const ord = orders.get(offer.order_id);
              if (ord) {
                if (ord.riderId && ord.riderId !== r.id) doubleAssignments++;
                ord.riderId = r.id;
                ord.riderToken = r.token;
                ord.assignedAtMs = Date.now();
                if (ord.readyAtMs) dispatchLatenciesMs.push(ord.assignedAtMs - ord.readyAtMs);
              }
              r.assignedOrderIds.add(offer.order_id);
              if (r.assignedOrderIds.size > r.capacity) capacityViolations++;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (!msg.includes('(409)')) {
                console.warn(`Unexpected accept error for rider ${r.id}:`, msg);
              }
            }
          }
        }

        // Advance active orders & send moving GPS ping
        const activeIds = Array.from(r.assignedOrderIds);
        if (activeIds.length > 0) {
          const lead = orders.get(activeIds[0])!;
          lead.progress = Math.min(1, lead.progress + 0.5);
          const target = lead.pickedUp ? lead.dropoff : lead.pickup;
          const nextPos = interpolateLatLng({ lat: r.lat, lng: r.lng }, target, lead.progress);
          r.lat = nextPos.lat;
          r.lng = nextPos.lng;

          await apiJson(cfg.baseUrl, `/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 28 }),
          });

          for (const oid of activeIds) {
            const ord = orders.get(oid)!;
            if (!ord.pickedUp) {
              await apiJson(cfg.baseUrl, `/api/orders/${oid}/status`, {
                method: 'POST',
                token: r.token,
                body: JSON.stringify({ status: 'PICKED_UP' }),
              });
              ord.pickedUp = true;
              ord.progress = 0;
            } else if (ord.progress >= 1 || tick > 8) {
              await apiJson(cfg.baseUrl, `/api/orders/${oid}/status`, {
                method: 'POST',
                token: r.token,
                body: JSON.stringify({ status: 'DELIVERED' }),
              });
              ord.delivered = true;
              r.assignedOrderIds.delete(oid);
            }
          }
        } else {
          // Idle heartbeat ping keeps rider online
          await apiJson(cfg.baseUrl, `/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 0 }),
          });
        }
      })
    );

    const deliveredCount = Array.from(orders.values()).filter((o) => o.delivered).length;
    console.log(
      `Tick ${tick}: delivered ${deliveredCount}/${orders.size} | sse_events=${sseEventsReceived}`
    );
    if (deliveredCount === orders.size) break;
    await new Promise((res) => setTimeout(res, Math.min(cfg.pingIntervalMs, 1000)));
  }

  sseAbort.abort();
  const health = await apiJson<Record<string, unknown>>(cfg.baseUrl, '/health');
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const delivered = Array.from(orders.values()).filter((o) => o.delivered).length;

  console.log('\n=== Tomato Live Simulation Report ===');
  console.log(`Elapsed:             ${elapsedSec}s`);
  console.log(`Orders delivered:    ${delivered}/${orders.size}`);
  console.log(
    `Dispatch latency:    p50=${percentile(dispatchLatenciesMs, 50)}ms  p95=${percentile(dispatchLatenciesMs, 95)}ms`
  );
  console.log(
    `Double assignments:  ${doubleAssignments} (server invariant: ${health.double_assigned_orders})`
  );
  console.log(
    `Capacity violations: ${capacityViolations} (server invariant: ${health.capacity_violations})`
  );
  console.log(`SSE events received: ${sseEventsReceived}`);

  if (
    doubleAssignments > 0 ||
    capacityViolations > 0 ||
    Number(health.double_assigned_orders) > 0
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
