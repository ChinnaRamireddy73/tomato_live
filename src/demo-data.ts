import { createHash } from 'node:crypto';
import type { AppConfig } from './config.js';
import type { DataStore } from './db/interface.js';
import { hashPassword } from './lib/auth.js';

const demoPassword = 'tomato-local-demo-only';
const demoRestaurants = [
  { name: 'Bengaluru Bowl Co.', lat: 12.9716, lng: 77.5946, prep: 720 },
  { name: 'Pepper & Lime', lat: 12.9751, lng: 77.6012, prep: 600 },
  { name: 'Saffron Street Kitchen', lat: 12.9658, lng: 77.5886, prep: 840 },
  { name: 'Wok This Way', lat: 12.9812, lng: 77.5911, prep: 660 },
  { name: 'Green Fork Cafe', lat: 12.9688, lng: 77.5824, prep: 540 },
  { name: 'Dosa Corner', lat: 12.9784, lng: 77.612, prep: 600 },
] as const;

const demoOrders = [
  { restaurantIndex: 0, name: 'Paneer rice bowl', quantity: 1, unitPrice: 249 },
  { restaurantIndex: 2, name: 'Masala dosa combo', quantity: 2, unitPrice: 189 },
  { restaurantIndex: 4, name: 'Avocado garden salad', quantity: 1, unitPrice: 279 },
] as const;

export async function seedDemoData(config: AppConfig, store: DataStore): Promise<void> {
  if (config.NODE_ENV !== 'development') {
    throw new Error('Demo data can only be seeded when NODE_ENV=development');
  }

  const restaurants = [];
  for (const [index, demoRestaurant] of demoRestaurants.entries()) {
    const email = `partner-${index + 1}@demo.tomato.local`;
    let owner = await store.getUserByEmail(email);
    if (!owner) {
      owner = await store.createUser({
        email,
        password_hash: hashPassword(demoPassword),
        name: demoRestaurant.name,
        role: 'restaurant',
      });
    }

    let restaurant = await store.getRestaurantByOwnerId(owner.id);
    if (!restaurant) {
      restaurant = await store.createRestaurant({
        owner_id: owner.id,
        name: demoRestaurant.name,
        lat: demoRestaurant.lat,
        lng: demoRestaurant.lng,
        avg_prep_seconds: demoRestaurant.prep,
      });
    }
    restaurants.push(restaurant);
  }

  const customerEmail = 'customer@demo.tomato.local';
  let customer = await store.getUserByEmail(customerEmail);
  if (!customer) {
    customer = await store.createUser({
      email: customerEmail,
      password_hash: hashPassword(demoPassword),
      name: 'Tomato Demo Customer',
      role: 'customer',
    });
  }

  const existingOrders = await store.listOrders({ limit: 1000 });
  for (const [index, demoOrder] of demoOrders.entries()) {
    const idempotencyKey = `tomato-demo-order-${index + 1}`;
    if (
      existingOrders.some(
        (order) => order.customer_id === customer.id && order.idempotency_key === idempotencyKey
      )
    ) {
      continue;
    }

    const restaurant = restaurants[demoOrder.restaurantIndex];
    const item = {
      name: demoOrder.name,
      quantity: demoOrder.quantity,
      unit_price: demoOrder.unitPrice,
    };
    const subtotal = item.quantity * item.unit_price;
    const pickup = { lat: restaurant.lat, lng: restaurant.lng };
    const dropoff = { lat: 12.9716 + index * 0.003, lng: 77.5946 + index * 0.002 };
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({ restaurant_id: restaurant.id, items: [item], subtotal, pickup, dropoff })
      )
      .digest('hex');

    await store.createOrderIdempotent({
      customer_id: customer.id,
      restaurant_id: restaurant.id,
      items: [item],
      subtotal,
      surge_multiplier: 1,
      total: subtotal,
      pickup_lat: pickup.lat,
      pickup_lng: pickup.lng,
      dropoff_lat: dropoff.lat,
      dropoff_lng: dropoff.lng,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      eta_seconds: null,
    });
  }
}
