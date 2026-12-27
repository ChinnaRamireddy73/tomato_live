import { Redis } from 'ioredis';
import { loadConfig } from './config.js';
import { PostgresDataStore } from './db/postgres-store.js';
import { RedisEventBus, RedisGeoStore } from './infra/redis-infra.js';
import { SurgeService } from './modules/dispatch/surge.js';
import { DispatchWorker } from './modules/dispatch/worker.js';

async function main() {
  const config = loadConfig();
  if (!config.DATABASE_URL || !config.REDIS_URL) {
    console.error('Standalone worker requires DATABASE_URL and REDIS_URL');
    process.exit(1);
  }

  const store = new PostgresDataStore(config.DATABASE_URL);
  await store.init();

  const cmdRedis = new Redis(config.REDIS_URL);
  const subRedis = new Redis(config.REDIS_URL);
  const geo = new RedisGeoStore(cmdRedis);
  const bus = new RedisEventBus(cmdRedis, subRedis);
  const surge = new SurgeService(store, geo, config.RIDER_OFFLINE_SECONDS, config.SURGE_ENABLED);
  const worker = new DispatchWorker(config, store, geo, bus, surge);

  await worker.start();
  console.log('Tomato Live standalone dispatch worker started');

  const shutdown = async () => {
    await worker.stop();
    await bus.close();
    await geo.close();
    await store.close();
    cmdRedis.disconnect();
    subRedis.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('Worker failed:', err);
  process.exit(1);
});
