export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'High-concurrency food delivery backend: order state machine, idempotent order creation, Redis GEO rider location tracking with 60s offline detection, async dispatch queue with zero double-assignment guarantees, live SSE tracking with dynamic ETA, HMAC-SHA256 payment webhooks, and grounded AI support.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'object' },
              request_id: { type: 'string' },
            },
            required: ['code', 'message'],
          },
        },
      },
      LatLng: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string' },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          rider_id: { type: 'string', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: {
            type: 'string',
            enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'],
          },
          subtotal: { type: 'number' },
          surge_multiplier: { type: 'number' },
          total: { type: 'number' },
          eta_seconds: { type: 'number', nullable: true },
          batch_id: { type: 'string', nullable: true },
          delay_reason: { type: 'string', nullable: true },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Service health & live invariants',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/health/live': {
      get: {
        summary: 'Liveness probe',
        responses: { '200': { description: 'Alive' } },
      },
    },
    '/health/ready': {
      get: {
        summary:
          'Deep readiness probe (database, Redis, queue depth/age, worker heartbeat, invariants)',
        responses: {
          '200': { description: 'Ready' },
          '503': { description: 'Degraded / not ready' },
        },
      },
    },
    '/metrics': {
      get: {
        summary: 'Prometheus exposition metrics (or JSON with ?format=json)',
        responses: { '200': { description: 'Metrics output' } },
      },
    },
    '/api/admin/users': {
      post: {
        summary: 'Provision privileged user or admin account (admin-only)',
        security: [{ bearerAuth: [] }],
        responses: { '201': { description: 'Created' }, '403': { description: 'Forbidden' } },
      },
    },
    '/api/restaurants/{id}': {
      patch: {
        summary: 'Update restaurant profile including configurable avg_prep_seconds for ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Updated restaurant' } },
      },
    },
    '/api/restaurants': {
      get: {
        summary: 'List public restaurant profiles for customer browsing',
        responses: {
          '200': { description: '{ restaurants: [{ id, name, location, avg_prep_seconds }] }' },
        },
      },
    },
    '/api/orders/{id}/cancel': {
      post: {
        summary: 'Full or partial item cancellation with fee and refund policy',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Cancelled / partially cancelled' } },
      },
    },
    '/api/orders/{id}/refund': {
      post: {
        summary: 'Issue full or partial refund for a paid order (admin-only)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Refunded' } },
      },
    },
    '/api/orders/{id}/track-ticket': {
      post: {
        summary: 'Issue a short-lived single-use opaque ticket for SSE tracking',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '201': { description: '{ ticket, expires_at, ttl_seconds, track_url }' } },
      },
    },
    '/api/ops/audit-logs': {
      get: {
        summary: 'Query audit logs for sensitive state changes (admin-only)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Audit logs list' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a customer, restaurant, rider, or admin',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name', 'role'],
                properties: {
                  email: { type: 'string' },
                  password: { type: 'string' },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  location: { $ref: '#/components/schemas/LatLng' },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Created with JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive JWT token',
        responses: { '200': { description: 'Authenticated' } },
      },
    },
    '/api/auth/me': {
      get: {
        summary: 'Get current actor profile',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Current user' } },
      },
    },
    '/api/orders': {
      get: {
        summary: "List the authenticated customer's recent orders",
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Customer order history' } },
      },
      post: {
        summary: 'Create an order idempotently',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['name', 'quantity', 'unit_price'],
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        unit_price: { type: 'number' },
                      },
                    },
                  },
                  total: { type: 'number' },
                  dropoff_location: { $ref: '#/components/schemas/LatLng' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created' },
          '200': { description: 'Idempotent replay' },
          '409': { description: 'Idempotency key reused with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details with live ETA and rider location',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Order JSON' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order state machine',
        description:
          'Legal transitions: PLACED->ACCEPTED (requires PAID), ACCEPTED->READY (enqueues async dispatch job), READY->PICKED_UP (assigned rider), PICKED_UP->DELIVERED (assigned rider), plus role-gated cancellations.',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Order transitioned' },
          '409': { description: 'Illegal transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Subscribe to live order tracking via Server-Sent Events (SSE)',
        description:
          'Emits snapshot, status, rider_assigned, location, partial_cancel, refund, and cancelled events in real time. Accepts Bearer JWT header OR a single-use short-lived ?ticket= obtained from POST /api/orders/:id/track-ticket. JWT query strings (?token=) are rejected.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'query', name: 'ticket', required: false, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'text/event-stream' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping (every 5s)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  heading: { type: 'number' },
                  speed_kmh: { type: 'number' },
                  accuracy_m: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested & active ETAs updated' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: '{ offers: [{ offer_id, order_id, ... }] }' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary:
          'Atomically accept a dispatch offer (zero double-assignment, strict capacity check)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and rider assigned' },
          '409': { description: 'Offer expired, already taken, rider offline, or at capacity' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        summary: 'Decline a dispatch offer and immediately re-dispatch to next rider',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer rejected' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook (HMAC-SHA256 raw body verification)',
        parameters: [
          {
            in: 'header',
            name: 'X-Signature',
            required: true,
            schema: { type: 'string' },
            description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Processed (or idempotent duplicate)' },
          '401': { description: 'Forged or replayed webhook rejected' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support assistant using tool calls',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Grounded answer with tool_calls & delay classification' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Seed test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer' },
                  restaurants: { type: 'integer' },
                  customers: { type: 'integer' },
                  near: { $ref: '#/components/schemas/LatLng' },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Seeded actors and JWT tokens' } },
      },
    },
    '/api/ops/metrics': {
      get: {
        summary: 'Live operational metrics & invariant verification (admin)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Metrics snapshot' } },
      },
    },
    '/api/ops/surge': {
      get: {
        summary: 'Real-time zone surge multipliers',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Surge zones' } },
      },
    },
    '/api/ops/delays': {
      get: {
        summary: 'Classified delay reasons across active orders (admin)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Delay breakdown' } },
      },
    },
  },
};
