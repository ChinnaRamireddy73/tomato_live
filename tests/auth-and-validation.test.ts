import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { createTestApp, seedActors } from './helpers.js';

describe('Auth, RBAC, Validation, Error Format & OpenAPI', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('registers users across roles, logs in, and returns /api/auth/me', async () => {
    ctx = await createTestApp();

    const regRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'alice@example.com',
        password: 'securePassword1!',
        name: 'Alice',
        role: 'customer',
      },
    });
    expect(regRes.statusCode).toBe(201);
    const { token, user } = regRes.json();
    expect(token).toBeTruthy();
    expect(user.role).toBe('customer');

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'securePassword1!' },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.json().token).toBeTruthy();

    const meRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.id).toBe(user.id);
  });

  it('enforces consistent error envelope and rejects invalid roles/inputs', async () => {
    ctx = await createTestApp();
    const actors = await seedActors(ctx, { riders: 1, restaurants: 1, customers: 1 });

    // Missing JWT
    const unauth = await ctx.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe('UNAUTHORIZED');
    expect(unauth.json().error.message).toBeTruthy();

    // Rider cannot create an order
    const forbidden = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.riders[0].token}`,
        'idempotency-key': 'k1',
      },
      payload: { restaurant_id: actors.restaurants[0].id, total: 100 },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('FORBIDDEN');

    // Invalid coordinates
    const badLoc = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${actors.riders[0].id}/location`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` },
      payload: { lat: 999, lng: 77.5 },
    });
    expect(badLoc.statusCode).toBe(400);
    expect(badLoc.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('serves OpenAPI docs at /docs and /docs/json', async () => {
    ctx = await createTestApp();
    const docsRes = await ctx.app.inject({ method: 'GET', url: '/docs/' });
    expect(docsRes.statusCode).toBe(200);

    const specRes = await ctx.app.inject({ method: 'GET', url: '/docs/json' });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths['/api/orders']).toBeTruthy();
    expect(spec.paths['/api/eval/actors']).toBeTruthy();
    expect(spec.paths['/api/payments/webhook']).toBeTruthy();
  });

  it('gates /api/eval/actors behind ENABLE_EVAL_HOOKS env flag', async () => {
    ctx = await createTestApp({ ENABLE_EVAL_HOOKS: 'false' });
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1 },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });
});
