import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import { extractBearerToken, hashPassword, JwtService } from '../../lib/auth.js';
import { Errors } from '../../lib/errors.js';
import { offsetLatLng } from '../../lib/geo.js';
import { evalActorsSchema, parseOrThrow } from '../../lib/schemas.js';

export interface EvalModuleDeps {
  config: AppConfig;
  store: DataStore;
  jwt: JwtService;
}

function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function authorizeEvalRequest(
  req: FastifyRequest,
  config: AppConfig,
  jwt: JwtService
): Promise<{ actor_id: string; actor_role: 'admin' | 'system' }> {
  // Inside explicit test mode, allow unauthenticated eval seeding when ENABLE_EVAL_HOOKS=true
  if (config.NODE_ENV === 'test') {
    return { actor_id: 'eval-test', actor_role: 'system' };
  }

  // Outside test mode, require either matching X-Eval-Secret header OR an authenticated admin JWT
  const evalSecretHeader = req.headers['x-eval-secret'];
  const providedSecret = Array.isArray(evalSecretHeader) ? evalSecretHeader[0] : evalSecretHeader;
  if (
    providedSecret &&
    config.EVAL_HOOK_SECRET &&
    secretsMatch(providedSecret, config.EVAL_HOOK_SECRET)
  ) {
    return { actor_id: 'eval-secret', actor_role: 'system' };
  }

  const token = extractBearerToken(req, false);
  if (token) {
    const principal = await jwt.verify(token);
    if (principal.role === 'admin') {
      return { actor_id: principal.sub, actor_role: 'admin' };
    }
    throw Errors.forbidden('Admin role or valid X-Eval-Secret is required for /api/eval/actors');
  }

  throw Errors.unauthorized(
    'Authentication required for /api/eval/actors outside test mode (provide admin Bearer token or X-Eval-Secret)'
  );
}

export async function registerEvalRoutes(
  app: FastifyInstance,
  deps: EvalModuleDeps
): Promise<void> {
  const { config, store, jwt } = deps;

  app.post('/api/eval/actors', async (req, reply) => {
    if (!config.ENABLE_EVAL_HOOKS) {
      throw Errors.forbidden('Eval hooks are disabled on this server (set ENABLE_EVAL_HOOKS=true)');
    }

    const authActor = await authorizeEvalRequest(req, config, jwt);
    const body = parseOrThrow(evalActorsSchema, req.body ?? {});
    const batchTag = randomBytes(4).toString('hex');
    const sharedPasswordHash = hashPassword(`eval-${batchTag}-pw`);

    const riders: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurants: Array<{ id: string; token: string }> = [];
    const customers: Array<{ id: string; token: string }> = [];

    for (let i = 0; i < body.riders; i++) {
      const user = await store.createUser({
        email: `eval-rider-${batchTag}-${i}@tomato.test`,
        password_hash: sharedPasswordHash,
        name: `Rider ${i + 1}`,
        role: 'rider',
      });
      const rider = await store.createRider({
        user_id: user.id,
        name: `Rider ${i + 1}`,
        capacity: body.rider_capacity,
      });
      const token = await jwt.sign({
        sub: user.id,
        role: 'rider',
        name: user.name,
        rider_id: rider.id,
      });
      riders.push({ id: rider.id, token, capacity: rider.capacity });
    }

    for (let i = 0; i < body.restaurants; i++) {
      const user = await store.createUser({
        email: `eval-rest-${batchTag}-${i}@tomato.test`,
        password_hash: sharedPasswordHash,
        name: `Restaurant ${i + 1}`,
        role: 'restaurant',
      });
      const angle = (i * 2 * Math.PI) / Math.max(1, body.restaurants);
      const radiusMeters = i === 0 ? 0 : 180 + (i % 4) * 120;
      const loc = offsetLatLng(
        body.near,
        Math.sin(angle) * radiusMeters,
        Math.cos(angle) * radiusMeters
      );
      const restaurant = await store.createRestaurant({
        owner_id: user.id,
        name: `Restaurant ${i + 1}`,
        lat: loc.lat,
        lng: loc.lng,
        avg_prep_seconds: body.avg_prep_seconds,
      });
      const token = await jwt.sign({
        sub: user.id,
        role: 'restaurant',
        name: user.name,
        restaurant_id: restaurant.id,
      });
      restaurants.push({ id: restaurant.id, token });
    }

    for (let i = 0; i < body.customers; i++) {
      const user = await store.createUser({
        email: `eval-cust-${batchTag}-${i}@tomato.test`,
        password_hash: sharedPasswordHash,
        name: `Customer ${i + 1}`,
        role: 'customer',
      });
      const token = await jwt.sign({
        sub: user.id,
        role: 'customer',
        name: user.name,
      });
      customers.push({ id: user.id, token });
    }

    if (config.NODE_ENV !== 'test') {
      await store.recordAuditLog({
        action: 'eval.actors_seeded',
        actor_id: authActor.actor_id,
        actor_role: authActor.actor_role,
        target_type: 'eval_batch',
        target_id: batchTag,
        metadata: {
          riders: body.riders,
          restaurants: body.restaurants,
          customers: body.customers,
        },
        request_id: req.id,
        ip: req.ip,
      });
    }

    return reply.code(201).send({ riders, restaurants, customers });
  });
}
