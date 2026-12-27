import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const UNSAFE_JWT_DEFAULTS = new Set([
  'change-me',
  'change-me-to-a-long-random-secret-in-production',
  'tomato-live-dev-jwt-secret-change-me',
  'dev-secret',
  'secret',
  'jwt-secret',
  'test-secret',
]);

const UNSAFE_WEBHOOK_DEFAULTS = new Set([
  'change-me',
  'dev-secret',
  'whsec_dev',
  'whsec_local',
  'whsec_test',
  'secret',
  'test',
]);

const boolFromEnv = (defaultVal: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return defaultVal;
      return v.toLowerCase() === 'true' || v === '1' || v.toLowerCase() === 'yes';
    });

const intFromEnv = (defaultVal: number) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return defaultVal;
      const n = Number(v);
      return Number.isFinite(n) ? Math.floor(n) : defaultVal;
    });

const floatFromEnv = (defaultVal: number) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return defaultVal;
      const n = Number(v);
      return Number.isFinite(n) ? n : defaultVal;
    });

const envSchema = z
  .object({
    PORT: intFromEnv(3000),
    HOST: z.string().default('0.0.0.0'),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.string().default('info'),

    USE_IN_MEMORY: boolFromEnv(false),
    DATABASE_URL: z.string().optional(),
    REDIS_URL: z.string().optional(),

    // No insecure fallback in production (validated in superRefine below)
    JWT_SECRET: z.string().optional(),
    JWT_EXPIRES_IN: z.string().default('24h'),

    PAYMENT_WEBHOOK_SECRET: z.string().optional(),
    WEBHOOK_TOLERANCE_SECONDS: intFromEnv(300),

    // Privileged bootstrap admin (optional; never self-registered via public API)
    BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional().or(z.literal('')),
    BOOTSTRAP_ADMIN_PASSWORD: z.string().optional(),
    BOOTSTRAP_ADMIN_NAME: z.string().default('Platform Admin'),

    // Eval hooks: disabled by default; authenticated outside NODE_ENV=test
    ENABLE_EVAL_HOOKS: boolFromEnv(false),
    EVAL_HOOK_SECRET: z.string().optional(),

    // Tracking SSE single-use short-lived tickets
    TRACKING_TICKET_TTL_SECONDS: intFromEnv(60),

    // Explicit CORS allowlist (comma-separated origins). Empty = deny cross-origin in prod.
    CORS_ORIGINS: z.string().optional(),
    // Safe proxy config: "false", "1"/"2" (hop count), or comma-separated CIDRs/IPs
    TRUST_PROXY: z.string().default('false'),

    DISPATCH_POLL_INTERVAL_MS: intFromEnv(250),
    DISPATCH_OFFER_TTL_SECONDS: intFromEnv(30),
    DISPATCH_INITIAL_RADIUS_KM: floatFromEnv(3),
    DISPATCH_MAX_RADIUS_KM: floatFromEnv(25),
    DISPATCH_WORKER_CONCURRENCY: intFromEnv(8),
    RIDER_OFFLINE_SECONDS: intFromEnv(60),
    OFFLINE_SWEEP_INTERVAL_MS: intFromEnv(5000),
    DEFAULT_RESTAURANT_PREP_SECONDS: intFromEnv(600),

    BATCHING_ENABLED: boolFromEnv(true),
    BATCH_MAX_PICKUP_DETOUR_KM: floatFromEnv(2.5),
    BATCH_MAX_DROPOFF_DETOUR_KM: floatFromEnv(3.5),
    SURGE_ENABLED: boolFromEnv(true),

    RATE_LIMIT_ENABLED: boolFromEnv(true),
    RATE_LIMIT_WINDOW_SECONDS: intFromEnv(60),
    RATE_LIMIT_DEFAULT_MAX: intFromEnv(300),
    RATE_LIMIT_LOCATION_MAX: intFromEnv(1200),
    RATE_LIMIT_AUTH_MAX: intFromEnv(60),
    RATE_LIMIT_SUPPORT_MAX: intFromEnv(60),

    OPENAI_API_KEY: z.string().optional(),
    OPENAI_MODEL: z.string().default('gpt-4o-mini'),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z.string().default('gemini-2.0-flash'),
  })
  .superRefine((cfg, ctx) => {
    const isProd = cfg.NODE_ENV === 'production';

    if (isProd) {
      if (!cfg.JWT_SECRET || cfg.JWT_SECRET.trim().length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET must be explicitly set and at least 32 characters in production',
        });
      } else if (UNSAFE_JWT_DEFAULTS.has(cfg.JWT_SECRET.trim().toLowerCase())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET must not use an unsafe development default in production',
        });
      }

      if (!cfg.PAYMENT_WEBHOOK_SECRET || cfg.PAYMENT_WEBHOOK_SECRET.trim().length < 16) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PAYMENT_WEBHOOK_SECRET'],
          message:
            'PAYMENT_WEBHOOK_SECRET must be explicitly set and at least 16 characters in production',
        });
      } else if (UNSAFE_WEBHOOK_DEFAULTS.has(cfg.PAYMENT_WEBHOOK_SECRET.trim().toLowerCase())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PAYMENT_WEBHOOK_SECRET'],
          message:
            'PAYMENT_WEBHOOK_SECRET must not use an unsafe development default in production',
        });
      }

      if (cfg.TRUST_PROXY.trim().toLowerCase() === 'true') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TRUST_PROXY'],
          message:
            'TRUST_PROXY=true is unsafe in production; specify an exact hop count (e.g. 1) or CIDR list',
        });
      }

      if (cfg.CORS_ORIGINS && cfg.CORS_ORIGINS.split(',').some((o) => o.trim() === '*')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ORIGINS'],
          message: 'Wildcard CORS_ORIGINS (*) is not allowed in production',
        });
      }

      if (cfg.ENABLE_EVAL_HOOKS && cfg.EVAL_HOOK_SECRET && cfg.EVAL_HOOK_SECRET.length < 16) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EVAL_HOOK_SECRET'],
          message: 'EVAL_HOOK_SECRET must be at least 16 characters when set in production',
        });
      }
    }

    if (
      cfg.BOOTSTRAP_ADMIN_EMAIL &&
      (!cfg.BOOTSTRAP_ADMIN_PASSWORD || cfg.BOOTSTRAP_ADMIN_PASSWORD.length < 10)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BOOTSTRAP_ADMIN_PASSWORD'],
        message:
          'BOOTSTRAP_ADMIN_PASSWORD must be at least 10 characters when BOOTSTRAP_ADMIN_EMAIL is set',
      });
    }
  })
  .transform((cfg) => ({
    ...cfg,
    JWT_SECRET:
      cfg.JWT_SECRET && cfg.JWT_SECRET.trim().length > 0
        ? cfg.JWT_SECRET
        : 'tomato-live-local-dev-only-jwt-secret',
    PAYMENT_WEBHOOK_SECRET:
      cfg.PAYMENT_WEBHOOK_SECRET && cfg.PAYMENT_WEBHOOK_SECRET.trim().length > 0
        ? cfg.PAYMENT_WEBHOOK_SECRET
        : 'whsec_local_dev_only_secret',
    BOOTSTRAP_ADMIN_EMAIL: cfg.BOOTSTRAP_ADMIN_EMAIL || undefined,
  }));

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(overrides?: Partial<Record<string, string | undefined>>): AppConfig {
  const merged = { ...process.env, ...overrides };
  return envSchema.parse(merged);
}

export function parseTrustProxy(
  value: string
): boolean | string | string[] | ((address: string, hop: number) => boolean) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'false') return false;
  if (trimmed.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(trimmed)) {
    const maxHops = Number(trimmed);
    return (_address: string, hop: number) => hop <= maxHops;
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseCorsOrigins(
  value: string | undefined,
  nodeEnv: AppConfig['NODE_ENV']
): string[] | boolean {
  if (!value || value.trim().length === 0) {
    // Deny cross-origin in production by default; allow localhost in dev/test
    return nodeEnv === 'production' ? false : ['http://localhost:3000', 'http://127.0.0.1:3000'];
  }
  const origins = value
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (origins.includes('*')) {
    return nodeEnv === 'production' ? false : true;
  }
  return origins;
}
