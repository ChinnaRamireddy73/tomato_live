import { createHmac, randomUUID } from 'node:crypto';
import { createTomatoApp, type TomatoAppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { hashPassword } from '../src/lib/auth.js';

export const TEST_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

export async function createTestApp(
  overrides: Partial<Record<string, string | undefined>> = {},
  options: { externalSynthesizer?: (q: string, t: unknown[]) => Promise<string | null> } = {}
): Promise<TomatoAppContext> {
  const config = loadConfig({
    NODE_ENV: 'test',
    USE_IN_MEMORY: 'true',
    ENABLE_EVAL_HOOKS: 'true',
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    JWT_SECRET: 'test-jwt-secret-tomato-live-123456',
    DISPATCH_POLL_INTERVAL_MS: '100',
    DISPATCH_OFFER_TTL_SECONDS: '30',
    OFFLINE_SWEEP_INTERVAL_MS: '60000',
    RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  });
  return createTomatoApp(config, {
    startWorker: false,
    externalSynthesizer: options.externalSynthesizer as never,
  });
}

export function signWebhook(
  rawBody: string,
  options: { secret?: string; timestamp?: number } = {}
): string {
  const secret = options.secret ?? TEST_WEBHOOK_SECRET;
  const t = options.timestamp ?? Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export async function seedActors(
  ctx: TomatoAppContext,
  params: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    near?: { lat: number; lng: number };
    rider_capacity?: number;
  }
) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: {
      riders: params.riders ?? 2,
      restaurants: params.restaurants ?? 1,
      customers: params.customers ?? 1,
      near: params.near ?? { lat: 12.9716, lng: 77.5946 },
      rider_capacity: params.rider_capacity ?? 2,
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`seedActors failed: ${res.statusCode} ${res.body}`);
  }
  return res.json() as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
}

export async function createPaidReadyOrder(
  ctx: TomatoAppContext,
  params: {
    customerToken: string;
    restaurantId: string;
    restaurantToken: string;
    pickup?: { lat: number; lng: number };
    dropoff?: { lat: number; lng: number };
    idempotencyKey?: string;
    unitPrice?: number;
  }
) {
  const createRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: {
      authorization: `Bearer ${params.customerToken}`,
      'idempotency-key': params.idempotencyKey ?? `key-${randomUUID()}`,
    },
    payload: {
      restaurant_id: params.restaurantId,
      items: [{ name: 'Biryani', quantity: 1, unit_price: params.unitPrice ?? 299 }],
      ...(params.pickup ? { pickup_location: params.pickup } : {}),
      ...(params.dropoff ? { dropoff_location: params.dropoff } : {}),
    },
  });
  if (createRes.statusCode !== 201 && createRes.statusCode !== 200) {
    throw new Error(`create order failed: ${createRes.statusCode} ${createRes.body}`);
  }
  const order = createRes.json() as { id: string; total: number; status: string };

  const rawBody = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  const payRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: {
      'content-type': 'application/json',
      'x-signature': signWebhook(rawBody),
    },
    payload: rawBody,
  });
  if (payRes.statusCode !== 200) {
    throw new Error(`payment webhook failed: ${payRes.statusCode} ${payRes.body}`);
  }

  const readyRes = await ctx.app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/status`,
    headers: { authorization: `Bearer ${params.restaurantToken}` },
    payload: { status: 'READY' },
  });
  if (readyRes.statusCode !== 200) {
    throw new Error(`mark ready failed: ${readyRes.statusCode} ${readyRes.body}`);
  }

  return readyRes.json() as { id: string; total: number; status: string };
}

export async function pingRider(
  ctx: TomatoAppContext,
  rider: { id: string; token: string },
  lat: number,
  lng: number,
  speed_kmh = 25
) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: `/api/riders/${rider.id}/location`,
    headers: { authorization: `Bearer ${rider.token}` },
    payload: { lat, lng, speed_kmh },
  });
  if (res.statusCode !== 200) {
    throw new Error(`pingRider failed: ${res.statusCode} ${res.body}`);
  }
}

export async function createAdminToken(ctx: TomatoAppContext): Promise<string> {
  // Admin accounts are provisioned through bootstrap or privileged store access — never public registration
  const admin = await ctx.store.createUser({
    email: `admin-${randomUUID()}@tomato.test`,
    password_hash: hashPassword('password123'),
    name: 'Ops Admin',
    role: 'admin',
  });
  return ctx.jwt.sign({
    sub: admin.id,
    role: 'admin',
    name: admin.name,
  });
}
