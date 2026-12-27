import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import type { EventBus, GeoStore } from '../../infra/interface.js';
import { round2 } from '../../lib/geo.js';
import type { DispatchJobRecord, OrderRecord } from '../../types/domain.js';
import { evaluateBatchCompatibility } from './batching.js';
import { SurgeService } from './surge.js';

interface CandidateScore {
  rider_id: string;
  distance_km: number;
  score: number;
  is_batched: boolean;
  batch_order_id: string | null;
}

export class DispatchWorker {
  private readonly workerId = `worker-${randomUUID().slice(0, 8)}`;
  private running = false;
  private processing = false;
  private dirty = false;
  private lastTickAtMs: number | null = null;
  private lastSweepAtMs: number | null = null;
  private jobsProcessedTotal = 0;
  private dispatchTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private unsubscribeWake: (() => Promise<void>) | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly store: DataStore,
    private readonly geo: GeoStore,
    private readonly bus: EventBus,
    private readonly surge: SurgeService,
    private readonly logger?: FastifyBaseLogger
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    this.unsubscribeWake = await this.bus.onDispatchWake(() => {
      void this.trigger();
    });

    this.dispatchTimer = setInterval(() => {
      void this.trigger();
    }, this.config.DISPATCH_POLL_INTERVAL_MS);
    this.dispatchTimer.unref();

    this.sweepTimer = setInterval(() => {
      void this.sweepOfflineRiders();
    }, this.config.OFFLINE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();

    // Run once on startup
    void this.trigger();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.dispatchTimer) {
      clearInterval(this.dispatchTimer);
      this.dispatchTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.unsubscribeWake) {
      await this.unsubscribeWake();
      this.unsubscribeWake = null;
    }
  }

  /**
   * Public trigger used by tests or wake signals. Processes all currently due jobs.
   */
  async trigger(): Promise<void> {
    if (!this.running && !this.processing) return;
    if (this.processing) {
      this.dirty = true;
      return;
    }
    this.processing = true;
    try {
      do {
        this.dirty = false;
        const processed = await this.processBatch();
        if (processed > 0) this.dirty = true;
      } while (this.dirty && this.running);
    } catch (err) {
      this.logger?.error({ err }, 'Dispatch worker cycle failed');
    } finally {
      this.processing = false;
    }
  }

  getHealth(): {
    running: boolean;
    processing: boolean;
    last_tick_at: string | null;
    last_tick_age_seconds: number | null;
    last_sweep_at: string | null;
    jobs_processed_total: number;
    healthy: boolean;
  } {
    const now = Date.now();
    const ageSec =
      this.lastTickAtMs !== null ? Math.max(0, Math.floor((now - this.lastTickAtMs) / 1000)) : null;
    const staleThreshold = Math.max(
      15,
      Math.ceil((this.config.DISPATCH_POLL_INTERVAL_MS * 10) / 1000)
    );
    const healthy = !this.running || ageSec === null || ageSec <= staleThreshold;
    return {
      running: this.running,
      processing: this.processing,
      last_tick_at: this.lastTickAtMs ? new Date(this.lastTickAtMs).toISOString() : null,
      last_tick_age_seconds: ageSec,
      last_sweep_at: this.lastSweepAtMs ? new Date(this.lastSweepAtMs).toISOString() : null,
      jobs_processed_total: this.jobsProcessedTotal,
      healthy,
    };
  }

  /**
   * Runs one explicit sweep of due jobs (useful in deterministic tests).
   */
  async processBatch(): Promise<number> {
    this.lastTickAtMs = Date.now();
    const nowIso = new Date().toISOString();
    const jobs = await this.store.claimDueDispatchJobs(
      this.workerId,
      this.config.DISPATCH_WORKER_CONCURRENCY,
      nowIso
    );
    if (jobs.length === 0) return 0;

    await Promise.all(jobs.map((job) => this.processJob(job)));
    this.jobsProcessedTotal += jobs.length;
    return jobs.length;
  }

  private expandRadius(currentKm: number): number {
    return Math.min(this.config.DISPATCH_MAX_RADIUS_KM, Math.round(currentKm * 2 * 10) / 10);
  }

  private async processJob(job: DispatchJobRecord): Promise<void> {
    try {
      const order = await this.store.getOrderById(job.order_id);
      if (!order || order.status !== 'READY' || order.rider_id !== null) {
        await this.store.completeDispatchJob(job.id, 'COMPLETED');
        return;
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // Expire any timed-out pending offers for this order and add those riders to excluded set
      const expiredRiderIds = await this.store.expireStaleOffersForOrder(order.id, nowIso);
      const excluded = new Set<string>([...job.excluded_rider_ids, ...expiredRiderIds]);

      // Wait if a valid unexpired pending offer already exists
      const existingOffers = await this.store.getOffersForOrder(order.id);
      const activePending = existingOffers.find(
        (o) => o.status === 'PENDING' && Date.parse(o.expires_at) > nowMs
      );
      if (activePending) {
        await this.store.rescheduleDispatchJob({
          job_id: job.id,
          next_run_at: activePending.expires_at,
          attempt: job.attempt,
          radius_km: job.radius_km,
          excluded_rider_ids: Array.from(excluded),
        });
        return;
      }

      // Compute zone surge for surge-aware dispatch prioritization
      const surgeInfo = await this.surge.getSurgeForLocation({
        lat: order.pickup_lat,
        lng: order.pickup_lng,
      });

      const currentRadius = Math.max(this.config.DISPATCH_INITIAL_RADIUS_KM, job.radius_km);
      const nearby = await this.geo.findNearbyRiders(
        order.pickup_lat,
        order.pickup_lng,
        currentRadius,
        200,
        this.config.RIDER_OFFLINE_SECONDS
      );

      const candidateIds = nearby.map((n) => n.rider_id).filter((id) => !excluded.has(id));
      const [activeCounts, pendingOfferRiders] = await Promise.all([
        this.store.getRiderActiveOrderCounts(candidateIds),
        this.store.getRiderIdsWithPendingOffers(candidateIds),
      ]);

      const scored: CandidateScore[] = [];
      for (const n of nearby) {
        if (excluded.has(n.rider_id)) continue;
        // Avoid spamming one rider with multiple simultaneous pending offers
        if (pendingOfferRiders.has(n.rider_id)) continue;

        const rider = await this.store.getRiderById(n.rider_id);
        if (!rider || !rider.is_online) continue;

        const activeCount = activeCounts.get(rider.id) ?? 0;
        if (activeCount >= rider.capacity) continue;

        let isBatched = false;
        let batchOrderId: string | null = null;
        let batchBonus = 0;

        if (activeCount > 0) {
          if (!this.config.BATCHING_ENABLED) {
            continue;
          }
          const existingOrders = await this.store.getRiderActiveOrders(rider.id);
          const batchEval = evaluateBatchCompatibility({
            existingOrders,
            candidateOrder: order,
            maxPickupDetourKm: this.config.BATCH_MAX_PICKUP_DETOUR_KM,
            maxDropoffDetourKm: this.config.BATCH_MAX_DROPOFF_DETOUR_KM,
          });
          if (!batchEval.compatible) {
            // Still allow if radius reached max and rider has capacity left (fallback for small fleets)
            if (currentRadius < this.config.DISPATCH_MAX_RADIUS_KM) {
              continue;
            }
          } else {
            isBatched = true;
            batchOrderId = batchEval.batch_order_id;
            batchBonus = batchEval.bonus_score;
          }
        }

        // Lower score = higher priority:
        // base = distance_km, mild penalty if already carrying 1 order unless highly route-compatible,
        // mild boost during surge to minimize pickup time
        const effectiveSurge = Math.max(order.surge_multiplier, surgeInfo.surge_multiplier);
        const waitAgeSec = order.ready_at
          ? Math.max(0, (nowMs - Date.parse(order.ready_at)) / 1000)
          : 0;
        const loadPenalty = activeCount > 0 ? 0.8 : 0;
        const surgeWeight = 1 / Math.min(1.6, effectiveSurge);
        const score =
          n.distance_km * surgeWeight + loadPenalty - batchBonus - Math.min(0.3, waitAgeSec / 600);

        scored.push({
          rider_id: rider.id,
          distance_km: round2(n.distance_km),
          score: round2(score),
          is_batched: isBatched,
          batch_order_id: batchOrderId,
        });
      }

      scored.sort((a, b) => a.score - b.score || a.distance_km - b.distance_km);

      for (const candidate of scored) {
        const expiresAt = new Date(
          Date.now() + this.config.DISPATCH_OFFER_TTL_SECONDS * 1000
        ).toISOString();
        const result = await this.store.createOfferAtomic({
          order_id: order.id,
          rider_id: candidate.rider_id,
          distance_km: candidate.distance_km,
          score: candidate.score,
          is_batched: candidate.is_batched,
          batch_order_id: candidate.batch_order_id,
          surge_multiplier: Math.max(order.surge_multiplier, surgeInfo.surge_multiplier),
          expires_at: expiresAt,
        });

        if (result.offer) {
          this.logger?.info(
            {
              order_id: order.id,
              offer_id: result.offer.id,
              rider_id: candidate.rider_id,
              distance_km: candidate.distance_km,
              is_batched: candidate.is_batched,
              surge: result.offer.surge_multiplier,
            },
            'Dispatched offer to rider'
          );
          await this.store.rescheduleDispatchJob({
            job_id: job.id,
            next_run_at: expiresAt,
            attempt: job.attempt + 1,
            radius_km: currentRadius,
            excluded_rider_ids: Array.from(excluded),
          });
          return;
        }
      }

      // No eligible rider found at current radius — expand radius or retry after short backoff
      const nextRadius = this.expandRadius(currentRadius);
      const resetExcluded =
        currentRadius >= this.config.DISPATCH_MAX_RADIUS_KM &&
        excluded.size > 0 &&
        job.attempt >= 5;
      const nextRetryMs =
        Date.now() + (currentRadius < this.config.DISPATCH_MAX_RADIUS_KM ? 500 : 2000);

      await this.store.rescheduleDispatchJob({
        job_id: job.id,
        next_run_at: new Date(nextRetryMs).toISOString(),
        attempt: job.attempt + 1,
        radius_km: nextRadius,
        excluded_rider_ids: resetExcluded ? [] : Array.from(excluded),
        last_error: 'NO_ELIGIBLE_RIDER',
      });
    } catch (err) {
      this.logger?.error(
        { err, job_id: job.id, order_id: job.order_id },
        'Error processing dispatch job'
      );
      await this.store.rescheduleDispatchJob({
        job_id: job.id,
        next_run_at: new Date(Date.now() + 1000).toISOString(),
        attempt: job.attempt + 1,
        radius_km: job.radius_km,
        excluded_rider_ids: job.excluded_rider_ids,
        last_error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * M3 offline detection: riders silent for > RIDER_OFFLINE_SECONDS (60s) go offline,
   * are removed from Redis GEO, and any pending offers they held are immediately re-dispatched.
   */
  async sweepOfflineRiders(): Promise<string[]> {
    this.lastSweepAtMs = Date.now();
    const cutoffMs = Date.now() - this.config.RIDER_OFFLINE_SECONDS * 1000;
    const staleIds = await this.geo.getStaleRiderIds(cutoffMs);
    if (staleIds.length === 0) return [];

    await this.geo.removeRiders(staleIds);
    const affected = await this.store.markRidersOffline(staleIds);
    const requeuedAny = affected.some((a) => a.requeued_order_ids.length > 0);
    if (requeuedAny) {
      await this.bus.notifyDispatchWorker();
    }
    this.logger?.info({ offline_count: staleIds.length }, 'Marked silent riders offline');
    return staleIds;
  }

  async waitForIdle(timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (this.processing && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }
}

export function buildOrderTrackingPayload(order: OrderRecord) {
  return {
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    eta_seconds: order.eta_seconds,
    surge_multiplier: order.surge_multiplier,
    batch_id: order.batch_id,
    total: order.total,
  };
}
