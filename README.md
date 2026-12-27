# Tomato Live — Order Dispatch & Live Tracking Backend

A production-ready backend for high-concurrency food delivery dispatch, real-time rider location ingestion, live SSE tracking with dynamic ETA, HMAC-SHA256 payment webhooks, and grounded AI support.

## Architecture & Production Hardening

- **API Server (`src/app.ts`)**: Fastify + TypeScript with strict Zod validation, JWT RBAC (`customer`, `restaurant`, `rider`, `admin`), consistent error envelope, restricted explicit `CORS_ORIGINS`, safe `TRUST_PROXY` hop/CIDR parsing, sliding-window rate limiting, and OpenAPI 3.0 Swagger UI at `/docs`.
- **Auth & Admin Security (`src/modules/auth/routes.ts`)**: Public admin self-registration is blocked (`403 FORBIDDEN`, audited). Admin accounts can only be created via `BOOTSTRAP_ADMIN_EMAIL`/`BOOTSTRAP_ADMIN_PASSWORD` startup bootstrap or by an existing admin via `POST /api/admin/users`.
- **Eval Hooks Guard (`src/modules/eval/routes.ts`)**: `POST /api/eval/actors` is disabled by default (`ENABLE_EVAL_HOOKS=false`). Outside `NODE_ENV=test`, it requires either an `admin` Bearer JWT or a matching `X-Eval-Secret` header.
- **Versioned Migrations (`src/db/migrate.ts`)**: Sequential SQL migrations (`001_init.sql`, `002_production_hardening.sql`) tracked in `schema_migrations` with SHA-256 checksum verification and a PostgreSQL session advisory lock (`pg_advisory_lock`) so concurrent API replicas never race.
- **PostgreSQL (`src/db/postgres-store.ts`)**: ACID transactions, `SELECT ... FOR UPDATE` with consistent lock ordering (`order → rider`), partial unique index `uq_dispatch_offers_one_accepted_per_order` guaranteeing **zero double assignment**, payload-bound payment event deduplication (`409 PAYMENT_EVENT_CONFLICT` on reused `event_id` with altered payload), audit logging (`audit_logs`), refunds, partial cancellations, and configurable restaurant `avg_prep_seconds`.
- **Async Dispatch Queue & Worker (`src/modules/dispatch/worker.ts`)**: Marking an order `READY` never dispatches inside the HTTP request. It enqueues a durable row in `dispatch_jobs` and wakes the background worker via Pub/Sub. Workers claim jobs with `FOR UPDATE SKIP LOCKED`, query nearby online riders from Redis GEO, and issue 30-second offers. Exposes worker heartbeat health for `/health/ready`.
- **Short-Lived SSE Tracking Tickets (`src/modules/tracking/routes.ts`)**: `GET /api/orders/:id/track` rejects JWT query strings (`?token=`). Browser clients call `POST /api/orders/:id/track-ticket` with Bearer JWT to get a single-use, opaque ticket (default 60s TTL, stored hashed in Redis/memory) and connect with `?ticket=<ticket>`.
- **AI Support & Grounding Validation (`src/modules/support/ai-service.ts`)**: `POST /api/support/ask` runs 4 real tool calls (`get_order_status`, `get_order_tracking`, `get_dispatch_info`, `classify_delay_reason`). External provider responses (OpenAI/Gemini) pass through `validateGrounding()` before returning; any contradicting status, payment claim, or drifting ETA triggers a safe deterministic fallback.
- **Observability (`src/modules/ops/routes.ts`)**: `GET /health/live`, `GET /health/ready` (checks DB, Redis, queue age/depth, worker heartbeat, invariants; returns `503` when degraded), Prometheus `GET /metrics` (or `?format=json`), and admin `GET /api/ops/audit-logs`.

## Quick Start (Docker Compose for Local Development)

```bash
docker compose up --build
```

Compose runs the local API in development mode with local-only secret defaults. For production, set strong `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET` values and deploy with `NODE_ENV=production`; never reuse the local defaults.

- API: `http://localhost:3000`
- OpenAPI Swagger UI: `http://localhost:3000/docs`
- Liveness / Readiness / Metrics: `/health/live`, `/health/ready`, `/metrics`
- Customer storefront: `http://localhost:3000/`

In development mode, the app automatically adds six sample restaurants and three pending sample orders. Sign in to view the sample order history:

- Customer: `customer@demo.tomato.local`
- Restaurant partners: `partner-1@demo.tomato.local` through `partner-6@demo.tomato.local`
- Password for these local demo accounts: `tomato-local-demo-only`

Demo data is not created in test or production mode. These accounts use local-only credentials; never enable development mode against a production database.

## Production Environment Variables

| Variable | Notes |
|---|---|
| `NODE_ENV` | `production` enables strict secret, CORS, and proxy validation |
| `JWT_SECRET` | **Required in prod**, `>= 32` chars, rejects unsafe defaults |
| `PAYMENT_WEBHOOK_SECRET` | **Required in prod**, `>= 16` chars, rejects unsafe defaults |
| `BOOTSTRAP_ADMIN_EMAIL` / `PASSWORD` | Optional initial admin seeded idempotently on boot (password `>= 10` chars) |
| `ENABLE_EVAL_HOOKS` / `EVAL_HOOK_SECRET` | Off by default; outside `test` mode requires admin JWT or `X-Eval-Secret` |
| `CORS_ORIGINS` | Comma-separated allowlist (wildcard `*` rejected in production) |
| `TRUST_PROXY` | `false`, hop count (e.g. `1`), or comma-separated trusted CIDRs (`true` rejected in prod) |
| `TRACKING_TICKET_TTL_SECONDS` | TTL for single-use SSE tickets (default `60`) |
| `DEFAULT_RESTAURANT_PREP_SECONDS` | Default prep duration when registering restaurants (default `600`) |

## Key API Endpoints

| Method & Path | Purpose |
|---|---|
| `POST /api/auth/register` | Register `customer`, `restaurant`, or `rider` (`admin` blocked `403`) |
| `POST /api/admin/users` | Provision users including `admin` (admin-only, audited) |
| `PATCH /api/restaurants/:id` | Configure `name`, `location`, and `avg_prep_seconds` for ETA |
| `GET /api/orders` | List the authenticated customer's 50 most recent orders |
| `POST /api/orders` | Idempotent order creation (`Idempotency-Key` header required) |
| `POST /api/orders/:id/status` | State machine transitions with cancellation-fee calculation |
| `POST /api/orders/:id/cancel` | Full or partial item cancellation with refund calculation |
| `POST /api/orders/:id/refund` | Full or partial admin refund (balance-checked, audited) |
| `POST /api/orders/:id/track-ticket` | Issue single-use short-lived SSE ticket |
| `GET /api/orders/:id/track` | Live SSE tracking (`Bearer` header or `?ticket=<ticket>`) |
| `POST /api/riders/:id/location` | High-frequency rider GPS ping |
| `GET /api/riders/:id/offers` | Pending offers: `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic offer accept (zero double assignment, strict capacity) |
| `POST /api/payments/webhook` | HMAC-SHA256 raw-body signed webhook with payload-bound event IDs |
| `POST /api/support/ask` | Grounded AI support with tool calls & grounding validator |
| `GET /api/ops/audit-logs` | Admin audit log query |
| `GET /api/ops/delays` / `surge` / `metrics` | Ops analytics and invariant checks |
| `GET /health/live` / `/health/ready` / `/metrics` | Probes & Prometheus metrics |

## CI & Testing

```bash
npm run ci            # typecheck + lint + format:check + build + test
npm run test:pg       # real PostgreSQL integration suite (requires TEST_DATABASE_URL)
npm run docker:build  # verify production Docker image
npm run simulate      # 100 riders / 200 orders live simulator
```

GitHub Actions workflow lives at `.github/workflows/ci.yml` and runs typecheck, ESLint, Prettier, build, unit/integration tests, real PostgreSQL 16 integration tests, and Docker build verification.
