import { Errors } from '../../lib/errors.js';
import type { OrderStatus, PaymentStatus, Role } from '../../types/domain.js';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_ALLOWED_TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['restaurant', 'admin'],
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin'],
    CANCELLED: ['admin'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

export function validateTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  paymentStatus: PaymentStatus;
  actorRole: Role | 'system';
}): void {
  const { from, to, paymentStatus, actorRole } = params;

  const allowedTargets = ALLOWED_TRANSITIONS[from];
  if (!allowedTargets.includes(to)) {
    throw Errors.conflict('INVALID_TRANSITION', `Cannot transition order from ${from} to ${to}`, {
      from,
      to,
      allowed: allowedTargets,
    });
  }

  // System actor (e.g., payment webhook) bypasses role checks but still honors legal state machine
  if (actorRole !== 'system') {
    const allowedRoles = ROLE_ALLOWED_TRANSITIONS[from]?.[to] ?? [];
    if (!allowedRoles.includes(actorRole)) {
      throw Errors.forbidden(`Role '${actorRole}' cannot transition order from ${from} to ${to}`);
    }
  }

  // M6: Only accept an order after payment succeeds!
  if (to === 'ACCEPTED' && paymentStatus !== 'PAID') {
    throw Errors.conflict('PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds', {
      payment_status: paymentStatus,
    });
  }
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}
