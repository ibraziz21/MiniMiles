/**
 * The notification type registry (spec §3, Phase 1a).
 *
 * "Every type registers its class, category, source event, recipient
 * resolver, template version, relevance evaluator, deduplication key,
 * expiry, priority, completion condition, and experiment policy.
 * Unregistered types cannot send."
 *
 * This is the source of truth in place of the hard-coded template allowlist
 * that has lived inside `enqueue_web_push_job()` since migration 057 — a
 * list reproduced by hand in 062, 069, 123, 125 and 129, which is exactly how
 * 062's marketing branch went missing for months without anyone noticing.
 * Migration 130 turns that function into a lookup against
 * `notification_type_registry`, seeded to match 129 exactly; this file is the
 * code half, and
 * src/__tests__/lib/notifications/registry.test.ts asserts the two agree and
 * that neither has drifted from 129's behaviour.
 *
 * The registry does not send anything and does not decide preferences. It
 * answers three questions: is this type known, what policy does it carry, and
 * which notification type does an incoming Platform event produce.
 */
import type { NotificationEventType } from "./eventContract";

/**
 * Class decides what the policy engine may do with a type, and it is not the
 * same thing as category (which is the member-facing preference switch).
 *
 *   receipt     — confirms a committed fact. Never withheld, never experimental.
 *   service     — operational, member-impacting. Never experimental.
 *   security    — dedicated workflow; merchants cannot relabel marketing as this.
 *   protective  — expiry reminders: own allowance, no holdout in v1.
 *   promotional — discovery and nudges: shared cap, holdout eligible.
 *   summary     — the weekly recap: promotional budget, its own cadence.
 */
export type NotificationClass =
  | "receipt"
  | "service"
  | "security"
  | "protective"
  | "promotional"
  | "summary";

/** The member-facing preference switch a type is gated by. */
export type NotificationCategory =
  | "orders"
  | "refunds"
  | "vouchers"
  | "rewards"
  | "marketing"
  | "earnings";

export type ExperimentPolicy = "never" | "holdout_eligible";

/** Typed internal actions only (§9) — resolved to an allowlisted app route. */
export type NotificationActionKind =
  | "voucher"
  | "offer"
  | "merchant"
  | "order"
  | "commerce_order"
  | "activity"
  | "summary"
  | "none";

export interface NotificationTypeDefinition {
  /** The `notification_outbox.template` value. */
  readonly template: string;
  readonly class: NotificationClass;
  /**
   * Categories under which this type is push-eligible. A set, not one value:
   * 129's gate is "template in the list AND category in the category set",
   * and keeping it a set is what makes migration 130 behaviour-identical on
   * the day it is applied.
   */
  readonly pushCategories: readonly NotificationCategory[];
  readonly pushEligible: boolean;
  /** 0 transactional, 1 marketing — campaigns queue behind receipts (129). */
  readonly pushPriority: 0 | 1;
  /** Held back before the push job becomes available. */
  readonly pushDelayMinutes: number;
  /**
   * Remaining useful lifetime, from which the provider TTL is derived (§8).
   * Null means no intrinsic expiry. A per-notification `expires_at` wins.
   */
  readonly expiresAfterHours: number | null;
  readonly experimentPolicy: ExperimentPolicy;
  readonly actionKind: NotificationActionKind;
  readonly typeVersion: number;
  readonly policyVersion: number;
  /**
   * How the semantic dedupe key is built. The value is the `dedupe_key`
   * prefix; the suffix is the business fact the notification is about, never
   * a timestamp or a random id, so a replay cannot produce a second row.
   */
  readonly dedupePrefix: string;
}

/** Categories 129 treats as transactional, verbatim. */
const TRANSACTIONAL_CATEGORIES: readonly NotificationCategory[] = [
  "orders",
  "refunds",
  "vouchers",
  "rewards",
  "earnings",
];

const MARKETING_CATEGORIES: readonly NotificationCategory[] = ["marketing"];

function transactional(
  template: string,
  klass: NotificationClass,
  expiresAfterHours: number | null,
  actionKind: NotificationActionKind,
  dedupePrefix: string,
  overrides: Partial<NotificationTypeDefinition> = {},
): NotificationTypeDefinition {
  return {
    template,
    class: klass,
    pushCategories: TRANSACTIONAL_CATEGORIES,
    pushEligible: true,
    pushPriority: 0,
    pushDelayMinutes: 0,
    expiresAfterHours,
    experimentPolicy: "never",
    actionKind,
    typeVersion: 1,
    policyVersion: 1,
    dedupePrefix,
    ...overrides,
  };
}

function marketing(template: string, dedupePrefix: string): NotificationTypeDefinition {
  return {
    template,
    class: "promotional",
    pushCategories: MARKETING_CATEGORIES,
    pushEligible: true,
    pushPriority: 1,
    pushDelayMinutes: 0,
    expiresAfterHours: 7 * 24,
    experimentPolicy: "holdout_eligible",
    actionKind: "none",
    typeVersion: 1,
    policyVersion: 1,
    dedupePrefix,
  };
}

/**
 * Every type that may create a notification. Seeded from 129's allowlist so
 * nothing in flight changes behaviour; new types are added here and in
 * migration 130's seed together.
 */
export const NOTIFICATION_TYPES: Record<string, NotificationTypeDefinition> = {
  order_placed: transactional("order_placed", "receipt", 7 * 24, "order", "notif:order"),
  order_accepted: transactional("order_accepted", "receipt", 7 * 24, "order", "notif:order"),
  order_dispatched: transactional("order_dispatched", "receipt", 7 * 24, "order", "notif:order"),
  order_delivered: transactional("order_delivered", "receipt", 7 * 24, "order", "notif:order"),
  digital_delivered: transactional("digital_delivered", "receipt", 7 * 24, "order", "notif:order"),
  order_cancelled: transactional("order_cancelled", "receipt", 7 * 24, "order", "notif:order"),

  refund_initiated: transactional("refund_initiated", "receipt", 14 * 24, "order", "notif:order"),
  refund_completed: transactional("refund_completed", "receipt", 14 * 24, "order", "notif:order"),
  refund_failed: transactional("refund_failed", "service", 14 * 24, "order", "notif:order"),

  voucher_ready: transactional("voucher_ready", "receipt", 14 * 24, "voucher", "notif:voucher"),
  voucher_failed: transactional("voucher_failed", "service", 14 * 24, "voucher", "notif:voucher"),
  voucher_reconciliation: transactional(
    "voucher_reconciliation", "service", 14 * 24, "voucher", "notif:voucher",
  ),

  referral_signup_held: transactional("referral_signup_held", "service", 14 * 24, "activity", "notif:referral"),
  referral_signup_released: transactional(
    "referral_signup_released", "receipt", 14 * 24, "activity", "notif:referral",
  ),
  referral_activation_held: transactional(
    "referral_activation_held", "service", 14 * 24, "activity", "notif:referral",
  ),
  referral_activation_released: transactional(
    "referral_activation_released", "receipt", 14 * 24, "activity", "notif:referral",
  ),
  referral_manual_review: transactional(
    "referral_manual_review", "service", 14 * 24, "activity", "notif:referral",
  ),

  // The Miles bridge's target. `notif:miles-earned` is the prefix
  // reconciliation already writes; the suffix is `purchase-event:<id>`, so
  // the bearer path, the signed path and reconciliation collapse to one row.
  miles_earned: transactional("miles_earned", "receipt", 7 * 24, "activity", "notif:miles-earned"),

  contribution_requested: transactional(
    "contribution_requested", "promotional", 3 * 24, "merchant", "notif:contribution",
    // 123's 45-minute hold: asking "how was it?" while the member is still at
    // the till reads as noise, and the Miles-earned push covers that moment.
    { pushDelayMinutes: 45, experimentPolicy: "holdout_eligible" },
  ),
  saved_place_offer: transactional(
    "saved_place_offer", "promotional", 7 * 24, "merchant", "notif:saved-place-offer",
    { experimentPolicy: "holdout_eligible" },
  ),
  voucher_expiring: transactional(
    "voucher_expiring", "protective", 3 * 24, "voucher", "notif:voucher-expiring",
  ),
  commerce_merchant_response_overdue: transactional(
    "commerce_merchant_response_overdue", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),
  commerce_payment_review_overdue: transactional(
    "commerce_payment_review_overdue", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),

  commerce_revise_quote: transactional(
    "commerce_revise_quote", "service", 2, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),

  commerce_dispatch: transactional(
    "commerce_dispatch", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),
  commerce_mark_pickup_ready: transactional(
    "commerce_mark_pickup_ready", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),
  commerce_fulfilment_overdue: transactional(
    "commerce_fulfilment_overdue", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),
  commerce_pickup_collection_reminder: transactional(
    "commerce_pickup_collection_reminder", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),
  commerce_pickup_collection_due_soon: transactional(
    "commerce_pickup_collection_due_soon", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),
  commerce_pickup_collection_overdue: transactional(
    "commerce_pickup_collection_overdue", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),

  commerce_propose_extension: transactional(
    "commerce_propose_extension", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),

  commerce_record_refund: transactional(
    "commerce_record_refund", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),
  commerce_decide_appeal: transactional(
    "commerce_decide_appeal", "service", 24, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),

  commerce_quote_revised: transactional(
    "commerce_quote_revised", "service", 2, "commerce_order", "notif:commerce",
    { pushCategories: ["orders"] },
  ),

  feature_announcement: marketing("feature_announcement", "notif:campaign"),
  merchant_announcement: marketing("merchant_announcement", "notif:campaign"),
  general_announcement: marketing("general_announcement", "notif:campaign"),
};

export function notificationType(template: string): NotificationTypeDefinition | null {
  return NOTIFICATION_TYPES[template] ?? null;
}

export function isRegisteredNotificationType(template: string): boolean {
  return template in NOTIFICATION_TYPES;
}

/**
 * Unregistered types cannot create notifications. Producers on the new
 * pipeline call this before writing to `notification_outbox`; it throws
 * rather than returning a flag, because a silent "no notification" is the
 * class of silent drop Phase 0 set out to eliminate.
 */
export function requireNotificationType(template: string): NotificationTypeDefinition {
  const definition = notificationType(template);
  if (!definition) {
    throw new Error(`Unregistered notification type: ${template}`);
  }
  return definition;
}

export function notificationExpiresAt(
  definition: NotificationTypeDefinition,
  from: Date = new Date(),
): string | null {
  if (definition.expiresAfterHours === null) return null;
  return new Date(from.getTime() + definition.expiresAfterHours * 3_600_000).toISOString();
}

/**
 * Which notification type an incoming Platform event produces, and under
 * which category. Null means Hub accepts and stores the event but registers
 * no journey for it in this phase — the inbox row is written 'deferred' with
 * `no_journey_in_phase`, never dropped.
 *
 * `miles.reversed` and voucher events are deferred. Online Orders routes its
 * service alerts through an order-scoped journey.
 */
export const EVENT_JOURNEYS: Record<
  NotificationEventType,
  { template: string; category: NotificationCategory } | null
> = {
  "miles.credited": { template: "miles_earned", category: "earnings" },
  "miles.reversed": null,
  "voucher.qualification_unlocked": null,
  "voucher_offer.published": null,
  "voucher_offer.availability_changed": null,
  "voucher_offer.price_changed": null,
  "commerce.merchant_response_overdue": { template: "commerce_merchant_response_overdue", category: "orders" },
  "commerce.payment_review_overdue": { template: "commerce_payment_review_overdue", category: "orders" },
  "commerce.revise_quote": { template: "commerce_revise_quote", category: "orders" },
  "commerce.dispatch": { template: "commerce_dispatch", category: "orders" },
  "commerce.mark_pickup_ready": { template: "commerce_mark_pickup_ready", category: "orders" },
  "commerce.fulfilment_overdue": { template: "commerce_fulfilment_overdue", category: "orders" },
  "commerce.pickup_collection_reminder": { template: "commerce_pickup_collection_reminder", category: "orders" },
  "commerce.pickup_collection_due_soon": { template: "commerce_pickup_collection_due_soon", category: "orders" },
  "commerce.pickup_collection_overdue": { template: "commerce_pickup_collection_overdue", category: "orders" },
  "commerce.propose_extension": { template: "commerce_propose_extension", category: "orders" },
  "commerce.record_refund": { template: "commerce_record_refund", category: "orders" },
  "commerce.decide_appeal": { template: "commerce_decide_appeal", category: "orders" },
  "commerce.quote_revised": { template: "commerce_quote_revised", category: "orders" },
};

export function journeyForEvent(eventType: NotificationEventType) {
  return EVENT_JOURNEYS[eventType] ?? null;
}
