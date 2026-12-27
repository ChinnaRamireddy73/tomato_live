import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import type { GeoStore } from '../../infra/interface.js';
import type {
  DelayClassification,
  DispatchOfferRecord,
  OrderRecord,
  RiderLocationSnapshot,
} from '../../types/domain.js';
import { estimateOrderEta } from '../tracking/eta.js';

export const SUPPORT_TOOL_DEFINITIONS = [
  {
    name: 'get_order_status',
    description:
      'Fetch the authoritative order status, payment status, total, timestamps, and status history from the database.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_tracking',
    description:
      'Fetch live rider location, online presence, ETA in seconds, distance remaining, and current delivery phase.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_info',
    description:
      'Fetch rider dispatch offer attempts, expired/rejected offers, batching status, and zone surge multiplier.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay_reason',
    description:
      'Classify the root cause of any delay on this order for customer support and ops triage.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
] as const;

export type SupportToolName = (typeof SUPPORT_TOOL_DEFINITIONS)[number]['name'];

export interface ToolCallTrace {
  tool: SupportToolName;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export function classifyOrderDelay(params: {
  order: OrderRecord;
  riderLocation: RiderLocationSnapshot | null;
  offers: DispatchOfferRecord[];
  offlineSeconds: number;
  nowMs?: number;
}): DelayClassification {
  const { order, riderLocation, offers, offlineSeconds, nowMs = Date.now() } = params;
  const evidence: string[] = [];

  if (order.status === 'CANCELLED') {
    return {
      category: 'ORDER_CANCELLED',
      severity: 'NONE',
      evidence: [
        `Order was cancelled${order.cancellation_reason ? `: ${order.cancellation_reason}` : ''}`,
      ],
      ops_recommendation: 'No action required unless refund review is requested.',
    };
  }

  if (order.status === 'DELIVERED') {
    return {
      category: 'ON_TIME',
      severity: 'NONE',
      evidence: [`Order was delivered at ${order.delivered_at ?? order.updated_at}`],
      ops_recommendation: 'Order completed.',
    };
  }

  if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    const waitSec = Math.floor((nowMs - Date.parse(order.placed_at)) / 1000);
    return {
      category: 'PAYMENT_PENDING',
      severity: waitSec > 180 ? 'MEDIUM' : 'LOW',
      evidence: [
        `Order status is PLACED with payment_status=${order.payment_status}`,
        `Waiting ${waitSec}s since order creation`,
      ],
      ops_recommendation:
        'Wait for payment confirmation webhook or prompt customer to retry payment.',
    };
  }

  if (order.status === 'ACCEPTED') {
    const waitSec = order.accepted_at
      ? Math.floor((nowMs - Date.parse(order.accepted_at)) / 1000)
      : Math.floor((nowMs - Date.parse(order.placed_at)) / 1000);
    if (waitSec > 900) {
      return {
        category: 'KITCHEN_PREP_DELAY',
        severity: waitSec > 1500 ? 'HIGH' : 'MEDIUM',
        evidence: [
          `Order has been in ACCEPTED (preparing) for ${Math.round(waitSec / 60)} min`,
          'Restaurant has not yet marked order READY',
        ],
        ops_recommendation:
          'Ping restaurant partner to update prep time or expedite kitchen queue.',
      };
    }
    return {
      category: 'ON_TIME',
      severity: 'NONE',
      evidence: [`Kitchen is preparing the order (${waitSec}s since accepted)`],
      ops_recommendation: 'Monitor prep SLA.',
    };
  }

  if (order.status === 'READY' && !order.rider_id) {
    const waitSec = order.ready_at ? Math.floor((nowMs - Date.parse(order.ready_at)) / 1000) : 0;
    const expiredOffers = offers.filter((o) => o.status === 'EXPIRED' || o.status === 'REJECTED');
    const pendingOffers = offers.filter((o) => o.status === 'PENDING');

    if (order.surge_multiplier >= 1.4 && waitSec > 90) {
      return {
        category: 'HIGH_DEMAND_SURGE',
        severity: 'HIGH',
        evidence: [
          `Zone surge multiplier is ${order.surge_multiplier}x`,
          `Order READY for ${waitSec}s with no rider assigned`,
        ],
        ops_recommendation: 'Enable rider incentives in this surge zone and expand search radius.',
      };
    }

    if (expiredOffers.length >= 2) {
      return {
        category: 'RIDER_OFFER_TIMEOUT',
        severity: 'HIGH',
        evidence: [
          `${expiredOffers.length} rider offers expired or were rejected`,
          `Order waiting for dispatch for ${waitSec}s`,
        ],
        ops_recommendation: 'Expand dispatch radius and offer batching bonus.',
      };
    }

    if (waitSec > 60 && pendingOffers.length === 0) {
      return {
        category: 'NO_RIDER_AVAILABLE',
        severity: 'HIGH',
        evidence: [
          `Order has been READY for ${waitSec}s with zero active offers`,
          `${offers.length} total dispatch offers attempted`,
        ],
        ops_recommendation:
          'Alert fleet ops to reposition idle riders toward this restaurant zone.',
      };
    }

    return {
      category: 'ON_TIME',
      severity: pendingOffers.length > 0 ? 'LOW' : 'NONE',
      evidence: [
        `Order READY for ${waitSec}s`,
        pendingOffers.length > 0
          ? 'Offer is currently pending acceptance from nearest rider'
          : 'Queued for async dispatch worker',
      ],
      ops_recommendation: 'Monitor offer acceptance timer (30s TTL).',
    };
  }

  // Assigned rider exists (READY or PICKED_UP)
  if (order.rider_id) {
    if (!riderLocation) {
      evidence.push('No live GPS location found for assigned rider');
      return {
        category: 'RIDER_OFFLINE',
        severity: 'HIGH',
        evidence,
        ops_recommendation: 'Contact rider or consider reassigning order if unreachable.',
      };
    }

    const silentSec = Math.floor((nowMs - Date.parse(riderLocation.updated_at)) / 1000);
    if (silentSec > offlineSeconds) {
      return {
        category: 'RIDER_OFFLINE',
        severity: 'HIGH',
        evidence: [`Assigned rider last pinged ${silentSec}s ago (threshold: ${offlineSeconds}s)`],
        ops_recommendation: 'Rider appears offline; trigger ops check-in and prepare reassignment.',
      };
    }

    if (order.status === 'PICKED_UP' && order.picked_up_at) {
      const transitSec = Math.floor((nowMs - Date.parse(order.picked_up_at)) / 1000);
      const slowSpeed = riderLocation.speed_kmh !== null && riderLocation.speed_kmh < 8;
      if (transitSec > 1800 || (transitSec > 600 && slowSpeed)) {
        return {
          category: 'TRAFFIC_OR_ROUTE_DELAY',
          severity: 'MEDIUM',
          evidence: [
            `Order has been in transit for ${Math.round(transitSec / 60)} min`,
            slowSpeed
              ? `Rider current speed is ${riderLocation.speed_kmh} km/h`
              : 'Transit time exceeded urban delivery baseline',
          ],
          ops_recommendation: 'Share updated ETA with customer and monitor route progress.',
        };
      }
    }
  }

  const eta = estimateOrderEta(order, riderLocation, nowMs);
  return {
    category: 'ON_TIME',
    severity: 'NONE',
    evidence: [
      `Order is ${order.status} (${eta.phase}) with estimated ETA ${Math.ceil(eta.eta_seconds / 60)} min`,
    ],
    ops_recommendation: 'Order progressing normally.',
  };
}

export async function executeSupportTool(
  tool: SupportToolName,
  order: OrderRecord,
  deps: { config: AppConfig; store: DataStore; geo: GeoStore }
): Promise<Record<string, unknown>> {
  const { config, store, geo } = deps;

  if (tool === 'get_order_status') {
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      surge_multiplier: order.surge_multiplier,
      rider_assigned: Boolean(order.rider_id),
      rider_id: order.rider_id,
      batch_id: order.batch_id,
      placed_at: order.placed_at,
      paid_at: order.paid_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      cancellation_reason: order.cancellation_reason,
      status_history: order.status_history,
    };
  }

  if (tool === 'get_order_tracking') {
    const [riderLoc, restaurant] = await Promise.all([
      order.rider_id ? geo.getRiderLocation(order.rider_id) : Promise.resolve(null),
      store.getRestaurantById(order.restaurant_id),
    ]);
    const eta = estimateOrderEta(order, riderLoc, {
      prepSeconds: restaurant?.avg_prep_seconds,
    });
    const silentSec = riderLoc
      ? Math.max(0, Math.floor((Date.now() - Date.parse(riderLoc.updated_at)) / 1000))
      : null;
    return {
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      rider_location: riderLoc,
      rider_last_ping_seconds_ago: silentSec,
      rider_online: silentSec !== null ? silentSec <= config.RIDER_OFFLINE_SECONDS : false,
      eta_seconds: eta.eta_seconds,
      eta_minutes: Math.ceil(eta.eta_seconds / 60),
      eta_at: eta.eta_at,
      distance_remaining_km: eta.distance_remaining_km,
      phase: eta.phase,
    };
  }

  if (tool === 'get_dispatch_info') {
    const offers = await store.getOffersForOrder(order.id);
    return {
      order_id: order.id,
      total_offers: offers.length,
      pending_offers: offers.filter((o) => o.status === 'PENDING').length,
      expired_offers: offers.filter((o) => o.status === 'EXPIRED').length,
      rejected_offers: offers.filter((o) => o.status === 'REJECTED').length,
      accepted_offer: offers.find((o) => o.status === 'ACCEPTED') ?? null,
      is_batched: Boolean(order.batch_id),
      batch_id: order.batch_id,
      surge_multiplier: order.surge_multiplier,
    };
  }

  // classify_delay_reason
  const [riderLoc, offers] = await Promise.all([
    order.rider_id ? geo.getRiderLocation(order.rider_id) : Promise.resolve(null),
    store.getOffersForOrder(order.id),
  ]);
  const classification = classifyOrderDelay({
    order,
    riderLocation: riderLoc,
    offers,
    offlineSeconds: config.RIDER_OFFLINE_SECONDS,
  });
  await store.updateOrderEtaAndDelay(order.id, order.eta_seconds, classification.category);
  return {
    order_id: order.id,
    ...classification,
  };
}
