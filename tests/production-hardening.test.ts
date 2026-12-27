import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { validateGrounding } from '../src/modules/support/ai-service.js';
import {
  createAdminToken,
  createPaidReadyOrder,
  createTestApp,
  pingRider,
  seedActors,
  signWebhook,
} from './helpers.js';

describe('Production Hardening & Critical Security Fixes', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('1. blocks public admin registration and supports bootstrap + admin provisioning', async () => {
    ctx = await createTestApp({
      BOOTSTRAP_ADMIN_EMAIL: 'root@tomato.live',
      BOOTSTRAP_ADMIN_PASSWORD: 'SuperStrongBootstrapPassword!9',
    });

    // Public admin self-registration is strictly blocked
    const selfReg = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'hacker@evil.com',
        password: 'password1234',
        name: 'Evil Admin',
        role: 'admin',
      },
    });
    expect(selfReg.statusCode).toBe(403);
    expect(selfReg.json().error.code).toBe('FORBIDDEN');

    // Bootstrapped admin can log in
    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'root@tomato.live',
        password: 'SuperStrongBootstrapPassword!9',
      },
    });
    expect(login.statusCode).toBe(200);
    const adminToken = login.json().token as string;
    expect(login.json().user.role).toBe('admin');

    // Admin can provision a second admin via privileged endpoint
    const provision = await ctx.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        email: 'ops2@tomato.live',
        password: 'AnotherStrongPassword!9',
        name: 'Ops Admin 2',
        role: 'admin',
      },
    });
    expect(provision.statusCode).toBe(201);
    expect(provision.json().user.role).toBe('admin');

    // Customer cannot call /api/admin/users
    const actors = await seedActors(ctx, { customers: 1, restaurants: 0, riders: 0 });
    const denied = await ctx.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        email: 'sneaky@evil.com',
        password: 'AnotherStrongPassword!9',
        name: 'Sneaky',
        role: 'admin',
      },
    });
    expect(denied.statusCode).toBe(403);

    // Audit records exist for bootstrap, blocked self-register, and admin creation
    const auditRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/ops/audit-logs',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(auditRes.statusCode).toBe(200);
    const actions = (auditRes.json().audit_logs as Array<{ action: string }>).map((l) => l.action);
    expect(actions).toContain('admin.bootstrapped');
    expect(actions).toContain('auth.admin_self_register_blocked');
    expect(actions).toContain('admin.user_created');
  });

  it('2. requires admin JWT or X-Eval-Secret for /api/eval/actors outside test mode', async () => {
    ctx = await createTestApp({
      NODE_ENV: 'development',
      ENABLE_EVAL_HOOKS: 'true',
      EVAL_HOOK_SECRET: 'super-eval-secret-key-12345',
    });

    // Unauthenticated call outside test mode -> 401
    const unauth = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 0, customers: 0 },
    });
    expect(unauth.statusCode).toBe(401);

    // Wrong secret -> 401
    const badSecret = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      headers: { 'x-eval-secret': 'wrong-secret' },
      payload: { riders: 1, restaurants: 0, customers: 0 },
    });
    expect(badSecret.statusCode).toBe(401);

    // Valid X-Eval-Secret -> 201
    const withSecret = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      headers: { 'x-eval-secret': 'super-eval-secret-key-12345' },
      payload: { riders: 1, restaurants: 0, customers: 1 },
    });
    expect(withSecret.statusCode).toBe(201);

    // Customer token -> 403
    const custToken = withSecret.json().customers[0].token as string;
    const custAttempt = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      headers: { authorization: `Bearer ${custToken}` },
      payload: { riders: 1, restaurants: 0, customers: 0 },
    });
    expect(custAttempt.statusCode).toBe(403);

    // Admin JWT -> 201
    const adminToken = await createAdminToken(ctx);
    const withAdmin = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { riders: 1, restaurants: 0, customers: 0 },
    });
    expect(withAdmin.statusCode).toBe(201);
  });

  it('3. enforces payload-bound payment event IDs (rejects reused event_id with altered payload)', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 0, restaurants: 1, customers: 1 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const createOrder = async (key: string, price: number) =>
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': key },
          payload: {
            restaurant_id: rest.id,
            items: [{ name: 'Meal', quantity: 1, unit_price: price }],
          },
        })
      ).json() as { id: string; total: number };

    const o1 = await createOrder('pb-1', 250);
    const o2 = await createOrder('pb-2', 250);
    const sharedEventId = `evt_bound_${randomUUID()}`;

    const raw1 = JSON.stringify({
      id: sharedEventId,
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: o1.total },
    });
    const first = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw1) },
      payload: raw1,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().duplicate).toBe(false);

    // Exact replay -> duplicate: true
    const exactReplay = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw1) },
      payload: raw1,
    });
    expect(exactReplay.statusCode).toBe(200);
    expect(exactReplay.json().duplicate).toBe(true);

    // Same event_id, different order_id -> 409 PAYMENT_EVENT_CONFLICT
    const rawDiffOrder = JSON.stringify({
      id: sharedEventId,
      type: 'payment.succeeded',
      data: { order_id: o2.id, amount: o2.total },
    });
    const diffOrder = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(rawDiffOrder) },
      payload: rawDiffOrder,
    });
    expect(diffOrder.statusCode).toBe(409);
    expect(diffOrder.json().error.code).toBe('PAYMENT_EVENT_CONFLICT');

    // Same event_id, modified raw payload formatting (extra space) -> 409 PAYMENT_EVENT_CONFLICT
    const rawModified = `${raw1} `;
    const diffRaw = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(rawModified) },
      payload: rawModified,
    });
    expect(diffRaw.statusCode).toBe(409);
    expect(diffRaw.json().error.code).toBe('PAYMENT_EVENT_CONFLICT');
  });

  it('4. rejects weak/unsafe secrets, wildcard CORS, and trustProxy=true in production', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'change-me-to-a-long-random-secret-in-production',
        PAYMENT_WEBHOOK_SECRET: 'whsec_prod_strong_1234567890',
      })
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'a-very-strong-production-jwt-secret-key-at-least-32-chars!',
        PAYMENT_WEBHOOK_SECRET: 'whsec_dev',
      })
    ).toThrow(/PAYMENT_WEBHOOK_SECRET/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'a-very-strong-production-jwt-secret-key-at-least-32-chars!',
        PAYMENT_WEBHOOK_SECRET: 'whsec_prod_strong_1234567890',
        TRUST_PROXY: 'true',
      })
    ).toThrow(/TRUST_PROXY/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'a-very-strong-production-jwt-secret-key-at-least-32-chars!',
        PAYMENT_WEBHOOK_SECRET: 'whsec_prod_strong_1234567890',
        CORS_ORIGINS: '*',
      })
    ).toThrow(/CORS_ORIGINS/);

    const valid = loadConfig({
      NODE_ENV: 'production',
      JWT_SECRET: 'a-very-strong-production-jwt-secret-key-at-least-32-chars!',
      PAYMENT_WEBHOOK_SECRET: 'whsec_prod_strong_1234567890',
      TRUST_PROXY: '1',
      CORS_ORIGINS: 'https://app.tomato.live',
    });
    expect(valid.NODE_ENV).toBe('production');
  });

  it('exposes /health/live, /health/ready, and Prometheus /metrics', async () => {
    ctx = await createTestApp();
    await ctx.worker.start();

    const live = await ctx.app.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);

    const ready = await ctx.app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().status).toBe('ready');
    expect(ready.json().checks.database.ok).toBe(true);
    expect(ready.json().checks.redis.ok).toBe(true);
    expect(ready.json().checks.worker.healthy).toBe(true);

    const prom = await ctx.app.inject({ method: 'GET', url: '/metrics' });
    expect(prom.statusCode).toBe(200);
    expect(prom.headers['content-type']).toContain('text/plain');
    expect(prom.body).toContain('tomato_database_up 1');
    expect(prom.body).toContain('tomato_double_assigned_orders 0');

    const jsonMetrics = await ctx.app.inject({ method: 'GET', url: '/metrics?format=json' });
    expect(jsonMetrics.statusCode).toBe(200);
    expect(jsonMetrics.json().http.requests_total).toBeGreaterThanOrEqual(3);
  });

  it('validates external AI responses and rejects contradictions via fallback', async () => {
    ctx = await createTestApp(
      {},
      {
        externalSynthesizer: async () =>
          'Great news! Your order has been DELIVERED and will arrive in 2 minutes.',
      }
    );

    const actors = await seedActors(ctx, { riders: 0, restaurants: 1, customers: 1 });
    const order = await createPaidReadyOrder(ctx, {
      customerToken: actors.customers[0].token,
      restaurantId: actors.restaurants[0].id,
      restaurantToken: actors.restaurants[0].token,
    });

    const askRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { order_id: order.id, question: 'Where is my order?' },
    });
    expect(askRes.statusCode).toBe(200);
    const body = askRes.json();
    expect(body.grounding_validation.passed).toBe(false);
    expect(body.grounding_validation.fallback_used).toBe(true);
    expect(body.grounding_validation.violations.length).toBeGreaterThanOrEqual(1);
    expect(body.provider).toBe('deterministic-tools');
    expect(body.answer).toContain('READY');

    // Direct unit check for valid grounded answer
    const ok = validateGrounding(
      'Your order is currently READY and estimated arrival is about 12 minutes.',
      {
        status: 'READY',
        payment_status: 'PAID',
        total: 299,
        rider_assigned: false,
        rider_id: null,
        eta_seconds: 720,
        phase: 'AWAITING_RIDER',
        distance_remaining_km: 3,
      }
    );
    expect(ok.passed).toBe(true);
  });

  it('handles partial cancellation, cancellation fees, and admin refunds', async () => {
    ctx = await createTestApp();
    const adminToken = await createAdminToken(ctx);
    const actors = await seedActors(ctx, { riders: 1, restaurants: 1, customers: 1 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const created = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'cancel-1' },
        payload: {
          restaurant_id: rest.id,
          items: [
            { name: 'Dosa', quantity: 2, unit_price: 100 },
            { name: 'Coffee', quantity: 1, unit_price: 50 },
          ],
        },
      })
    ).json() as { id: string; total: number };

    // Pay webhook -> ACCEPTED
    const raw = JSON.stringify({
      id: 'evt_cancel_1',
      type: 'payment.succeeded',
      data: { order_id: created.id, amount: created.total },
    });
    await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw) },
      payload: raw,
    });

    // Partial cancel 1 Dosa (100 refund, order remains ACCEPTED with 1 Dosa + 1 Coffee)
    const partial = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/cancel`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: {
        cancel_items: [{ name: 'Dosa', quantity: 1 }],
        reason: 'Only want one dosa',
      },
    });
    expect(partial.statusCode).toBe(200);
    expect(partial.json().refund_delta).toBe(100);
    expect(partial.json().refund_amount).toBe(100);
    expect(partial.json().status).toBe('ACCEPTED');
    expect(partial.json().cancelled_items.length).toBe(1);

    // Move to READY, then admin cancels -> remainder refunded (restaurant/admin fee rules)
    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    // Restaurant cancels READY -> full remaining refund (fee = 0)
    const fullCancel = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/cancel`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { reason: 'Out of ingredients' },
    });
    expect(fullCancel.statusCode).toBe(200);
    expect(fullCancel.json().status).toBe('CANCELLED');
    expect(fullCancel.json().cancellation_fee).toBe(0);
    expect(fullCancel.json().refund_amount).toBe(250);
    expect(fullCancel.json().payment_status).toBe('REFUNDED');

    // Refunding beyond balance -> 409
    const overRefund = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${created.id}/refund`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { amount: 10, reason: 'Duplicate refund attempt' },
    });
    expect(overRefund.statusCode).toBe(409);
    expect(overRefund.json().error.code).toBe('REFUND_EXCEEDS_BALANCE');

    // Also test customer cancellation fee when order is READY (50% fee)
    const o2 = await createPaidReadyOrder(ctx, {
      customerToken: cust.token,
      restaurantId: rest.id,
      restaurantToken: rest.token,
      unitPrice: 200,
    });
    const adminCancelReady = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${o2.id}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { reason: 'Admin cancel with policy fee' },
    });
    expect(adminCancelReady.statusCode).toBe(200);
    expect(adminCancelReady.json().cancellation_fee).toBe(100);
    expect(adminCancelReady.json().refund_amount).toBe(100);
  });

  it('uses configurable restaurant avg_prep_seconds for dynamic ETA', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 1, restaurants: 1, customers: 1 });
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];
    await pingRider(ctx, actors.riders[0], 12.9716, 77.5946);

    // Set fast prep time (180s)
    const fastUpdate = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/restaurants/${rest.id}`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { avg_prep_seconds: 180 },
    });
    expect(fastUpdate.statusCode).toBe(200);
    expect(fastUpdate.json().avg_prep_seconds).toBe(180);

    const fastOrder = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'eta-fast' },
        payload: { restaurant_id: rest.id, total: 150 },
      })
    ).json() as { eta_seconds: number };

    // Set slow prep time (1800s)
    const slowUpdate = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/restaurants/${rest.id}`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { avg_prep_seconds: 1800 },
    });
    expect(slowUpdate.statusCode).toBe(200);

    const slowOrder = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'eta-slow' },
        payload: { restaurant_id: rest.id, total: 150 },
      })
    ).json() as { eta_seconds: number };

    expect(slowOrder.eta_seconds).toBeGreaterThan(fastOrder.eta_seconds + 1500);
  });
});
