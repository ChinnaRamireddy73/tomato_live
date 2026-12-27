import { afterEach, describe, expect, it } from 'vitest';
import type { TomatoAppContext } from '../src/app.js';
import { seedDemoData } from '../src/demo-data.js';
import { createTestApp, seedActors } from './helpers.js';

describe('Customer storefront', () => {
  let ctx: TomatoAppContext;

  afterEach(async () => {
    await ctx?.close();
  });

  it('serves the storefront and lists only public restaurant fields', async () => {
    ctx = await createTestApp();
    const home = await ctx.app.inject({ method: 'GET', url: '/' });

    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toContain('text/html');
    expect(home.body).toContain('Tomato Live — Local food, delivered');
    expect(home.body).toContain('order-form');

    const actors = await seedActors(ctx, { riders: 0, restaurants: 1, customers: 0 });
    const restaurants = await ctx.app.inject({ method: 'GET', url: '/api/restaurants' });

    expect(restaurants.statusCode).toBe(200);
    expect(restaurants.json().restaurants).toHaveLength(1);
    expect(restaurants.json().restaurants[0]).toMatchObject({
      id: actors.restaurants[0].id,
      name: 'Restaurant 1',
    });
    expect(restaurants.json().restaurants[0]).not.toHaveProperty('owner_id');
  });

  it('seeds local demo restaurants and sample orders idempotently', async () => {
    ctx = await createTestApp({ NODE_ENV: 'development' });
    await seedDemoData(ctx.config, ctx.store);
    await seedDemoData(ctx.config, ctx.store);

    const restaurants = await ctx.store.listRestaurants();
    const orders = await ctx.store.listOrders({ limit: 1000 });
    expect(restaurants).toHaveLength(6);
    expect(orders).toHaveLength(3);
    expect(orders.every((order) => order.status === 'PLACED')).toBe(true);

    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'customer@demo.tomato.local',
        password: 'tomato-local-demo-only',
      },
    });
    expect(login.statusCode).toBe(200);
    const history = await ctx.app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { authorization: `Bearer ${login.json().token}` },
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().orders).toHaveLength(3);
    expect(
      history.json().orders.map((order: { items: Array<{ name: string }> }) => order.items[0].name)
    ).toContain('Paneer rice bowl');

    const otherCustomer = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'another-customer@tomato.test',
        password: 'password123',
        name: 'Another Customer',
        role: 'customer',
      },
    });
    const otherHistory = await ctx.app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { authorization: `Bearer ${otherCustomer.json().token}` },
    });
    expect(otherHistory.json().orders).toHaveLength(0);
  });
});
