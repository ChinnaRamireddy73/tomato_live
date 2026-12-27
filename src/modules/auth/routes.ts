import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import { createAuthGuard, hashPassword, JwtService, verifyPassword } from '../../lib/auth.js';
import { Errors } from '../../lib/errors.js';
import {
  adminCreateUserSchema,
  loginSchema,
  parseOrThrow,
  registerSchema,
} from '../../lib/schemas.js';

export interface AuthModuleDeps {
  config: AppConfig;
  store: DataStore;
  jwt: JwtService;
}

export async function bootstrapAdminUser(config: AppConfig, store: DataStore): Promise<void> {
  if (!config.BOOTSTRAP_ADMIN_EMAIL || !config.BOOTSTRAP_ADMIN_PASSWORD) {
    return;
  }
  const existing = await store.getUserByEmail(config.BOOTSTRAP_ADMIN_EMAIL);
  if (existing) return;

  const admin = await store.createUser({
    email: config.BOOTSTRAP_ADMIN_EMAIL,
    password_hash: hashPassword(config.BOOTSTRAP_ADMIN_PASSWORD),
    name: config.BOOTSTRAP_ADMIN_NAME,
    role: 'admin',
  });
  await store.recordAuditLog({
    action: 'admin.bootstrapped',
    actor_id: 'system',
    actor_role: 'system',
    target_type: 'user',
    target_id: admin.id,
    metadata: { email: admin.email },
  });
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  deps: AuthModuleDeps
): Promise<void> {
  const { config, store, jwt } = deps;

  app.post('/api/auth/register', async (req, reply) => {
    const body = parseOrThrow(registerSchema, req.body);

    // Critical security fix: disallow public self-registration of admin accounts
    if (body.role === 'admin') {
      await store.recordAuditLog({
        action: 'auth.admin_self_register_blocked',
        actor_id: null,
        actor_role: null,
        target_type: 'user',
        target_id: body.email.toLowerCase(),
        metadata: { email: body.email.toLowerCase() },
        request_id: req.id,
        ip: req.ip,
      });
      throw Errors.forbidden(
        'Admin accounts cannot be self-registered. Use bootstrap configuration or an existing admin account.'
      );
    }

    const passwordHash = hashPassword(body.password);
    const user = await store.createUser({
      email: body.email,
      password_hash: passwordHash,
      name: body.name,
      role: body.role,
    });

    let restaurant_id: string | undefined;
    let rider_id: string | undefined;

    if (body.role === 'restaurant') {
      const loc = body.location ?? { lat: 12.9716, lng: 77.5946 };
      const restaurant = await store.createRestaurant({
        owner_id: user.id,
        name: body.name,
        lat: loc.lat,
        lng: loc.lng,
        avg_prep_seconds: body.avg_prep_seconds ?? config.DEFAULT_RESTAURANT_PREP_SECONDS,
      });
      restaurant_id = restaurant.id;
    } else if (body.role === 'rider') {
      const rider = await store.createRider({
        user_id: user.id,
        name: body.name,
        capacity: body.rider_capacity ?? 2,
      });
      rider_id = rider.id;
    }

    const token = await jwt.sign({
      sub: user.id,
      role: user.role,
      name: user.name,
      restaurant_id,
      rider_id,
    });

    return reply.code(201).send({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        ...(restaurant_id ? { restaurant_id } : {}),
        ...(rider_id ? { rider_id } : {}),
      },
    });
  });

  // Privileged user provisioning (admin-only; the only API route allowed to create admin accounts)
  app.post(
    '/api/admin/users',
    { preHandler: createAuthGuard(jwt, { roles: ['admin'] }) },
    async (req, reply) => {
      const actor = req.principal!;
      const body = parseOrThrow(adminCreateUserSchema, req.body);

      const user = await store.createUser({
        email: body.email,
        password_hash: hashPassword(body.password),
        name: body.name,
        role: body.role,
      });

      let restaurant_id: string | undefined;
      let rider_id: string | undefined;

      if (body.role === 'restaurant') {
        const loc = body.location ?? { lat: 12.9716, lng: 77.5946 };
        const restaurant = await store.createRestaurant({
          owner_id: user.id,
          name: body.name,
          lat: loc.lat,
          lng: loc.lng,
          avg_prep_seconds: body.avg_prep_seconds ?? config.DEFAULT_RESTAURANT_PREP_SECONDS,
        });
        restaurant_id = restaurant.id;
      } else if (body.role === 'rider') {
        const rider = await store.createRider({
          user_id: user.id,
          name: body.name,
          capacity: body.rider_capacity ?? 2,
        });
        rider_id = rider.id;
      }

      await store.recordAuditLog({
        action: 'admin.user_created',
        actor_id: actor.sub,
        actor_role: actor.role,
        target_type: 'user',
        target_id: user.id,
        metadata: { email: user.email, role: user.role },
        request_id: req.id,
        ip: req.ip,
      });

      return reply.code(201).send({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          ...(restaurant_id ? { restaurant_id } : {}),
          ...(rider_id ? { rider_id } : {}),
        },
      });
    }
  );

  app.post('/api/auth/login', async (req, reply) => {
    const body = parseOrThrow(loginSchema, req.body);
    const user = await store.getUserByEmail(body.email);
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      throw Errors.unauthorized('Invalid email or password');
    }

    let restaurant_id: string | undefined;
    let rider_id: string | undefined;
    if (user.role === 'restaurant') {
      const r = await store.getRestaurantByOwnerId(user.id);
      restaurant_id = r?.id;
    } else if (user.role === 'rider') {
      const r = await store.getRiderByUserId(user.id);
      rider_id = r?.id;
    }

    const token = await jwt.sign({
      sub: user.id,
      role: user.role,
      name: user.name,
      restaurant_id,
      rider_id,
    });

    return reply.code(200).send({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        ...(restaurant_id ? { restaurant_id } : {}),
        ...(rider_id ? { rider_id } : {}),
      },
    });
  });

  app.get('/api/auth/me', { preHandler: createAuthGuard(jwt) }, async (req, reply) => {
    const p = req.principal!;
    return reply.send({
      user: {
        id: p.sub,
        name: p.name,
        role: p.role,
        ...(p.restaurant_id ? { restaurant_id: p.restaurant_id } : {}),
        ...(p.rider_id ? { rider_id: p.rider_id } : {}),
      },
    });
  });
}
