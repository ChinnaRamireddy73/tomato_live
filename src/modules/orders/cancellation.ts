import type { CancelledItemRecord, OrderItem, OrderRecord, Role } from '../../types/domain.js';
import { Errors } from '../../lib/errors.js';
import { round2 } from '../../lib/geo.js';

export interface CancellationFeeResult {
  cancellation_fee: number;
  refund_amount: number;
  policy: string;
}

/**
 * Computes cancellation fee and refund amount based on order lifecycle stage,
 * payment status, and actor role.
 */
export function calculateCancellationFee(
  order: OrderRecord,
  actorRole: Role | 'system',
  nowMs = Date.now()
): CancellationFeeResult {
  // Unpaid orders incur no charge and require no refund
  if (order.payment_status !== 'PAID') {
    return { cancellation_fee: 0, refund_amount: 0, policy: 'UNPAID_NO_CHARGE' };
  }

  const remainingPaid = round2(Math.max(0, order.total - order.refund_amount));

  // Restaurant or system cancellation always issues a full refund of remaining paid balance
  if (actorRole === 'restaurant' || actorRole === 'system') {
    return { cancellation_fee: 0, refund_amount: remainingPaid, policy: 'RESTAURANT_FULL_REFUND' };
  }

  if (order.status === 'PLACED') {
    return { cancellation_fee: 0, refund_amount: remainingPaid, policy: 'PLACED_FULL_REFUND' };
  }

  if (order.status === 'ACCEPTED') {
    const acceptedMs = order.accepted_at ? Date.parse(order.accepted_at) : nowMs;
    const elapsedSec = Math.max(0, (nowMs - acceptedMs) / 1000);
    if (elapsedSec <= 120) {
      return {
        cancellation_fee: 0,
        refund_amount: remainingPaid,
        policy: 'ACCEPTED_GRACE_PERIOD_FULL_REFUND',
      };
    }
    const fee = round2(Math.min(remainingPaid, order.total * 0.2));
    return {
      cancellation_fee: fee,
      refund_amount: round2(Math.max(0, remainingPaid - fee)),
      policy: 'ACCEPTED_PREP_STARTED_20_PERCENT_FEE',
    };
  }

  if (order.status === 'READY') {
    const fee = round2(Math.min(remainingPaid, order.total * 0.5));
    return {
      cancellation_fee: fee,
      refund_amount: round2(Math.max(0, remainingPaid - fee)),
      policy: 'READY_50_PERCENT_FEE',
    };
  }

  if (order.status === 'PICKED_UP') {
    // Food is in transit — default 100% fee unless admin issues explicit refund
    return {
      cancellation_fee: remainingPaid,
      refund_amount: 0,
      policy: 'PICKED_UP_NON_REFUNDABLE',
    };
  }

  return { cancellation_fee: 0, refund_amount: 0, policy: 'TERMINAL_NO_REFUND' };
}

export interface PartialCancellationResult {
  remaining_items: OrderItem[];
  newly_cancelled_items: CancelledItemRecord[];
  refund_delta: number;
  cancel_entire_order: boolean;
}

/**
 * Applies partial item cancellation requests against an order's current items.
 * Scales refund proportionally by the order's surge_multiplier.
 */
export function applyPartialCancellation(params: {
  order: OrderRecord;
  cancelItems: Array<{ name: string; quantity: number }>;
  reason?: string | null;
  nowIso?: string;
}): PartialCancellationResult {
  const { order, cancelItems, reason, nowIso = new Date().toISOString() } = params;

  if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
    throw Errors.conflict(
      'PARTIAL_CANCEL_NOT_ALLOWED',
      `Partial item cancellation is only allowed in PLACED or ACCEPTED status (current: ${order.status})`
    );
  }

  const remaining = order.items.map((item) => ({ ...item }));
  const newlyCancelled: CancelledItemRecord[] = [];
  let subtotalCancelled = 0;

  for (const req of cancelItems) {
    const targetIdx = remaining.findIndex((i) => i.name.toLowerCase() === req.name.toLowerCase());
    if (targetIdx === -1) {
      throw Errors.badRequest(`Item '${req.name}' not found in order`);
    }
    const target = remaining[targetIdx];
    if (req.quantity > target.quantity) {
      throw Errors.badRequest(
        `Cannot cancel ${req.quantity} of '${target.name}' (only ${target.quantity} in order)`
      );
    }

    target.quantity -= req.quantity;
    const itemSubtotal = round2(target.unit_price * req.quantity);
    const itemRefund =
      order.payment_status === 'PAID' ? round2(itemSubtotal * order.surge_multiplier) : 0;
    subtotalCancelled += itemSubtotal;

    newlyCancelled.push({
      name: target.name,
      quantity: req.quantity,
      unit_price: target.unit_price,
      refund_amount: itemRefund,
      reason: reason ?? 'Partial cancellation',
      cancelled_at: nowIso,
    });
  }

  const filteredRemaining = remaining.filter((i) => i.quantity > 0);
  const refundDelta =
    order.payment_status === 'PAID'
      ? round2(
          Math.min(
            Math.max(0, order.total - order.refund_amount),
            subtotalCancelled * order.surge_multiplier
          )
        )
      : 0;

  return {
    remaining_items: filteredRemaining,
    newly_cancelled_items: newlyCancelled,
    refund_delta: refundDelta,
    cancel_entire_order: filteredRemaining.length === 0,
  };
}
