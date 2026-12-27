import { z } from 'zod';
import { Errors } from './errors.js';

export const latLngSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export const orderItemSchema = z.object({
  name: z.string().min(1).max(120),
  quantity: z.number().int().positive().max(100),
  unit_price: z.number().finite().positive().max(100_000),
});

export const registerSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  location: latLngSchema.optional(),
  avg_prep_seconds: z.number().int().min(60).max(7200).optional(),
  rider_capacity: z.number().int().min(1).max(10).optional(),
});

export const adminCreateUserSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(10).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  location: latLngSchema.optional(),
  avg_prep_seconds: z.number().int().min(60).max(7200).optional(),
  rider_capacity: z.number().int().min(1).max(10).optional(),
});

export const updateRestaurantSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  avg_prep_seconds: z.number().int().min(60).max(7200).optional(),
  location: latLngSchema.optional(),
});

export const cancelOrderSchema = z.object({
  reason: z.string().max(300).optional(),
  cancel_items: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        quantity: z.number().int().positive().max(100),
      })
    )
    .min(1)
    .max(50)
    .optional(),
});

export const refundOrderSchema = z.object({
  amount: z.number().finite().positive().max(1_000_000),
  reason: z.string().min(1).max(300),
});

export const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(128),
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().min(1).max(120),
  items: z.array(orderItemSchema).min(1).max(50).optional(),
  total: z.number().finite().positive().max(1_000_000).optional(),
  pickup_location: latLngSchema.optional(),
  dropoff_location: latLngSchema.optional(),
  dropoff_lat: z.number().finite().min(-90).max(90).optional(),
  dropoff_lng: z.number().finite().min(-180).max(180).optional(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).optional(),
  speed_kmh: z.number().finite().min(0).max(160).optional(),
  accuracy_m: z.number().finite().min(0).max(1000).optional(),
  timestamp: z.string().optional(),
});

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: latLngSchema.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
  avg_prep_seconds: z.number().int().min(60).max(7200).default(600),
});

export const paymentWebhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().min(1).max(120),
    amount: z.number().finite().nonnegative(),
  }),
});

export const supportAskSchema = z.object({
  order_id: z.string().min(1).max(120).optional(),
  question: z.string().min(1).max(1000),
});

export function parseOrThrow<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const res = schema.safeParse(input);
  if (!res.success) {
    throw Errors.validation('Request validation failed', {
      issues: res.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
  }
  return res.data;
}
