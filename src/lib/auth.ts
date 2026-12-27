import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import type { AuthPrincipal, Role } from '../types/domain.js';
import { Errors } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    principal?: AuthPrincipal;
  }
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return timingSafeEqual(keyBuf, derivedBuf);
}

export class JwtService {
  private readonly secret: Uint8Array;
  private readonly expiresIn: string;

  constructor(secret: string, expiresIn = '24h') {
    this.secret = new TextEncoder().encode(secret);
    this.expiresIn = expiresIn;
  }

  async sign(principal: AuthPrincipal): Promise<string> {
    return new SignJWT({
      role: principal.role,
      name: principal.name,
      ...(principal.restaurant_id ? { restaurant_id: principal.restaurant_id } : {}),
      ...(principal.rider_id ? { rider_id: principal.rider_id } : {}),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(principal.sub)
      .setIssuedAt()
      .setExpirationTime(this.expiresIn)
      .sign(this.secret);
  }

  async verify(token: string): Promise<AuthPrincipal> {
    try {
      const { payload } = await jwtVerify(token, this.secret, {
        algorithms: ['HS256'],
      });
      if (!payload.sub || typeof payload.role !== 'string') {
        throw Errors.unauthorized('Invalid token claims');
      }
      return {
        sub: payload.sub,
        role: payload.role as Role,
        name: typeof payload.name === 'string' ? payload.name : '',
        restaurant_id:
          typeof payload.restaurant_id === 'string' ? payload.restaurant_id : undefined,
        rider_id: typeof payload.rider_id === 'string' ? payload.rider_id : undefined,
      };
    } catch {
      throw Errors.unauthorized('Invalid or expired authentication token');
    }
  }
}

export function extractBearerToken(req: FastifyRequest, allowQueryToken = false): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  if (allowQueryToken) {
    const q = req.query as Record<string, unknown> | undefined;
    if (q && typeof q.token === 'string' && q.token.trim().length > 0) {
      return q.token.trim();
    }
  }
  return null;
}

export function createAuthGuard(
  jwt: JwtService,
  options: { roles?: Role[]; allowQueryToken?: boolean } = {}
) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const token = extractBearerToken(req, options.allowQueryToken ?? false);
    if (!token) {
      throw Errors.unauthorized('Missing Bearer token');
    }
    const principal = await jwt.verify(token);
    if (options.roles && options.roles.length > 0 && !options.roles.includes(principal.role)) {
      throw Errors.forbidden(`Role '${principal.role}' is not authorized for this action`);
    }
    req.principal = principal;
  };
}
