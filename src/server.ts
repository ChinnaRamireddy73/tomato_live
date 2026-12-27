import { loadConfig } from './config.js';
import { createTomatoApp } from './app.js';

async function main() {
  const config = loadConfig();
  const ctx = await createTomatoApp(config, { startWorker: true });

  const shutdown = async (signal: string) => {
    ctx.app.log.info({ signal }, 'Shutting down Tomato Live...');
    await ctx.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await ctx.app.listen({ port: config.PORT, host: config.HOST });
  ctx.app.log.info(
    {
      port: config.PORT,
      store_mode: ctx.store.mode,
      eval_hooks: config.ENABLE_EVAL_HOOKS,
      docs: `http://localhost:${config.PORT}/docs`,
    },
    'Tomato Live backend started'
  );
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
