import { z } from 'zod';

const id = z.string().uuid();
export const commerceOrderIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const money = z.number().int().nonnegative();
export const commerceShopProductSchema = z.object({
  id,
  merchant_id: id,
  name: z.string(),
  description: z.string().nullable(),
  price_minor: money.max(Number.MAX_SAFE_INTEGER),
  delivery: z.boolean(),
  pickup: z.boolean(),
  availability: z.enum(['tracked', 'out_of_stock', 'made_to_order']),
  available: z.boolean(),
  lead_time_minutes: z.number().int().positive().nullable(),
  photo_ids: z.array(id).max(8).optional(),
  variants: z.array(z.object({
    id, label: z.string().min(1).max(60), priceMinor: money.positive(), available: z.boolean(),
  })).max(30).optional(),
  photo_url: z.string().nullish(),
}).superRefine((product, context) => {
  if (product.photo_url != null && product.photo_url !== `/api/v1/commerce/products/${product.id}/photo`) {
    context.addIssue({ code: 'custom', path: ['photo_url'], message: 'Invalid product photo path' });
  }
}).transform((product) => ({
  id: product.id,
  merchantId: product.merchant_id,
  name: product.name,
  description: product.description,
  priceMinor: product.price_minor,
  delivery: product.delivery,
  pickup: product.pickup,
  availability: product.availability,
  available: product.available,
  leadTimeMinutes: product.lead_time_minutes,
  ...(product.photo_ids ? { photoIds: product.photo_ids } : {}),
  ...(product.variants ? { variants: product.variants } : {}),
  photoPath: product.photo_url ?? null,
}));

export const discoveryPageSchema = z.object({
  schemaVersion: z.literal(1),
  total: money,
  categories: z.array(z.string().min(1)).max(50),
  nextCursor: id.nullable(),
  products: z.array(z.object({
    id, merchantId: id, merchantSlug: z.string().min(1), merchantName: z.string(),
    name: z.string(), priceMinor: money.positive(), delivery: z.boolean(), pickup: z.boolean(),
    hasVariants: z.boolean().optional(), category: z.string().nullable(), estimatedMiles: money, version: money.positive(),
  }).refine(item => item.delivery || item.pickup)).max(40),
}).refine(page => page.nextCursor === null || page.products.at(-1)?.id === page.nextCursor);
export const commerceProductSchema = z.object({ schemaVersion: z.literal(1), product: commerceShopProductSchema });

export const commerceShopSchema = z.object({
  schemaVersion: z.literal(1),
  merchantId: id,
  products: z.array(commerceShopProductSchema).max(100),
}).refine(({ merchantId, products }) => products.every((product) => product.merchantId === merchantId), {
  path: ['products'],
  message: 'Products must belong to this shop',
});

export type CommerceShopProduct = Omit<z.infer<typeof commerceShopProductSchema>, 'photoPath' | 'photoIds'> & {
  photoUrls?: string[];
  photoUrl: string | null;
};

const checkoutMethod = z.enum(['delivery', 'pickup']);
const paymentInstrument = z.enum(['mpesa', 'cash']);
const quoteFingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const checkoutItems = z.array(z.object({ productId: id, variantId: id.optional(), quantity: z.number().int().min(1).max(99) })).min(1).max(50);
const quoteItems = z.array(z.object({
  productId: id, variantId: id.optional(), variantLabel: z.string().optional(), name: z.string(), quantity: z.number().int().positive(), priceMinor: money,
}));
export const deliveryPinSchema = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) });
export type DeliveryPin = z.infer<typeof deliveryPinSchema>;

const fulfilment = z.object({
  method: checkoutMethod,
  address: z.string().optional(),
  instructions: z.string().optional(),
  deliveryPin: deliveryPinSchema.optional(),
});
const payment = z.object({ timing: z.enum(['prepaid', 'at_handover']), instrument: paymentInstrument });
const checkoutEstimate = z.object({ estimatedMiles: money, quoteFingerprint });

export const checkoutPreviewInputSchema = z.object({ merchantId: id, items: checkoutItems, method: checkoutMethod });
export const checkoutPreviewSchema = checkoutEstimate.extend({
  schemaVersion: z.literal(1),
  merchantId: id,
  method: checkoutMethod,
  items: quoteItems,
  subtotalMinor: money,
  deliveryMinor: money,
  paymentInstruments: z.array(paymentInstrument),
  vouchers: z.array(checkoutEstimate.extend({ id, title: z.string(), discountMinor: money })),
});
export const checkoutRequestSchema = checkoutPreviewInputSchema.omit({ method: true }).extend({
  locationId: id.optional(),
  fulfilment,
  payment,
  voucherId: id.optional(),
  quoteFingerprint,
});
export type CheckoutPreviewInput = z.infer<typeof checkoutPreviewInputSchema>;
export type CheckoutPreview = z.infer<typeof checkoutPreviewSchema>;
export type CheckoutRequest = z.infer<typeof checkoutRequestSchema>;
export type CheckoutMethod = z.infer<typeof checkoutMethod>;

const deadline = z.string().datetime({ offset: true }).nullable();
const paymentTime = z.string().datetime({ offset: true });
const destinationNumber = z.string().regex(/^\d{5,12}$/);
const recipientName = z.string().trim().min(1).max(100).optional();
export const commerceMpesaDestinationSchema = z.union([
  z.object({ till: destinationNumber, recipientName }).strict(),
  z.object({ paybill: destinationNumber, account: z.string().trim().regex(/^[A-Za-z0-9 /._-]{1,40}$/), recipientName }).strict(),
]);
export const commercePaymentReferenceSchema = z.string().trim().regex(/^[A-Za-z0-9]{10}$/).transform((value) => value.toUpperCase());

export type BuyerPaymentAction =
  | { action: 'submit_reference'; quoteRevision: number; reference: string }
  | { action: 'report_payment_sent'; reason: string };

export type BuyerHandoverAction =
  | { action: 'confirm_receipt' }
  | { action: 'open_issue'; type: 'non_delivery' | 'item_problem' | 'other'; reason: string };

export type BuyerResolutionAction =
  | { action: 'accept_extension'; extensionId: string }
  | { action: 'cancel' }
  | { action: 'request_cancellation'; reason: string };

export type BuyerCaseAction =
  | { action: 'respond_issue'; issueId: string; message: string }
  | { action: 'confirm_refund'; issueId: string; refundReportId: string }
  | { action: 'contest_refund'; issueId: string; refundReportId: string; reason: string };

const commerceQuoteSchema = z.object({
  items: quoteItems,
  subtotalMinor: money,
  discountMinor: money,
  merchandisePaidMinor: money,
  deliveryMinor: money,
  totalMinor: money,
  refundableMinor: money,
  fulfilment,
  payment,
  paymentInstructions: z.record(z.string(), z.unknown()).optional(),
  revisionReason: z.string().optional(),
  fulfilmentDueAt: deadline.optional(),
});

export const commerceOrderViewSchema = z.object({
  id,
  source: z.enum(['shop', 'merchant_quote']).optional(),
  merchantName: z.string().optional(),
  reference: z.string(),
  buyerUserId: id,
  merchantId: id,
  locationId: id.nullable(),
  pickupLocation: z.object({ name: z.string(), address: z.string().nullable() }).nullish(),
  deadlineExtension: z.object({
    id, deadlineType: z.enum(['fulfilment', 'collection']), previousDueAt: paymentTime,
    proposedDueAt: paymentTime, reason: z.string(), acceptedAt: deadline,
  }).nullish(),
  cancellationReason: z.string().nullish(),
  aggregateVersion: z.number().int().positive(),
  quoteRevision: z.number().int().positive(),
  acceptedQuoteRevision: z.number().int().positive().nullable(),
  agreement: z.enum(['requested', 'awaiting_buyer', 'agreed', 'rejected', 'expired', 'cancelled']),
  payment: z.enum(['not_submitted', 'submitted', 'needs_correction', 'acknowledged', 'issue_review']),
  fulfilment: z.enum(['not_started', 'preparing', 'dispatched', 'ready_for_pickup', 'handed_over']),
  issueState: z.enum(['none', 'open', 'resolved', 'closed_unresolved']),
  refund: z.enum(['none', 'agreed', 'reported_sent', 'confirmed', 'contested']),
  reward: z.enum(['estimated', 'committed', 'held', 'pending_credit', 'credited', 'reversed', 'ineligible']),
  quote: commerceQuoteSchema,
  previousQuote: commerceQuoteSchema.nullish(),
  rejectionReason: z.string().nullish(),
  paymentHistory: z.array(z.object({
    sequence: z.number().int().min(1).max(2),
    lastFour: z.string().regex(/^[A-Z0-9]{4}$/),
    state: z.enum(['submitted', 'rejected', 'acknowledged']),
    reason: z.string().nullable(),
    submittedAt: paymentTime,
    reviewedAt: deadline,
  })).nullish(),
  paymentReport: z.object({ reportedAt: paymentTime, reason: z.string().nullable() }).nullish(),
  merchantRevisionCount: z.number().int().min(0).max(2),
  completedAt: deadline,
  completionMethod: z.enum(['pin', 'buyer_received', 'delivery_timeout']).nullable(),
  receiptConfirmedAt: deadline,
  rewardMiles: money,
  estimatedMiles: money,
  deadlines: z.object({ merchantResponse: deadline, quote: deadline, payment: deadline, review: deadline, fulfilment: deadline, collection: deadline, completion: deadline, refundRequest: deadline }),
  allowedActions: z.array(z.string()),
  nextAction: z.string().nullable(),
  policyVersion: z.number().int().positive(),
  timeline: z.array(z.object({ type: z.string(), at: deadline })),
  issue: z.object({
    id, kind: z.string(), state: z.string(), outcome: z.string().nullable(), createdAt: deadline,
    openedReason: z.string().optional(),
    messages: z.array(z.object({ id, message: z.string(), author: z.enum(['buyer', 'merchant', 'admin']), createdAt: paymentTime })).optional(),
    refundReport: z.object({ id, amountMinor: money, sentAt: deadline, confirmedAt: deadline, referenceLastFour: z.string().optional() }).nullable(),
  }).nullable(),
});

export const commerceOrderResultSchema = z.object({ schemaVersion: z.literal(1), order: commerceOrderViewSchema });
export const commerceActiveOrderSchema = commerceOrderResultSchema.extend({ order: commerceOrderViewSchema.nullable() });
export const commerceBuyerQuoteCodeSchema = z.object({ schemaVersion: z.literal(1), code: z.string().regex(/^[A-F0-9]{16}$/), expiresAt: paymentTime });
export const commerceQuoteVouchersSchema = z.object({ schemaVersion: z.literal(1), quoteRevision: z.number().int().positive().optional(),
  vouchers: z.array(z.object({ id, title: z.string(), discountMinor: money })) });
export const commerceCommandResultSchema = commerceOrderResultSchema.extend({ eventIds: z.array(id), idempotent: z.boolean() });
export const commerceOrderListSchema = z.object({ schemaVersion: z.literal(1), orders: z.array(commerceOrderViewSchema), nextCursor: id.nullable() });
export const commercePinSchema = z.object({ schemaVersion: z.literal(1), pin: z.string().regex(/^\d{4}$/) });
export type CommerceOrderView = z.infer<typeof commerceOrderViewSchema>;
