import { z } from 'zod';

export const orderTrackingSnapshotSchema = z.object({
  id: z.string().uuid(),
  version: z.number().int().positive(),
  phase: z.string(),
  title: z.string().max(100),
  deadline: z.string().nullable(),
  ended: z.boolean(),
  overdue: z.boolean(),
  promoted: z.boolean(),
  creditedMiles: z.number().int().nonnegative().nullable(),
  merchantName: z.string().optional(),
  progress: z.object({
    method: z.enum(['delivery', 'pickup']),
    timing: z.enum(['prepaid', 'at_handover']),
    confirmed: z.boolean(),
    paymentConfirmed: z.boolean(),
    handedOver: z.boolean(),
    completed: z.boolean(),
  }).optional(),
});

const trackedOrderSchema = orderTrackingSnapshotSchema.extend({
  reference: z.string(),
  merchantName: z.string(),
  storeContacts: z.object({ phone: z.string().nullable(), email: z.string().nullable(), whatsapp: z.string().nullable() }).optional(),
});

export const orderTrackingFeedSchema = z.object({
  orders: z.array(trackedOrderSchema),
  observedAt: z.string(),
  phoneEnabled: z.boolean(),
});

export const orderWatchResultSchema = z.object({ watching: z.boolean() });
export type OrderTrackingSnapshot = z.infer<typeof orderTrackingSnapshotSchema>;
export type TrackedOrder = z.infer<typeof trackedOrderSchema>;
export type OrderTrackingFeed = z.infer<typeof orderTrackingFeedSchema>;
export type OrderWatch = { orderId: string; installationId: string } &
  ({ platform: 'android' } | { platform: 'ios'; activityToken: string });
